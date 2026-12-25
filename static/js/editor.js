// Writing notes into the piano roll, by mouse and by finger.
//
// With "Add notes" on, pressing where a note is missing puts one there: the key
// sounds, sliding sideways finds the right one, dragging up makes the note
// longer. Where the video shows a block, the note takes its shape by itself. (By
// keyboard, Enter puts one at the playhead, for the arrows to move.) The note that
// is picked can always be taken by its ends to stretch it and by its
// middle to move it, sideways to another key or along to another moment. While
// that goes on, starts and ends are drawn to the sixteenths, to the notes around
// them and to the blocks of the video (not with Alt held), and a line shows to what.
//
// The song still moves under all this: with the wheel, by dragging on the keys,
// with two fingers, or by going on to the edge of the picture.

import { $, clamp, isBlack, recall, remember } from "./util.js";
import { correct, freeId, hint, noteOf, now, preview, say } from "./corrections.js";
import { add, asRead, limitsOf, nameOf, reshape } from "./edits.js";
import { shortcut } from "./keys.js";
import { currentView, showView } from "./layout.js";
import { asSheet, closeMenu, lastKey, letGo, menuOpen, openMenu, pick, picked, sound, veilMenu } from "./notemenu.js";
import { HAND_COLOR } from "./roll.js";
import { SHORTEST, gridOf, guessHand, lengthName, roomAt, snap, usualEnd } from "./snap.js";
import { currentDoc, on, player, roll, state } from "./studio.js";
import { hideTip, showTip } from "./tip.js";
import { blockAt, handAt, underneath } from "./underneath.js";
import "./scorefix.js";

// How exact a mouse and a finger are, in pixels.
const MOUSE = { reach: 7, aside: 12, body: 14, knob: 7, ends: 17, inside: 6, still: 4 };
const FINGER = { reach: 10, aside: 24, body: 34, knob: 19, ends: 42, inside: 10, still: 9 };
const handOf = (e) => (e.pointerType === "mouse" ? MOUSE : FINGER);

let adding = false;
let ghost = null;            // what a click would add: { midi, start, end, hand, seen }
let guide = null;            // the line a start or an end is drawn to: { time, to }
let dragged = null;          // what is under way: "end", "start", "body" or "new"

// ============================================================
// Where things go
// ============================================================
let grid = null;             // the sixteenths of the open song
on("song", (doc) => { grid = gridOf(doc.music); });

/** What there is to see on a key at a moment: a block in the video, or one that the engine wasn't sure of. */
function seenAt(midi, t, except = null) {
  // One movement of the pointer asks several times about the same spot.
  const asked = [midi, t, except, now.notes, roll.xray && roll.image];
  if (!asked.every((what, i) => what === glance.asked[i])) glance = { asked, found: look(midi, t, except) };
  return glance.found;
}
let glance = { asked: [], found: null };

function look(midi, t, except) {
  const doubt = now.doubts.find((d) => d.midi === midi && d.id == null && d.start <= t && d.end > t);
  if (doubt) return doubt;
  const others = now.notes.filter((n) => n.id !== except), block = blockAt(midi, t, others);
  return block && { ...block, hand: handAt(midi, block, others) };
}

/** Draw a moment to what is near it, and show what that is. */
function drawn(t, side, { alt, by, except = null, seen = null }) {
  if (alt) { guide = null; return t; }
  const span = roll.window, notes = now.notes.filter((n) => n.id !== except && n.end > t - span && n.start < t + span);
  if (seen) notes.push(seen);
  const { time, to } = snap(t, { grid, notes, side, reach: by.reach / roll.geometry().pps });
  guide = to ? { time, to } : null;
  return time;
}

/** Light up a key, and none besides. */
function light(midi, hand) {
  roll.touched.clear();
  if (midi != null) roll.touched.set(midi, HAND_COLOR[hand]);
}

/** Name a block beside it, where neither it nor what lies above it is hidden: by a hand, that is on the left. */
function label(shape, point, by) {
  const box = roll.canvas.getBoundingClientRect(), [left, width] = roll.geometry().blockX(shape.midi);
  showTip({ ...shape, name: nameOf(now.doc, shape.midi) }, box.left + left + width / 2, box.top + point.y - (by === FINGER ? 30 : 0),
    { hint: lengthName(grid, shape.start, shape.end), beside: by === FINGER ? "left" : "right", gap: by === FINGER ? 44 : 26 });
}

// At the edge of the lanes the song moves on by itself, as long as the pointer stays there.
let rolling = 0;
function rollOn(point, pressed, follow) {
  cancelAnimationFrame(rolling);
  const { laneH } = roll.geometry();
  const push = point.y < Math.min(30, pressed.y - 4) ? (30 - point.y) / 30
    : point.y > Math.max(laneH - 24, pressed.y + 4) ? (laneH - 24 - point.y) / 24 : 0;
  if (!push) return;
  let last = performance.now();
  const step = (t) => {
    player.seek(player.time + clamp(push, -1, 1) * 1.2 * (t - last) / 1000);
    last = t;
    follow();
    rolling = requestAnimationFrame(step);
  };
  rolling = requestAnimationFrame(step);
}

function over() {
  cancelAnimationFrame(rolling);
  dragged = guide = ghost = null;
  light(null);
  hideTip();
  veilMenu(false);
  state.dirty = true;
}

// ============================================================
// Changing the note that is picked
// ============================================================
/** Its place on the canvas, with the knobs beyond its ends. */
function frameOf(note, by) {
  const g = roll.geometry(), [left, width] = g.blockX(note.midi);
  const top = g.yOf(note.end), bottom = Math.max(g.yOf(note.start) - 1, top + 2);
  const pad = Math.max(0, (by.body - (bottom - top)) / 2);             // a short note is easier to take hold of than to see
  return { x: left + width / 2, width, top, bottom, pad, knobs: { end: top - pad - by.knob, start: bottom + pad + by.knob } };
}

/** What a point takes hold of: the "end", the "start", the "body" or nothing. */
function partAt(note, { x, y }, by) {
  const f = frameOf(note, by), away = Math.abs(x - f.x);
  // While notes are being added, the lanes beside it are for others.
  if (away > Math.max(f.width / 2 + 4, adding ? by.aside / 2 : by.aside)) return null;
  const inside = f.bottom - f.top > by.inside * 5 ? by.inside : 0;     // a long one can also be taken just inside its ends
  const top = f.top - f.pad + inside, bottom = f.bottom + f.pad - inside;
  const part = y < top ? (y > top - inside - by.ends ? "end" : null) : y > bottom ? (y < bottom + inside + by.ends ? "start" : null) : "body";
  if (!part) return null;
  // Another note that is pointed at goes before the room around the picked one, but not before its knobs.
  const other = roll.noteAt(x, y, 0);
  const onKnob = part !== "body" && Math.abs(y - f.knobs[part]) < by.knob * 0.8;
  return other && other.id !== note.id && !onKnob ? null : part;
}

function reshaping(note, part, pressed, e) {
  const by = handOf(e), limits = limitsOf(now.doc), from = roll.geometry();
  const { midi, start, end } = note, held = from.timeAt(pressed.y);
  const middle = from.blockX(midi)[0] + from.blockX(midi)[1] / 2;
  const [least, most] = roomAt(now.notes, midi, (start + end) / 2, note.id) || [-Infinity, Infinity];
  const seen = part === "body" ? null : seenAt(midi, (start + end) / 2, note.id);
  let shape = null, axis = part === "body" ? "" : "time", last = pressed, alt = false;

  const follow = () => {
    const g = roll.geometry(), dx = last.x - pressed.x, dy = last.y - pressed.y;
    if (!shape && Math.hypot(dx, dy) < (part === "body" ? by.still : 2)) return;
    if (!axis) axis = Math.abs(dx) > Math.abs(dy) ? "pitch" : "time";
    // The first way it goes is held on to, until the pointer clearly goes the other way as well.
    if (part === "body" && (axis === "pitch" ? Math.abs(dy) : Math.abs(dx)) > 34) axis = "free";
    if (!dragged) { dragged = part; veilMenu(true); }
    const moved = g.timeAt(last.y) - held;
    const next = { midi, start, end, hand: note.hand };
    if (part === "end") {
      next.end = clamp(drawn(end + moved, "end", { alt, by, seen, except: note.id }), start + SHORTEST, Math.min(most, limits.to));
    } else if (part === "start") {
      next.start = clamp(drawn(start + moved, "start", { alt, by, seen, except: note.id }), Math.max(least, limits.from), end - SHORTEST);
    } else {
      if (axis !== "time") next.midi = clamp(g.midiAt(clamp(middle + dx, 1, g.w - 1)) ?? midi, limits.low, limits.high);
      if (axis !== "pitch") {
        let shift = drawn(start + moved, "start", { alt, by, except: note.id }) - start;
        if (!guide) shift = drawn(end + moved, "end", { alt, by, except: note.id }) - end;       // perhaps its end fits somewhere
        shift = clamp(shift, limits.from - start, limits.to - end);
        next.start = start + shift;
        next.end = end + shift;
      }
    }
    if (next.midi !== (shape || note).midi) sound(next.midi);
    shape = next;
    light(next.midi, next.hand);
    preview(reshape(now.doc, now.edits, note.id, shape));
    label(shape, last, by);
  };
  return {
    move(point, e) {
      last = point;
      alt = e.altKey;
      follow();
      if (shape && axis !== "pitch") rollOn(point, pressed, follow);
    },
    up() {
      over();
      if (shape) correct(reshape(now.doc, now.edits, note.id, shape));
      if (shape || !menuOpen()) { if (!adding || !shape || asSheet.matches) openMenu(); } else closeMenu();
    },
    cancel() { over(); preview(null); },
  };
}

// ============================================================
// Adding one
// ============================================================
/** The note a press puts down on a key: the block that is seen there, or one of the usual length from about this moment. */
function noteFor(midi, t, { alt, by }) {
  const [least, most] = roomAt(now.notes, midi, t) || [-Infinity, Infinity], limits = limitsOf(now.doc);
  const seen = alt ? null : seenAt(midi, t);
  const start = clamp(seen ? seen.start : drawn(t, "start", { alt, by }), Math.max(least, limits.from), Math.min(most, limits.to) - SHORTEST);
  const end = seen ? clamp(seen.end, start + SHORTEST, Math.min(most, limits.to)) : usualEnd(grid, start, Math.min(most, limits.to));
  if (seen) guide = null;
  return { midi, start, end, hand: (seen && seen.hand) || guessHand(now.notes, midi, start, end), seen: Boolean(seen) };
}

/** The key a pointer means: that of the block it is on, or for a finger just beside, or else the one whose lane it is. */
function keyAt(x, t, by) {
  const g = roll.geometry(), limits = limitsOf(now.doc), midi = clamp(g.midiAt(clamp(x, 1, g.w - 1)), limits.low, limits.high);
  if (seenAt(midi, t)) return midi;
  const reach = by === FINGER ? 11 : 0;
  return [midi - 1, midi + 1, midi - 2, midi + 2].find((near) => {
    const [left, width] = g.blockX(near);
    return x > left - reach && x < left + width + reach && near >= limits.low && near <= limits.high
      && roomAt(now.notes, near, t) && seenAt(near, t);
  }) ?? midi;
}

function writing(pressed, e) {
  const by = handOf(e), limits = limitsOf(now.doc), id = freeId(), held = roll.geometry().timeAt(pressed.y);
  let shape = null, block = null, long = false, last = pressed, alt = e.altKey;

  const follow = () => {
    const dy = last.y - pressed.y, before = shape && shape.midi;
    if (Math.abs(dy) > by.still * 1.5) long = true;
    if (!long || !shape) {
      shape = noteFor(keyAt(last.x, held, by), held, { alt, by });
      block = shape.seen ? shape : null;
    }
    if (long) {
      // From where it was pressed to where the pointer is, whichever comes first; or from
      // one end of the block that was pressed to the other, and on to the pointer.
      const { midi } = shape, t = roll.geometry().timeAt(last.y), seen = seenAt(midi, (held + t) / 2);
      const [least, most] = roomAt(now.notes, midi, held) || [-Infinity, Infinity];
      const from = Math.max(least, limits.from), to = Math.min(most, limits.to);
      const fit = (at, side) => {
        guide = null;
        return block && at === block[side] ? at : drawn(at, side, { alt, by, seen });
      };
      const start = clamp(fit(Math.min(t, block ? block.start : held), "start"), from, to - SHORTEST), below = guide;
      const end = clamp(fit(Math.max(t, block ? block.end : held), "end"), start + SHORTEST, to);
      if (t < held) guide = below;                       // the line belongs to the end that is moving
      shape = { midi, start, end, hand: (block && block.hand) || (seen && seen.hand) || guessHand(now.notes, midi, start, end) };
    }
    dragged = "new";
    if (shape.midi !== before) sound(shape.midi, 1.2);
    light(shape.midi, shape.hand);
    preview(add(now.doc, now.edits, shape, id)[0]);
    label(shape, last, by);
  };
  // A finger may be the first of two that move the picture: a moment to find out.
  const timer = setTimeout(follow, by === FINGER ? 70 : 0);
  return {
    move(point, e) {
      last = point;
      alt = e.altKey;
      if (!shape && Math.hypot(point.x - pressed.x, point.y - pressed.y) < 3) return;
      clearTimeout(timer);
      follow();
      if (long) rollOn(point, pressed, follow);
    },
    up() {
      clearTimeout(timer);
      if (!shape) follow();
      over();
      correct(add(now.doc, now.edits, shape, id)[0]);
      pick(noteOf(id), { menu: asSheet.matches });
    },
    cancel() { clearTimeout(timer); over(); preview(null); },
  };
}

/** Without a pointer: a note at the playhead, on the key that was picked last or in the middle of what is played there. */
function addHere() {
  const t = player.time, limits = limitsOf(now.doc), last = lastKey();
  const near = now.notes.filter((n) => n.end > t - 2 && n.start < t + 4).map((n) => n.midi).sort((a, b) => a - b);
  const wanted = last ?? near[near.length >> 1] ?? 60;
  // The nearest key that is free there; a white one, if there was no other to go by.
  const keys = Array.from({ length: limits.high - limits.low + 1 }, (_, i) => limits.low + i)
    .filter((midi) => roomAt(now.notes, midi, t + SHORTEST) && (midi === last || !isBlack(midi)))
    .sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted));
  if (!keys.length) return;
  player.pause();
  const id = freeId();
  correct(add(now.doc, now.edits, noteFor(keys[0], t, { alt: false, by: MOUSE }), id)[0]);
  guide = null;
  pick(noteOf(id), { menu: false });
  sound(keys[0]);
}

roll.addTool({
  down(point, e) {
    const g = roll.geometry(), note = picked(), by = handOf(e);
    if (point.y >= g.laneH || !now.doc) return null;
    if (note && !note.removed) {
      const part = partAt(note, point, by);
      if (part) { player.pause(); return reshaping(note, part, point, e); }
    }
    if (!adding) return null;
    player.pause();
    if (menuOpen() && !asSheet.matches) return { up: letGo };           // that was meant for the menu: away with it
    const there = roll.noteAt(point.x, point.y, by === FINGER ? 5 : 1);
    if (!there) { closeMenu(); return writing(point, e); }
    if (there.removed) return { up() { correct(asRead(now.edits, there.id)); pick(noteOf(there.id), { menu: false }); sound(there.midi); } };
    pick(there, { menu: false });
    sound(there.midi);
    return reshaping(there, "body", point, e);
  },

  hover(point, e) {
    const g = roll.geometry(), note = picked(), by = handOf(e);
    ghost = guide = null;
    if (!dragged) light(null);
    if (point.y >= g.laneH) return "";
    const part = note && !note.removed && partAt(note, point, by);
    let cursor = part === "body" ? "move" : part ? "ns-resize" : "";
    if (!part && adding && now.doc) {
      const there = roll.noteAt(point.x, point.y, 1);
      cursor = there ? "pointer" : "crosshair";
      if (!there && !(menuOpen() && !asSheet.matches)) {
        ghost = noteFor(keyAt(point.x, g.timeAt(point.y), by), g.timeAt(point.y), { alt: e.altKey, by });
        light(ghost.midi, ghost.hand);
        label(ghost, point, by);
      }
    }
    state.dirty = true;
    return cursor;
  },
  leave() { if (!dragged) over(); },
});

// ============================================================
// What the roll shows of it
// ============================================================
const touch = window.matchMedia("(pointer: coarse)");

roll.addLayer({
  draw(ctx, g) {
    if (grid && (adding || dragged)) lines(ctx, g);
    if (guide) {
      const y = Math.round(g.yOf(guide.time));
      ctx.fillStyle = "rgba(255,255,255,0.65)";
      ctx.fillRect(0, y, g.w, 1);
    }
    if (ghost) {
      const [left, width] = g.blockX(ghost.midi), top = g.yOf(ghost.end), height = g.yOf(ghost.start) - top - 1;
      ctx.beginPath();
      ctx.roundRect(left, top, width, Math.max(height, 2), Math.min(4, width / 3));
      if (ghost.seen) {                                    // it fits a block of the video: that has to stay in sight
        ctx.lineWidth = 2;
        ctx.strokeStyle = HAND_COLOR[ghost.hand];
        ctx.stroke();
      } else {
        ctx.globalAlpha = 0.5;
        ctx.fillStyle = HAND_COLOR[ghost.hand];
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    }
    const note = roll.selectedNote();
    if (note && !note.removed && !player.playing) knobs(ctx, note);
  },
});

/** The beats, and the sixteenths where there is room for them. */
function lines(ctx, g) {
  const first = Math.ceil(grid.at(g.time)), last = grid.at(g.time + roll.window);
  const fine = g.laneH / Math.max(last - first, 1) > 9;
  for (let k = first; k <= last; k++) {
    const beat = k % grid.parts === 0;
    if (!beat && !fine) continue;
    ctx.fillStyle = beat ? "rgba(255,255,255,0.13)" : "rgba(255,255,255,0.05)";
    ctx.fillRect(0, Math.round(g.yOf(grid.time(k))), g.w, 1);
  }
}

/** Something to take the ends of the picked note by. */
function knobs(ctx, note) {
  const by = touch.matches ? FINGER : MOUSE, f = frameOf(note, by), w = Math.max(f.width, by === FINGER ? 22 : 16), h = by === FINGER ? 6 : 4;
  for (const part of ["end", "start"]) {
    ctx.beginPath();
    ctx.roundRect(f.x - w / 2, f.knobs[part] - h / 2, w, h, h / 2);
    ctx.fillStyle = "#fff";
    ctx.shadowColor = "rgba(0,0,0,0.8)";
    ctx.shadowBlur = 4;
    ctx.fill();
  }
  ctx.shadowBlur = 0;
}

// ============================================================
// Turning it on and off
// ============================================================
let putBack = null;

export function setAdding(on) {
  if (on === adding || (on && !currentDoc())) return;
  adding = on;
  $("add-notes").setAttribute("aria-pressed", String(on));
  over();
  if (on) {
    if (currentView() === "sheet") showView($("tab-both").hidden ? "roll" : "both");
    letGo();
    player.pause();
    // The video shows where a note is missing, also before the first one and after the last.
    putBack = underneath();
    const how = `${touch.matches ? "Tap" : "Click"} where a note is missing. Drag up for a longer one.`;
    const told = recall("adding.told", 0);
    if (!hint(how) && told < 3) {                        // no room in the bar: said over the roll, until it is known
      say(how, 5000);
      remember("adding.told", told + 1);
    }
    roll.canvas.focus({ preventScroll: true });          // for the keys: the button would take Enter for itself
  } else {
    if (putBack) putBack();
    putBack = null;
    hint(null);
  }
  state.dirty = true;
}
export const isAdding = () => adding;

$("add-notes").addEventListener("click", () => setAdding(!adding));
shortcut("n", "Add notes that were missed", () => setAdding(!adding));
shortcut("Enter", "Put one at the playhead, while adding", addHere, { when: () => adding && roll.selected == null });
shortcut("Escape", null, () => setAdding(false), { when: () => adding && roll.selected == null, anywhere: true });
on("open", () => setAdding(false));
on("leave", () => setAdding(false));

// ============================================================
// Without any of this: a click picks a note, its name shows under the pointer
// ============================================================
roll.onKey = (midi) => player.strike(midi);
roll.onPick = (note) => {
  if (!note || note.id == null) { letGo(); return; }
  pick(note);
  if (!note.removed) sound(note.midi);
};
roll.onHover = (note, event) => {
  if (note && !dragged) showTip(note, event.clientX, event.clientY); else hideTip();
};
