// The falling notes behind the start screen: a few bars of a slow piece,
// looping. Purely decorative, so it stops for anyone who prefers no motion.

import { isBlack, reducedMotion } from "./util.js";

const R = "R", L = "L";
const n = (midi, start, dur, hand) => ({ midi, start, dur, hand });

// A simple arpeggiated figure in A major.
const SONG_SECONDS = 28;
const NOTES = [
  n(45, 0.00, 1.20, L), n(57, 1.20, 1.10, L), n(45, 2.40, 1.20, L), n(57, 3.60, 1.20, L),
  n(50, 4.80, 1.20, L), n(62, 6.00, 1.20, L), n(50, 7.18, 1.20, L), n(62, 8.38, 1.20, L),
  n(45, 9.60, 1.40, L), n(57, 11.00, 1.20, L), n(50, 12.20, 1.20, L), n(62, 13.40, 1.10, L),
  n(45, 14.50, 1.40, L), n(45, 15.80, 1.40, L), n(57, 17.20, 1.40, L), n(45, 18.60, 1.40, L),
  n(57, 20.00, 1.40, L), n(50, 21.40, 1.40, L), n(62, 22.80, 1.40, L), n(45, 24.20, 2.00, L),
  n(69, 0.00, 0.38, R), n(73, 0.40, 0.36, R), n(78, 0.78, 0.40, R), n(73, 1.20, 0.35, R),
  n(76, 1.58, 0.40, R), n(73, 2.00, 0.35, R), n(69, 2.40, 0.38, R), n(73, 2.80, 0.36, R),
  n(78, 3.18, 0.40, R), n(73, 3.60, 0.35, R), n(76, 3.98, 0.40, R), n(73, 4.40, 0.35, R),
  n(71, 4.80, 0.36, R), n(74, 5.18, 0.36, R), n(78, 5.56, 0.40, R), n(74, 5.98, 0.36, R),
  n(76, 6.36, 0.40, R), n(74, 6.78, 0.36, R), n(71, 7.18, 0.36, R), n(74, 7.56, 0.36, R),
  n(78, 7.94, 0.42, R), n(74, 8.38, 0.36, R), n(76, 8.76, 0.40, R), n(74, 9.18, 0.36, R),
  n(81, 9.60, 0.80, R), n(78, 10.50, 0.50, R), n(76, 11.10, 0.80, R), n(73, 12.00, 0.60, R),
  n(74, 12.70, 0.50, R), n(76, 13.30, 0.70, R), n(73, 14.10, 0.80, R), n(71, 15.00, 0.60, R),
  n(69, 15.80, 0.38, R), n(73, 16.20, 0.36, R), n(78, 16.58, 0.40, R), n(73, 17.00, 0.35, R),
  n(76, 17.38, 0.40, R), n(81, 17.82, 0.90, R), n(78, 18.80, 0.50, R), n(76, 19.40, 0.50, R),
  n(74, 20.00, 0.50, R), n(73, 20.60, 0.40, R), n(71, 21.10, 0.40, R), n(69, 21.60, 0.80, R),
  n(73, 22.60, 0.38, R), n(76, 23.00, 0.38, R), n(78, 23.40, 0.38, R), n(73, 23.80, 0.38, R),
  n(76, 24.20, 0.38, R), n(78, 24.60, 0.38, R), n(81, 25.10, 1.20, R),
].sort((a, b) => a.start - b.start);

const LOW = 36, HIGH = 96;          // C2..C7
const WINDOW = 3.0;                 // seconds of music visible above the keys
const COLOR = { R: "var(--right)", L: "var(--left)" };

export function startStage(beamsEl, keysEl) {
  const whites = [];
  for (let m = LOW; m <= HIGH; m++) if (!isBlack(m)) whites.push(m);
  const whiteW = 100 / whites.length;

  const place = (midi) => {
    if (!isBlack(midi)) return { left: whites.indexOf(midi) * whiteW, width: whiteW };
    return { left: whites.indexOf(midi - 1) * whiteW + whiteW * 0.68, width: whiteW * 0.62 };
  };

  const keyEls = new Map();
  for (const m of whites) {
    const el = document.createElement("div");
    el.className = "white-key";
    keysEl.appendChild(el);
    keyEls.set(m, el);
  }
  for (let m = LOW; m <= HIGH; m++) {
    if (!isBlack(m)) continue;
    const pos = place(m);
    const el = document.createElement("div");
    el.className = "black-key";
    el.style.left = `${pos.left}%`;
    el.style.width = `${pos.width}%`;
    keysEl.appendChild(el);
    keyEls.set(m, el);
  }

  const pool = new Map();
  let frame = 0, last = 0, time = 0, running = false;

  function draw() {
    const lit = new Map();
    const seen = new Set();
    for (const note of NOTES) {
      if (note.start + note.dur < time - 0.2 || note.start > time + WINDOW) continue;
      const id = `${note.start}:${note.midi}`;
      seen.add(id);
      let el = pool.get(id);
      if (!el) {
        el = document.createElement("div");
        el.className = "beam";
        const pos = place(note.midi);
        el.style.left = `${pos.left + pos.width * 0.05}%`;
        el.style.width = `${pos.width * 0.9}%`;
        el.style.height = `${(note.dur / WINDOW) * 100}%`;
        el.style.setProperty("--beam-color", COLOR[note.hand]);
        beamsEl.appendChild(el);
        pool.set(id, el);
      }
      el.style.bottom = `${((note.start - time) / WINDOW) * 100}%`;
      if (note.start <= time && note.start + note.dur > time) lit.set(note.midi, note.hand);
    }
    for (const [id, el] of pool) {
      if (!seen.has(id)) { el.remove(); pool.delete(id); }
    }
    for (const [m, el] of keyEls) {
      const hand = lit.get(m);
      el.classList.toggle("lit", !!hand);
      if (hand) el.style.setProperty("--key-color", COLOR[hand]);
    }
  }

  function tick(now) {
    if (!running) return;
    if (!last) last = now;
    time = (time + Math.min(0.1, (now - last) / 1000)) % SONG_SECONDS;
    last = now;
    draw();
    frame = requestAnimationFrame(tick);
  }

  return {
    start() {
      if (running) return;
      if (reducedMotion()) { time = 9.7; draw(); return; }    // a still frame
      running = true;
      last = 0;
      frame = requestAnimationFrame(tick);
    },
    stop() {
      running = false;
      cancelAnimationFrame(frame);
    },
  };
}
