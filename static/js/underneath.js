// The video underneath the notes, shown for as long as somebody is looking for
// notes that are missing: closer, where the keys are narrow, and as far as the
// video goes.

import { $ } from "./util.js";
import { limitsOf } from "./edits.js";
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
