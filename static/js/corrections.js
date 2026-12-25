// The corrections of the open song: what is in force, undo and redo, and
// keeping them. A change shows at once, in the piano roll, in what is played and
// in the overview. The server hears of it a moment later, several changes
// together; the score follows when nobody is in the middle of something.
//
// What isn't on the server yet is kept on this device as well, so neither a
// lost connection nor a closed page loses it. Only what the server refuses is
// taken back, and a line over the roll says why.
//
// Whoever corrects something looks up what is in force (now), makes a new set
// of corrections from it with edits.js, and hands that to correct().

import { updateJob } from "./api.js";
import { $, forget, press, recall, remember } from "./util.js";
import { FIRST_ADDED, History, copyOf, corrected, countEdits, describeEdits, difference, openDoubts, removedNotes, sameEdits } from "./edits.js";
import { fold } from "./fold.js";
import { shortcut } from "./keys.js";
import { holdScore, on, overview, player, roll, spanOf, state, update } from "./studio.js";

const SETTLE_MS = 900;                                   // of quiet before changes are sent
const TOGETHER_MS = 1200;                                // between small steps that count as one
const RETRY_MS = [3000, 6000, 12000, 30000];             // after the first failure, the second, …
const REST_MS = 2500;                                    // the roll has been left alone for this long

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

// The song they belong to. made counts the changes, sent says how many of them
// the server has and sending how many are on their way to it; agreed is what it
// had to say last, with the history of that moment; at is when the last one was made.
let song = null;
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
  if (!song || sameEdits(edits, now.edits)) { preview(null); return; }
  if (!together || together !== song.together || performance.now() - song.at > TOGETHER_MS) song.history.push(now.edits);
  song.together = together;
  change(edits);
}

/** Show a set in the roll without putting it in force, while it is dragged into shape. Null ends that. */
export function preview(edits) {
  if (!edits && !previewed) return;
  previewed = edits;
  if (edits) roll.setNotes(corrected(now.doc, edits), removedNotes(now.doc, edits));
  else roll.setNotes(now.notes, now.removed);
  state.dirty = true;
}

/** An id for a note to add; each is given only once, so that undoing never mixes two notes up. */
export function freeId() {
  song.free = Math.max(song.free, ...now.edits.added.map((n) => n.id)) + 1;
  return song.free;
}

export const canUndo = () => Boolean(song && song.history.past.length);
export const canRedo = () => Boolean(song && song.history.future.length);
export const undo = () => { if (song) step(song.history.undo(now.edits)); };
export const redo = () => { if (song) step(song.history.redo(now.edits)); };
function step(edits) {
  song.together = "";
  if (edits) change(edits, difference(now.edits, edits));
}

function change(edits, stepped = null) {
  now.edits = edits;
  song.made++;
  song.at = performance.now();
  say("");
  keepHere();
  show(stepped);
  plan(SETTLE_MS);
}

/** Work out the notes and show them everywhere but in the score. */
function show(stepped = null) {
  const { doc, edits } = now;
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
  for (const fn of followers) fn(stepped);
}

// ---- keeping it -------------------------------------------------------------
const place = (id) => `corrections.${id}`;
const keepHere = () => remember(place(song.id), { based: song.agreed.edits, edits: now.edits });

function plan(ms) {
  clearTimeout(song.timer);
  song.timer = setTimeout(send, ms);
}

async function send() {
  const mine = song;
  if (!mine || mine.sending || mine.made === mine.sent) return;
  clearTimeout(mine.timer);
  const made = mine.made, edits = now.edits, history = mine.history.copy();
  mine.sending = made;
  try {
    const shown = await update({ edits }, () => {
      Object.assign(mine, { sending: 0, sent: made, agreed: { edits, history } });
      if (mine.failures) say("Saved.", 3000);
      mine.failures = 0;
      if (mine.made === made) forget(place(mine.id));
      else { keepHere(); plan(SETTLE_MS); }              // there was more in the meantime
    });
    if (!shown && mine.made === made) forget(place(mine.id));       // the song had been left by then
  } catch (err) {
    if (mine.sent >= made) throw err;                    // it is kept; something else went wrong
    mine.sending = 0;
    if (mine === song) failed(err, made);
  }
}

function failed(err, made) {
  const refused = err.status >= 400 && err.status < 500 && ![401, 408, 429].includes(err.status);
  if (refused && song.made !== made) { plan(0); return; }           // perhaps it likes the newer ones
  if (refused) {
    now.edits = song.agreed.edits;
    song.history = song.agreed.history.copy();
    song.sent = song.made;
    forget(place(song.id));
    show();
    say(`That couldn't be saved, so it is back as it was. ${err.message}`, 12000);
    return;
  }
  say(err.status ? "The server can't save your corrections just now. They are kept here, and it is tried again."
    : "No connection. Your corrections are kept here and saved once it is back.");
  plan(RETRY_MS[Math.min(song.failures++, RETRY_MS.length - 1)]);
}
window.addEventListener("online", () => { if (song && song.failures) plan(0); });

// The page is put aside or closed: out with what is left. A request that is
// under way has older changes in it; there is no time to wait for its answer.
function hurry() {
  if (!song || song.made === song.sent || song.sending === song.made) return;
  if (!song.sending) send();
  else updateJob(song.id, { edits: now.edits }, { atOnce: true }).catch(() => {});
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") hurry(); });
window.addEventListener("pagehide", hurry);

/** The song is left: what isn't on its way yet goes out now, and nobody waits for it. */
function part() {
  if (!song) return;
  const { id, made, sent, sending } = song;
  clearTimeout(song.timer);
  if (made !== sent && sending !== made) {
    updateJob(id, { edits: now.edits }).then(() => forget(place(id))).catch(() => { /* it is kept here */ });
  }
  song = null;
}

on("leave", part);
on("open", (job) => {
  part();
  Object.assign(now, nothing());
  if (!job.transcription) return;
  song = { id: job.job_id, history: new History(), agreed: null, made: 0, sent: 0, sending: 0, at: -Infinity,
    together: "", free: FIRST_ADDED - 1, failures: 0, timer: 0 };
  say("");
});
on("song", (doc) => {
  const opened = !now.doc, theirs = copyOf(doc.edits);
  now.doc = doc;
  if (song.made === song.sent) {
    now.edits = theirs;
    song.agreed = { edits: theirs, history: song.history.copy() };
  }
  if (opened) {
    // Something was left over from the last time: it goes on top, unless the song has changed since.
    const left = recall(place(song.id), null);
    if (left && sameEdits(left.based, theirs) && !sameEdits(left.edits, theirs)) {
      now.edits = copyOf(left.edits);
      song.made++;
      plan(0);
    } else if (left) {
      forget(place(song.id));
    }
  }
  const dragged = previewed;
  show();
  if (dragged) preview(dragged);
});

// Drawing the score holds the page up for a moment. Not in the middle of a
// gesture, nor when it would be out of date again right away.
holdScore(() => {
  if (!song) return false;
  const since = (t) => performance.now() - t;
  return Boolean(previewed) || song.made !== song.sent || since(song.at) < SETTLE_MS * 1.5
    || roll.held || since(roll.busyAt) < REST_MS;
});

// ---- the bar above the roll ---------------------------------------------------
const usual = () => (countEdits(now.edits) ? "" : `${press()} a note to correct it`);
let advice = null, about = null, sayTimer = 0;

/** Something to tell, over the roll and the score, for a while or (without ms) until something else happens. */
export function say(text, ms = 0) {
  clearTimeout(sayTimer);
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
shortcut("Mod+z", "Undo a correction", undo);
shortcut("Mod+Shift+z", "Do it again", redo);
shortcut("Mod+y", null, (e) => (e.metaKey ? false : redo()));                  // as Windows has it
