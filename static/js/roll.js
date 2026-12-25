// The piano roll: notes falling onto a keyboard, drawn on a canvas.
// With "Video behind the notes" on, the strip stitched from the video is
// drawn behind the notes, so every detection can be checked against its source.
// Dragging and the wheel scrub, two fingers (or the wheel with Ctrl held) also
// look closer, a key that is touched sounds, and a note can be picked.
//
// Other features draw on the roll through layers and take over the pointer
// through tools (see addLayer and addTool), so they need not live in here.

import { clamp, isBlack, midiName, reducedMotion } from "./util.js";

export const HAND_COLOR = { L: "#3da7ff", R: "#ff8a3d" };
export const HAND_DARK = { L: "#2a78bd", R: "#c9682a" };       // on black keys
const STANDARD_OFFSET = { 1: -0.08, 3: 0.08, 6: -0.14, 8: 0, 10: 0.14 };
const USUAL_WINDOW = 3.4;              // seconds visible above the keys
const CLOSEST = 9;                     // white keys that are left when looking as close as it goes
const FINGER = 14;                     // pixels a finger may miss a note by

/** Number of white keys below this pitch. */
export function whiteIndex(midi) {
  const octave = Math.floor(midi / 12), pc = ((midi % 12) + 12) % 12;
  return octave * 7 + [0, 1, 1, 2, 2, 3, 4, 4, 5, 5, 6, 6][pc];
}
/** The white key with this many white keys below it. */
export const whiteKey = (index) => Math.floor(index / 7) * 12 + [0, 2, 4, 5, 7, 9, 11][((index % 7) + 7) % 7];

export class RollView {
  constructor(canvas, player) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.player = player;
    this.onPick = () => {};            // (note | null, {x, y}): a note, or nothing, was clicked
    this.onHover = () => {};           // (note | null, event): the mouse moves over the notes
    this.onKey = () => () => {};       // (midi): a key was touched; returns what to do when it is let go
    this.notes = [];
    this.removed = [];                 // notes taken out by hand; drawn only over the video
    this.selected = null;              // id of the note being corrected
    this.covered = 0;                  // pixels at the lower end of the lanes that something lies over
    this.bars = [];
    this.window = USUAL_WINDOW;
    this.xray = false;
    this.image = null;
    this.imageMeta = null;
    this.transpose = 0;
    this.whole = [21, 108];            // first and last key of the keyboard
    this.shown = null;                 // the part of it that is shown (see showKeys)
    this.view = null;                  // looking closer: { from, span } in white keys
    this.low = 21;                     // first and last key that are drawn
    this.high = 108;
    this.whites = 52;                  // width of the picture in white keys
    this.keysHeight = 0;               // height of the keys in CSS pixels; 0 leaves it to the roll
    this.measured = new Map();         // black key midi -> position in white units (as in the video)
    this.videoLow = 21;
    this.videoHigh = 108;
    this.blackWidth = 0.58;
    this.layers = [];
    this.tools = [];
    this.keyColors = new Map();        // midi -> colour: keys to light up besides the sounding ones
    this.touched = new Map();          // the same, for keys that are being touched or written to
    this.held = false;                 // a finger or the mouse button is down on the roll
    this.goal = null;                  // the moment it is gliding to just now (see glide)
    this.busyAt = -Infinity;           // when it was last touched or moved over (performance.now)
    this._bind();
    new ResizeObserver(() => this.resize()).observe(canvas);
  }

  setSong(doc) {
    const kb = doc.keyboard || {};
    this.transpose = (doc.settings && doc.settings.transpose) || 0;
    this.bars = (doc.music && doc.music.measure_times) || [];
    this.imageMeta = doc.roll || null;
    this.videoLow = kb.midi_low ?? 21;
    this.videoHigh = kb.midi_high ?? 108;

    // Where the video drew each black key, in white-key units.
    this.measured.clear();
    const edges = kb.white_edges || [];
    for (const key of kb.black_keys || []) {
      let i = 0;
      while (i < edges.length - 2 && edges[i + 1] <= key.x) i++;
      const span = edges[i + 1] - edges[i];
      if (span > 0) this.measured.set(key.midi, i + (key.x - edges[i]) / span);
    }
    const drawn = doc.engine && doc.engine.black_block_width;
    this.blackWidth = clamp(drawn || 0.58, 0.5, 1.0);
    this.setNotes(doc.notes || []);
  }

  /** Other notes for the same song: corrected ones. removed are those taken out, to be found again over the video. */
  setNotes(notes, removed = []) {
    this.notes = notes;
    this.removed = removed;
    // The video's keyboard, widened if transposing (or a hand) put notes past it.
    let low = this.videoLow + this.transpose, high = this.videoHigh + this.transpose;
    for (const n of notes) { low = Math.min(low, n.midi); high = Math.max(high, n.midi); }
    this.whole = [isBlack(low) ? low - 1 : low, isBlack(high) ? high + 1 : high];
    this._lay();
  }

  /** The note that is selected, be it one that was taken out; null without one. */
  selectedNote() {
    return this.notes.find((n) => n.id === this.selected) || this.removed.find((n) => n.id === this.selected) || null;
  }

  // ---- for other features ---------------------------------------------
  /**
   * Where things are on the canvas at this moment, in CSS pixels: the size
   * (w, h), the height of the lanes and of the keys (laneH, keysH), the time at
   * the landing line, pixels per second (pps), and ways to convert.
   */
  geometry() {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    const keysH = this._keysH(h), laneH = h - keysH;
    const time = this.player.time, pps = laneH / this.window;
    return {
      w, h, laneH, keysH, time, pps,
      yOf: (t) => laneH - (t - time) * pps,
      timeAt: (y) => time + (laneH - y) / pps,
      blockX: (midi) => this._blockX(midi, w),            // [left, width] of a note's block
      keyX: (midi) => this._keyX(midi, w),                // [left, width] of the key itself
      midiAt: (x, y = 0) => this._midiAt(x, y, w, laneH, keysH),
    };
  }

  /** Show only the keys from low to high (two white keys, as MIDI numbers), which makes them larger; null shows them all. */
  showKeys(range) {
    this.shown = range;
    this.zoomOut();
  }

  /**
   * Look closer (a factor above 1) or from further away. What is under the
   * point stays there; then it is moved by { dx, dy } pixels, if at all.
   */
  zoom(factor, point, { dx = 0, dy = 0 } = {}) {
    const g = this.geometry(), all = whiteIndex(this.whole[1]) - whiteIndex(this.whole[0]) + 1;
    const key = this._from + (point.x / g.w) * this.whites, time = g.timeAt(Math.min(point.y, g.laneH));
    const span = clamp(this.whites / factor, Math.min(CLOSEST, all), all);
    // Time is stretched as well, but less: the music around a note is worth seeing.
    this.window = clamp(this.window * (span / this.whites) ** 0.6, 0.8, USUAL_WINDOW);
    this.view = { from: key - ((point.x + dx) / g.w) * span, span };
    if (span >= all) this.zoomOut(); else this._lay();
    this.player.seek(time - (g.laneH - Math.min(point.y, g.laneH) - dy) / (g.laneH / this.window));
  }

  /** Look at all of it again. */
  zoomOut() {
    this.view = null;
    this.window = USUAL_WINDOW;
    this._lay();
  }

  /** Move the picture sideways, when not all of the keyboard is in it. */
  pan(dx) {
    if (!this.view) return;
    this.view.from -= (dx / this.canvas.clientWidth) * this.whites;
    this._lay();
  }

  /**
   * Bring a note into the picture, if it is out of sight (or in any case: centre).
   * Says whether anything had to move.
   */
  reveal(note, centre = false) {
    const g = this.geometry(), [left, width] = g.blockX(note.midi), floor = g.laneH - this.covered;
    // Above what lies over the lanes there has to be room to take the note by its lower end.
    const away = centre || g.yOf(note.start) < 12 || g.yOf(note.end) > floor - 6 || (this.covered > 0 && g.yOf(note.start) > floor - 30);
    const aside = (centre && Boolean(this.view)) || left < 0 || left + width > g.w;
    if (aside) {
      this.view = { from: whiteIndex(note.midi) + 0.5 - this.whites / 2, span: this.whites };
      this._lay();
    }
    if (away) this.glide(note.start - this.window * (1 - 0.65 * floor / g.laneH));
    return away || aside;
  }

  /** Go to a moment in one quick movement, so that one sees which way it went. */
  glide(time) {
    cancelAnimationFrame(this._gliding);
    this.goal = null;
    const { player } = this, far = this.window * 2;
    if (reducedMotion()) { player.seek(time); return; }
    this.goal = player.within(time);
    player.seek(clamp(player.time, time - far, time + far));
    const from = player.time, began = performance.now();
    let last = from;
    const step = (now) => {
      const part = clamp((now - began) / 260, 0, 1), elsewhere = player.playing || player.time !== last;
      if (elsewhere || part === 1) this.goal = null;
      if (elsewhere) return;                                            // somebody went there meanwhile
      player.seek(from + (time - from) * (1 - (1 - part) ** 3));
      last = player.time;
      if (part < 1) this._gliding = requestAnimationFrame(step);
    };
    this._gliding = requestAnimationFrame(step);
  }

  // Work out which keys are in the picture: the part that was asked for, or all.
  _lay() {
    if (this.view) {
      const first = whiteIndex(this.whole[0]), all = whiteIndex(this.whole[1]) - first + 1;
      this.view.span = Math.min(this.view.span, all);
      this.view.from = clamp(this.view.from, first, first + all - this.view.span);
      this._from = this.view.from;
      this.whites = this.view.span;
      this.low = Math.max(whiteKey(Math.floor(this._from)) - 1, this.whole[0]);       // a black key may reach in
      this.high = Math.min(whiteKey(Math.ceil(this._from + this.whites) - 1) + 1, this.whole[1]);
    } else {
      [this.low, this.high] = this.shown || this.whole;
      this._from = whiteIndex(this.low);
      this.whites = whiteIndex(this.high) - this._from + 1;
    }
    this.draw();
  }

  /** The key a point belongs to. In the lanes black keys are as wide as their blocks. */
  _midiAt(x, y, w, laneH, keysH) {
    const blackReach = y < laneH || y < laneH + keysH * 0.62;
    let best = null;
    for (let m = this.low; m <= this.high; m++) {
      if (isBlack(m) && !blackReach) continue;
      const [left, width] = this._keyX(m, w);
      if (x >= left && x < left + width && (best === null || isBlack(m))) best = m;
    }
    return best;
  }

  /**
   * Draw something of your own with every frame: layer.draw(ctx, geometry, roll)
   * comes after the notes and before the keys, layer.drawKeys(…) on top of the
   * keys; each is optional. Returns a function that removes the layer.
   */
  addLayer(layer) {
    this.layers.push(layer);
    this.draw();
    return () => { this.layers.splice(this.layers.indexOf(layer), 1); this.draw(); };
  }

  /**
   * Handle the pointer before the roll does. tool.down(point, event) is asked
   * on every press (the tool added last first); to take the gesture it returns
   * { move(point, event), up(point, event), cancel() }, each optional, and the
   * roll neither scrubs nor picks; with "scrub" it does nothing but scrub, and
   * nobody else is asked. A second finger is only offered to a tool
   * with severalFingers: true, as a gesture of its own; from any other the roll
   * takes the gesture back (cancel) and lets the two fingers move the picture.
   * tool.hover(point, event) may return a CSS cursor, tool.leave() hears when the
   * mouse is gone. Points are { x, y } on the canvas. Returns a function that
   * removes it.
   */
  addTool(tool) {
    this.tools.unshift(tool);
    return () => { this.tools.splice(this.tools.indexOf(tool), 1); this.canvas.style.cursor = ""; };
  }

  // ---------------------------------------------------------------------
  setImage(image) { this.image = image; this.draw(); }

  /**
   * What the video shows in the lane of a key between two moments: { columns,
   * from, rate }. Each of the columns, side by side in the middle of the lane, is
   * a list of colours ([r, g, b]), row by row; from is when the first row is, and
   * rate how many there are to a second. Null where there is no video.
   */
  laneOf(midi, from, to) {
    const meta = this.imageMeta, source = midi - this.transpose;
    if (!this.image || !meta || source < this.videoLow || source > this.videoHigh) return null;
    const low = whiteIndex(this.videoLow + this.transpose) - this._from;
    const middle = ((isBlack(midi) ? this._blackCentre(midi) : whiteIndex(midi) - this._from + 0.5) - low) * meta.cols_per_white;
    const rowOf = (t) => (t - meta.time_origin) * meta.rows_per_second;
    const first = clamp(Math.floor(rowOf(from)), 0, meta.rows), count = clamp(Math.ceil(rowOf(to)), 0, meta.rows) - first;
    if (count < 1) return null;
    const pen = this._pen || (this._pen = document.createElement("canvas").getContext("2d", { willReadFrequently: true }));
    pen.canvas.width = 4;
    pen.canvas.height = count;
    pen.drawImage(this.image, Math.round(middle) - 2, first, 4, count, 0, 0, 4, count);
    const { data } = pen.getImageData(0, 0, 4, count), columns = [[], [], [], []];
    for (let i = 0; i < data.length; i += 4) columns[(i / 4) % 4].push([data[i], data[i + 1], data[i + 2]]);
    return { columns, from: meta.time_origin + first / meta.rows_per_second, rate: meta.rows_per_second };
  }
  setXray(on) { this.xray = on; this.draw(); }
  select(id) { this.selected = id; this.draw(); }

  /** The note drawn at a point of the canvas (CSS pixels), or the nearest within reach of it, or null. */
  noteAt(x, y, reach = 2) {
    const g = this.geometry();
    if (y > g.laneH) return null;
    let best = null, nearest = Infinity;
    for (const n of this.xray ? [...this.notes, ...this.removed] : this.notes) {
      if (n.end < g.time - 0.05 || n.start > g.time + this.window) continue;
      const [left, width] = g.blockX(n.midi), bottom = g.yOf(n.start);
      const top = Math.min(g.yOf(n.end), bottom - 6);                    // short notes stay hittable
      const dx = Math.max(left - x, x - left - width, 0), dy = Math.max(top - y, y - bottom, 0);
      if (dx > reach || dy > reach + 1) continue;
      // Black-key blocks sit on top of their neighbours, as they are drawn narrower.
      const distance = Math.hypot(dx, dy) + width / 1000;
      if (distance < nearest) { best = n; nearest = distance; }
    }
    return best;
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const { clientWidth: w, clientHeight: h } = this.canvas;
    if (!w || !h) return;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }

  // ---- geometry -------------------------------------------------------
  /** The height of the keys on a canvas this high. */
  _keysH(h) { return this.keysHeight || clamp(h * 0.17, 54, 128); }

  _keyX(midi, width) {
    // left edge and width (px) of the key itself
    const ww = width / this.whites;
    if (!isBlack(midi)) return [(whiteIndex(midi) - this._from) * ww, ww];
    const centre = this._blackCentre(midi) * ww;
    return [centre - 0.29 * ww, 0.58 * ww];
  }

  _blackCentre(midi) {
    // in white units from the left edge of the picture
    const source = midi - this.transpose;
    const shift = whiteIndex(this.videoLow + this.transpose) - this._from;
    if (this.measured.has(source) && this.transpose % 12 === 0) return this.measured.get(source) + shift;
    return whiteIndex(midi + 1) - this._from + STANDARD_OFFSET[((midi % 12) + 12) % 12];
  }

  _blockX(midi, width) {
    const ww = width / this.whites;
    if (!isBlack(midi)) {
      return [(whiteIndex(midi) - this._from + 0.07) * ww, 0.86 * ww];
    }
    const w = (this.xray ? this.blackWidth : 0.58) * ww;
    return [this._blackCentre(midi) * ww - w / 2, w];
  }

  // ---- drawing --------------------------------------------------------
  draw() {
    const ctx = this.ctx;
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (!w || !h) return;
    const keysH = this._keysH(h);
    const laneH = h - keysH;
    const t = this.player.time;
    const pps = laneH / this.window;
    const yOf = (time) => laneH - (time - t) * pps;

    ctx.fillStyle = "#050508";
    ctx.fillRect(0, 0, w, h);

    // The video strip, flipped so that later is higher, like the video itself.
    if (this.xray && this.image && this.imageMeta) {
      const meta = this.imageMeta;
      const r0 = (t - meta.time_origin) * meta.rows_per_second;
      const rows = this.window * meta.rows_per_second;
      const ww = w / this.whites;
      const x0 = (whiteIndex(this.videoLow + this.transpose) - this._from) * ww;
      const videoW = (meta.cols / meta.cols_per_white) * ww;
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      ctx.beginPath();
      ctx.rect(0, 0, w, laneH);
      ctx.clip();
      ctx.translate(0, laneH);
      ctx.scale(1, -1);
      ctx.drawImage(this.image, 0, r0, meta.cols, rows, x0, 0, videoW, laneH);
      ctx.restore();
    } else {
      // faint lane guides at every C
      ctx.fillStyle = "rgba(255,255,255,0.045)";
      for (let m = this.low; m <= this.high; m++) {
        if (m % 12 === 0) ctx.fillRect(Math.round(this._keyX(m, w)[0]), 0, 1, laneH);
      }
    }

    // Bar lines, numbered like the sheet.
    ctx.font = "11px 'Instrument Sans', system-ui, sans-serif";
    ctx.textBaseline = "bottom";
    for (let i = 0; i < this.bars.length; i++) {
      const y = yOf(this.bars[i]);
      if (y < -2 || y > laneH) continue;
      ctx.fillStyle = "rgba(255,255,255,0.13)";
      ctx.fillRect(0, Math.round(y), w, 1);
      ctx.fillStyle = "rgba(255,255,255,0.5)";
      ctx.fillText(String(i + 1), 6, y - 3);
    }

    // Notes.
    const sounding = new Map();
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, laneH);
    ctx.clip();
    for (const n of this.notes) {
      if (n.end < t - 0.05 || n.start > t + this.window) continue;
      const [x, bw] = this._blockX(n.midi, w);
      const yBottom = yOf(n.start), yTop = yOf(n.end);
      const height = Math.max(yBottom - yTop - 1, 2);
      const mine = this.player.mine[n.hand];           // played by the person: it sounds when its key goes down
      const on = this.player.hands[n.hand] || mine;
      const live = n.start <= t && n.end > t && (!mine || this.keyColors.has(n.midi));
      if (live && on && !mine) sounding.set(n.midi, n.hand);
      ctx.globalAlpha = on ? 1 : 0.22;
      const r = Math.min(4, bw / 3, height / 2);
      ctx.beginPath();
      ctx.roundRect(x, yTop, bw, height, r);
      if (this.xray) {
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = n.hand === "L" ? "#8fd0ff" : "#ffc79c";
        ctx.stroke();
      } else {
        ctx.fillStyle = isBlack(n.midi) ? HAND_DARK[n.hand] : HAND_COLOR[n.hand];
        if (live && on) { ctx.shadowColor = HAND_COLOR[n.hand]; ctx.shadowBlur = 14; }
        ctx.fill();
        ctx.shadowBlur = 0;
      }
    }
    ctx.globalAlpha = 1;
    if (this.xray) {
      // Notes taken out by hand, so they can be found and put back.
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "rgba(255,255,255,0.6)";
      for (const n of this.removed) {
        if (n.end < t - 0.05 || n.start > t + this.window) continue;
        const [x, bw] = this._blockX(n.midi, w);
        const yTop = yOf(n.end);
        ctx.beginPath();
        ctx.roundRect(x, yTop, bw, Math.max(yOf(n.start) - yTop - 1, 2), 3);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }
    const chosen = this.selected != null && this.selectedNote();
    if (chosen) {
      const [x, bw] = this._blockX(chosen.midi, w);
      const yTop = yOf(chosen.end);
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#ffffff";
      ctx.beginPath();
      ctx.roundRect(x - 2.5, yTop - 2.5, bw + 5, Math.max(yOf(chosen.start) - yTop - 1, 2) + 5, 5);
      ctx.stroke();
    }
    this._drawLayers("draw");
    ctx.restore();
    ctx.globalAlpha = 1;

    // Where the notes land.
    ctx.fillStyle = "rgba(255,255,255,0.5)";
    ctx.fillRect(0, laneH - 1, w, 1);

    // Keyboard.
    const ww = w / this.whites;
    ctx.fillStyle = "#000";
    ctx.fillRect(0, laneH, w, keysH);
    for (let m = this.low; m <= this.high; m++) {
      if (isBlack(m)) continue;
      const [x] = this._keyX(m, w);
      const hand = sounding.get(m);
      ctx.fillStyle = this.touched.get(m) || this.keyColors.get(m) || (hand ? HAND_COLOR[hand] : "#d9d7d2");
      ctx.fillRect(x + 0.5, laneH + 1, ww - 1, keysH - 2);
      if (m % 12 === 0 && ww >= 13) {
        ctx.fillStyle = "rgba(0,0,0,0.65)";
        ctx.textBaseline = "bottom";
        ctx.textAlign = "center";
        ctx.fillText(midiName(m), x + ww / 2, h - 4);
        ctx.textAlign = "left";
      }
    }
    for (let m = this.low; m <= this.high; m++) {
      if (!isBlack(m)) continue;
      const [x, kw] = this._keyX(m, w);
      const hand = sounding.get(m);
      ctx.fillStyle = this.touched.get(m) || this.keyColors.get(m) || (hand ? HAND_DARK[hand] : "#15151a");
      ctx.fillRect(x, laneH + 1, kw, keysH * 0.62);
    }
    this._drawLayers("drawKeys");
  }

  _drawLayers(step) {
    const layers = this.layers.filter((layer) => layer[step]);
    if (!layers.length) return;
    const geometry = this.geometry();
    for (const layer of layers) {
      this.ctx.save();
      layer[step](this.ctx, geometry, this);
      this.ctx.restore();
    }
  }

  // ---- the pointer: scrubbing, looking closer, picking ------------------
  _bind() {
    const c = this.canvas;
    const down = new Map();                      // finger (or mouse) -> where it is, while it is down
    const grips = new Map();                     // finger -> its gesture, when a tool has taken it
    let scrub = null;                            // one finger on the roll itself
    let pair = null;                             // two fingers that move and stretch the picture
    const pointOf = (e) => {
      const box = c.getBoundingClientRect();
      return { x: e.clientX - box.left, y: e.clientY - box.top };
    };
    const pause = () => { const was = this.player.playing; if (was) this.player.pause(); return was; };

    // ---- a key, touched to hear it
    const touchKey = (midi) => {
      const letGo = this.onKey(midi);
      this.touched.set(midi, "#8f8d88");
      this.draw();
      return () => { letGo(); this.touched.delete(midi); this.draw(); };
    };

    // ---- two fingers
    const spreadOf = () => {
      const [a, b] = pair.fingers.map((id) => down.get(id));
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, apart: Math.max(Math.hypot(a.x - b.x, a.y - b.y), 24) };
    };
    const startPair = () => {
      for (const grip of grips.values()) if (grip.cancel) grip.cancel();
      grips.clear();
      if (scrub) scrub.letGo();
      pair = { fingers: [...down.keys()].slice(0, 2), resume: scrub ? scrub.resume : false };
      pair.resume = pause() || pair.resume;
      scrub = null;
      pair.last = spreadOf();
    };
    const movePair = () => {
      const now = spreadOf(), { last } = pair;
      this.zoom(now.apart / last.apart, last, { dx: now.x - last.x, dy: now.y - last.y });
      pair.last = now;
    };

    c.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      const point = pointOf(e), first = !down.size;
      down.set(e.pointerId, point);
      this.held = true;
      this.busyAt = performance.now();
      if (pair) return;
      const several = [...grips.values()].some((grip) => grip.tool.severalFingers);
      if (!first && !several) { startPair(); return; }
      let picks = true;
      for (const tool of this.tools) {
        if (!tool.down || (!first && !tool.severalFingers)) continue;
        const grip = tool.down(point, e);
        if (grip === "scrub") { picks = false; break; }
        if (grip) { grip.tool = tool; grips.set(e.pointerId, grip); c.setPointerCapture(e.pointerId); return; }
      }
      if (!first) return;

      const g = this.geometry(), key = point.y >= g.laneH ? g.midiAt(point.x, point.y) : null;
      scrub = { finger: e.pointerId, x: e.clientX, y: e.clientY, lastY: e.clientY, at: performance.now(), moved: false,
        resume: false, letGo: () => {}, sounded: false, picks };
      if (key !== null) {
        // A moment later, so that whoever scrubs on the keys doesn't strike them.
        const mine = scrub, timer = setTimeout(() => { mine.sounded = true; mine.letGo = touchKey(key); }, 90);
        scrub.key = key;
        scrub.letGo = () => clearTimeout(timer);
      } else {
        scrub.resume = pause();
      }
      c.setPointerCapture(e.pointerId);
    });

    c.addEventListener("pointermove", (e) => {
      this.busyAt = performance.now();
      if (down.has(e.pointerId)) down.set(e.pointerId, pointOf(e));
      if (pair) { if (pair.fingers.includes(e.pointerId)) movePair(); return; }
      const grip = grips.get(e.pointerId);
      if (grip) { if (grip.move) grip.move(pointOf(e), e); return; }
      if (!scrub) {
        if (e.pointerType === "mouse" && !down.size) {
          const point = pointOf(e);
          this.onHover(this.noteAt(point.x, point.y), e);
          let cursor = "";
          for (const tool of this.tools) if (!cursor && tool.hover) cursor = tool.hover(point, e) || "";
          c.style.cursor = cursor;
        }
        return;
      }
      if (e.pointerId !== scrub.finger) return;
      // A few pixels of wobble is still a click, not a scrub.
      if (!scrub.moved && Math.hypot(e.clientX - scrub.x, e.clientY - scrub.y) < 5) return;
      if (!scrub.moved) {
        scrub.moved = true;
        scrub.letGo();
        scrub.resume = pause() || scrub.resume;
        this.onHover(null, e);
      }
      this.player.seek(this.player.time + (e.clientY - scrub.lastY) / this.geometry().pps);
      scrub.lastY = e.clientY;
    });

    const release = (e) => {
      if (!down.delete(e.pointerId)) return;
      this.held = down.size > 0;
      this.busyAt = performance.now();
      if (pair) {
        // The finger that is left does nothing more.
        if (pair.fingers.includes(e.pointerId)) { if (pair.resume) this.player.play(); pair = null; }
        return;
      }
      const grip = grips.get(e.pointerId);
      if (grip) {
        grips.delete(e.pointerId);
        if (e.type === "pointerup") { if (grip.up) grip.up(pointOf(e), e); } else if (grip.cancel) grip.cancel();
        return;
      }
      if (!scrub || e.pointerId !== scrub.finger) return;
      const over = scrub;
      scrub = null;
      if (over.key != null && !over.moved) {
        over.letGo();
        if (!over.sounded && e.type === "pointerup") setTimeout(touchKey(over.key), 260);     // a short tap
        return;
      }
      if (!over.moved && e.type === "pointerup" && performance.now() - over.at < 700) {
        const point = pointOf(e);
        const note = over.picks ? this.noteAt(point.x, point.y, e.pointerType === "mouse" ? 2 : FINGER) : null;
        this.onPick(note, point);
        if (note) return;                       // stay paused while it is being corrected
      }
      if (over.resume) this.player.play();
    };
    c.addEventListener("pointerup", release);
    c.addEventListener("pointercancel", release);
    c.addEventListener("pointerleave", (e) => {
      if (!down.size) this.busyAt = -Infinity;
      this.onHover(null, e);
      for (const tool of this.tools) if (tool.leave) tool.leave();
    });
    c.addEventListener("contextmenu", (e) => {
      // From a long press as well, which may be somebody's already.
      const point = pointOf(e), note = grips.size || (scrub && !scrub.picks) ? null : this.noteAt(point.x, point.y);
      if (note) this.onPick(note, point);
      if (note || e.pointerType === "touch") e.preventDefault();
    });
    c.addEventListener("wheel", (e) => {
      e.preventDefault();
      this.busyAt = performance.now();
      this.onHover(null, e);
      const unit = e.deltaMode === 1 ? 16 : 1, dx = e.deltaX * unit, dy = e.deltaY * unit;
      if (e.ctrlKey) this.zoom(Math.exp(-clamp(dy, -40, 40) * 0.012), pointOf(e));       // also two fingers on a trackpad
      else if (this.view && Math.abs(dx) > Math.abs(dy)) this.pan(-dx);
      else this.player.seek(this.player.time - dy / this.geometry().pps * 0.6);
    }, { passive: false });
  }
}

/** The strip in the transport: where the notes are, and where you are. */
export class Overview {
  constructor(canvas, player) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.player = player;
    this.bins = null;
    this.lane = null;                  // a strip along the bottom for another feature: { height, draw(ctx, { w, y, h, xOf }) }
    new ResizeObserver(() => this.resize()).observe(canvas);

    let dragging = false;
    const seek = (e) => {
      const rect = canvas.getBoundingClientRect();
      const f = clamp((e.clientX - rect.left) / rect.width, 0, 1);
      player.seek(player.start + f * player.duration);
    };
    canvas.addEventListener("pointerdown", (e) => { dragging = true; canvas.setPointerCapture(e.pointerId); seek(e); });
    canvas.addEventListener("pointermove", (e) => { if (dragging) seek(e); });
    canvas.addEventListener("pointerup", () => { dragging = false; });
    canvas.addEventListener("pointercancel", () => { dragging = false; });
  }

  setSong() { this.bins = null; this.draw(); }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const { clientWidth: w, clientHeight: h } = this.canvas;
    if (!w || !h) return;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.bins = null;
    this.draw();
  }

  _count(width) {
    const n = Math.max(1, Math.floor(width / 3));
    const bins = { L: new Float32Array(n), R: new Float32Array(n), n };
    const { start, duration } = this.player;
    for (const note of this.player.notes) {
      const a = Math.floor(((note.start - start) / duration) * n);
      const b = Math.floor(((note.end - start) / duration) * n);
      for (let i = Math.max(a, 0); i <= Math.min(b, n - 1); i++) bins[note.hand][i] += 1;
    }
    bins.max = Math.max(1, ...bins.L, ...bins.R);
    return bins;
  }

  draw() {
    const ctx = this.ctx;
    const w = this.canvas.clientWidth, full = this.canvas.clientHeight, h = full - (this.lane ? this.lane.height : 0);
    if (!w || !full) return;
    ctx.clearRect(0, 0, w, full);
    if (!this.player.duration) return;
    if (!this.bins) this.bins = this._count(w);
    const { L, R, n, max } = this.bins;
    const mid = h / 2, step = w / n;
    const f = (this.player.time - this.player.start) / this.player.duration;
    for (let i = 0; i < n; i++) {
      const played = (i + 0.5) / n <= f;
      const up = (R[i] / max) * (mid - 2), down = (L[i] / max) * (mid - 2);
      ctx.globalAlpha = (played ? 1 : 0.38) * (this.player.hands.R ? 1 : 0.3);
      ctx.fillStyle = HAND_COLOR.R;
      ctx.fillRect(i * step, mid - up - 0.5, step - 1, up);
      ctx.globalAlpha = (played ? 1 : 0.38) * (this.player.hands.L ? 1 : 0.3);
      ctx.fillStyle = HAND_COLOR.L;
      ctx.fillRect(i * step, mid + 0.5, step - 1, down);
    }
    ctx.globalAlpha = 1;
    if (this.player.loop) {
      // The passage being repeated: bracketed, the rest dimmed.
      const { start, duration } = this.player;
      const a = clamp((this.player.loop[0] - start) / duration, 0, 1) * w;
      const b = clamp((this.player.loop[1] - start) / duration, 0, 1) * w;
      ctx.fillStyle = "rgba(14,14,22,0.62)";
      ctx.fillRect(0, 0, a, h);
      ctx.fillRect(b, 0, w - b, h);
      ctx.fillStyle = "rgba(244,244,248,0.55)";
      ctx.fillRect(Math.round(a), 0, 1, h);
      ctx.fillRect(Math.round(b) - 1, 0, 1, h);
      ctx.fillRect(Math.round(a), 0, Math.max(b - a, 1), 1);
      ctx.fillRect(Math.round(a), h - 1, Math.max(b - a, 1), 1);
    }
    if (this.lane) {
      const { start, duration } = this.player;
      this.lane.draw(ctx, { w, y: h, h: this.lane.height, xOf: (t) => clamp((t - start) / duration, 0, 1) * w });
    }
    ctx.fillStyle = "#f4f4f8";
    ctx.fillRect(Math.round(clamp(f, 0, 1) * (w - 2)), 0, 2, full);
  }
}
