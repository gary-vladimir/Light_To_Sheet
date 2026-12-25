// The video underneath the notes: showing it for as long as somebody is looking
// for notes that are missing (closer, where there is little room, and as far as
// the video goes), and seeing the blocks in it.

import { $, clamp, isBlack } from "./util.js";
import { limitsOf } from "./edits.js";
import { currentView, showView, small } from "./layout.js";
import { alike, blockAround, handOfColour, typical } from "./strip.js";
import { currentDoc, player, roll, state } from "./studio.js";

const NARROW = 11, WIDE = 16;          // pixels a white key has when it is time to look closer, and what it gets then
const TALL = 90;                       // pixels a second has at least: at a quick pace half a beat is no more than a fifth of one

let standingIn = false;
/** Whether the roll is on the page only for as long as this lasts, instead of the score or beside it. */
export const isStandingIn = () => standingIn;

/**
 * Show it, and the roll if that is away. Returns a function that puts everything
 * back as it was, except what was changed by hand meanwhile. What has to do with
 * places on the roll waits until it has its new shape: that is what then is for.
 */
export function underneath(then = () => {}) {
  const box = $("xray"), shown = box.checked, view = currentView();
  let touched = false, over = false, lookAway = () => {};
  const onChange = () => { touched = true; };
  box.addEventListener("change", onChange);
  if (!box.disabled) show(true);
  if (currentDoc()) player.margin = [0, limitsOf(currentDoc()).to];
  showRoll();
  const now = currentView();
  standingIn = now !== view;
  // In a moment, when what else is on the page has made room for the roll.
  queueMicrotask(() => {
    if (over) return;
    lookAway = lookCloser();
    then();
  });
  return () => {
    over = true;
    standingIn = false;
    box.removeEventListener("change", onChange);
    if (!touched) show(shown);
    lookAway();
    if (now !== view && currentView() === now) showView(view);
    player.margin = null;
    player.seek(player.time);                            // back into the song, if it was left
  };
}

/** Have the roll in sight. Below the original video a small screen has no room for the score as well. */
function showRoll() {
  if (currentView() !== "sheet") return;
  const crowded = small.matches && $("benches").classList.contains("with-original");
  showView(crowded || $("tab-both").hidden ? "roll" : "both");
}

/** Make keys and notes large enough to be pointed at, unless somebody has seen to that. Returns what takes it back. */
function lookCloser() {
  const g = roll.geometry(), { window: seconds } = roll;
  const narrow = g.w / roll.whites < NARROW, low = g.pps < TALL;
  if (roll.view || g.laneH <= 0 || !(narrow || low)) return () => {};
  if (narrow) {
    const x = middle(g);
    roll.zoom(roll.whites / (g.w / WIDE), { x, y: g.laneH }, { dx: g.w / 2 - x });
  }
  if (low) roll.window = clamp(g.laneH / TALL, 1.2, roll.window);
  state.dirty = true;
  return () => {
    roll.zoomOut();
    roll.window = seconds;
  };
}

function show(on) {
  $("xray").checked = on;
  roll.setXray(on);
}

/** Where on the canvas the music is just now. */
function middle(g) {
  const near = roll.notes.filter((n) => n.end > g.time - 1 && n.start < g.time + roll.window);
  if (!near.length) return g.w / 2;
  return near.reduce((sum, n) => sum + g.blockX(n.midi)[0], 0) / near.length;
}

// ---- seeing what is in it ---------------------------------------------------
const AROUND = 8;                      // seconds looked at before and after, to know the empty lane

/** The block the video shows on a key at a moment, as { start, end, colour }; null without one, or without the video. */
export function blockAt(midi, t, notes) {
  if (!roll.xray) return null;
  const block = read(midi, t, notes);
  if (!block) return null;
  for (const next of [midi - 1, midi + 1]) {
    // What begins and ends with the note next door is that one's, and so is what is
    // cut off here and whole over there: white keys' blocks reach into black lanes.
    if (notes.some((n) => n.midi === next && Math.abs(n.start - block.start) < 0.05 && Math.abs(n.end - block.end) < 0.05)) return null;
    const other = block.uneven > 0.1 && read(next, t, notes);
    if (other && other.uneven < block.uneven / 2 && other.start < block.start + 0.05 && other.end > block.end - 0.05) return null;
  }
  // Between two of them that sound, both may reach in.
  const sounding = (key) => notes.some((n) => n.midi === key && n.start <= t && n.end > t);
  return isBlack(midi) && sounding(midi - 1) && sounding(midi + 1) ? null : block;
}

function read(midi, t, notes) {
  const lane = roll.laneOf(midi, t - AROUND, t + AROUND);
  if (!lane) return null;
  const near = notes.filter((n) => n.midi === midi && n.end > t - AROUND && n.start < t + AROUND);
  const known = (row) => near.some((n) => lane.from + row / lane.rate > n.start - 0.04 && lane.from + row / lane.rate < n.end + 0.03);
  const block = blockAround(lane.columns, (t - lane.from) * lane.rate - 0.5, known, () => usualColour(midi));
  // A dark gap in the smoke has two ends as well, but it is only what is behind everything.
  if (!block || alike(block.colour, usualColour(null))) return null;
  return { ...block, start: lane.from + block.first / lane.rate, end: lane.from + block.end / lane.rate };
}

const usualColours = new WeakMap();    // for each strip: key as detected -> the colour its lane has most of the time

/** The colour a lane has for most of the song. With null: the colour most of the strip has. */
function usualColour(midi) {
  if (!usualColours.has(roll.image)) usualColours.set(roll.image, new Map());
  const known = usualColours.get(roll.image), source = midi && midi - roll.transpose;
  if (!known.has(source)) known.set(source, typical(midi === null ? allOver() : roll.laneOf(midi, 0, Infinity).columns[1].filter((_, row) => row % 8 === 0)));
  return known.get(source);
}

/** Colours from all over the strip. */
function allOver() {
  const pen = Object.assign(document.createElement("canvas"), { width: 60, height: 240 }).getContext("2d");
  pen.imageSmoothingEnabled = false;
  pen.drawImage(roll.image, 0, 0, 60, 240);
  const { data } = pen.getImageData(0, 0, 60, 240);
  return Array.from({ length: data.length / 4 }, (_, i) => data.subarray(4 * i, 4 * i + 3));
}

/** The hand that has this colour in the video, going by the notes nearby. Null when the video doesn't tell. */
export function handAt(midi, block, notes) {
  if (currentDoc().music.hands_method !== "colour") return null;
  const samples = { L: [], R: [] };
  // Black keys have a darker shade of their own.
  const alike = notes.filter((n) => isBlack(n.midi) === isBlack(midi) && Math.abs(n.start - block.start) < 30)
    .sort((a, b) => Math.abs(a.start - block.start) - Math.abs(b.start - block.start));
  for (const n of alike) {
    if (samples[n.hand].length === 5) continue;
    const middle = (n.start + n.end) / 2, lane = roll.laneOf(n.midi, middle, middle + 0.001);
    if (lane) samples[n.hand].push(lane.columns[1][0]);
  }
  return handOfColour(block.colour, samples);
}
