// Writing notes into the piano roll: adding one that was missed, and moving or
// stretching one that was read wrongly.

import { closeMenu, letGo, openMenu, pick, sound } from "./notemenu.js";
import { player, roll } from "./studio.js";
import { hideTip, showTip } from "./tip.js";
import "./scorefix.js";

roll.onKey = (midi) => player.strike(midi);

roll.onPick = (note) => {
  if (!note) { letGo(); return; }
  if (note.id == null) return;                            // a song from before notes could be corrected
  pick(note);
  if (!note.removed) sound(note.midi);
};

roll.onHover = (note, event) => {
  if (note) showTip(note, event.clientX, event.clientY); else hideTip();
};
