// The video underneath the notes: showing it for as long as somebody is looking
// for notes that are missing (closer, where the keys are narrow, and as far as
// the video goes), and seeing the blocks in it.

import { $, isBlack } from "./util.js";
import { limitsOf } from "./edits.js";
import { alike, blockAround, handOfColour, typical } from "./strip.js";
import { currentDoc, player, roll } from "./studio.js";

const NARROW = 11, WIDE = 16;          // pixels a white key has when it is time to look closer, and what it gets then

/** Show it. Returns a function that puts everything back as it was, except what was changed by hand meanwhile. */
export function underneath() {
  const box = $("xray"), shown = box.checked, whole = !roll.view;
  let touched = false;
  const onChange = () => { touched = true; };
  box.addEventListener("change", onChange);
  if (!box.disabled) show(true);
  if (currentDoc()) player.margin = [0, limitsOf(currentDoc()).to];

  const g = roll.geometry();
  const closer = whole && g.w > 0 && g.w / roll.whites < NARROW;
  if (closer) {
    const x = middle(g);
    roll.zoom(roll.whites / (g.w / WIDE), { x, y: g.laneH }, { dx: g.w / 2 - x });
  }
  return () => {
    box.removeEventListener("change", onChange);
    if (!touched) show(shown);
    if (closer) roll.zoomOut();
    player.margin = null;
    player.seek(player.time);                            // back into the song, if it was left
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
