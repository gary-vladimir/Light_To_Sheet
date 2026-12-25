// "Check the keyboard": the picture from the video with the keys drawn over
// it. The person drags the edges onto the keyboard, straightens the picture,
// names the keys and picks the part of the video to use. Everything is kept
// as fractions of the frame, measured after straightening, which is what the
// engine takes.

import * as api from "./api.js";
import { $, clamp, clock, debounce, isBlack, midiName } from "./util.js";

const MARGIN = 0.07;                 // room beside the picture: a cropped keyboard ends outside it
const KEY_LENGTH = 2.9;              // black keys, in white-key widths
// Where black keys sit relative to the line between two white ones (by the white key on the right).
const LEAN = { 1: -0.08, 2: 0.08, 4: -0.14, 5: 0, 6: 0.14 };
const PRESETS = { 88: [21, 108], 76: [28, 103], 61: [36, 96], 49: [36, 84] };
const LOWEST = 12, HIGHEST = 120;
// The server lets a video go when nobody has needed it for an hour, or sooner when others need the room.
const GONE = "This video isn't on the server any more. “Transcribe” brings it back, and everything you have set stays.";

const stepWhite = (midi, by) => {
  let m = midi;
  for (let left = Math.abs(by); left > 0;) {
    m += Math.sign(by);
    if (!isBlack(m)) left--;
  }
  return m;
};
const whitesBetween = (low, high) => {
  let n = 0;
  for (let m = low; m <= high; m++) if (!isBlack(m)) n++;
  return n;
};
const degree = (midi) => [0, 0, 1, 1, 2, 3, 3, 4, 4, 5, 5, 6][midi % 12];

export class AlignView {
  constructor() {
    this.canvas = $("align-canvas");
    this.ctx = this.canvas.getContext("2d");
    this.box = $("align-view");
    this.image = null;               // the frame shown
    this.plate = null;               // the picture without notes, for judging the fit
    this.shown = "";                 // which frame is on screen
    this.urls = [];
    this.drag = null;
    this.loadFrame = debounce(() => this._loadFrame(), 140);
    this._wire();
  }

  /** Show an inspected video. Resolves to {alignment, trim_start, trim_end}, or null to go back. */
  open(video, problem = null) {
    if (this.video !== video) {
      this._forget();
      this.video = video;
      this.a = { ...(video.found ? video.found.alignment : this._guess()) };
      this.found = video.found ? { ...video.found.alignment } : null;
      this.touched = !video.found;
      this.from = 0;
      this.to = video.duration;
      this.at = Math.min(video.duration * 0.35, video.duration);
      this._loadPlate();
    }
    $("align-title").textContent = video.found ? "Check the keyboard" : "Let's line up the keyboard";
    this.problem = problem;
    $("align-scrub").max = String(video.duration);
    $("align-scrub").value = String(this.at);
    this._loadFrame();
    this.update();
    return new Promise((resolve) => { this.resolve = resolve; });
  }

  /** Drop the pictures of the last video. */
  _forget() {
    for (const url of this.urls) URL.revokeObjectURL(url);
    this.urls = [];
    this.image = this.plate = null;
    this.gray = null;
    this.shown = "";
  }

  close() { this.video = null; this._forget(); }

  finish(result) {
    const resolve = this.resolve;
    this.resolve = null;
    if (resolve) resolve(result);
  }

  _guess() {
    return { x_left: 0, x_right: 1, y_top: 0.75, low: 21, high: 108, tilt: 0, octave_known: true };
  }

  get whites() { return whitesBetween(this.a.low, this.a.high); }
  get keyWidth() { return (this.a.x_right - this.a.x_left) / this.whites; }

  // ---------------------------------------------------------------- pictures
  async _picture(query) {
    const id = this.video.upload_id;
    const url = URL.createObjectURL(await api.getFrame(id, query));
    if (!this.video || this.video.upload_id !== id) { URL.revokeObjectURL(url); return null; }
    this.urls.push(url);
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  }

  async _loadPlate() {
    if (!this.video.has_plate) return;
    try { this.plate = await this._picture("plate=1"); } catch { return; }
    this.gray = null;
    this.update();
  }

  async _loadFrame() {
    if (!this.video) return;
    const still = $("align-still").checked && this.plate;
    const wanted = still ? "plate" : this.at.toFixed(2);
    if (wanted === this.shown) return;
    this.shown = wanted;
    try {
      const image = still ? this.plate : await this._picture(`t=${wanted}`);
      if (image && this.shown === wanted) { this.image = image; this.draw(); }
    } catch (err) {
      if (this.shown !== wanted) return;
      this.shown = "";                   // the last picture stays, and this one is asked for again
      if (err.type === "upload_gone") { this.problem = GONE; this.update(); }
    }
  }

  // ---------------------------------------------------------------- the fit
  /** Brightness of the straightened background picture, small enough to read quickly. */
  _brightness() {
    const key = this.a.tilt;
    if (this.gray && this.gray.tilt === key) return this.gray;
    if (!this.plate) return null;
    const w = Math.min(960, this.plate.naturalWidth);
    const h = Math.round(w * this.plate.naturalHeight / this.plate.naturalWidth);
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.translate(w / 2, h / 2);
    ctx.rotate(key * Math.PI / 180);
    ctx.drawImage(this.plate, -w / 2, -h / 2, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    const gray = new Float32Array(w * h);
    for (let i = 0; i < gray.length; i++) gray[i] = 0.3 * data[4 * i] + 0.59 * data[4 * i + 1] + 0.11 * data[4 * i + 2];
    this.gray = { tilt: key, w, h, gray };
    return this.gray;
  }

  /** How well black marks land on dark and white ones on bright: about 0 (no) to 1 (exactly). */
  fit(a = this.a) {
    const seen = this._under(a, 0.14);
    if (!seen) return seen === null ? null : 0;
    const { dark, light } = seen;
    const middle = (list) => [...list].sort((p, q) => p - q)[list.length >> 1];
    const between = (middle(dark) + middle(light)) / 2;
    if (middle(light) - middle(dark) < 25) return 0;
    const right = dark.filter((v) => v < between).length / dark.length
      + light.filter((v) => v > between).length / light.length;
    return clamp(right - 1, 0, 1);
  }

  /** Average brightness under every black mark (its middle ± reach keys) and white one; null without a picture. */
  _under(a, blackReach) {
    const g = this._brightness();
    if (!g) return null;
    const n = whitesBetween(a.low, a.high), first = degree(a.low);
    const key = (a.x_right - a.x_left) * g.w / n;
    const rows = [0.5, 1.0, 1.5].map((k) => Math.round(a.y_top * g.h + k * key)).filter((y) => y < g.h);
    if (!rows.length || key < 3) return undefined;
    const near = (u, share) => {
      const reach = Math.max(1, Math.round(key * share));
      const x = Math.round(a.x_left * g.w + u * key);
      let sum = 0, count = 0;
      for (const y of rows) {
        for (let i = x - reach; i <= x + reach; i++) {
          if (i >= 0 && i < g.w) { sum += g.gray[y * g.w + i]; count++; }
        }
      }
      return count ? sum / count : null;
    };
    const dark = [], light = [];
    for (let i = 0; i < n; i++) {
      const white = near(i + 0.5, 0.14);
      if (white !== null) light.push(white);
      const d = (first + i) % 7;
      if (i && LEAN[d] !== undefined) {
        const black = near(i + LEAN[d], blackReach);
        if (black !== null) dark.push(black);
      }
    }
    return dark.length < 2 || light.length < 3 ? undefined : { dark, light };
  }

  /** Nudge the edges to where the keys under them fit best. */
  snap() {
    const start = { ...this.a };
    const width = this.keyWidth;
    // Marks as wide as real black keys: darkest when they lie exactly on them.
    const mean = (list) => list.reduce((p, q) => p + q, 0) / list.length;
    const score = (a) => {
      const seen = this._under(a, 0.29);
      return seen ? (mean(seen.light) - mean(seen.dark)) / 255 : 0;
    };
    let best = start, top = score(start);
    const search = (middle, span, step) => {
      for (let l = -span; l <= span + 1e-6; l += step) {
        for (let r = -span; r <= span + 1e-6; r += step) {
          const a = { ...start, x_left: middle.x_left + l * width, x_right: middle.x_right + r * width };
          const s = score(a);
          if (s > top + 1e-4) { top = s; best = a; }
        }
      }
    };
    search(start, 0.7, 0.1);
    search(best, 0.08, 0.02);
    this.change(best);
  }

  // ---------------------------------------------------------------- changes
  change(values) {
    const a = { ...this.a, ...values };
    const n = whitesBetween(a.low, a.high);
    if (a.low < LOWEST || a.high > HIGHEST || n < 5 || a.x_right - a.x_left < 0.1) return;
    a.x_left = clamp(a.x_left, -1, 0.9);
    a.x_right = clamp(a.x_right, 0.1, 2);
    a.y_top = clamp(a.y_top, 0.08, 0.99);
    a.tilt = clamp(Math.round(a.tilt * 100) / 100, -15, 15);
    this.a = a;
    this.touched = true;
    this.problem = null;
    this.update();
  }

  /** One key more or fewer at one end; the others stay where they are. */
  addKey(side, by) {
    const width = this.keyWidth;
    if (side === "low") this.change({ low: stepWhite(this.a.low, -by), x_left: this.a.x_left - by * width });
    else this.change({ high: stepWhite(this.a.high, by), x_right: this.a.x_right + by * width });
  }

  /** Call the leftmost key something else; the picture stays as it is. */
  rename(low) {
    this.change({ low, high: stepWhite(low, this.whites - 1), octave_known: true });
  }

  update() {
    if (!this.video) return;
    const { a, video } = this;
    this.draw();
    const n = this.whites;
    $("align-low").value = String(a.low);
    $("align-high").textContent = midiName(a.high);
    const preset = Object.entries(PRESETS).find(([, [low, high]]) => low === a.low && high === a.high);
    $("align-size").value = preset ? preset[0] : "";
    $("align-size-own").textContent = `${a.high - a.low + 1} keys`;
    const tilt = `${a.tilt > 0 ? "+" : ""}${a.tilt.toFixed(2).replace(/\.?0+$/, "") || "0"}°`;
    $("align-tilt").value = String(a.tilt);
    $("align-tilt").setAttribute("aria-valuetext", tilt);
    $("align-tilt-out").textContent = tilt;
    $("align-listen").checked = !a.octave_known;
    $("align-reset").hidden = !(this.found && this.touched);

    const fit = this.fit();
    const status = $("align-status");
    let text, mood = "";
    if (this.problem) { text = this.problem; mood = "off"; }
    else if (!this.touched && fit !== null && fit < 0.4) {
      text = "This is the best guess, but it may be off. The lines should follow the keys; drag them if they don't.";
      mood = "near";
    } else if (!this.touched) {
      text = `Found ${a.high - a.low + 1} keys. If the lines follow the keys, you're good to go.`;
      mood = "good";
    } else if (fit === null) text = "Drag the two edges to the ends of the keyboard, and the line to where the notes land.";
    else if (fit > 0.9) { text = "That fits. Every line is on a key."; mood = "good"; }
    else if (fit > 0.55) { text = "Nearly there. Nudge the edges, or press Snap to keys."; mood = "near"; }
    else { text = "The lines aren't on the keys yet. Drag the edges to the ends of the keyboard."; mood = "off"; }
    status.textContent = text;
    status.dataset.mood = mood;

    // Handles, for fingers and for the keyboard.
    const place = (el, x, y, now, words) => {
      el.style.left = `${100 * (x + MARGIN) / (1 + 2 * MARGIN)}%`;
      el.style.top = `${100 * y}%`;
      el.setAttribute("aria-valuenow", String(Math.round(1000 * now) / 10));
      el.setAttribute("aria-valuetext", words);
    };
    const grip = clamp(a.y_top + KEY_LENGTH * this.keyWidth * video.width / video.height * 0.75, 0.1, 0.96);
    place($("align-left"), clamp(a.x_left, -MARGIN + 0.012, 1), grip, a.x_left, `${midiName(a.low)}, left edge`);
    place($("align-right"), clamp(a.x_right, 0, 1 + MARGIN - 0.012), grip, a.x_right, `${midiName(a.high)}, right edge`);
    place($("align-top"), 0.5, a.y_top, a.y_top, "where the notes land");
    $("align-left").dataset.name = midiName(a.low);
    $("align-right").dataset.name = midiName(a.high);
    this.box.setAttribute("aria-label", `${n} white keys, ${midiName(a.low)} to ${midiName(a.high)}`);

    const whole = this.from <= 0.05 && this.to >= video.duration - 0.05;
    $("align-now").textContent = clock(this.at);
    $("align-scrub").setAttribute("aria-valuetext", clock(this.at));
    $("align-part").textContent = whole ? `Using the whole video (${clock(video.duration)})`
      : `Using ${clock(this.from)} to ${clock(this.to)}`;
    $("align-whole").hidden = whole;
    const range = $("align-range");
    range.style.left = `${100 * this.from / video.duration}%`;
    range.style.width = `${100 * (this.to - this.from) / video.duration}%`;
  }

  // ---------------------------------------------------------------- drawing
  draw() {
    if (!this.video) return;
    const { canvas, ctx, video, a } = this;
    const aspect = video.width * (1 + 2 * MARGIN) / video.height;
    this.box.style.aspectRatio = String(aspect);
    this.box.style.setProperty("--aspect", String(aspect));
    const width = this.box.clientWidth, height = this.box.clientHeight;
    if (!width || !height) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    this._scene(width, height, 1);

    // While an edge is dragged, a magnifier shows exactly where it lands.
    if (this.drag && this.drag.what !== "all" && this.drag.what !== "none") {
      const w = width / (1 + 2 * MARGIN);
      const x = (this.drag.what === "right" ? a.x_right : this.drag.what === "left" ? a.x_left : 0.5) * w + MARGIN * w;
      const y = this.drag.what === "top" ? a.y_top * height
        : a.y_top * height + this.keyWidth * w * 1.2;
      const size = Math.min(170, width * 0.3), zoom = clamp(26 / (this.keyWidth * w), 2, 5);
      const left = this.drag.what === "right" ? 12 : width - size - 12;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(left, 12, size, size, 12);
      ctx.fillStyle = "#07070b";
      ctx.fill();
      ctx.clip();
      ctx.translate(left + size / 2, 12 + size / 2);
      ctx.scale(zoom, zoom);
      ctx.translate(-x, -y);
      this._scene(width, height, zoom);
      ctx.restore();
      ctx.beginPath();
      ctx.roundRect(left, 12, size, size, 12);
      ctx.strokeStyle = "rgba(255,255,255,.55)";
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }

  _scene(width, height, zoom) {
    const { ctx, a } = this;
    const w = width / (1 + 2 * MARGIN), x0 = MARGIN * w;
    const line = 1 / zoom;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, 0, w, height);
    ctx.fillStyle = "#000";
    ctx.fill();
    ctx.clip();
    if (this.image) {
      ctx.translate(x0 + w / 2, height / 2);
      ctx.rotate(a.tilt * Math.PI / 180);
      ctx.drawImage(this.image, -w / 2, -height / 2, w, height);
    }
    ctx.restore();

    const n = this.whites, first = degree(a.low);
    const left = x0 + a.x_left * w, key = this.keyWidth * w, right = left + n * key;
    const top = a.y_top * height, blackEnd = Math.min(height, top + KEY_LENGTH * key);
    const X = (u) => left + u * key;

    // What lies beside the keyboard is not read.
    ctx.fillStyle = "rgba(7,7,11,.62)";
    if (left > 0) ctx.fillRect(0, 0, left, height);
    if (right < width) ctx.fillRect(right, 0, width - right, height);

    // Lanes the notes fall down, one faint line per octave.
    ctx.lineWidth = line;
    ctx.strokeStyle = "rgba(255,255,255,.2)";
    ctx.beginPath();
    for (let i = 0; i <= n; i++) {
      if ((first + i) % 7 === 0) { ctx.moveTo(X(i), 0); ctx.lineTo(X(i), top); }
    }
    ctx.stroke();
    // The lines between the white keys.
    const seams = (style, thick) => {
      ctx.strokeStyle = style;
      ctx.lineWidth = thick * line;
      ctx.beginPath();
      for (let i = 0; i <= n; i++) { ctx.moveTo(X(i), top); ctx.lineTo(X(i), height); }
      ctx.stroke();
    };
    seams("rgba(0,0,0,.45)", 3);
    seams("rgba(255,214,90,.95)", key > 9 ? 1.4 : 1);
    // A mark on every black key.
    for (let i = 1; i < n; i++) {
      const lean = LEAN[(first + i) % 7];
      if (lean === undefined) continue;
      const x = X(i + lean), half = 0.17 * key;
      ctx.fillStyle = "rgba(255,214,90,.95)";
      ctx.fillRect(x - half, top + 0.25 * (blackEnd - top), 2 * half, 0.42 * (blackEnd - top));
    }
    // Where the notes land.
    ctx.strokeStyle = "rgba(0,0,0,.5)";
    ctx.lineWidth = 4 * line;
    ctx.beginPath(); ctx.moveTo(left, top); ctx.lineTo(right, top); ctx.stroke();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 2 * line;
    ctx.beginPath(); ctx.moveTo(left, top); ctx.lineTo(right, top); ctx.stroke();
    // The Cs, by name.
    if (zoom === 1) {
      ctx.font = "600 11px 'Instrument Sans', system-ui, sans-serif";
      ctx.textAlign = "center";
      for (let i = 0, m = a.low; i < n; i++, m = stepWhite(m, 1)) {
        if (m % 12) continue;
        const text = midiName(m), half = ctx.measureText(text).width / 2 + 4;
        ctx.fillStyle = "rgba(7,7,11,.78)";
        ctx.fillRect(X(i + 0.5) - half, top - 22, 2 * half, 16);
        ctx.fillStyle = "#fff";
        ctx.fillText(text, X(i + 0.5), top - 10);
      }
    }
  }

  // ---------------------------------------------------------------- input
  _point(event) {
    const r = this.box.getBoundingClientRect();
    return {
      x: (event.clientX - r.left) / r.width * (1 + 2 * MARGIN) - MARGIN,
      y: (event.clientY - r.top) / r.height,
    };
  }

  _wire() {
    const begin = (what) => (event) => {
      if (event.button) return;
      event.preventDefault();
      event.stopPropagation();
      const target = event.currentTarget;
      target.setPointerCapture(event.pointerId);
      if (what !== "all") target.focus({ preventScroll: true });
      this.drag = { what, from: this._point(event), a: { ...this.a }, moved: false };
      this.draw();
    };
    const move = (event) => {
      if (!this.drag) return;
      const p = this._point(event), { what, from, a } = this.drag;
      const dx = p.x - from.x, dy = p.y - from.y;
      if (!this.drag.moved && Math.hypot(dx, dy) < 0.003) return;
      this.drag.moved = true;
      if (what === "left") this.change({ x_left: a.x_left + dx });
      else if (what === "right") this.change({ x_right: a.x_right + dx });
      else if (what === "top") this.change({ y_top: a.y_top + dy });
      else this.change({ x_left: a.x_left + dx, x_right: a.x_right + dx, y_top: a.y_top + dy });
    };
    const end = () => { this.drag = null; this.draw(); };
    for (const [id, what] of [["align-left", "left"], ["align-right", "right"], ["align-top", "top"], ["align-canvas", "all"]]) {
      const el = $(id);
      el.addEventListener("pointerdown", begin(what));
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", end);
      el.addEventListener("pointercancel", end);
    }
    // Arrow keys: a pixel or so; with Shift ten times that.
    const nudge = (id, axis, field) => $(id).addEventListener("keydown", (event) => {
      const by = { x: { ArrowLeft: -1, ArrowRight: 1 }, y: { ArrowUp: -1, ArrowDown: 1 } }[axis][event.key];
      if (!by) return;
      event.preventDefault();
      this.change({ [field]: this.a[field] + by * (event.shiftKey ? 0.01 : 0.001) });
    });
    nudge("align-left", "x", "x_left");
    nudge("align-right", "x", "x_right");
    nudge("align-top", "y", "y_top");

    const names = $("align-low");
    for (let m = LOWEST; m <= 96; m++) if (!isBlack(m)) names.add(new Option(midiName(m), String(m)));
    names.addEventListener("change", () => this.rename(Number(names.value)));
    for (const button of document.querySelectorAll("[data-align-key]")) {
      const [side, by] = button.dataset.alignKey.split(":");
      button.addEventListener("click", () => this.addKey(side, Number(by)));
    }
    $("align-size").addEventListener("change", (event) => {
      const preset = PRESETS[event.target.value];
      if (preset) this.change({ low: preset[0], high: preset[1], octave_known: true });
    });
    $("align-listen").addEventListener("change", (event) => this.change({ octave_known: !event.target.checked }));
    $("align-tilt").addEventListener("input", (event) => this.change({ tilt: Number(event.target.value) }));
    $("align-snap").addEventListener("click", () => this.snap());
    $("align-find").addEventListener("click", () => this.findAgain());
    $("align-reset").addEventListener("click", () => {
      this.a = { ...this.found };
      this.touched = false;
      this.update();
    });
    $("align-still").addEventListener("change", () => this._loadFrame());

    const scrub = $("align-scrub");
    scrub.addEventListener("input", () => {
      this.at = Number(scrub.value);
      $("align-still").checked = false;
      this.update();
      this.loadFrame();
    });
    $("align-from").addEventListener("click", () => {
      this.from = Math.min(this.at, this.video.duration - 2);
      if (this.to < this.from + 2) this.to = this.video.duration;
      this.update();
    });
    $("align-to").addEventListener("click", () => {
      this.to = Math.max(this.at, 2);
      if (this.from > this.to - 2) this.from = 0;
      this.update();
    });
    $("align-whole").addEventListener("click", () => {
      this.from = 0;
      this.to = this.video.duration;
      this.update();
    });
    $("align-back").addEventListener("click", () => this.finish(null));
    $("align-go").addEventListener("click", () => this.finish({
      // Left as it was found, the engine looks for itself and keeps the finer details.
      alignment: this.touched ? { ...this.a } : null,
      trim_start: this.from > 0.05 ? this.from.toFixed(2) : "",
      trim_end: this.to < this.video.duration - 0.05 ? this.to.toFixed(2) : "",
    }));
    new ResizeObserver(() => this.update()).observe(this.box);
  }

  /** Let the engine look again, with the picture turned as it is now. */
  async findAgain() {
    const button = $("align-find");
    button.disabled = true;
    try {
      const { found } = await api.detectKeyboard(this.video.upload_id, this.a.tilt);
      if (found) this.change(found.alignment);
      else {
        this.problem = "No keyboard was recognised at this angle. Line it up by hand: drag the edges to the ends of the keys.";
        this.update();
      }
    } catch (err) {
      this.problem = err.type === "upload_gone" ? GONE : err.message;
      this.update();
    } finally {
      button.disabled = false;
    }
  }
}
