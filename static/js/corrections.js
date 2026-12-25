// The corrections of the open song: showing what is in force. A change is seen
// at once, in the piano roll, in what is played and in the overview; the score
// follows when nobody is in the middle of something. Undo and redo, and how all
// of it gets to the server and comes together with what was corrected on another
// device, is in draft.js; a line over the roll says what there is to know of that.
//
// Whoever corrects something looks up what is in force (now), makes a new set
// of corrections from it with edits.js, and hands that to correct().

import { updateJob } from "./api.js";
import { $, press } from "./util.js";
import { Draft } from "./draft.js";
import { copyOf, corrected, countEdits, describeEdits, openDoubts, removedNotes } from "./edits.js";
import { fold } from "./fold.js";
import { shortcut } from "./keys.js";
import { holdScore, on, overview, player, renew, roll, saveFirst, spanOf, state } from "./studio.js";

const QUIET_MS = 1400;                                   // nothing was corrected for this long,
const REST_MS = 2500;                                    // and the roll has been left alone for this long: time for the score
const READ_MS = 5000;                                    // a line is to be read, also when somebody goes on correcting

const nothing = () => ({ doc: null, edits: copyOf(null), notes: [], removed: [], doubts: [] });
/**
 * The open song: the document as the server last sent it, the corrections in
 * force, and what that makes: the notes, those taken out, and the engine's doubts
 * nobody has settled.
 */
export const now = nothing();

let byId = new Map();
/** A note by its id, also one that was taken out (removed: true); null when there is none. */
export const noteOf = (id) => byId.get(id) || null;

let draft = null;                                        // the open song's
const drafts = new Map();                                // by song: one that was left may still have something to save
let previewed = null;

const followers = [];
/**
 * Be told when the notes are different: after every change, and when the song
 * comes back from the server. Undo and redo pass the ids of the notes they changed.
 */
export function onCorrected(fn) { followers.push(fn); }

// ---- changing something ---------------------------------------------------
/**
 * Put a new set of corrections in force. Small steps that belong together (the
 * same words in one breath, such as "pitch 12") are undone together.
 */
export function correct(edits, together = "") {
  if (draft && draft.change(edits, together)) changed(); else preview(null);
}

/** Show a set in the roll without putting it in force, while it is dragged into shape. Null ends that. */
export function preview(edits) {
  if (!edits && !previewed) return;
  previewed = edits;
  if (edits) roll.setNotes(corrected(now.doc, edits), removedNotes(now.doc, edits));
  else roll.setNotes(now.notes, now.removed);
  state.dirty = true;
}

/** An id for a note to add. */
export const freeId = () => draft.freeId();

export const canUndo = () => Boolean(draft && draft.history.past.length);
export const canRedo = () => Boolean(draft && draft.history.future.length);
export const undo = () => stepped(draft && draft.undo());
export const redo = () => stepped(draft && draft.redo());
const stepped = (ids) => { if (ids) changed(ids); };

function changed(ids = null) {
  if (performance.now() - saidAt > READ_MS) say("");
  show(ids);
}

/** Work out the notes and show them everywhere but in the score. */
function show(ids = null) {
  const { doc } = now, { edits } = draft;
  now.edits = edits;
  now.notes = corrected(doc, edits);
  now.removed = removedNotes(doc, edits);
  now.doubts = openDoubts(doc, edits, now.notes);
  byId = new Map([...now.removed, ...now.notes].map((n) => [n.id, n]));
  previewed = null;
  roll.setNotes(now.notes, now.removed);
  player.setNotes(now.notes, ...spanOf(now.notes, doc.music));
  overview.setSong();
  state.dirty = true;
  showBar();
  for (const fn of followers) fn(ids);
}

// ---- the open song ------------------------------------------------------------
const also = () => say("This song was also corrected in another tab or on another device. Both are in it now.", 10000);
const follower = {
  renewed(job, both) {
    if (job) renew(job); else show();
    if (both) also();
  },
  say,
};

function part() {
  if (draft) draft.leave();
  draft = null;
}
on("leave", part);
on("open", (job) => {
  part();
  Object.assign(now, nothing());
  if (!job.transcription) return;
  const left = drafts.get(job.job_id);
  draft = left && !left.saved ? left : new Draft(job.job_id, updateJob);
  drafts.set(job.job_id, draft);
  say("");
});
on("song", (doc) => {
  const opened = !now.doc, dragged = previewed;
  now.doc = doc;
  const both = draft.agree(doc);
  show();
  if (dragged) preview(dragged);
  if (both) also();
  if (opened) draft.follow(follower);
});

saveFirst(() => (draft ? draft.settle() : true));        // before the song is printed or a file of it saved
const hurry = () => { for (const one of drafts.values()) one.hurry(); };
window.addEventListener("pagehide", hurry);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") hurry(); });
window.addEventListener("online", () => { for (const one of drafts.values()) one.retry(); });

// Drawing the score holds the page up for a moment. Not in the middle of a
// gesture, nor when it would be out of date again right away.
holdScore(() => {
  if (!draft) return false;
  const since = (t) => performance.now() - t;
  return Boolean(previewed) || !draft.saved || since(draft.at) < QUIET_MS || roll.held || since(roll.busyAt) < REST_MS;
});

// ---- the bar above the roll ---------------------------------------------------
const usual = () => (countEdits(now.edits) ? "" : `${press()} a note to correct it`);
let advice = null, about = null, sayTimer = 0, saidAt = -Infinity;

/** Something to tell, over the roll and the score, for a while or (without ms) until something else happens. */
export function say(text, ms = 0) {
  clearTimeout(sayTimer);
  saidAt = text ? performance.now() : -Infinity;
  $("said").textContent = text;
  if (text && ms) sayTimer = setTimeout(() => say(""), ms);
}

/** What can be done just now, in the bar above the roll; null goes back to the usual. */
export function hint(text) {
  advice = text;
  showLine();
}

/** The note that is picked, in words, in the same place; null when none is. */
export function tellOf(text) {
  about = text;
  showLine();
}

// What is usual is left out where there is no room for it. What can be done just now gets
// a row of its own then, above the notes and never on them, and keeps it while a note is told of.
function showLine() {
  const line = $("roll-line"), text = $("roll-line-text"), bar = $("roll-bar");
  bar.classList.remove("two-rows");
  if (advice) {
    text.textContent = advice;
    bar.classList.toggle("two-rows", text.offsetTop >= line.offsetTop + line.offsetHeight);
  }
  text.textContent = about ?? advice ?? usual();
}
const room = new ResizeObserver(() => { if (advice) showLine(); });
for (const id of ["roll-pane", "doubts-open", "fixes", "fixes-steps"]) room.observe($(id));

function showBar() {
  const count = countEdits(now.edits), counted = `${count} correction${count === 1 ? "" : "s"}`;
  showLine();
  $("fixes").hidden = !count;
  $("fixes-text").textContent = count ? counted : "";
  $("fixes-what").textContent = describeEdits(now.edits);
  $("fix-count").textContent = count ? counted : "";
  $("fix-clear").hidden = !count;
  // The two arrows come and go together, so that neither moves under the pointer.
  for (const id of ["fixes-steps", "fix-steps"]) $(id).hidden = !canUndo() && !canRedo();
  for (const id of ["fixes-undo", "fix-undo"]) $(id).disabled = !canUndo();
  for (const id of ["fixes-redo", "fix-redo"]) $(id).disabled = !canRedo();
}

fold($("fixes-more"), $("fixes-panel"), { floating: true });
for (const id of ["fixes-undo", "fix-undo"]) $(id).addEventListener("click", undo);
for (const id of ["fixes-redo", "fix-redo"]) $(id).addEventListener("click", redo);
for (const id of ["fixes-clear", "fix-clear"]) $(id).addEventListener("click", () => correct(copyOf(null)));
shortcut("Mod+z", "Undo", undo);
shortcut("Mod+Shift+z", "Redo", redo);
shortcut("Mod+y", null, (e) => (e.metaKey ? false : redo()));                  // as Windows has it
