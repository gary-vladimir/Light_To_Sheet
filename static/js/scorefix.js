// Correcting in the score: with "Correct notes" on, a click on a notehead moves
// that note to the other staff, or removes it. The head changes colour at once;
// the score itself is engraved again a moment later, so several notes can be
// fixed in a row and the page is redrawn once for all of them.

import { $ } from "./util.js";
import { correct, noteOf, now, onCorrected } from "./corrections.js";
import { asIn, copyOf, difference, remove, reshape } from "./edits.js";
import { shortcut } from "./keys.js";
import { on, player, sheet } from "./studio.js";
import { hideTip, showTip } from "./tip.js";

let fixing = false;
let tool = "hand";
let engraved = copyOf(null);           // the corrections the score on the page was written with

on("engraved", () => {
  engraved = copyOf(now.doc && now.doc.edits);
  mark();
});
onCorrected(mark);

/** Colour the heads that say something else than the notes do by now, and those that were given a hand. */
function mark() {
  const marks = new Map();
  if (fixing) for (const [id, hand] of Object.entries(now.edits.hands)) marks.set(Number(id), hand);
  for (const id of difference(engraved, now.edits)) {
    const note = noteOf(id);
    marks.set(id, !note || note.removed ? "removed" : note.hand);
  }
  sheet.setMarks(marks);
}

function setFixing(active) {
  if (fixing === active) return;
  fixing = active;
  $("fix-mode").setAttribute("aria-pressed", String(active));
  $("fix-bar").hidden = !active;
  $("paper").classList.toggle("fixing", active);
  mark();
  hideTip();
}

function setTool(name) {
  tool = name;
  $("fix-hand").setAttribute("aria-pressed", String(tool === "hand"));
  $("fix-remove").setAttribute("aria-pressed", String(tool === "remove"));
}

sheet.on.pick = (head) => {
  if (!fixing) return false;                             // not correcting: the click jumps there
  const note = noteOf(head.id);
  if (!note) return true;
  if (note.removed) correct(asIn(now.edits, engraved, note.id));
  else if (tool === "remove") correct(remove(now.edits, note.id));
  else correct(reshape(now.doc, now.edits, note.id, { hand: note.hand === "L" ? "R" : "L" }));
  hover(head);
  return true;
};

// The name of the note under the pointer, and what a click would do.
sheet.on.hover = hover;
function hover(head) {
  const note = head && noteOf(head.id);
  if (!note) { hideTip(); return; }
  const box = $("paper").getBoundingClientRect();
  const click = note.removed ? "Click to put it back"
    : tool === "remove" ? "Click to remove it"
    : `Click to move it to the ${note.hand === "L" ? "right" : "left"} hand`;
  showTip(note, box.left + head.x + head.w / 2, box.top + head.y, { hint: fixing ? click : "" });
}
$("paper-wrap").addEventListener("scroll", hideTip, { passive: true });
player.addEventListener("state", hideTip);               // the notes move on under the pointer
on("song", hideTip);

$("fix-mode").addEventListener("click", () => setFixing(!fixing));
$("fix-done").addEventListener("click", () => setFixing(false));
$("fix-hand").addEventListener("click", () => setTool("hand"));
$("fix-remove").addEventListener("click", () => setTool("remove"));
shortcut("Escape", null, () => setFixing(false), { when: () => fixing, anywhere: true });
on("leave", () => { setFixing(false); hideTip(); });
