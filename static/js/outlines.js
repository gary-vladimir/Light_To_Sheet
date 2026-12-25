// The notes of the piano roll, outlined on the falling notes of the original
// video. A note without an outline was missed, an outline without a note was
// made up: nothing shows faster how good a transcription is.

import { blockOf } from "./picture.js";
import { HAND_COLOR } from "./roll.js";

export class Outlines {
  /** @param el  the <video> they are drawn over */
  constructor(el, roll) {
    this.el = el;
    this.roll = roll;
    this.canvas = document.createElement("canvas");
    this.canvas.className = "original-outlines";
    this.canvas.setAttribute("aria-hidden", "true");
    this.ctx = this.canvas.getContext("2d");
    this.on = true;
    this.doc = null;
    this.time = null;                                // of the picture that is showing
    this._watch();
  }

  setSong(doc) { this.doc = doc; this.draw(); }
  setOn(on) { this.on = on; this.draw(); }

  /** Cover a stage of this size, on which the picture is at { left, top, width }. */
  place(width, height, picture) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.dpr = dpr;
    this.picture = picture;
    this.draw();
  }

  /** Draw with every new picture. Its own time is what counts, not the clock's: the outlines sit still on the notes. */
  _watch() {
    const { el } = this;
    if (el.requestVideoFrameCallback) {
      el.requestVideoFrameCallback((_, { mediaTime }) => {
        if (!this.canvas.isConnected) return;
        this.time = mediaTime;
        this.draw();
        this._watch();
      });
    } else {
      requestAnimationFrame(() => {
        if (!this.canvas.isConnected) return;
        if (this.time !== el.currentTime) { this.time = el.currentTime; this.draw(); }
        this._watch();
      });
    }
  }

  draw() {
    const { ctx, canvas, doc, picture, roll, time } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const keyboard = doc && doc.keyboard, speed = doc && doc.engine && doc.engine.scroll_speed;
    if (!this.on || !picture || time === null || !keyboard || !speed) return;
    const scale = picture.width / keyboard.frame_width;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, picture.left * this.dpr, picture.top * this.dpr);
    // Behind the keys the notes are gone.
    ctx.beginPath();
    ctx.rect(-picture.left, 0, canvas.width, keyboard.y_top * scale);
    ctx.save();
    ctx.clip();
    for (const note of roll.notes) {
      const block = blockOf({ ...note, midi: note.midi - roll.transpose }, time, keyboard, speed);
      if (!block) continue;
      const chosen = note.id === roll.selected;
      const line = Math.min(2, Math.max(1, block.width * scale * 0.12)) + (chosen ? 1 : 0);
      const x = block.x * scale - line / 2, y = block.y * scale - line / 2, w = block.width * scale + line, h = block.height * scale + line;
      ctx.globalAlpha = roll.player.hands[note.hand] ? 1 : 0.3;
      ctx.setLineDash(note.unsure ? [5, 4] : []);
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, Math.min(w, h) * 0.25);
      ctx.lineWidth = line * 2;                      // dark below, so that it shows on every colour
      ctx.strokeStyle = "rgba(5, 5, 8, 0.75)";
      ctx.stroke();
      ctx.lineWidth = line;
      ctx.strokeStyle = chosen ? "#ffffff" : HAND_COLOR[note.hand];
      ctx.stroke();
    }
    ctx.restore();
  }
}
