// What the studio shows: the piano roll, the score, or (with room) both.

import { $ } from "./util.js";
import { roll, state } from "./studio.js";

for (const tab of document.querySelectorAll(".view-switch button")) {
  tab.addEventListener("click", () => {
    $("benches").dataset.view = tab.dataset.view;
    for (const other of document.querySelectorAll(".view-switch button")) {
      other.setAttribute("aria-selected", String(other === tab));
    }
    roll.resize();
    state.dirty = true;
  });
}
