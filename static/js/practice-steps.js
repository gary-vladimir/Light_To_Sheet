// What there is to play, and how it goes: the musical half of practising. No
// page and no sound in here; practice.js connects it to the keys, the player
// and the screen.
//
// A moment is whatever is struck together: a single note or a chord, also one
// that is rolled. momentsOf() makes the moments of the chosen part, Steps
// follows somebody through them, summaryOf() says in a sentence how it went.

import { barAt, barStarts } from "./bars.js";
import { clamp } from "./util.js";

const TOGETHER = 0.07;       // seconds: what begins this close is struck together, however it is written
const EARLY = [0.3, 1];      // a key may come this much ahead of the song: at least, at most …
const EARLY_SHARE = 0.6;     // … and in between this share of the time since the last moment
const FOLLOW = 0.12;         // further ahead than this, the song comes along
const ON_TIME = 0.25;        // when the song runs on, a key this much early or late is still a hit
const UNNOTICED = 0.2;       // no hand is exactly on the beat: a shorter wait is no hesitation
const AWAY = 10;             // a longer one means that somebody was at the door
const ENOUGH = 4;            // so many notes have to be played before there is something to say about it

// ---- what there is to play ------------------------------------------------
/**
 * The moments of a part ("R", "L" or "LR"), in order. A moment is
 *   t      where the song has to wait for it: where the whole chord begins,
 *          including what the other hand strikes with it
 *   ms     the same as a whole number of milliseconds, to know it again by
 *   bar    the bar it is written in, counted from 0
 *   notes  the notes of the part
 *   keys   which keys they need: midi -> hand
 */
export function momentsOf(doc, part) {
  // What is printed as one chord is one chord to a reader, however slowly it
  // was rolled in the video.
  const written = new Map(), starts = barStarts(doc);
  for (const [id, bar, , tick, , tied] of doc.music.noteheads || []) {
    if (!tied && !written.has(id)) written.set(id, { bar, name: `${bar}|${tick}` });
  }
  const chords = new Map();
  for (const note of doc.notes) {
    const { bar, name } = written.get(note.id) || { bar: barAt(starts, note.start), name: `at ${note.start}` };
    const chord = chords.get(name) || { t: note.start, bar, notes: [] };
    chord.t = Math.min(chord.t, note.start);
    chord.notes.push(note);
    chords.set(name, chord);
  }

  const moments = [];
  for (const chord of [...chords.values()].sort((a, b) => a.t - b.t)) {
    const last = moments[moments.length - 1];
    if (last && chord.t - last.t < TOGETHER) {
      last.bar = Math.max(last.bar, chord.bar);
      last.notes.push(...chord.notes);
    } else {
      moments.push(chord);
    }
  }
  return moments.map(({ t, bar, notes }) => {
    const own = notes.filter((n) => part.includes(n.hand)).sort((a, b) => a.midi - b.midi);
    return { t, ms: Math.round(t * 1000), bar, notes: own, keys: new Map(own.map((n) => [n.midi, n.hand])) };
  }).filter((moment) => moment.keys.size);
}

// ---- somebody plays ---------------------------------------------------------
/**
 * Follows somebody through the moments. The song's clock is not in here: every
 * call is told what time it is (now, in seconds of the song) and how fast the
 * song goes (rate).
 */
export class Steps {
  /**
   * @param moments          from momentsOf
   * @param options.wait     the song waits until every key has been found; otherwise
   *                         it runs on, and what was hit is noted
   * @param options.rest     the notes the app plays; to play them as well isn't wrong
   * @param options.results  how it went so far: ms of the moment -> { waited, wrong, missed }
   * @param options.noted    called with that ms whenever something is added to the results
   */
  constructor(moments, { wait = true, rest = [], results = new Map(), noted = () => {} } = {}) {
    this.moments = moments;
    this.wait = wait;
    this.rest = rest;
    this.results = results;
    this.noted = noted;
    this.loop = null;
    this.open = [];          // moments being played: the next one first, later ones once they matter
    this.last = null;        // the one before
    this.fresh = true;       // nothing has been played since the song was started
    this.gap = [];           // when it doesn't wait: what went by unplayed since the last key
    this.seek(-Infinity);
  }

  /** The song goes on from here: ask for what comes next. */
  seek(now) {
    const i = this.moments.findIndex((m) => m.t >= now - TOGETHER);
    const next = this._try(i < 0 ? this.moments.length : i, 0);
    this.open = next ? [next] : [];
    this.last = null;
    this.gap = [];
    this.fresh = true;
  }

  /** The song repeats what lies between two times ([start, end]), or (null) nothing any more. */
  setLoop(range, now) {
    this.loop = range;
    const [next] = this.open;
    if (next && !next.lap && this._isBeforeEnd(next.i)) this.open = [next]; else this.seek(now);
  }

  /** The song has reached the end of the loop and is back at its start. */
  goRound() {
    const length = this.loop[1] - this.loop[0];
    for (const one of [this.last, ...this.open]) if (one) setLap(one, one.lap - length);
  }

  /** How many notes there are to play, in the song or in the loop. */
  get size() {
    const from = this.loop ? this.loop[0] - TOGETHER : -Infinity;
    return this.moments.reduce((sum, m, i) => sum + (m.t >= from && this._isBeforeEnd(i) ? m.keys.size : 0), 0);
  }

  _isBeforeEnd(i) {
    return i < this.moments.length && (!this.loop || this.moments[i].t < this.loop[1] - TOGETHER);
  }

  // One go at moment i. After the last moment of a loop comes the first one, a
  // lap later: until the song has gone back, so much is added to its time.
  _try(i, lap) {
    if (!this._isBeforeEnd(i)) {
      if (!this.loop) return null;
      i = this.moments.findIndex((m) => m.t >= this.loop[0] - TOGETHER);
      if (i < 0 || !this._isBeforeEnd(i)) return null;               // the part rests in there
      lap += this.loop[1] - this.loop[0];
    }
    return setLap({ i, moment: this.moments[i], found: new Set(), wrong: 0, waited: 0, astray: 0 }, lap);
  }

  /** The j-th moment from here, or null. */
  _coming(j) {
    while (this.open.length && this.open.length <= j) {
      const last = this.open[this.open.length - 1], next = this._try(last.i + 1, last.lap);
      if (!next) break;
      this.open.push(next);
    }
    return this.open[j] || null;
  }

  _advance() {
    this._coming(1);
    this.last = this.open.shift();
  }

  /** What is to be played next: { moment, due, found }, or null. */
  get next() {
    for (let j = 0; ; j++) {
      const next = this._coming(j);
      if (!next || next.found.size < next.moment.keys.size) return next;
    }
  }

  /** The keys still to be pressed for the next moments (so many at most), one after the other: [[midi, …], …]. */
  ahead(count) {
    const chords = [];
    for (let j = 0, one; chords.length < count && (one = this._coming(j)); j++) {
      const keys = [...one.moment.keys.keys()].filter((midi) => !one.found.has(midi));
      if (keys.length) chords.push(keys);
    }
    return chords;
  }

  /** Where the song has to stand still until the next moment has been played: seconds, or null. */
  get hold() {
    const next = this.wait ? this._coming(0) : null;
    return next && !next.lap ? next.moment.t : null;
  }

  // How long before it is due a key counts for the next moment, in seconds on the clock.
  _early(next, rate) {
    return this.last ? clamp((next.due - this.last.due) / rate * EARLY_SHARE, ...EARLY) : EARLY[1];
  }

  /**
   * A key goes down. waited says for how long the song has been standing still,
   * running whether it has been started at all: when it hasn't, playing the
   * next notes starts it. Returns
   *   hand   whose note this is, or null when it wasn't asked for
   *   note   the note it was, if it is one of the part
   *   wrong  whether it counts as a wrong key
   *   done   the moment that is complete with it, or null
   *   leap   whether the song should go on from that moment at once, because it
   *          was played well ahead of time, or before the song was started
   */
  press(midi, now, { rate = 1, waited = 0, running = true } = {}) {
    const verdict = { hand: null, note: null, wrong: false, done: null, leap: false };
    if (!running) return { ...verdict, ...this._begin(midi) };
    this.pass(now, rate);                                       // while no picture is drawn, nobody else says so
    const hit = this.wait ? this._find(midi, now, rate, waited) : this._hit(midi, now, rate);
    const around = ON_TIME * rate;
    const other = hit ? null : this.rest.find((n) => n.midi === midi && n.start < now + around && n.end > now - around);
    if (other) return { ...verdict, hand: other.hand };
    if (!this.wait) this._closeGap();
    if (hit) return { ...verdict, ...hit };
    return { ...verdict, wrong: this._isWrong(midi, now, rate) };
  }

  // The song hasn't been started. Other keys are only a way of warming up.
  _begin(midi) {
    const { next } = this;
    if (!next || !next.moment.keys.has(midi)) return null;
    const { moment, found } = next;
    if (next.lap) this.goRound();
    found.add(midi);
    const note = noteOf(moment, midi), { hand } = note;
    if (found.size < moment.keys.size) return { hand, note };
    if (this.wait) {
      this._note(next, 0);
      this._advance();
    }
    this.fresh = false;
    return { hand, note, done: moment, leap: true };
  }

  // The song waits: only the next moment counts, its keys in any order.
  _find(midi, now, rate, waited) {
    const next = this._coming(0);
    if (!next || !next.moment.keys.has(midi)) return null;
    const { moment } = next, ahead = (next.due - now) / rate;
    if (ahead > this._early(next, rate)) return null;
    next.found.add(midi);
    const note = noteOf(moment, midi), { hand } = note;
    if (next.found.size < moment.keys.size) return { hand, note };
    // To get one's hands to the keys after starting the song is no hesitation.
    this._note(next, this.fresh ? 0 : waited);
    this._advance();
    this.fresh = false;
    const leap = ahead > FOLLOW;
    if (leap && next.lap) this.goRound();
    return { hand, note, done: moment, leap };
  }

  // The song runs on: the key belongs to the closest note it can be meant for.
  _hit(midi, now, rate) {
    let best = null, off = ON_TIME * rate;
    for (let j = 0, one; (one = this._coming(j)) && one.due <= now + ON_TIME * rate; j++) {
      if (one.found.has(midi)) continue;
      for (const note of one.moment.notes) {
        // The notes of a rolled chord may also come all at once.
        const distance = Math.max(one.due - now, now - note.start - one.lap, 0);
        if (note.midi === midi && distance <= off) { best = one; off = distance; }
      }
    }
    if (!best) return null;
    best.found.add(midi);
    const note = noteOf(best.moment, midi);
    return { hand: note.hand, note, done: best.found.size === best.moment.keys.size ? best.moment : null };
  }

  // Some other key. It doesn't count when there is nothing to play right now,
  // nor when what has just been played is struck once more.
  _isWrong(midi, now, rate) {
    const next = this._coming(0);
    if (!next || (next.due - now) / rate > (this.wait ? this._early(next, rate) : EARLY[1])) return false;
    if ([this.last, ...this.open].some((one) => one && one.found.has(midi))) return false;
    // Who has missed a key plays on before noticing: that is one slip, not ten.
    const isIn = (j) => { const one = this._coming(j); return Boolean(one) && one.moment.keys.has(midi); };
    if (next.astray && isIn(next.astray)) return false;
    if (isIn(next.astray + 1) && ++next.astray > 1) return false;
    next.wrong++;
    return true;
  }

  /** Time goes by. When the song doesn't wait, what wasn't hit in time has been missed. */
  pass(now, rate = 1) {
    if (this.wait) return;
    for (let next; (next = this._coming(0)); this._advance()) {
      const until = Math.max(...next.moment.notes.map((n) => n.start)) + next.lap + ON_TIME * rate;
      if (until >= now) return;
      if (next.found.size || next.wrong) this._note(next, 0); else this.gap.push(next);
    }
  }

  // Before the first key nobody has begun yet, and after the last one somebody
  // is about to stop. What goes by in between has been missed.
  _closeGap() {
    if (!this.fresh) for (const missed of this.gap) this._note(missed, 0);
    this.gap = [];
    this.fresh = false;
  }

  /** The song is stopped, after standing still for so long. */
  stop(waited = 0) {
    if (!this.wait) for (const one of this.open) if (one.found.size === one.moment.keys.size) this._note(one, 0);
    const next = this.wait ? this._coming(0) : null;
    if (this.fresh) waited = 0;
    this.fresh = true;
    this.gap = [];
    if (!next) return;
    // To give up on a moment is to be held up by it.
    if (next.wrong || next.waited + waited > 1) this._note(next, waited);
    next.waited += waited;
  }

  _note({ moment, found, wrong, waited }, more) {
    const all = Math.min(waited + more, AWAY);
    this.results.set(moment.ms, {
      waited: all > UNNOTICED ? all : 0, wrong, missed: this.wait ? 0 : moment.keys.size - found.size,
    });
    this.noted(moment.ms);
  }
}

const noteOf = (moment, midi) => moment.notes.find((note) => note.midi === midi);

function setLap(one, lap) {
  one.lap = Math.abs(lap) < 1e-6 ? 0 : lap;
  one.due = one.moment.t + one.lap;
  return one;
}

// ---- how it went --------------------------------------------------------------
const trouble = (r) => r.waited + (r.wrong + r.missed) / 2;       // in seconds, so to speak

/**
 * Bar by bar, what is known of its moments: null for a bar not played yet, or
 * { waited, wrong, missed, notes, trouble, gain }. gain is by how much it went
 * better than the time before, where that is known.
 */
export function barsOf(moments, results, before = new Map()) {
  const bars = [];
  for (const { ms, bar, keys } of moments) {
    while (bars.length <= bar) bars.push(null);
    const now = results.get(ms), then = before.get(ms);
    if (!now) continue;
    const sum = bars[bar] ||= { waited: 0, wrong: 0, missed: 0, notes: 0, trouble: 0, gain: 0 };
    for (const what of ["waited", "wrong", "missed"]) sum[what] += now[what];
    sum.notes += keys.size;
    sum.trouble += trouble(now);
    if (then) sum.gain += trouble(then) - trouble(now);
  }
  return bars;
}

/** What happened in a bar of barsOf, in a few words: "2 seconds of waiting, 1 wrong key". */
export function describeBar({ waited, wrong, missed }) {
  const count = (n, one, many = `${one}s`) => (n ? `${n} ${n === 1 ? one : many}` : "");
  const seconds = Math.round(waited * 2) / 2;
  return [seconds ? `${count(seconds, "second")} of waiting` : "", count(wrong, "wrong key"), count(missed, "note missed", "notes missed")]
    .filter(Boolean).join(", ") || "no trouble";
}

/** The passage of up to four bars that stands out by a measure: [from, to], counted from 0, or null. */
function passage(bars, what) {
  const values = bars.map((bar) => (bar ? bar[what] : 0)), cut = Math.max(0, ...values) / 2;
  let best = null, most = 0;
  for (let from = 0; from < values.length; from++) {
    let sum = 0;
    for (let to = from; to < Math.min(from + 4, values.length); to++) {
      sum += values[to] - cut;
      if (sum > most + 1e-9) { best = [from, to]; most = sum; }
    }
  }
  return best;
}

/** "bar 12", "bars 12 and 13" or "bars 12 to 15", from bars counted from 0. */
export function nameBars(from, to) {
  if (from === to) return `bar ${from + 1}`;
  return `bars ${from + 1} ${to === from + 1 ? "and" : "to"} ${to + 1}`;
}

/**
 * How it went, in a sentence or two: { text, from, to }. from and to are the
 * bars (counted from 0) worth another go, or null when nothing stood out.
 * Null altogether when less than `least` notes have been played, which is too
 * little to go by.
 */
export function summaryOf(bars, { wait = true, least = ENOUGH } = {}) {
  const played = bars.flatMap((bar, i) => (bar ? [i] : []));
  const total = (what, from, to) => sumOf(bars, what, from, to);
  if (total("notes") < Math.min(least, ENOUGH)) return null;
  const [first, last] = [played[0], played[played.length - 1]];
  const where = last - first + 1 === played.length ? nameBars(first, last) : "what you played";
  const say = (...sentences) => sentences.filter(Boolean).map((s) => `${s[0].toUpperCase()}${s.slice(1)}.`).join(" ");

  const hits = wait ? "" : `you hit ${total("missed") ? `${total("notes") - total("missed")} of ${total("notes")}` : "all"} notes`;
  const better = passage(bars, "gain");
  const praise = better && total("gain", ...better) >= 1 ? `${nameBars(...better)} went better than last time` : "";
  const hard = hardest(bars);
  if (!hard) {
    const fine = wait ? `${where} went without a stop` : hits;
    const all = better && nameBars(...better) === where;
    return { text: praise && all ? say(`${fine}, better than last time`) : say(fine, praise), from: null, to: null };
  }
  const seconds = Math.round(total("waited", ...hard));
  const verdict = !wait ? `${nameBars(...hard)} gave you the most trouble`
    : played.length === 1 && seconds ? `${nameBars(...hard)} held you up for ${seconds === 1 ? "a second" : `${seconds} seconds`}`
    : `${nameBars(...hard)} held you up the longest`;
  const eased = total("gain", ...hard) >= 1;
  return { text: say(hits, verdict + (eased ? ", but less than last time" : ""), eased ? "" : praise), from: hard[0], to: hard[1] };
}

/** What to say before a go, from what is remembered of earlier ones: the same as summaryOf, or null when nothing was hard. */
export function recapOf(bars, { wait = true } = {}) {
  const hard = hardest(bars);
  if (!hard) return null;
  return { text: `Last time ${nameBars(...hard)} ${wait ? "held you up the longest" : "gave you the most trouble"}.`, from: hard[0], to: hard[1] };
}

/** The passage that is worth another go, or null: [first bar, last bar]. */
function hardest(bars) {
  const hard = passage(bars, "trouble");
  return hard && sumOf(bars, "trouble", ...hard) >= 1 ? hard : null;
}

const sumOf = (bars, what, from = 0, to = bars.length - 1) =>
  bars.slice(from, to + 1).reduce((sum, bar) => sum + (bar ? bar[what] : 0), 0);

// ---- keeping it -----------------------------------------------------------------
/** Results as they are stored: [ms, tenths of a second waited, wrong keys, missed notes] for every moment. */
export function pack(results) {
  return [...results].sort((a, b) => a[0] - b[0]).map(([ms, r]) => [ms, Math.round(r.waited * 10), r.wrong, r.missed]);
}

export function unpack(rows) {
  return new Map((rows || []).map(([ms, waited, wrong, missed]) => [ms, { waited: waited / 10, wrong, missed }]));
}
