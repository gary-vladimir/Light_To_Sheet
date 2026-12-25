// The keys somebody practises on: those of MIDI keyboards, which may come and
// go, and the ones drawn under the piano roll, for a mouse or for fingers. What
// goes down sounds and lights up, and stops when it is let go.

import { canListen, listen } from "./midi.js";
import { keyColor } from "./practice-view.js";
import { player, roll, state } from "./studio.js";

const touch = window.matchMedia("(pointer: coarse)");

export class Keys {
  /**
   * @param on  press(midi) says whose note that is: { hand, note }, both missing
   *            if it wasn't asked for; changed() is called when there is something
   *            new about the MIDI keyboards
   */
  constructor(on) {
    this.on = on;
    this.names = [];                   // of the MIDI keyboards that are connected
    this.news = "";                    // what there is to say about them
    this.offered = false;              // whether it is left to the person to ask for them
    this.silent = false;               // whether they make their own sound: a second one a moment later would only blur it
    this._held = new Map();            // who holds it (a pointer, a key of a keyboard) -> { midi, hand, release }
    this._ringing = [];                // let go while the pedal is down
    this._pedal = false;
    this._asked = 0;                   // counts, so that late answers of the browser are recognised
    this._end = null;                  // stops listening
    this._tool = {
      severalFingers: true,
      down: (point, e) => this._touch(point, e),
      hover: (point) => (point.y < roll.geometry().laneH ? "" : "pointer"),
    };
  }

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
    this.offered = false;
  }

  // ---- pressing and letting go ------------------------------------------
  /** aloud: whether it is up to this page to make it sound. */
  _press(who, midi, strength, aloud = true) {
    this.letGo(who);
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

  // ---- MIDI keyboards -----------------------------------------------------
  async _meet(asked) {
    this.news = "Play the marked keys to begin.";
    if (!canListen()) {
      this.news = "This browser can't hear a MIDI keyboard. Play the marked keys on the screen to begin.";
      return;
    }
    // The browser asks first. On a phone, where the keys on the screen are what
    // most will play, only when somebody wants it.
    const allowed = await navigator.permissions.query({ name: "midi" }).then((p) => p.state === "granted", () => false);
    if (asked !== this._asked) return;
    this.offered = touch.matches && !allowed;
    if (this.offered) this.on.changed(); else this.connect(allowed);
  }

  /** Listen to them, which the browser may have to ask about first. */
  async connect(allowed = false) {
    const asked = ++this._asked;
    this.offered = false;
    if (!allowed) this.news = "If the browser asks, let this page hear your MIDI keyboard. Then play the marked keys to begin.";
    this.on.changed();
    try {
      const end = await listen((message, from) => this._hear(message, from), (names) => { if (asked === this._asked) this._setNames(names); });
      if (asked === this._asked) this._end = end; else end();
    } catch {
      if (asked !== this._asked) return;
      this.news = "The browser won't let this page hear a MIDI keyboard; its settings for this page can change that. "
        + "Play the marked keys on the screen to begin.";
      this.on.changed();
    }
  }

  _setNames(names) {
    this.names = names;
    this.news = names.length ? `Listening to ${names.join(" and ")}. Play the marked keys to begin.`
      : "Connect a MIDI keyboard, or play the marked keys on the screen to begin.";
    this.on.changed();
  }

  _hear(message, from) {
    if (message.quiet) this.letGo();
    else if ("pedal" in message) this._setPedal(message.pedal);
    else if ("up" in message) this.letGo(`${from} ${message.up}`);
    else this._press(`${from} ${message.down}`, message.down, message.strength, !this.silent);
  }
}
