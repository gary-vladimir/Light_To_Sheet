// The piano roll: notes falling onto a keyboard, drawn on a canvas.
// With "show the video underneath" on, the strip stitched from the video is
// drawn behind the notes, so every detection can be checked against its source.
// A note can be picked (click or tap) to correct it; dragging scrubs.
//
// Other features draw on the roll through layers and take over the pointer
// through tools (see addLayer and addTool), so they need not live in here.

import { clamp, isBlack, midiName } from "./util.js";

export const HAND_COLOR = { L: "#3da7ff", R: "#ff8a3d" };
export const HAND_DARK = { L: "#2a78bd", R: "#c9682a" };       // on black keys
const STANDARD_OFFSET = { 1: -0.08, 3: 0.08, 6: -0.14, 8: 0, 10: 0.14 };

export function whiteIndex(midi) {
  // number of white keys below this pitch
  const octave = Math.floor(midi / 12), pc = ((midi % 12) + 12) % 12;
  return octave * 7 + [0, 1, 1, 2, 2, 3, 4, 4, 5, 5, 6, 6][pc] + (isBlack(midi) ? 0 : 0);
}

export class RollView {
  /**
   * onPick(note | null, {x, y}) is called when a note, or nothing, is clicked;
   * onHover(note | null, event) as the mouse moves over the notes.
   */
  constructor(canvas, player, onPick = () => {}, onHover = () => {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.player = player;
    this.onPick = onPick;
    this.onHover = onHover;
    this.notes = [];
    this.removed = [];                 // notes taken out by hand; drawn only over the video
    this.selected = null;              // id of the note being corrected
    this.bars = [];
    this.window = 3.4;                 // seconds visible above the keys
    this.xray = false;
    this.image = null;
    this.imageMeta = null;
    this.transpose = 0;
    this.whole = [21, 108];            // first and last key of the keyboard
    this.shown = null;                 // the part of it that is shown (see showKeys)
    this.low = 21;
    this.high = 108;
    this.keysHeight = 0;               // height of the keys in CSS pixels; 0 leaves it to the roll
    this.measured = new Map();         // black key midi -> position in white units (as in the video)
    this.videoLow = 21;
    this.blackWidth = 0.58;
    this.layers = [];
    this.tools = [];
    this.keyColors = new Map();        // midi -> colour: keys to light up besides the sounding ones
    this._bind();
    new ResizeObserver(() => this.resize()).observe(canvas);
  }

  setSong(doc) {
    const kb = doc.keyboard || {};
    this.transpose = (doc.settings && doc.settings.transpose) || 0;
    this.notes = doc.notes || [];
    const detected = doc.detected || [];
    this.removed = ((doc.edits && doc.edits.deleted) || []).filter((id) => detected[id]).map((id) => ({
      id, midi: detected[id].midi + this.transpose, start: detected[id].start, end: detected[id].end,
      hand: "R", removed: true,
    }));
    this.selected = null;
    this.bars = (doc.music && doc.music.measure_times) || [];
    this.imageMeta = doc.roll || null;
    this.videoLow = kb.midi_low ?? 21;
    const videoHigh = kb.midi_high ?? 108;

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

    // Show the video's keyboard, widened if transposing pushed notes past it.
    let low = this.videoLow + this.transpose, high = videoHigh + this.transpose;
    for (const n of this.notes) { low = Math.min(low, n.midi); high = Math.max(high, n.midi); }
    this.whole = [isBlack(low) ? low - 1 : low, isBlack(high) ? high + 1 : high];
    this.showKeys(this.shown);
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
    [this.low, this.high] = range || this.whole;
    this.whites = whiteIndex(this.high) - whiteIndex(this.low) + 1;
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
   * roll neither scrubs nor picks. A second finger is only offered to a tool
   * with severalFingers: true, as a gesture of its own. tool.hover(point, event)
   * may return a CSS cursor. Points are { x, y } on the canvas. Returns a
   * function that removes it.
   */
  addTool(tool) {
    this.tools.unshift(tool);
    return () => { this.tools.splice(this.tools.indexOf(tool), 1); this.canvas.style.cursor = ""; };
  }

  // ---------------------------------------------------------------------
  setImage(image) { this.image = image; this.draw(); }
  setXray(on) { this.xray = on; this.draw(); }
  select(id) { this.selected = id; this.draw(); }

  /** The note drawn at a point of the canvas (CSS pixels), or null. */
  noteAt(x, y) {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    const laneH = h - this._keysH(h);
    if (y > laneH) return null;
    const t = this.player.time, pps = laneH / this.window;
    const yOf = (time) => laneH - (time - t) * pps;
    let best = null, bestWidth = Infinity;
    const candidates = this.xray ? [...this.notes, ...this.removed] : this.notes;
    for (const n of candidates) {
      if (n.end < t - 0.05 || n.start > t + this.window) continue;
      const [left, bw] = this._blockX(n.midi, w);
      const top = Math.min(yOf(n.end), yOf(n.start) - 6);        // short notes stay hittable
      if (x < left - 2 || x > left + bw + 2 || y < top - 3 || y > yOf(n.start) + 3) continue;
      // Black-key blocks sit on top of their neighbours, as they are drawn narrower.
      if (bw < bestWidth) { best = n; bestWidth = bw; }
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
    if (!isBlack(midi)) return [(whiteIndex(midi) - whiteIndex(this.low)) * ww, ww];
    const centre = this._blackCentre(midi) * ww;
    return [centre - 0.29 * ww, 0.58 * ww];
  }

  _blackCentre(midi) {
    // in white units from the left edge of the drawn keyboard
    const source = midi - this.transpose;
    const shift = whiteIndex(this.videoLow + this.transpose) - whiteIndex(this.low);
    if (this.measured.has(source) && this.transpose % 12 === 0) return this.measured.get(source) + shift;
    return whiteIndex(midi + 1) - whiteIndex(this.low) + STANDARD_OFFSET[((midi % 12) + 12) % 12];
  }

  _blockX(midi, width) {
    const ww = width / this.whites;
    if (!isBlack(midi)) {
      const left = (whiteIndex(midi) - whiteIndex(this.low)) * ww;
      return [left + 0.07 * ww, 0.86 * ww];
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
      const x0 = (whiteIndex(this.videoLow + this.transpose) - whiteIndex(this.low)) * ww;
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
      ctx.fillStyle = "rgba(255,255,255,0.42)";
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
    if (this.selected != null) {
      const n = this.notes.find((note) => note.id === this.selected)
        || this.removed.find((note) => note.id === this.selected);
      if (n) {
        const [x, bw] = this._blockX(n.midi, w);
        const yTop = yOf(n.end);
        ctx.globalAlpha = 1;
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#ffffff";
        ctx.beginPath();
        ctx.roundRect(x - 2.5, yTop - 2.5, bw + 5, Math.max(yOf(n.start) - yTop - 1, 2) + 5, 5);
        ctx.stroke();
      }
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
      ctx.fillStyle = this.keyColors.get(m) || (hand ? HAND_COLOR[hand] : "#d9d7d2");
      ctx.fillRect(x + 0.5, laneH + 1, ww - 1, keysH - 2);
      if (m % 12 === 0 && ww >= 13) {
        ctx.fillStyle = "rgba(0,0,0,0.5)";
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
      ctx.fillStyle = this.keyColors.get(m) || (hand ? HAND_DARK[hand] : "#15151a");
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

  // ---- scrubbing and picking ------------------------------------------
  _bind() {
    const c = this.canvas;
    let dragging = false, moved = false, wasPlaying = false;
    let downX = 0, downY = 0, lastY = 0, downAt = 0;
    let finger = 0;                              // the one that scrubs
    const grips = new Map();                     // finger -> its gesture, when a tool has taken it
    const pps = () => (c.clientHeight - this._keysH(c.clientHeight)) / this.window;
    const pointOf = (e) => {
      const box = c.getBoundingClientRect();
      return { x: e.clientX - box.left, y: e.clientY - box.top };
    };

    c.addEventListener("pointerdown", (e) => {
      if (dragging) return;                      // a second finger
      for (const tool of this.tools) {
        if (!tool.down || (grips.size && !tool.severalFingers)) continue;
        const grip = tool.down(pointOf(e), e);
        if (grip) { grips.set(e.pointerId, grip); c.setPointerCapture(e.pointerId); return; }
      }
      if (grips.size) return;
      dragging = true;
      finger = e.pointerId;
      moved = false;
      downX = e.clientX; downY = lastY = e.clientY;
      downAt = performance.now();
      wasPlaying = this.player.playing;
      if (wasPlaying) this.player.pause();
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener("pointermove", (e) => {
      const grip = grips.get(e.pointerId);
      if (grip) { if (grip.move) grip.move(pointOf(e), e); return; }
      if (!dragging) {
        if (e.pointerType === "mouse") {
          const point = pointOf(e);
          this.onHover(this.noteAt(point.x, point.y), e);
          let cursor = "";
          for (const tool of this.tools) if (!cursor && tool.hover) cursor = tool.hover(point, e) || "";
          c.style.cursor = cursor;
        }
        return;
      }
      if (e.pointerId !== finger) return;
      // A few pixels of wobble is still a click, not a scrub.
      if (!moved && Math.hypot(e.clientX - downX, e.clientY - downY) < 5) return;
      if (!moved) { moved = true; this.onPick(null, null); this.onHover(null, e); }
      this.player.seek(this.player.time + (e.clientY - lastY) / pps());
      lastY = e.clientY;
    });
    const release = (e) => {
      const grip = grips.get(e.pointerId);
      if (grip) {
        grips.delete(e.pointerId);
        if (e.type === "pointerup") { if (grip.up) grip.up(pointOf(e), e); } else if (grip.cancel) grip.cancel();
        return;
      }
      if (!dragging || e.pointerId !== finger) return;
      dragging = false;
      if (!moved && e.type === "pointerup" && performance.now() - downAt < 700) {
        const point = pointOf(e);
        const note = this.noteAt(point.x, point.y);
        this.onPick(note, point);
        if (note) return;                       // stay paused while it is being corrected
      }
      if (wasPlaying) this.player.play();
    };
    c.addEventListener("pointerup", release);
    c.addEventListener("pointercancel", release);
    c.addEventListener("pointerleave", (e) => this.onHover(null, e));
    c.addEventListener("wheel", (e) => {
      e.preventDefault();
      this.onPick(null, null);
      this.player.seek(this.player.time - e.deltaY / pps() * 0.6);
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
