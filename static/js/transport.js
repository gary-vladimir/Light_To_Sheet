// The bar at the bottom: play, the clock, repeating a passage, the metronome,
// speed, volume and which hands are heard.

import { $, clamp, clock } from "./util.js";
import { barAt, barSpan, barStarts, countBars, loopPieces } from "./bars.js";
import { shortcut } from "./keys.js";
import { currentDoc, on, player, sheet } from "./studio.js";

// ---- play and the clock ---------------------------------------------
function syncPlayButton() {
  $("play-icon").setAttribute("d", player.playing ? "M6 4h4v16H6zM14 4h4v16h-4z" : "M7 4l14 8-14 8z");
  $("play").setAttribute("aria-label", player.playing ? "Pause" : "Play");
}
$("play").addEventListener("click", () => player.toggle());
for (const type of ["state", "seek", "ended"]) player.addEventListener(type, syncPlayButton);

on("song", () => { $("t-end").textContent = clock(player.duration); });
on("frame", (time) => { $("t-now").textContent = clock(time - player.start); });

$("speed").addEventListener("change", () => player.setRate(Number($("speed").value)));

/** Play at this speed: 0.5, 0.75 or 1. */
export function setSpeed(rate) {
  $("speed").value = String(rate);
  $("speed").dispatchEvent(new Event("change"));
}

$("volume").addEventListener("input", () => player.setVolume(Number($("volume").value)));
for (const hand of ["L", "R"]) {
  $(`hand-${hand}`).addEventListener("click", (e) => {
    const heard = e.currentTarget.getAttribute("aria-pressed") !== "true";
    e.currentTarget.setAttribute("aria-pressed", String(heard));
    player.setHand(hand, heard);
  });
}

shortcut("Space", "Play or pause", () => player.toggle());
shortcut("ArrowLeft", "Back two seconds", () => player.seek(player.time - 2));
shortcut("ArrowRight", "Forward two seconds", () => player.seek(player.time + 2));
shortcut("Home", "Back to the start", () => player.seek(player.start));

// ---- repeating a few bars -------------------------------------------
const loop = { on: false, from: 1, to: 4 };          // bars, counted from 1

/** Make the player repeat the chosen bars (or stop repeating). */
function applyLoop() {
  const doc = currentDoc(), bars = doc ? countBars(doc) : 0;
  const active = loop.on && bars > 0;
  $("loop").setAttribute("aria-pressed", String(active));
  $("loop-range").hidden = !active;
  if (!active) { player.setLoop(null); return; }
  loop.from = clamp(Math.round(loop.from) || 1, 1, bars);
  loop.to = clamp(Math.round(loop.to) || loop.from, loop.from, bars);
  for (const [id, value] of [["loop-from", loop.from], ["loop-to", loop.to]]) {
    $(id).max = String(bars);
    $(id).value = String(value);
  }
  const [start, end] = barSpan(doc, loop.from, loop.to, player.end);
  player.setLoop([Math.max(start, player.start), end]);
}

/** Repeat these bars (counted from 1). */
export function loopBars(from, to) {
  Object.assign(loop, { on: true, from, to });
  applyLoop();
}

export function endLoop() {
  loop.on = false;
  applyLoop();
}

/** The bars that are being repeated: [first, last], counted from 0, or null. */
export const loopedBars = () => (player.loop ? [loop.from - 1, loop.to - 1] : null);

export function toggleLoop() {
  if (loop.on) return endLoop();
  // Four bars, starting with the one being played.
  const bar = currentDoc() ? barAt(barStarts(currentDoc()), player.time) + 1 : 1;
  loopBars(bar, bar + 3);
}

on("open", () => { loop.on = false; });
on("song", applyLoop);                               // loading the notes again ended the repeat
$("loop").addEventListener("click", toggleLoop);
$("loop-from").addEventListener("change", () => {
  loop.from = Number($("loop-from").value);
  loop.to = Math.max(loop.to, loop.from);
  applyLoop();
});
$("loop-to").addEventListener("change", () => {
  loop.to = Number($("loop-to").value);
  loop.from = Math.min(loop.from, loop.to) || 1;
  applyLoop();
});
shortcut("l", "Loop", toggleLoop);

// They are marked in the score, a little beyond its staves above and below.
const BEYOND = 8;
function markLoop() {
  const range = loopedBars();
  $("loop-marks").replaceChildren(...(range ? loopPieces(sheet.bars, range) : []).map(({ x, y, w, h, begins, ends }) => {
    const mark = document.createElement("div");
    mark.className = `loop-mark${begins ? " begins" : ""}${ends ? " ends" : ""}`;
    mark.style.transform = `translate(${x}px, ${y - BEYOND}px)`;
    mark.style.width = `${w}px`;
    mark.style.height = `${h + 2 * BEYOND}px`;
    return mark;
  }));
}
player.addEventListener("loop", markLoop);
on("drawn", markLoop);

// ---- metronome ------------------------------------------------------
function toggleMetronome() {
  player.setMetronome(!player.metronome);
  $("metronome").setAttribute("aria-pressed", String(player.metronome));
}
$("metronome").addEventListener("click", toggleMetronome);
shortcut("m", "Metronome", toggleMetronome);
