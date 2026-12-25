// What there is to see of a song's corrections as a whole: undo and redo, how many
// there are and what they come to, and a line that says what can be done or which
// note is picked. There is one of each. They are above the piano roll while that
// shows, and otherwise above the score: in the bar that corrects there or, as soon as
// there is something to undo, beside the button for it.

import { $, press } from "./util.js";
import { canRedo, canUndo, correct, isSaved, now, onCorrected, redo, undo } from "./corrections.js";
import { copyOf, countEdits, describeEdits } from "./edits.js";
import { fold } from "./fold.js";
import { shortcut } from "./keys.js";

const steps = $("fixes-steps"), fixes = $("fixes"), line = $("roll-line"), text = $("roll-line-text");
const benches = $("benches"), rollBar = $("roll-bar"), fixBar = $("fix-bar");
const panel = fold($("fixes-more"), $("fixes-panel"), { floating: true });

// ---- where they are --------------------------------------------------------------
let at = "roll";
// What comes in with the first correction takes its room from the line: nothing else moves.
const places = {
  roll() { $("add-notes").after(steps); $("doubts-open").after(fixes, line); },
  fix() { $("fix-lead").after(line, fixes, steps); },
  sheet() { $("fix-mode").after(steps, fixes); },
};

function settle() {
  const to = benches.dataset.view !== "sheet" ? "roll" : fixBar.hidden ? "sheet" : "fix";
  if (to === at) return;
  at = to;
  panel.close();
  const { activeElement } = document;
  places[at]();
  if (document.activeElement !== activeElement) activeElement.focus({ preventScroll: true });       // it was on one of them
  makeRoom();
  show();
}
const watch = new MutationObserver(settle);
watch.observe(benches, { attributeFilter: ["data-view"] });
watch.observe(fixBar, { attributeFilter: ["hidden"] });

// ---- the line --------------------------------------------------------------------
let advice = null, about = null;

function usual() {
  if (at === "fix") return $("fix-lead").textContent;
  if (!countEdits(now.edits)) return `${press()} a note to correct it`;
  return isSaved() ? "Saved with the song" : "";
}

/** What can be done just now; null goes back to the usual. */
export function hint(words) {
  advice = words;
  makeRoom();
}

/** The note that is picked, in words; null when none is. */
export function tellOf(words) {
  about = words;
  showLine();
}

function showLine() {
  const words = about ?? advice ?? usual();
  if (text.textContent !== words) text.textContent = words;              // it is read out whenever it changes
}

// What is usual is left out where there is no room for it. What can be done just now gets
// a row of its own then, above the notes and never on them, and keeps it while a note is told of.
function makeRoom() {
  rollBar.classList.remove("two-rows");
  if (advice) {
    text.textContent = advice;
    rollBar.classList.toggle("two-rows", text.offsetTop >= line.offsetTop + line.offsetHeight);
  }
  showLine();
}
const room = new ResizeObserver(() => { if (advice) makeRoom(); });
for (const el of [$("roll-pane"), $("doubts-open"), fixes, steps]) room.observe(el);

// ---- how many there are, back and forth -------------------------------------------
function show() {
  const count = countEdits(now.edits), counted = `${count} correction${count === 1 ? "" : "s"}`;
  fixes.hidden = !count;
  $("fixes-text").textContent = counted;
  $("fixes-number").textContent = String(count);
  $("fixes-more").setAttribute("aria-label", counted);
  $("fixes-what").textContent = `${describeEdits(now.edits)}. ${isSaved() ? "Saved with the song." : "Not saved yet."}`;
  $("fixes-undo").setAttribute("aria-disabled", String(!canUndo()));
  $("fixes-redo").setAttribute("aria-disabled", String(!canRedo()));
  steps.hidden = at === "sheet" && !canUndo() && !canRedo();
  showLine();
}
onCorrected(show);

$("fixes-undo").addEventListener("click", undo);
$("fixes-redo").addEventListener("click", redo);
$("fixes-clear").addEventListener("click", () => {
  correct(copyOf(null));
  $("fixes-undo").focus({ preventScroll: true });        // this button is gone, and that one takes it back
});
shortcut("Mod+z", "Undo", undo);
shortcut("Mod+Shift+z", "Redo", redo);
shortcut("Mod+y", null, (e) => (e.metaKey ? false : redo()));                  // as Windows has it
