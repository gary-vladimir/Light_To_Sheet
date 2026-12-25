// The bar at the bottom: play, the clock, repeating a passage, the metronome,
// speed, volume and which hands are heard.

import { $, clamp, clock } from "./util.js";
import { barAt, barsIn, barSpan, barStarts, countBars, loopPieces } from "./bars.js";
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
// The same bar has another number once the tempo, the time signature or the bar lines have
// been put right. So it is the passage that is remembered, as it was chosen: in seconds.
const loop = { passage: null, from: 1, to: 4 };      // and the bars it is just now, counted from 1

/** Make the player repeat these bars. */
function applyLoop() {
  const doc = currentDoc();
  $("loop").setAttribute("aria-pressed", String(Boolean(loop.passage)));
  $("loop-range").hidden = !loop.passage;
  if (!loop.passage) { player.setLoop(null); return; }
  for (const [id, value] of [["loop-from", loop.from], ["loop-to", loop.to]]) {
    $(id).max = String(countBars(doc));
    $(id).value = String(value);
  }
  const [start, end] = barSpan(doc, loop.from, loop.to, player.end);
  player.setLoop([Math.max(start, player.start), end]);
}

/** Repeat these bars (counted from 1). */
export function loopBars(from, to) {
  const doc = currentDoc(), bars = countBars(doc);
  if (!bars) return;
  loop.from = clamp(Math.round(from) || 1, 1, bars);
  loop.to = clamp(Math.round(to) || loop.from, loop.from, bars);
  loop.passage = barSpan(doc, loop.from, loop.to, player.end);
  applyLoop();
}

export function endLoop() {
  loop.passage = null;
  applyLoop();
}

/** The bars that are being repeated: [first, last], counted from 0, or null. */
export const loopedBars = () => (player.loop ? [loop.from - 1, loop.to - 1] : null);

/**
 * The passage that was chosen to be repeated, or null. It stays the same array while
 * the notation changes and its bars get other numbers; another choice is another array.
 */
export const loopedPassage = () => loop.passage;

export function toggleLoop() {
  if (loop.passage) return endLoop();
  // Four bars, starting with the one being played.
  const bar = currentDoc() ? barAt(barStarts(currentDoc()), player.time) + 1 : 1;
  loopBars(bar, bar + 3);
}

on("open", () => { loop.passage = null; });
on("song", (doc) => {                                // opened, or changed: the same music, whatever bars that is now
  if (loop.passage) [loop.from, loop.to] = barsIn(barStarts(doc), loop.passage).map((bar) => bar + 1);
  applyLoop();
});
$("loop").addEventListener("click", toggleLoop);
$("loop-from").addEventListener("change", () => {
  const from = Number($("loop-from").value) || loop.from;                  // emptied: as it was
  loopBars(from, Math.max(loop.to, from));
});
$("loop-to").addEventListener("change", () => {
  const to = Number($("loop-to").value) || loop.to;
  loopBars(Math.min(loop.from, to), to);
});
shortcut("l", "Loop", toggleLoop);

// They are marked in the score, a little beyond its staves above and below.
const BEYOND = 8;
function markLoop() {
  // By the bar lines of the score on the page, which may still be the one before a change.
  const pieces = player.loop ? loopPieces(sheet.bars, barsIn(sheet.measureTimes, player.loop)) : [];
  $("loop-marks").replaceChildren(...pieces.map(({ x, y, w, h, begins, ends }) => {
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
