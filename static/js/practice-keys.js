// The keys somebody practises on: those of digital pianos, which may come and
// go, and the ones drawn under the piano roll, for a mouse or for fingers. What
// goes down sounds and lights up, and stops when it is let go.

import { canListen, listen } from "./midi.js";
import { keyColor } from "./practice-view.js";
import { player, roll, state } from "./studio.js";

const touch = window.matchMedia("(pointer: coarse)");
const TRIES = 8;                       // so many keys on the screen are more than a try

export class Keys {
  /**
   * @param on  press(midi) says whose note that is: { hand, note }, both missing
   *            if it wasn't asked for; changed() is called when there is something
   *            new about the digital pianos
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
      hover: (point) => (point.y < roll.geometry().laneH ? "" : "pointer"),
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

  // ---- the drawn ones; in the lanes above them the roll does what it always does ----
  _touch(point, e) {
    const { laneH, keysH, midiAt } = roll.geometry();
    if (point.y < laneH || e.button) return null;
    const who = `pointer ${e.pointerId}`, midi = midiAt(point.x, point.y);
    // As on a real key: the closer to its edge, the less force it takes.
    if (midi !== null) this._press(who, midi, 0.7 + 0.45 * (point.y - laneH) / keysH);
    return { up: () => this.letGo(who), cancel: () => this.letGo(who) };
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
