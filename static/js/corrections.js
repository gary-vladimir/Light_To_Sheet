// Correcting what the engine read. A note can be moved to the other hand or
// taken out, from the piano roll (pick it, choose) or in the score itself.
// Corrections are kept with the song and applied before the music is worked
// out, so the score, the MIDI file and playback all follow.

import { $, clamp, midiName } from "./util.js";
import { explain } from "./scenes.js";
import { shortcut } from "./keys.js";
import { currentDoc, on, player, roll, sheet, state, update } from "./studio.js";
import { hideTip, showTip } from "./tip.js";

let notesById = new Map();

/** A copy of the corrections in force, to change and hand to applyEdits. */
export function currentEdits() {
  const doc = currentDoc();
  const edits = (doc && doc.edits) || {};
  return { deleted: [...(edits.deleted || [])], hands: { ...(edits.hands || {}) } };
}

/** Send a set of corrections to the server and show the song with them. */
export async function applyEdits(edits, remember = true) {
  if (!currentDoc()) return;
  const before = currentEdits();
  noteMenu.classList.add("busy");
  try {
    await update({ edits }, () => { if (remember) state.history.push(before); });
  } catch (err) {
    alert(explain(err)[0]);
  } finally {
    noteMenu.classList.remove("busy");
    closeNoteMenu();
  }
}

function undoFix() {
  if (state.history.length) applyEdits(state.history.pop(), false);
}

/** Put a note in a hand, in a set of corrections (dropping the entry if the engine agrees). */
function setHand(edits, note, hand) {
  const engine = note.auto_hand || note.hand;        // what the engine chose by itself
  if (hand === engine) delete edits.hands[note.id];
  else edits.hands[note.id] = hand;
}

function showFixes(doc) {
  const edits = doc.edits || {};
  const count = (edits.deleted || []).length + Object.keys(edits.hands || {}).length;
  const touch = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
  const counted = `${count} correction${count === 1 ? "" : "s"}`;
  $("fixes-text").textContent = count ? counted : `${touch ? "Tap" : "Click"} a note to correct it`;
  $("fixes").classList.toggle("active", count > 0);
  $("fix-count").textContent = count ? counted : "";
  for (const id of ["fixes-undo", "fix-undo"]) $(id).hidden = !state.history.length;
  for (const id of ["fixes-clear", "fix-clear"]) $(id).hidden = !count;
}

on("open", () => {
  fixing.pending.clear();
  clearTimeout(fixing.timer);
});
on("song", (doc) => {
  notesById = new Map((doc.notes || []).filter((n) => n.id != null).map((n) => [n.id, n]));
  showFixes(doc);
  closeNoteMenu();
  hideTip();
});
on("engraved", () => markScore());
on("leave", () => {
  closeNoteMenu();
  setFixing(false);
  hideTip();
});
for (const id of ["fixes-undo", "fix-undo"]) $(id).addEventListener("click", undoFix);
for (const id of ["fixes-clear", "fix-clear"]) {
  $(id).addEventListener("click", () => applyEdits({ deleted: [], hands: {} }));
}
shortcut("Mod+z", "Undo a correction", undoFix);

// ---- in the piano roll: pick a note, choose what to do ------------------
const noteMenu = $("note-menu");
let picked = null;

roll.onPick = pickNote;
function pickNote(note, point) {
  if (!note || note.id == null || !point) { closeNoteMenu(); return; }
  hideTip();
  picked = note;
  roll.select(note.id);
  $("note-menu-title").textContent = note.removed
    ? `${midiName(note.midi)}, removed`
    : `${midiName(note.midi)}, ${note.hand === "L" ? "left" : "right"} hand`;
  $("note-hand").hidden = Boolean(note.removed);
  $("note-hand").textContent = note.hand === "L" ? "Move to the right hand" : "Move to the left hand";
  $("note-remove").textContent = note.removed ? "Put this note back" : "Remove this note";
  noteMenu.hidden = false;

  // Under the pointer if there is room, above it otherwise.
  const pane = $("roll-pane"), y = $("roll").offsetTop + point.y;
  const w = noteMenu.offsetWidth, h = noteMenu.offsetHeight;
  let top = y + 14;
  if (top + h > pane.clientHeight - 8) top = Math.max(8, y - h - 14);
  noteMenu.style.left = `${clamp(point.x - w / 2, 8, Math.max(8, pane.clientWidth - w - 8))}px`;
  noteMenu.style.top = `${top}px`;
  (note.removed ? $("note-remove") : $("note-hand")).focus({ preventScroll: true });
}

function closeNoteMenu() {
  if (noteMenu.hidden) return;
  noteMenu.hidden = true;
  picked = null;
  roll.select(null);
}

$("note-hand").addEventListener("click", () => {
  if (!picked) return;
  const edits = currentEdits();
  setHand(edits, picked, picked.hand === "L" ? "R" : "L");
  applyEdits(edits);
});
$("note-remove").addEventListener("click", () => {
  if (!picked) return;
  const edits = currentEdits();
  if (picked.removed) {
    edits.deleted = edits.deleted.filter((id) => id !== picked.id);
  } else {
    edits.deleted.push(picked.id);
    delete edits.hands[picked.id];
  }
  applyEdits(edits);
});
document.addEventListener("pointerdown", (e) => {
  if (!noteMenu.hidden && !noteMenu.contains(e.target) && e.target !== $("roll")) closeNoteMenu();
});

// ---- in the score: click a notehead -------------------------------------
// With "Correct notes" on, a click on a notehead moves that note to the other
// staff (or removes it). The head changes colour at once; the score itself
// is engraved again a moment later, so several notes can be fixed in a row
// and the page is redrawn once for all of them.
const fixing = { on: false, tool: "hand", pending: new Map(), timer: 0, busy: false };
const SETTLE_MS = 900;

function markScore() {
  const marks = new Map();
  if (fixing.on) {
    // Notes already moved by hand keep their colour while correcting.
    for (const [id, hand] of Object.entries(currentEdits().hands)) marks.set(Number(id), hand);
  }
  for (const [id, to] of fixing.pending) marks.set(id, to);
  sheet.setMarks(marks);
}

function setFixing(active) {
  if (fixing.on === active) return;
  fixing.on = active;
  $("fix-mode").setAttribute("aria-pressed", String(active));
  $("fix-bar").hidden = !active;
  $("paper").classList.toggle("fixing", active);
  if (!active) settleFixes();
  markScore();
  hideTip();
}

function setFixTool(tool) {
  fixing.tool = tool;
  $("fix-hand").setAttribute("aria-pressed", String(tool === "hand"));
  $("fix-remove").setAttribute("aria-pressed", String(tool === "remove"));
}

sheet.on.pick = pickInScore;
function pickInScore(head) {
  if (!fixing.on) return false;                    // not correcting: the click jumps there
  const note = notesById.get(head.id);
  if (!note || fixing.busy) return true;
  if (fixing.pending.has(head.id)) fixing.pending.delete(head.id);
  else fixing.pending.set(head.id, fixing.tool === "remove" ? "removed" : note.hand === "L" ? "R" : "L");
  markScore();
  hoverInScore(head);
  clearTimeout(fixing.timer);
  fixing.timer = setTimeout(settleFixes, SETTLE_MS);
  return true;
}

/** Send the clicks made so far and engrave the score again. */
async function settleFixes() {
  clearTimeout(fixing.timer);
  if (!fixing.pending.size || fixing.busy) return;
  const edits = currentEdits();
  for (const [id, to] of fixing.pending) {
    const note = notesById.get(id);
    if (!note) continue;
    if (to === "removed") {
      if (!edits.deleted.includes(id)) edits.deleted.push(id);
      delete edits.hands[id];
    } else {
      setHand(edits, note, to);
    }
  }
  fixing.busy = true;
  try {
    await applyEdits(edits);
  } finally {
    fixing.pending.clear();
    fixing.busy = false;
    markScore();
  }
}

$("fix-mode").addEventListener("click", () => setFixing(!fixing.on));
$("fix-done").addEventListener("click", () => setFixing(false));
$("fix-hand").addEventListener("click", () => setFixTool("hand"));
$("fix-remove").addEventListener("click", () => setFixTool("remove"));

// Esc closes the note's menu first, then stops correcting.
shortcut("Escape", null, () => setFixing(false), { when: () => fixing.on, anywhere: true });
shortcut("Escape", null, () => { closeNoteMenu(); $("roll").focus(); }, { when: () => !noteMenu.hidden, anywhere: true });

// ---- the name of the note under the pointer -----------------------------
roll.onHover = (note, event) => {
  if (!note || !noteMenu.hidden) { hideTip(); return; }
  showTip(note, event.clientX, event.clientY);
};

sheet.on.hover = hoverInScore;
function hoverInScore(head) {
  const note = head && notesById.get(head.id);
  if (!note) { hideTip(); return; }
  const box = $("paper").getBoundingClientRect();
  let shown = note, hint = "";
  if (fixing.on) {
    const pending = fixing.pending.get(head.id);
    if (pending) {
      shown = pending === "removed" ? { ...note, removed: true } : { ...note, hand: pending };
      hint = "Click again to leave it as it was";
    } else if (fixing.tool === "remove") {
      hint = "Click to remove it";
    } else {
      hint = `Click to move it to the ${note.hand === "L" ? "right" : "left"} hand`;
    }
  }
  showTip(shown, box.left + head.x + head.w / 2, box.top + head.y, hint);
}
$("paper-wrap").addEventListener("scroll", hideTip, { passive: true });
player.addEventListener("state", hideTip);            // the notes move on under the pointer
