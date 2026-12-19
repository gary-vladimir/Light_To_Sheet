// The score: MusicXML engraved by OpenSheetMusicDisplay, with a playhead that
// follows playback and bars you can click to jump to.

import { clamp } from "./util.js";

const OSMD_URL = "https://cdn.jsdelivr.net/npm/opensheetmusicdisplay@1.9.0/build/opensheetmusicdisplay.min.js";
let osmdLoading = null;

function loadOsmd() {
  if (window.opensheetmusicdisplay) return Promise.resolve();
  if (!osmdLoading) {
    osmdLoading = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = OSMD_URL;
      script.onload = resolve;
      script.onerror = () => { osmdLoading = null; reject(new Error("notation renderer unavailable")); };
      document.head.appendChild(script);
    });
  }
  return osmdLoading;
}

export class SheetView {
  /**
   * @param els { host, paper, wrap, status, playhead, barCursor }
   * @param onSeek called with a time in seconds when a bar is clicked
   */
  constructor(els, onSeek) {
    this.els = els;
    this.onSeek = onSeek;
    this.osmd = null;
    this.xml = "";
    this.measureTimes = [];
    this.barLength = 1;            // in whole notes
    this.bars = [];                // [{x, y, w, h, anchors: [[rel, x], ...]}]
    this.current = -1;
    this._generation = 0;

    els.paper.addEventListener("click", (e) => this._click(e));
    let width = els.wrap.clientWidth;
    new ResizeObserver(() => {
      const next = els.wrap.clientWidth;
      if (!this.osmd || Math.abs(next - width) < 24 || !next) return;
      width = next;
      clearTimeout(this._resizeTimer);
      this._resizeTimer = setTimeout(() => this._render(), 250);
    }).observe(els.wrap);
  }

  /** Engrave a score. measureTimes[i] is when bar i starts, in seconds. */
  async show(xml, music) {
    const generation = ++this._generation;
    this.xml = xml;
    this.measureTimes = music.measure_times || [];
    const [num, den] = music.time_signature || [4, 4];
    this.barLength = num / den;
    this._status("Engraving…");
    this.els.playhead.hidden = true;
    this.els.barCursor.hidden = true;
    try {
      await loadOsmd();
      if (generation !== this._generation) return;
      if (!this.osmd) {
        this.osmd = new window.opensheetmusicdisplay.OpenSheetMusicDisplay(this.els.host, {
          backend: "svg",
          autoResize: false,
          autoBeam: false,
          drawTitle: true,
          drawSubtitle: false,
          drawComposer: false,
          drawLyricist: false,
          drawPartNames: false,
          drawMeasureNumbers: true,
          drawingParameters: "compacttight",
          pageFormat: "Endless",
        });
      }
      await this.osmd.load(xml);
      if (generation !== this._generation) return;
      // Yield once so "Engraving…" paints before the (synchronous) layout.
      await new Promise((r) => setTimeout(r, 30));
      this._render();
    } catch (err) {
      console.error(err);
      if (generation !== this._generation) return;
      this._status(
        "The score couldn't be drawn here. Download the MusicXML file and open it in MuseScore or any notation app.",
        true);
    }
  }

  clear() {
    this._generation++;
    this.bars = [];
    this.els.host.innerHTML = "";
    this.osmd = null;
    this._status("");
  }

  _status(text, isError = false) {
    this.els.status.textContent = text;
    this.els.status.hidden = !text;
    this.els.status.classList.toggle("error", isError);
  }

  _render() {
    const width = this.els.host.clientWidth || 800;
    this.osmd.zoom = clamp(width / 1050, 0.5, 1.0);
    this.osmd.render();
    this._status("");
    this._measure();
    this.current = -1;
  }

  /** Read back where every bar and every note column ended up. */
  _measure() {
    this.bars = [];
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
        if (!staves.length) { this.bars.push(null); continue; }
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
        this.bars.push({ x, y, w, h, anchors: unique });
      }
    } catch (err) {
      console.warn("Could not read the score layout; the playhead is off.", err);
      this.bars = [];
    }
  }

  _barAt(time) {
    const times = this.measureTimes;
    if (!times.length || time < times[0]) return [-1, 0];
    let lo = 0, hi = times.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (times[mid] <= time) lo = mid; else hi = mid - 1;
    }
    const next = times[lo + 1] ?? times[lo] + 1;
    return [lo, clamp((time - times[lo]) / (next - times[lo]), 0, 1)];
  }

  /** Move the playhead to a time; scrolls the page along while playing. */
  setTime(time, follow) {
    const [index, fraction] = this._barAt(time);
    const bar = this.bars[index];
    const { playhead, barCursor, wrap } = this.els;
    if (!bar) {
      playhead.hidden = true;
      barCursor.hidden = true;
      return;
    }
    const rel = fraction * this.barLength;
    const a = bar.anchors;
    let k = 0;
    while (k < a.length - 2 && a[k + 1][0] <= rel) k++;
    const span = a[k + 1][0] - a[k][0];
    const x = a[k][1] + (span > 0 ? ((rel - a[k][0]) / span) * (a[k + 1][1] - a[k][1]) : 0);

    playhead.hidden = false;
    playhead.style.transform = `translate(${x}px, ${bar.y - 8}px)`;
    playhead.style.height = `${bar.h + 16}px`;
    if (index !== this.current) {
      this.current = index;
      barCursor.hidden = false;
      barCursor.style.transform = `translate(${bar.x}px, ${bar.y - 8}px)`;
      barCursor.style.width = `${bar.w}px`;
      barCursor.style.height = `${bar.h + 16}px`;
      if (follow) {
        const top = bar.y + this.els.paper.offsetTop;      // paper -> scroll container
        const visibleTop = wrap.scrollTop, visibleBottom = visibleTop + wrap.clientHeight;
        if (top < visibleTop + 20 || top + bar.h + 40 > visibleBottom) {
          wrap.scrollTo({ top: Math.max(top - 60, 0), behavior: "smooth" });
        }
      }
    }
  }

  _click(e) {
    if (!this.bars.length) return;
    const rect = this.els.paper.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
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
      this.onSeek(start + (rel / this.barLength) * (end - start));
      return;
    }
  }

  /** Lay the score out on pages, print, then go back to the scrolling view. */
  async print() {
    if (!this.osmd) return;
    this._status("Preparing pages…");
    await new Promise((r) => setTimeout(r, 30));
    try {
      this.osmd.setPageFormat("A4_P");
      this.osmd.zoom = 0.72;
      this.osmd.render();
      this._status("");
      this.els.playhead.hidden = true;
      this.els.barCursor.hidden = true;
      await new Promise((r) => setTimeout(r, 60));
      window.print();
    } finally {
      this.osmd.setPageFormat("Endless");
      this._render();
    }
  }
}
