// Corrections as data: a set of them laid over the notes the engine detected,
// every way to change such a set, undo and redo, and which of the engine's
// doubts nobody has settled yet. Plain functions without the page (tested in
// tests/js/edits.test.mjs); corrections.js puts them to work.
//
// A set looks as the server keeps it (src/corrections.py). Times are seconds of
// the video, pitches are as detected; the page shows them transposed.
//
//   { deleted: [3], hands: { 5: "L" }, changed: { 7: { midi, start, end } },
//     added: [{ id, midi, start, end, hand }], dismissed: [2], kept: [12] }
//
// Up to a million, a note's id is its place in the detected list; added notes
// have ids from there on. dismissed are places in the list of doubts (maybe)
// that aren't notes, kept are notes the engine wasn't sure of and a person is.

import { midiName } from "./util.js";
import { SHORTEST, guessHand } from "./snap.js";

export const FIRST_ADDED = 1000000;
const SHAPE = ["midi", "start", "end"];

const seconds = (t) => Math.round(t * 1000) / 1000;
const transposeOf = (doc) => (doc.settings && doc.settings.transpose) || 0;

/** A copy with every part present, to change freely. */
export function copyOf(edits) {
  const e = edits || {};
  return {
    deleted: [...(e.deleted || [])],
    hands: { ...(e.hands || {}) },
    changed: Object.fromEntries(Object.entries(e.changed || {}).map(([id, change]) => [id, { ...change }])),
    added: (e.added || []).map((note) => ({ ...note })),
    dismissed: [...(e.dismissed || [])],
    kept: [...(e.kept || [])],
  };
}

const SAYS = ["gone", "kept", "hand", ...SHAPE];

/**
 * A set taken apart into what it says about each note, by its id, and about each
 * doubt ("doubt 3"). Those are texts, the same for the same corrections in
 * whatever order they were made. putTogether makes a set of them again.
 */
export function takenApart(edits) {
  const e = copyOf(edits), notes = new Map(), out = new Map();
  const say = (id, what) => notes.set(Number(id), { ...notes.get(Number(id)), ...what });
  for (const id of e.kept) say(id, { kept: true });
  for (const [id, hand] of Object.entries(e.hands)) say(id, { hand });
  for (const [id, change] of Object.entries(e.changed)) say(id, change);
  for (const note of e.added) say(note.id, note);
  for (const id of e.deleted) notes.set(Number(id), { gone: true });     // whatever else was said about it is gone with it
  for (const [id, what] of notes) {
    const says = SAYS.filter((key) => what[key] != null).map((key) => [key, what[key]]);
    if (says.length) out.set(id, JSON.stringify(says));
  }
  for (const i of e.dismissed) out.set(`doubt ${i}`, "none");
  return out;
}

export function putTogether(said) {
  const out = copyOf(null);
  for (const [about, text] of said) {
    if (typeof about === "string") {
      out.dismissed.push(Number(about.slice(6)));
      continue;
    }
    const { gone, kept, hand, ...shape } = Object.fromEntries(JSON.parse(text));
    if (about >= FIRST_ADDED) out.added.push({ id: about, ...shape, hand });
    if (gone) out.deleted.push(about);
    if (kept) out.kept.push(about);
    if (hand && about < FIRST_ADDED) out.hands[about] = hand;
    if (Object.keys(shape).length && about < FIRST_ADDED) out.changed[about] = shape;
  }
  return out;
}

/** What two sets don't agree about: ids of notes, and doubts. */
export function unlike(a, b) {
  const [x, y] = [takenApart(a), takenApart(b)];
  return [...new Set([...x.keys(), ...y.keys()])].filter((about) => x.get(about) !== y.get(about));
}
export const sameEdits = (a, b) => !unlike(a, b).length;

/** A set, but about these notes and doubts it says what another one does. */
export function taking(edits, other, which) {
  const said = takenApart(edits), there = takenApart(other);
  for (const about of which) if (there.has(about)) said.set(about, there.get(about)); else said.delete(about);
  return putTogether(said);
}

/** The ids of the notes in which two sets differ (doubts and confirmations aside). */
export const difference = (a, b) => unlike({ ...a, dismissed: [], kept: [] }, { ...b, dismissed: [], kept: [] });

/** How many notes and doubts somebody has decided about. */
export function countEdits(edits) {
  const e = copyOf(edits);
  return e.deleted.length + new Set([...Object.keys(e.hands), ...Object.keys(e.changed)]).size + e.added.length;
}

/** The same in words, with the places that were found to be right: "1 note added, 2 changed, 1 removed, 1 place checked". */
export function describeEdits(edits) {
  const e = copyOf(edits), changed = Object.keys(e.changed), checked = e.dismissed.length + e.kept.length;
  const moved = Object.keys(e.hands).filter((id) => !changed.includes(id));
  const said = [[e.added, "added"], [changed, "changed"], [moved, "moved to the other hand"], [e.deleted, "removed"]]
    .filter(([list]) => list.length).map(([{ length }, what], i) => `${length} ${i ? "" : length === 1 ? "note " : "notes "}${what}`);
  if (checked) said.push(`${checked} ${checked === 1 ? "place" : "places"} checked`);
  return said.join(", ");
}

/** What a note can be at all: the keys of a piano (as shown), and the times (seconds) between which it may sound. */
export function limitsOf(doc) {
  const transpose = transposeOf(doc);
  const last = (doc.detected || []).reduce((t, n) => Math.max(t, n.end), (doc.video && doc.video.duration) || 0);
  return { low: Math.max(21 + transpose, 0), high: Math.min(108 + transpose, 127), from: 0, to: last + 9.9 };
}

// ---- the notes with corrections laid over them ------------------------------

/**
 * The song's notes with these corrections, as the roll shows them. doc is the
 * song as the server last sent it, with the corrections of that moment worked
 * in; notes that are no different now are passed on as they are.
 */
export function corrected(doc, edits) {
  if (!doc.detected) return doc.notes || [];
  const e = copyOf(edits), transpose = transposeOf(doc);
  const known = new Map((doc.notes || []).map((n) => [n.id, n]));
  const gone = new Set(e.deleted.map(Number)), flat = isFlat(doc);
  const out = [], unknown = [];
  doc.detected.forEach((raw, id) => {
    if (gone.has(id)) return;
    const change = e.changed[id] || {}, was = known.get(id);
    const note = {
      midi: (change.midi ?? raw.midi) + transpose, start: change.start ?? raw.start, end: change.end ?? raw.end,
      hand: e.hands[id] || (was && (was.auto_hand || was.hand)) || null,
    };
    if (note.midi < 0 || note.midi > 127) return;
    note.ring = e.changed[id] ? ringOf(raw, note) : raw.ring || 0;
    // Whoever has corrected or confirmed a note has looked at it.
    note.unsure = Boolean(raw.unsure) && !(e.changed[id] || e.hands[id] || e.kept.includes(id));
    if (was && [...SHAPE, "hand"].every((key) => was[key] === note[key]) && (was.ring || 0) === note.ring
      && Boolean(was.unsure) === note.unsure) {
      out.push(was);
      return;
    }
    const shown = { ...(was || raw), ...note, id, name: spelled(note.midi, flat), changed: Boolean(e.changed[id]) };
    // Nobody has said which hand plays a note that is only now put back.
    if (!shown.hand) unknown.push(shown);
    out.push(shown);
  });
  for (const n of e.added) {
    const midi = n.midi + transpose, was = known.get(n.id);
    if (was && was.midi === midi && was.start === n.start && was.end === n.end && was.hand === n.hand) out.push(was);
    else out.push({ ...was, ...n, midi, name: spelled(midi, flat), added: true });
  }
  for (const note of unknown) note.hand = guessHand(out.filter((n) => n.hand), note.midi, note.start, note.end, note.id);
  const byHand = new Set([...Object.keys(e.changed).map(Number), ...e.added.map((n) => n.id)]);
  return oneStrikeAtATime(out, byHand).sort((a, b) => a.start - b.start || a.midi - b.midi);
}

/** For how long the pedal lets a note sound on, once it has been changed. */
function ringOf(raw, { start, end }) {
  // Whoever makes a note shorter wants it to stop there. (Moving it rounds its length, by a millisecond at most.)
  const shorter = end < raw.end && end - start < raw.end - raw.start - 0.002;
  // Otherwise it falls silent when the pedal came up, wherever the finger was.
  return !raw.ring || shorter || end <= raw.start ? 0 : Math.max(Math.round((raw.end + raw.ring - end) * 1e4) / 1e4, 0);
}

/**
 * A key has to come up before it can go down again. Where a note set by hand
 * shares its key with another, the later one ends the earlier, and its ringing; of
 * two that are struck together only the one set by hand is left. (The corrections themselves
 * stay as they are: once the note moves on, the other one is whole again.)
 */
function oneStrikeAtATime(notes, byHand) {
  const lines = new Map(notes.filter((n) => byHand.has(n.id)).map((n) => [n.midi, []])), out = [];
  for (const n of notes) (lines.get(n.midi) || out).push(n);
  for (const line of lines.values()) {
    const struck = [];
    for (const n of line.sort((a, b) => a.start - b.start)) {
      const before = struck[struck.length - 1], mine = byHand.has(n.id), theirs = Boolean(before) && byHand.has(before.id);
      if (!before || n.start - before.start > SHORTEST - 1e-6 || !(mine || theirs)) struck.push(n);
      else if (mine !== theirs ? mine : n.end - n.start > before.end - before.start) struck[struck.length - 1] = n;
    }
    struck.forEach((n, i) => {
      const next = struck[i + 1], over = next && n.end + (n.ring || 0) > next.start && (byHand.has(n.id) || byHand.has(next.id));
      const end = over ? Math.min(n.end, next.start) : n.end;
      out.push(over ? { ...n, end, ring: Math.min(n.ring || 0, next.start - end) } : n);
    });
  }
  return out;
}

const FLATS = { "C♯": "D♭", "D♯": "E♭", "F♯": "G♭", "G♯": "A♭", "A♯": "B♭" };
const isFlat = (doc) => ((doc.music && doc.music.key && doc.music.key.fifths) || 0) < 0;

/** The name of a key as the score's signature would have it (the server settles the finer points). */
function spelled(midi, flat) {
  const name = midiName(midi);
  return flat ? name.replace(/^[A-G]♯/, (sharp) => FLATS[sharp]) : name;
}
export const nameOf = (doc, midi) => spelled(midi, isFlat(doc));

/** Which hand plays a note, or that it was taken out, in words. */
export const handOf = (note) => (note.removed ? "removed" : `${note.hand === "L" ? "left" : "right"} hand`);
/** A note in words: "F♯4, right hand". Where the server has named it, that is its name. */
export const describeNote = (doc, note) => `${note.name || nameOf(doc, note.midi)}, ${handOf(note)}`;

/** The notes taken out by hand, as they were read, to be found and put back. */
export function removedNotes(doc, edits) {
  const detected = doc.detected || [], transpose = transposeOf(doc);
  return ((edits && edits.deleted) || []).filter((id) => detected[id]).map((id) => ({
    id: Number(id), midi: detected[id].midi + transpose, start: detected[id].start, end: detected[id].end,
    hand: detected[id].hand || "R", name: nameOf(doc, detected[id].midi + transpose), removed: true,
  }));
}

// ---- changing a set: each returns a new one -----------------------------------

/** The hand the engine chose by itself, or null when the server hasn't said. */
function engineHand(doc, id) {
  const note = (doc.notes || []).find((n) => n.id === id);
  return note ? note.auto_hand || note.hand : null;
}

/** Give a note another midi (as shown), start, end or hand: whichever of them shape has. */
export function reshape(doc, edits, id, shape) {
  const next = copyOf(edits);
  const wanted = {};
  if (shape.midi != null) wanted.midi = shape.midi - transposeOf(doc);
  if (shape.start != null) wanted.start = seconds(shape.start);
  if (shape.end != null) wanted.end = seconds(shape.end);
  if (id >= FIRST_ADDED) {
    next.added = next.added.map((n) => (n.id === id ? { ...n, ...wanted, hand: shape.hand || n.hand } : n));
    return next;
  }
  const raw = doc.detected[id], change = { ...next.changed[id], ...wanted };
  if (change.midi === raw.midi) delete change.midi;                       // back where it was read
  for (const key of ["start", "end"]) if (change[key] === seconds(raw[key])) delete change[key];
  if (Object.keys(change).length) next.changed[id] = change; else delete next.changed[id];
  if (shape.hand) {
    if (shape.hand === engineHand(doc, id)) delete next.hands[id]; else next.hands[id] = shape.hand;
  }
  return next;
}

/** Take a note out. */
export function remove(edits, id) {
  const next = copyOf(edits);
  if (id >= FIRST_ADDED) {
    next.added = next.added.filter((n) => n.id !== id);
  } else {
    if (!next.deleted.includes(id)) next.deleted.push(id);
    delete next.hands[id];
    delete next.changed[id];
    next.kept = next.kept.filter((other) => other !== id);
  }
  return next;
}

/** What another set says about one note, in the place of what this one says. */
export function asIn(edits, other, id) {
  const next = copyOf(edits), theirs = copyOf(other), is = (n) => n.id === id;
  next.deleted = next.deleted.filter((n) => Number(n) !== id);
  if (theirs.deleted.some((n) => Number(n) === id)) next.deleted.push(id);
  for (const part of ["hands", "changed"]) {
    delete next[part][id];
    if (theirs[part][id]) next[part][id] = theirs[part][id];
  }
  next.added = [...next.added.filter((n) => !is(n)), ...theirs.added.filter(is)];
  return next;
}

/** Undo whatever was done to a detected note: it is back as it was read. */
export const asRead = (edits, id) => asIn(edits, null, id);

/** Whether nothing was done to a detected note. */
export function isAsRead(edits, id) {
  const { deleted, hands, changed } = copyOf(edits);
  return id < FIRST_ADDED && !changed[id] && !hands[id] && !deleted.some((n) => Number(n) === id);
}

/** Of notes as { when, midi }: the one that comes after a moment and a pitch, or (direction -1) before. A chord goes from its lowest note up. */
export function neighbour(notes, from, direction) {
  let next = null;
  const order = (a, b) => (a.when - b.when || a.midi - b.midi) * direction;
  for (const n of notes) if (order(n, from) > 0 && (!next || order(n, next) < 0)) next = n;
  return next;
}

/** Put in a note ({ midi as shown, start, end, hand }), with the first number from free on that isn't taken. Returns [the new set, its id]. */
export function add(doc, edits, { midi, start, end, hand }, free = FIRST_ADDED) {
  const next = copyOf(edits);
  let id = free;
  while (next.added.some((n) => n.id === id)) id++;
  next.added.push({ id, midi: midi - transposeOf(doc), start: seconds(start), end: seconds(end), hand });
  return [next, id];
}

// ---- doubts -------------------------------------------------------------------

/**
 * What the engine wasn't sure of and nobody has settled, in the order of the
 * song. Each is { key, midi as shown, start, end, hand, why } with either maybe
 * (its place among the blocks that were left out) or id (a note that is in the
 * song). notes are the song's notes with the corrections in force.
 */
export function openDoubts(doc, edits, notes) {
  const e = copyOf(edits), transpose = transposeOf(doc), out = [];
  (doc.maybe || []).forEach((m, i) => {
    if (e.dismissed.includes(i)) return;
    const midi = m.midi + transpose;
    // Settled as well when a note stands there by now.
    if (notes.some((n) => n.midi === midi && Math.min(n.end, m.end) - Math.max(n.start, m.start) > 0.03)) return;
    out.push({ key: `maybe:${i}`, maybe: i, midi, start: m.start, end: m.end, hand: m.hand || "R", why: m.why || "" });
  });
  for (const n of notes) {
    if (n.unsure) out.push({ key: `note:${n.id}`, id: n.id, midi: n.midi, start: n.start, end: n.end, hand: n.hand, why: n.why || "" });
  }
  return out.sort((a, b) => a.start - b.start || a.midi - b.midi);
}

/** Settle a doubt: it is a note, or it isn't. Returns [the new set, the note's id or null]. */
export function settle(doc, edits, doubt, isNote, free = FIRST_ADDED) {
  if (doubt.maybe != null) {
    if (isNote) return add(doc, edits, doubt, free);
    const next = copyOf(edits);
    next.dismissed.push(doubt.maybe);
    return [next, null];
  }
  if (!isNote) return [remove(edits, doubt.id), null];
  const next = copyOf(edits);
  next.kept.push(doubt.id);
  return [next, doubt.id];
}

// ---- undo and redo --------------------------------------------------------------

/** What was in force before each change, and what has been undone since. */
export class History {
  constructor(past = [], future = []) {
    this.past = past;
    this.future = future;
  }

  /** Something is about to change: now is what is in force until then. */
  push(now) {
    this.past.push(now);
    this.future = [];
  }

  /** One step back. Returns what is in force again, or null. */
  undo(now) {
    if (!this.past.length) return null;
    this.future.push(now);
    return this.past.pop();
  }

  /** One step forward again, or null. */
  redo(now) {
    if (!this.future.length) return null;
    this.past.push(now);
    return this.future.pop();
  }

  copy() { return new History([...this.past], [...this.future]); }

  /** The same steps after fit has made something else of every set, and now is in force. A step that comes to nothing is none. */
  fitted(fit, now) {
    const walk = (sets) => sets.reduceRight((walked, set) => {
      const next = fit(set);
      return sameEdits(next, walked[0] || now) ? walked : [next, ...walked];
    }, []);
    return new History(walk(this.past), walk(this.future));
  }
}
