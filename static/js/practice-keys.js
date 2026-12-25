// The keys somebody practises on: those of digital pianos, which may come and
// go, and the ones drawn under the piano roll, for a mouse or for fingers. What
// goes down sounds and lights up, and stops when it is let go.

import { canListen, listen } from "./midi.js";
import { small } from "./layout.js";
import { keyColor } from "./practice-view.js";
import { player, roll, state } from "./studio.js";
import { clamp } from "./util.js";

const touch = window.matchMedia("(pointer: coarse)");
const TRIES = 8;                       // so many keys on the screen are more than a try
const ABOVE = 40, BESIDE = 14;         // how far off, in pixels, a finger may land: above the keys, and beside a note
const ROLLED = 0.15;                   // seconds: a chord may be spread as much, and all of it seems to be at the keys

export class Keys {
  /**
   * @param on  press(midi) says whose note that is: { hand, note }, both missing
   *            if it wasn't asked for; next() which notes are to be played next;
   *            changed() is called when there is something new about the digital pianos
   */
  constructor(on) {
    this.on = on;
    this.piano = canListen() ? "" : "impossible";      // what there is to play on: see practice-words.js
    this.names = [];
    this.lost = [];
    this.silent = false;               // whether they make their own sound: a second one a moment later would only blur it
    this._came = 0;                    // how many keys have come since what there is to play on has changed
    this._held = new Map();            // who holds it (a pointer, a key of a keyboard) -> { midi, hand, release }
    this._ringing = [];                // let go while the pedal is down
    this._pedal = false;
    this._asked = 0;                   // counts, so that late answers of the browser are recognised
    this._met = false;                 // whether it is known if the browser has to be asked at all
    this._end = null;                  // stops listening
    this._tool = {
      severalFingers: true,
      down: (point, e) => this._touch(point, e),
      hover: (point) => (this._keyAt(point, false) === null ? "" : "pointer"),
    };
  }

  get touch() { return touch.matches; }

  /** Whether somebody could ask for a digital piano. */
  get askable() { return this._met && (this.piano === "" || this.piano === "refused"); }

  /** Whether it hasn't shown yet that somebody plays on something the page can hear. */
  get untried() { return this._came < (this.names.length ? 1 : TRIES); }

  open() {
    this._undo = roll.addTool(this._tool);
    this._meet(++this._asked);
  }

  close() {
    this._asked++;
    this._undo();
    this.letGo();
    if (this._end) this._end();
    this._end = null;
    this.names = [];
    this.lost = [];
    if (this.piano !== "impossible") this.piano = "";
    this._met = false;
  }

  // ---- pressing and letting go ------------------------------------------
  /** aloud: whether it is up to this page to make it sound. */
  _press(who, midi, strength, aloud = true) {
    this.letGo(who);
    this._came++;
    this.lost = [];
    const { hand, note } = this.on.press(midi);
    const stop = aloud ? player.strike(midi, strength) : () => {};
    // A finger on a screen has no pedal and rarely stays: its notes sound for as long as they are written.
    const until = who.startsWith("pointer") && note ? performance.now() + 1000 * (note.end - note.start + (note.ring || 0)) / player.rate : 0;
    this._held.set(who, { midi, hand, release: until ? () => setTimeout(stop, until - performance.now()) : stop });
    this._light();
  }

  /** Let go of one key, or of all. */
  letGo(who) {
    const all = who === undefined;
    for (const name of all ? [...this._held.keys()] : [who]) {
      const key = this._held.get(name);
      if (!key) continue;
      this._held.delete(name);
      if (this._pedal && !all) this._ringing.push(key.release); else key.release();
    }
    if (all) this._setPedal(false);
    this._light();
  }

  _setPedal(down) {
    this._pedal = down;
    if (!down) for (const release of this._ringing.splice(0)) release();
  }

  _light() {
    roll.keyColors.clear();
    for (const { midi, hand } of this._held.values()) roll.keyColors.set(midi, keyColor(midi, hand));
    state.dirty = true;
  }

  // ---- the drawn ones ----
  _touch(point, e) {
    if (e.button) return null;
    const finger = e.pointerType !== "mouse", midi = this._keyAt(point, finger);
    // Everywhere else the roll does what it always does, but a note's menu must not cover the keys.
    if (midi === null) return finger || small.matches ? "scrub" : null;
    const { laneH, keysH } = roll.geometry(), who = `pointer ${e.pointerId}`;
    // As on a real key: the closer to its edge, the less force it takes.
    this._press(who, midi, 0.7 + 0.45 * clamp((point.y - laneH) / keysH, 0, 1));
    return { up: () => this.letGo(who), cancel: () => this.letGo(who) };
  }

  /**
   * Which key somebody means who presses here, or null. A falling note stands
   * for its key when it is to be played next or has already reached the keys.
   */
  _keyAt({ x, y }, finger) {
    const { laneH, midiAt, blockX, yOf, time } = roll.geometry();
    if (y >= laneH) return midiAt(x, y);
    const [above, beside] = finger ? [ABOVE, BESIDE] : [0, 2], close = y > laneH - above;
    const nearest = (notes) => {
      let midi = null, least = beside;
      for (const note of notes) {
        const [left, width] = blockX(note.midi), off = Math.max(left - x, x - left - width, 0);
        if (off > least || !(close || (y > yOf(note.end) - beside && y < yOf(note.start) + beside))) continue;
        midi = note.midi;
        least = off;
      }
      return midi;
    };
    return nearest(this.on.next()) ?? nearest(roll.notes.filter((n) => n.start <= time + ROLLED && n.end > time)) ?? (close ? midiAt(x, laneH) : null);
  }

  // ---- digital pianos -------------------------------------------------------
  // The browser asks first, and most people play on something else: so only
  // somebody who wants it is asked, or nobody any more once it is allowed.
  async _meet(asked) {
    if (this.piano === "impossible") return;
    const allowed = await navigator.permissions.query({ name: "midi" }).then((p) => p.state === "granted", () => false);
    if (asked !== this._asked) return;
    this._met = true;
    if (allowed) this._connect(); else this.on.changed();
  }

  /** Somebody wants to play on a digital piano. */
  connect() {
    this.piano = "asking";
    this.on.changed();
    this._connect();
  }

  async _connect() {
    const asked = ++this._asked;
    try {
      const end = await listen((message, from) => this._hear(message, from), (names) => { if (asked === this._asked) this._setNames(names); });
      if (asked === this._asked) this._end = end; else end();
    } catch {
      if (asked !== this._asked) return;
      this.piano = "refused";
      this.on.changed();
    }
  }

  _setNames(names) {
    this.piano = "open";
    this.lost = names.length ? [] : this.names;
    this.names = names;
    this._came = 0;
    this.on.changed();
  }

  _hear(message, from) {
    if (message.quiet) this.letGo();
    else if ("pedal" in message) this._setPedal(message.pedal);
    else if ("up" in message) this.letGo(`${from} ${message.up}`);
    else this._press(`${from} ${message.down}`, message.down, message.strength, !this.silent);
  }
}
