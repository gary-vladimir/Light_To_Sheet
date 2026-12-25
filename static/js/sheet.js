// The score: MusicXML, engraved for the room there is, with a playhead that
// follows playback and bars you can click to jump to. Every notehead knows
// which detected note it stands for, so notes can be pointed at (their name
// appears) and corrected one by one.
//
// While a score is engraved the page stands still, for a second or more when
// the song is long and the phone is slow. So it is only done once somebody can
// see the result, and drawings of the same notes at another width are kept:
// going from one view to the other and back costs nothing.

import { clamp } from "./util.js";
import { engraverThere, loadEngraver, newEngraver } from "./engraver.js";
import { Follower } from "./follow.js";
import { toPaper, toScreen } from "./housestyle.js";

// On paper the hands keep their colours, darkened to read on cream.
const MARK_COLOR = { L: "#1466b8", R: "#c4560d", removed: "#b9b3a4" };

const FINGER = 18;             // pixels a finger may miss a notehead by
const KEPT = 3;                // drawings: with the piano roll beside it, alone, on a phone turned round
const SETTLED = 250;           // milliseconds a new width has to last before it is engraved for
const TO_BE_SAFE = 1.5;        // it may take this much longer than the last time
let pace = 1e-6;               // seconds it took that time on this device, per character of MusicXML

/** Put a ring around a notehead, so many pixels away from it. */
const putAround = (ring, { x, y, w, h }, by) => Object.assign(ring.style,
  { transform: `translate(${x - by}px, ${y - by}px)`, width: `${w + 2 * by}px`, height: `${h + 2 * by}px` });

export class SheetView {
  /**
   * @param els { host, paper, wrap, status, playhead, barCursor, ring, back }
   * @param on  { seek(time), pick(heads, { x, y }) -> handled?, hover(head | null), drawn(), standstill(seconds) }
   *            pick gets the head that somebody has clicked on; or those a finger
   *            may have meant, the nearest first; or none. drawn is called whenever
   *            things have moved on the page: a new score, another width, another
   *            size. standstill comes before the page stands still for about this
   *            long, because it is engraved.
   *            A head is { id, staff, midi, tied, bar, rel, el, x, y, w, h }: one
   *            notehead on the page, the id of the note it was written from, and
   *            where in the music it is: how far (in whole notes) into which bar.
   * @param options.zoom   how large to write when there is this much width (at 1 a staff is 40 pixels high)
   * @param options.title  whether the title stands above the first bar
   * @param options.alone  engraved when asked to and not otherwise: neither another
   *                       width nor the printer touches it (the music stand's copy)
   */
  constructor(els, on, { zoom = (width) => clamp(width / 1050, 0.5, 1.0), title = true, alone = false } = {}) {
    this.els = els;
    this.on = on;
    this.zoom = zoom;
    this.title = title;
    this.alone = alone;
    this.heads = new Map();        // "bar|staff|tick|midi" -> [note id, tied]
    this.marks = { corrected: new Map(), awaited: new Map() };   // heads to tint: note id -> "L" | "R" | "removed"
    this.picked = null;            // the id of the note whose heads have a ring
    this.hovered = null;
    this.osmd = null;
    this.xml = "";
    this.measureTimes = [];
    this.barLength = 1;            // in whole notes
    this.drawing = null;           // what is on the page: { xml, width, zoom, nodes, bars, lines }
    this.bars = [];                // its bars: [{ x, y, w, h, line, anchors: [[rel, x], ...], heads }]
    this.current = -1;
    this._kept = [];               // drawings of these notes, the latest first
    this._read = "";               // the score the engraver has in front of it
    this._paged = false;           // laid out as pages for printing
    this.follower = alone ? null : new Follower(els.wrap, els.back);

    els.paper.addEventListener("pointerdown", (e) => { this._byFinger = e.pointerType === "touch"; });
    els.paper.addEventListener("click", (e) => this._click(e));
    els.paper.addEventListener("pointermove", (e) => this._hover(e));
    els.paper.addEventListener("pointerleave", () => this._setHovered(null));
    if (alone) return;
    window.addEventListener("beforeprint", () => this._toPages());
    window.addEventListener("afterprint", () => this._fromPages());
    this._room = new ResizeObserver(() => this._resized());
    this._room.observe(els.wrap);
  }

  /**
   * Show a score. music.measure_times[i] is when bar i starts, in seconds;
   * music.noteheads says which note each head stands for. With keepPlace the
   * page stays where it was (a correction should not lose your spot). Resolves
   * when it is drawn, or when that has to wait until somebody can see it.
   */
  async show(xml, music, { keepPlace = false } = {}) {
    this.xml = xml;
    this.heads = new Map();
    for (const [id, bar, staff, tick, midi, tied] of music.noteheads || []) {
      this.heads.set(`${bar}|${staff}|${tick}|${midi}`, [id, tied]);
    }
    this._setHovered(null);
    this.measureTimes = music.measure_times || [];
    const [num, den] = music.time_signature || [4, 4];
    this.barLength = num / den;
    this._kept = [];                                             // they show the notes as they were
    if (!keepPlace) this._clearPaper();
    await this._update();
  }

  /** Another song is opened: nothing of the last one stays, and its own score is on the way. */
  expect() {
    this.clear();
    this._status("Engraving…");
  }

  /** It couldn't be fetched: say so where it would be, and offer to try again. */
  missing(again) {
    this.clear();
    this._status("The score couldn't be loaded. ", true);
    const button = Object.assign(document.createElement("button"), { type: "button", className: "link-btn", textContent: "Try again" });
    button.addEventListener("click", () => { this.expect(); again(); });
    this.els.status.append(button);
  }

  clear() {
    this.xml = "";
    this.heads = new Map();
    this.osmd = null;
    this._read = "";
    this._kept = [];
    this._setHovered(null);
    this._clearPaper();
    this._status("");
  }

  _clearPaper() {
    this.els.host.replaceChildren();
    this.drawing = null;
    this.bars = [];
    if (this.follower) this.follower.start();
  }

  _status(text, isError = false) {
    this.els.status.textContent = text;
    this.els.status.hidden = !text;
    this.els.status.classList.toggle("error", isError);
  }

  /** Lay the score out again: there is another width, or another size is wanted. */
  engrave() {
    if (this.alone) this._engrave(); else this._update();
  }

  // ---- when to engrave --------------------------------------------------
  _resized() {
    clearTimeout(this._timer);
    if (this._paged) return;
    const wasHidden = this._hidden;
    this._hidden = !this.els.wrap.clientWidth;
    if (this._hidden) { this.follower.hide(); return; }
    if (!this._fits() && this.xml) {
      if (wasHidden || !this.drawing) this._update(); else this._timer = setTimeout(() => this._update(), SETTLED);
    }
    this.follower.resized();
  }

  /** See to it that the paper shows the newest notes, for the room there is. */
  _update() {
    this._wanted = true;
    if (!this._working) this._working = this._work();
    return this._working;
  }

  async _work() {
    await null;                                                  // so that _working is set before it is reset
    try {
      while (this._wanted) {
        this._wanted = false;
        if (!this.xml || this._paged || this._fits()) continue;
        const seen = this._width() > 0;
        if (seen) this._status("Engraving…");
        await loadEngraver();                                    // in any case: a score nobody looks at may be printed
        if (!seen) continue;
        await new Promise((r) => setTimeout(r, 30));             // let the message be seen before the page stands still
        if (!this._wanted) this._engrave();                      // or else something has changed meanwhile
      }
      if (this.xml || this.alone) this._status("");              // or else it is expected, or missing, and says so
    } catch (err) {
      console.error(err);
      this._clearPaper();
      this._status(
        "The score couldn't be drawn here. Download the MusicXML file and open it in MuseScore or any notation app.",
        true);
    } finally {
      this._working = null;
    }
  }

  /** How wide the paper is, 0 while nobody can see it. */
  _width() { return this.els.host.clientWidth || (this.alone ? 800 : 0); }

  /** Whether a drawing for this room and these notes is on the page. One that was kept is put back. */
  _fits() {
    if (this.alone) return false;                                // the music stand cuts its drawings up
    const width = this._width(), zoom = this.zoom(width);
    const fits = (d) => d.xml === this.xml && width - d.width >= 0 && width - d.width < 12 && Math.abs(d.zoom / zoom - 1) < 0.02;
    if (this.drawing && fits(this.drawing)) return true;
    const kept = this._kept.find(fits);
    if (kept) this._put(() => { this.els.host.replaceChildren(...kept.nodes); return kept; });
    return Boolean(kept);
  }

  // ---- engraving --------------------------------------------------------
  _engrave() {
    const width = this._width();
    if (!this.xml || !width) return;
    const zoom = this.zoom(width), begun = performance.now();
    if (this.on.standstill) this.on.standstill(this.xml.length * pace * TO_BE_SAFE);
    this._put(() => {
      this._draw((osmd) => toScreen(osmd, zoom));
      const drawing = { xml: this.xml, width, zoom, nodes: [...this.els.host.childNodes], ...this._measure() };
      if (!this.alone) this._kept = [drawing, ...this._kept].slice(0, KEPT);
      return drawing;
    });
    pace = (performance.now() - begun) / 1000 / this.xml.length;
  }

  /** Have the engraver draw the newest notes, set by layOut; what is on the paper is taken off, but not destroyed. */
  _draw(layOut) {
    if (!this.osmd) this.osmd = newEngraver(this.els.host, { title: this.title });
    if (this._read !== this.xml) {
      this._read = "";
      this.osmd.load(this.xml).catch(() => {});                  // if that failed, render() says so
      this._read = this.xml;
    }
    this.els.host.replaceChildren();
    this.osmd.drawer = null;                                     // it would empty the drawing before
    layOut(this.osmd);
    this.osmd.render();
  }

  /** Change what is on the paper, keeping the place. bring() does it and returns the drawing. */
  _put(bring) {
    const mark = this.follower && this.follower.mark(this.current);
    this._setHovered(null);
    this.drawing = bring();
    this.bars = this.drawing.bars;
    this.current = -1;
    this._applyMarks();
    this._ringPicked();
    if (this.follower) this.follower.relaid(this.drawing.lines, mark);
    if (this.on.drawn) this.on.drawn();
  }

  /** Read back where every bar, every note column and every line ended up. */
  _measure() {
    const bars = [], lines = [];
    try {
      const unit = 10 * this.osmd.zoom;
      // Where the drawing sits inside the paper (the overlays' coordinate space).
      const svg = this.els.host.querySelector("svg");
      const paperBox = this.els.paper.getBoundingClientRect();
      const svgBox = (svg || this.els.host).getBoundingClientRect();
      const offX = svgBox.left - paperBox.left;
      const offY = svgBox.top - paperBox.top;
      const list = this.osmd.GraphicSheet.MeasureList;
      for (let i = 0; i < list.length; i++) {
        const staves = list[i].filter(Boolean);
        if (!staves.length) { bars.push(null); continue; }
        const box = staves[0].PositionAndShape;
        const x = box.AbsolutePosition.x * unit + offX;
        const w = box.Size.width * unit;
        const tops = staves.map((s) => s.ParentStaffLine.PositionAndShape.AbsolutePosition.y);
        const y = Math.min(...tops) * unit + offY;
        const h = (Math.max(...tops) - Math.min(...tops) + 4) * unit;
        const anchors = [];
        for (const staff of staves) {
          for (const entry of staff.staffEntries || []) {
            const rel = entry.relInMeasureTimestamp ? entry.relInMeasureTimestamp.RealValue : null;
            if (rel == null) continue;
            anchors.push([rel, entry.PositionAndShape.AbsolutePosition.x * unit + offX]);
          }
        }
        anchors.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        // one x per timestamp, plus the bar's right edge at its full length
        const unique = [];
        for (const a of anchors) {
          if (!unique.length || a[0] - unique[unique.length - 1][0] > 1e-6) unique.push(a);
        }
        if (!unique.length || unique[0][0] > 1e-6) unique.unshift([0, x + Math.min(12, w * 0.1)]);
        unique.push([this.barLength, x + w]);
        bars.push({ x, y, w, h, line: 0, anchors: unique, heads: this._headsOf(list[i], i, paperBox) });
      }
      // The lines, with everything that is written above and below their staves.
      const down = offY + this.els.paper.offsetTop;              // paper -> what is scrolled
      for (const { PositionAndShape: box, GraphicalMeasures } of this.osmd.GraphicSheet.MusicPages[0].MusicSystems) {
        const first = lines.length ? lines[lines.length - 1].last + 1 : 0, last = first + GraphicalMeasures.length - 1;
        const [top, bottom] = [box.BorderTop, box.BorderBottom].map((edge) => (box.AbsolutePosition.y + edge) * unit + down);
        for (const bar of bars.slice(first, last + 1)) if (bar) bar.line = lines.length;
        lines.push({ top, bottom, first, last });
      }
    } catch (err) {
      console.warn("Could not read the score layout; the playhead is off.", err);
      return { bars: [], lines: [] };
    }
    return { bars, lines };
  }

  /** The noteheads drawn in one bar, each tied to the note it stands for. */
  _headsOf(staves, barIndex, paperBox) {
    const found = [];
    staves.forEach((staff, staffIndex) => {
      if (!staff) return;
      for (const entry of staff.staffEntries || []) {
        const rel = entry.relInMeasureTimestamp ? entry.relInMeasureTimestamp.RealValue : null;
        if (rel == null) continue;
        const tick = Math.round(rel * 48);             // 12 ticks to the quarter, as the engine counts
        for (const voice of entry.graphicalVoiceEntries || []) {
          const sounding = (voice.notes || []).filter((n) => n.sourceNote && !n.sourceNote.isRest());
          if (!sounding.length) continue;
          const group = sounding[0].getSVGGElement ? sounding[0].getSVGGElement() : null;
          if (!group) continue;
          // A chord is one group holding a head per note. Pair them by
          // height: the lowest head on the page is the lowest pitch.
          const drawn = [...group.querySelectorAll(".vf-notehead")]
            .map((el) => [el, el.getBoundingClientRect()])
            .sort((a, b) => b[1].top - a[1].top);
          const pitches = sounding.map((n) => n.sourceNote.halfTone + 12).sort((a, b) => a - b);
          if (drawn.length !== pitches.length) continue;
          pitches.forEach((midi, k) => {
            const known = this.heads.get(`${barIndex}|${staffIndex + 1}|${tick}|${midi}`);
            if (!known) return;
            const [el, box] = drawn[k];
            found.push({
              id: known[0], tied: Boolean(known[1]), staff: staffIndex + 1, midi, bar: barIndex, rel, el,
              x: box.left - paperBox.left, y: box.top - paperBox.top, w: box.width, h: box.height,
            });
          });
        }
      }
    });
    return found;
  }

  // ---- pointing at notes ------------------------------------------------
  /** The noteheads within reach of a point of the paper (CSS pixels), the nearest first. */
  headsAt(x, y, reach = 3) {
    const found = [];
    for (const bar of this.bars) {
      // Heads on ledger lines sit well outside the staves, so look generously.
      if (!bar || x < bar.x - reach - 3 || x > bar.x + bar.w + reach + 3 || y < bar.y - 90 || y > bar.y + bar.h + 90) continue;
      for (const head of bar.heads) {
        const across = Math.max(head.x - x, x - head.x - head.w, 0), down = Math.max(head.y - y, y - head.y - head.h, 0);
        if (across > reach || down > reach) continue;
        found.push([Math.hypot(x - (head.x + head.w / 2), y - (head.y + head.h / 2)), head]);
      }
    }
    return found.sort((a, b) => a[0] - b[0]).map(([, head]) => head);
  }

  /** All heads of a note, in the order of the music: more than one when it is tied over. */
  headsOf(id) { return this.bars.flatMap((bar) => (bar ? bar.heads.filter((head) => head.id === id) : [])); }

  /** When the music gets to a notehead, in seconds. */
  timeOf({ bar, rel }) {
    const start = this.measureTimes[bar], end = this.measureTimes[bar + 1] ?? start;
    return start + (rel / this.barLength) * (end - start);
  }

  _point(e) {
    const rect = this.els.paper.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  }

  _hover(e) {
    if (e.pointerType && e.pointerType !== "mouse") return;      // a finger has no hover
    this._setHovered(this.headsAt(...this._point(e))[0] || null);
  }

  _setHovered(head) {
    if (head === this.hovered) return;
    this.hovered = head;
    const ring = this.els.ring;
    if (ring) {
      ring.hidden = !head;
      if (head) putAround(ring, head, 4);
    }
    this.els.paper.classList.toggle("on-note", Boolean(head));
    if (this.on.hover) this.on.hover(head);
  }

  /** Put a ring around the heads of a note, until another one is picked (null: none). */
  setPicked(id) {
    if (id === this.picked) return;
    this.picked = id;
    this._ringPicked();
  }

  _ringPicked() {
    for (const ring of this.els.paper.querySelectorAll(".note-ring.picked")) ring.remove();
    if (this.picked == null) return;
    for (const head of this.headsOf(this.picked)) {
      const ring = document.createElement("div");
      ring.className = "note-ring picked";
      putAround(ring, head, 6);
      this.els.paper.append(ring);
    }
  }

  /**
   * Tint the heads of some notes: a Map of ids to "L", "R" or "removed". Those that were
   * "corrected" and those that are "awaited" by somebody who practises don't know of
   * each other. A head that is both is awaited.
   */
  setMarks(marks, what) {
    this.marks[what] = marks;
    this._applyMarks();
  }

  _applyMarks() {
    const { corrected, awaited } = this.marks;
    for (const bar of this.bars) {
      if (!bar) continue;
      for (const head of bar.heads) {
        const color = MARK_COLOR[awaited.get(head.id) || corrected.get(head.id)] || "";
        if ((head.el.dataset.tint || "") === color) continue;
        head.el.dataset.tint = color;
        for (const shape of head.el.querySelectorAll("path")) {
          shape.style.fill = color;
          shape.style.stroke = color;
        }
      }
    }
  }

  /** The bar at a time, and how much of it is over. The last notes ring on after the last bar. */
  _barAt(time) {
    const times = this.measureTimes;                             // one more than there are bars: when the last one ends
    if (!times.length || time < times[0]) return [-1, 0];
    let lo = 0, hi = Math.max(0, times.length - 2);
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (times[mid] <= time) lo = mid; else hi = mid - 1;
    }
    const next = times[lo + 1] ?? times[lo] + 1;
    return [lo, clamp((time - times[lo]) / (next - times[lo]), 0, 1)];
  }

  /**
   * Where a moment is on the page: { index, part, x }, the bar, how much of it
   * is over, and how far along the line (null as long as nothing is drawn).
   * Null before the first bar.
   */
  place(time) {
    const [index, part] = this._barAt(time);
    if (index < 0) return null;
    const bar = this.bars[index];
    if (!bar) return { index, part, x: null };
    const rel = part * this.barLength;
    const a = bar.anchors;
    let k = 0;
    while (k < a.length - 2 && a[k + 1][0] <= rel) k++;
    const span = a[k + 1][0] - a[k][0];
    return { index, part, x: a[k][1] + (span > 0 ? ((rel - a[k][0]) / span) * (a[k + 1][1] - a[k][1]) : 0) };
  }

  /** Move the playhead to a time, and the page along with it. */
  setTime(time, playing) {
    const place = this.place(time), bar = place && this.bars[place.index];
    const { playhead, barCursor } = this.els;
    playhead.hidden = barCursor.hidden = !bar;
    if (bar) {
      playhead.style.transform = `translate(${place.x}px, ${bar.y - 8}px)`;
      if (place.index !== this.current) {
        this.current = place.index;
        barCursor.style.transform = `translate(${bar.x}px, ${bar.y - 8}px)`;
        barCursor.style.width = `${bar.w}px`;
        playhead.style.height = barCursor.style.height = `${bar.h + 16}px`;
      }
    }
    if (this.follower) this.follower.look(bar ? bar.line : -1, playing);
  }

  /** So many pixels at the lower end of the window onto the score lie under something. */
  cover(pixels) { this.follower.cover(pixels); }
  get covered() { return this.follower.covered; }

  /** So many pixels the paper is still going to move, on its way to somewhere. */
  get ahead() { return this.follower.ahead; }

  /** The line of the score a notehead is in: { top, bottom, … } in what is scrolled. */
  lineOf({ bar }) { return this.drawing.lines[this.bars[bar].line]; }

  /** Somebody has gone to another moment, or presses play: the score goes along, however it was scrolled. */
  jump() { this.follower.jump(); }

  _click(e) {
    if (!this.bars.length) return;
    const [x, y] = this._point(e);
    const heads = this._byFinger ? this.headsAt(x, y, FINGER) : this.headsAt(x, y).slice(0, 1);
    if (this.on.pick && this.on.pick(heads, { x, y })) return;   // a correction, not a jump
    for (let i = 0; i < this.bars.length; i++) {
      const bar = this.bars[i];
      if (!bar || x < bar.x || x > bar.x + bar.w || y < bar.y - 10 || y > bar.y + bar.h + 10) continue;
      const a = bar.anchors;
      let k = 0;
      while (k < a.length - 2 && a[k + 1][1] <= x) k++;
      const span = a[k + 1][1] - a[k][1];
      const rel = a[k][0] + (span > 0 ? clamp((x - a[k][1]) / span, 0, 1) * (a[k + 1][0] - a[k][0]) : 0);
      const start = this.measureTimes[i];
      const end = this.measureTimes[i + 1] ?? start;
      this.on.seek(start + (rel / this.barLength) * (end - start));
      return;
    }
  }

  // ---- printing --------------------------------------------------------
  // On screen the score is one endless strip; on paper it is A4 pages. The
  // switch hangs on the browser's own print events, so it also happens when
  // someone presses Ctrl/Cmd+P instead of the button, and the strip only
  // comes back once the browser has finished with the pages.
  _toPages() {
    if (this._paged || !this.xml || !engraverThere()) return;
    this._paged = true;
    this.follower.hide();
    // The pages are laid out to the width of the score's container, which
    // may be narrow or (while the piano roll has the room) not displayed at
    // all. This class shows it at the width of an A4 sheet meanwhile.
    document.documentElement.classList.add("printing");
    try {
      this._draw(toPaper);
    } catch (err) {
      console.error(err);
    }
  }

  _fromPages() {
    if (!this._paged) return;
    this._paged = false;
    document.documentElement.classList.remove("printing");
    this.els.host.replaceChildren(...(this.drawing ? this.drawing.nodes : []));
    // For a moment longer the browser counts with the width of the pages.
    // Observed anew, the paper's true size comes with the next frame.
    this._room.unobserve(this.els.wrap);
    this._room.observe(this.els.wrap);
  }

  /** Print the score (or save it as a PDF from the print dialog). */
  async print() {
    if (!this.xml) return;
    this._status("Preparing pages…");
    try {
      await loadEngraver();
      await new Promise((r) => setTimeout(r, 30));        // let the message paint
      this._toPages();
    } finally {
      this._status("");
    }
    await new Promise((r) => setTimeout(r, 60));
    window.print();
    // Many an app on a phone shows the page but can't print it, and then nobody says that it is
    // over. Where printing only begins now, "beforeprint" lays the pages out again.
    this._fromPages();
  }
}
