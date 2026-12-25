// How the studio shares out its room: which panes are showing and how wide,
// what folds away, and where the tools and the facts about the song go when
// there is little of it. What is chosen here is remembered on this device.

import { $, recall, remember } from "./util.js";
import { fold } from "./fold.js";
import { shortcut, showShortcuts } from "./keys.js";
import { on, player, sheet, state } from "./studio.js";
import { SHARE, nextView, shareAfter, shareAt, viewFor } from "./views.js";
import { wentRound } from "./follow.js";
import { STEPS, onsetsPerBar, zoomFor } from "./notesize.js";

const small = window.matchMedia("(max-width: 900px)");
// A tablet held upright: small, but with room for one pane above the other.
const upright = window.matchMedia("(min-width: 640px) and (min-height: 860px)");
const benches = $("benches"), divider = $("divider");

// ---- which panes ------------------------------------------------------
const views = () => (small.matches && !upright.matches ? ["roll", "sheet"] : ["roll", "both", "sheet"]);
// A window that is narrow for a moment shouldn't change what a wide one shows.
const choice = () => (small.matches ? ["view.small", "sheet"] : ["view", "both"]);

/** What is showing: "roll", "both" or "sheet". */
export const currentView = () => benches.dataset.view;

/** Show the piano roll, both or the score, and remember it. */
export function showView(view) {
  remember(choice()[0], view);
  arrange();
}

function arrange() {
  const view = viewFor(recall(...choice()), views());
  benches.dataset.view = view;
  for (const button of $("view-switch").children) {
    button.hidden = !views().includes(button.dataset.view);
    button.setAttribute("aria-pressed", String(button.dataset.view === view));
  }
  setShare(recall(shareName(), SHARE.usual));
  state.dirty = true;
}

for (const button of $("view-switch").children) button.addEventListener("click", () => showView(button.dataset.view));
shortcut("v", "Piano roll, both or the score", () => showView(nextView(currentView(), views())));

// ---- the divider between them -----------------------------------------
const shareName = () => (small.matches ? "share.small" : "share");

function setShare(share) {
  benches.style.setProperty("--share", `${share}%`);
  divider.setAttribute("aria-valuenow", String(Math.round(share)));
  divider.setAttribute("aria-orientation", small.matches ? "horizontal" : "vertical");
}

divider.addEventListener("pointerdown", (e) => {
  if (e.button) return;
  e.preventDefault();
  divider.focus({ preventScroll: true });
  divider.setPointerCapture(e.pointerId);
  divider.classList.add("dragging");
  const room = benches.getBoundingClientRect();
  let share = null;
  const move = (e) => {
    share = small.matches ? shareAt(e.clientY - room.top, room.height) : shareAt(e.clientX - room.left, room.width);
    setShare(share);
  };
  const done = () => {
    divider.removeEventListener("pointermove", move);
    divider.classList.remove("dragging");
    if (share !== null) remember(shareName(), share);
  };
  divider.addEventListener("pointermove", move);
  divider.addEventListener("lostpointercapture", done, { once: true });
});
divider.addEventListener("keydown", (e) => {
  const share = shareAfter(e.key, recall(shareName(), SHARE.usual));
  if (share === null) return;
  e.preventDefault();                                  // the arrows would jump in the song
  remember(shareName(), share);
  setShare(share);
});
divider.addEventListener("dblclick", () => { remember(shareName(), SHARE.usual); setShare(SHARE.usual); });

// ---- what folds away --------------------------------------------------
fold($("song-more"), $("song-panel"), { floating: true });
fold($("notation-more"), $("notation"));
fold($("transport-more"), $("transport-extras"));

// The button tells when something behind it is switched on.
function markExtras() {
  const changed = $("loop").getAttribute("aria-pressed") === "true" || player.metronome || $("speed").value !== "1"
    || !player.hands.L || !player.hands.R;
  $("transport-more").classList.toggle("in-use", changed);
}
new MutationObserver(markExtras).observe($("transport-extras"), { subtree: true, attributeFilter: ["aria-pressed"] });
$("speed").addEventListener("change", markExtras);

// Correcting takes over the score's bar, and the focus goes along.
$("fix-mode").addEventListener("click", () => $("fix-hand").focus({ preventScroll: true }));
$("fix-done").addEventListener("click", () => $("fix-mode").focus({ preventScroll: true }));

$("keys-open").addEventListener("click", showShortcuts);

// ---- what the engine wants to have said ---------------------------------
// One line under the head until it has been read; from then on it is only in the menu.
const headsUp = $("heads-up"), firstLine = $("heads-up-line"), rest = $("heads-up-rest");
const isRead = () => recall("read", []).includes(state.job.job_id);
const setRead = () => { if (!isRead()) remember("read", [...recall("read", []), state.job.job_id].slice(-200)); };

on("song", (doc) => {
  const warnings = doc.warnings || [];
  const items = (list) => list.map((text) => Object.assign(document.createElement("li"), { textContent: text }));
  firstLine.textContent = warnings[0] || "";
  $("heads-up-count").textContent = warnings.length > 1 ? `and ${warnings.length - 1} more` : "";
  rest.replaceChildren(...items(warnings.slice(1)));
  $("song-notes").replaceChildren(...items(warnings));
  headsUp.hidden = !warnings.length || (isRead() && !headsUp.open);
  markWhole();
});
on("open", () => { headsUp.open = false; });

// Folding it up again puts it away. If there is no more to it than the line, a click does so at once.
const isWhole = () => !headsUp.open && !rest.childElementCount && firstLine.scrollWidth <= firstLine.clientWidth;
const markWhole = () => headsUp.classList.toggle("whole", isWhole());
new ResizeObserver(markWhole).observe(firstLine);
function putAway() {
  if (headsUp.contains(document.activeElement)) $("song-more").focus({ preventScroll: true });
  setRead();
  headsUp.hidden = true;
}
headsUp.querySelector("summary").addEventListener("click", (e) => {
  if (!isWhole()) return;
  e.preventDefault();
  putAway();
});
headsUp.addEventListener("toggle", () => {
  if (!state.job) return;
  if (headsUp.open) setRead(); else if (isRead()) putAway();
});
$("heads-up-done").addEventListener("click", putAway);

// ---- the score follows --------------------------------------------------
// Whoever jumps or presses play wants to see the place in the score, too. Two
// things look like a jump and are none: a repeated passage starting over, and
// the notes of the song being loaded again after a change.
let before = 0, jumped = false;
player.addEventListener("seek", () => { jumped ||= !wentRound(before, player.time, player.loop); });
player.addEventListener("state", () => { jumped ||= player.playing; });
on("song", () => { jumped = false; });
on("frame", (time) => {
  before = time;
  if (jumped) sheet.jump();
  jumped = false;
});

// ---- how large the notes are ----------------------------------------------
const lying = window.matchMedia("(max-height: 500px) and (max-width: 1000px)");
let onsets = 0;                    // how much happens in a bar of this song
on("song", (doc) => {
  // Not after every correction: the notes would change their size a little each time.
  const now = onsetsPerBar(doc.music.noteheads);
  if (Math.abs(now / onsets - 1) > 0.15 || !onsets) onsets = now;
});
const sizeFor = (width, step) => zoomFor(width, { onsets: onsets || undefined, lying: lying.matches, step });
sheet.zoom = (width) => sizeFor(width, recall("notes", 0));

function writeLarger(by) {
  if (!canWrite(by)) return;
  remember("notes", recall("notes", 0) + by);
  markSizes();
  sheet.engrave();
}

/** Whether the notes can be a step larger (1) or smaller (-1) than they are. */
function canWrite(by) {
  const width = $("osmd").clientWidth || 800, step = recall("notes", 0);
  return step + by >= STEPS.least && step + by <= STEPS.most && sizeFor(width, step + by) !== sizeFor(width, step);
}
function markSizes() {
  for (const [id, by] of [["notes-smaller", -1], ["notes-larger", 1]]) $(id).setAttribute("aria-disabled", String(!canWrite(by)));
}
$("notes-smaller").addEventListener("click", () => writeLarger(-1));
$("notes-larger").addEventListener("click", () => writeLarger(1));
on("drawn", markSizes);

// ---- little room --------------------------------------------------------
// On a phone the tools and the facts about the song are in the menu.
function place() {
  (small.matches ? $("song-about") : $("song")).append($("song-facts"));
  if (small.matches) $("song-panel").prepend($("studio-tools")); else $("head-end").prepend($("studio-tools"));
  arrange();
}
for (const query of [small, upright]) query.addEventListener("change", place);
place();
