// The piano roll: notes falling onto a keyboard, drawn on a canvas.
// With "show the video underneath" on, the strip stitched from the video is
// drawn behind the notes, so every detection can be checked against its source.

import { clamp, isBlack, midiName } from "./util.js";

const HAND_COLOR = { L: "#3da7ff", R: "#ff8a3d" };
const HAND_DARK = { L: "#2a78bd", R: "#c9682a" };
const STANDARD_OFFSET = { 1: -0.08, 3: 0.08, 6: -0.14, 8: 0, 10: 0.14 };

function whiteIndex(midi) {
  // number of white keys below this pitch
  const octave = Math.floor(midi / 12), pc = ((midi % 12) + 12) % 12;
  return octave * 7 + [0, 1, 1, 2, 2, 3, 4, 4, 5, 5, 6, 6][pc] + (isBlack(midi) ? 0 : 0);
}

export class RollView {
  constructor(canvas, player) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.player = player;
    this.notes = [];
    this.bars = [];
    this.window = 3.4;                 // seconds visible above the keys
    this.xray = false;
    this.image = null;
    this.imageMeta = null;
    this.transpose = 0;
    this.low = 21;
    this.high = 108;
    this.measured = new Map();         // black key midi -> position in white units (as in the video)
    this.videoLow = 21;
    this.blackWidth = 0.58;
    this._bind();
    new ResizeObserver(() => this.resize()).observe(canvas);
  }

  setSong(doc) {
    const kb = doc.keyboard || {};
    this.transpose = (doc.settings && doc.settings.transpose) || 0;
    this.notes = doc.notes || [];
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
    if (isBlack(low)) low--;
    if (isBlack(high)) high++;
    this.low = low;
    this.high = high;
    this.whites = whiteIndex(high) - whiteIndex(low) + 1;
    this.draw();
  }

  setImage(image) { this.image = image; this.draw(); }
  setXray(on) { this.xray = on; this.draw(); }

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
    const keysH = clamp(h * 0.17, 54, 128);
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
      const on = this.player.hands[n.hand];
      const live = n.start <= t && n.end > t;
      if (live && on) sounding.set(n.midi, n.hand);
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
      ctx.fillStyle = hand ? HAND_COLOR[hand] : "#d9d7d2";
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
      ctx.fillStyle = hand ? HAND_DARK[hand] : "#15151a";
      ctx.fillRect(x, laneH + 1, kw, keysH * 0.62);
    }
  }

  // ---- scrubbing ------------------------------------------------------
  _bind() {
    const c = this.canvas;
    let dragging = false, lastY = 0, wasPlaying = false;
    const pps = () => (c.clientHeight - clamp(c.clientHeight * 0.17, 54, 128)) / this.window;

    c.addEventListener("pointerdown", (e) => {
      dragging = true;
      lastY = e.clientY;
      wasPlaying = this.player.playing;
      if (wasPlaying) this.player.pause();
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      this.player.seek(this.player.time + (e.clientY - lastY) / pps());
      lastY = e.clientY;
    });
    const release = () => {
      if (!dragging) return;
      dragging = false;
      if (wasPlaying) this.player.play();
    };
    c.addEventListener("pointerup", release);
    c.addEventListener("pointercancel", release);
    c.addEventListener("wheel", (e) => {
      e.preventDefault();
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
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (!w || !h) return;
    ctx.clearRect(0, 0, w, h);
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
    ctx.fillStyle = "#f4f4f8";
    ctx.fillRect(Math.round(clamp(f, 0, 1) * (w - 2)), 0, 2, h);
  }
}
