// The bar at the bottom: play, the clock, repeating a passage, the metronome,
// speed, volume and which hands are heard.

import { $, clamp, clock } from "./util.js";
import { shortcut } from "./keys.js";
import { currentDoc, on, player } from "./studio.js";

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
shortcut("ArrowRight", "On two seconds", () => player.seek(player.time + 2));
shortcut("Home", "Back to the start", () => player.seek(player.start));

// ---- repeating a few bars -------------------------------------------
const loop = { on: false, from: 1, to: 4 };          // bars, counted from 1

function barTimes() {
  const doc = currentDoc();
  return (doc && doc.music.measure_times) || [];
}

/** Make the player repeat the chosen bars (or stop repeating). */
function applyLoop() {
  const times = barTimes();
  const active = loop.on && times.length > 0;
  $("loop").setAttribute("aria-pressed", String(active));
  $("loop-range").hidden = !active;
  if (!active) { player.setLoop(null); return; }
  loop.from = clamp(Math.round(loop.from) || 1, 1, times.length);
  loop.to = clamp(Math.round(loop.to) || loop.from, loop.from, times.length);
  for (const [id, value] of [["loop-from", loop.from], ["loop-to", loop.to]]) {
    $(id).max = String(times.length);
    $(id).value = String(value);
  }
  const start = Math.max(times[loop.from - 1], player.start);
  const end = loop.to < times.length ? times[loop.to] : player.end;
  player.setLoop([start, end]);
}

/** Repeat these bars (counted from 1). */
export function loopBars(from, to) {
  Object.assign(loop, { on: true, from, to });
  applyLoop();
}

export function toggleLoop() {
  if (loop.on) {
    loop.on = false;
    applyLoop();
    return;
  }
  // Four bars, starting with the one being played.
  const times = barTimes();
  let bar = 1;
  for (let i = 0; i < times.length; i++) if (times[i] <= player.time + 0.01) bar = i + 1;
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
shortcut("l", "Repeat a few bars", toggleLoop);

// ---- metronome ------------------------------------------------------
function toggleMetronome() {
  player.setMetronome(!player.metronome);
  $("metronome").setAttribute("aria-pressed", String(player.metronome));
}
$("metronome").addEventListener("click", toggleMetronome);
shortcut("m", "Tick on every beat", toggleMetronome);
