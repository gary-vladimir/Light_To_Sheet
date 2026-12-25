// The video underneath the notes: showing it for as long as somebody is looking
// for notes that are missing (closer, where the keys are narrow, and as far as
// the video goes), and seeing the blocks in it.

import { $, isBlack } from "./util.js";
import { limitsOf } from "./edits.js";
import { blockAround, handOfColour } from "./strip.js";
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
  const next = notes.filter((n) => Math.abs(n.midi - midi) === 1);
  // Between two white keys that sound, their blocks may meet in the lane of the black one.
  const sounding = (key) => next.some((n) => n.midi === key && n.start <= t && n.end > t);
  if (!roll.xray || (isBlack(midi) && sounding(midi - 1) && sounding(midi + 1))) return null;
  const lane = roll.laneOf(midi, t - AROUND, t + AROUND);
  if (!lane) return null;
  const near = notes.filter((n) => n.midi === midi && n.end > t - AROUND && n.start < t + AROUND);
  const known = (row) => near.some((n) => lane.from + row / lane.rate > n.start - 0.04 && lane.from + row / lane.rate < n.end + 0.03);
  const block = blockAround(lane.columns, (t - lane.from) * lane.rate - 0.5, known);
  if (!block) return null;
  const start = lane.from + block.first / lane.rate, end = lane.from + block.end / lane.rate;
  // Exactly as long as the note next door: it is that one's block, reaching over.
  if (next.some((n) => Math.abs(n.start - start) < 0.05 && Math.abs(n.end - end) < 0.05)) return null;
  return { start, end, colour: block.colour };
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
