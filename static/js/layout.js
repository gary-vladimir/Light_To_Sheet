// How the studio shares out its room: which panes are showing and how wide,
// what folds away, and where the tools and the facts about the song go when
// there is little of it. What is chosen here is remembered on this device.

import { $, recall, remember } from "./util.js";
import { fold } from "./fold.js";
import { shortcut } from "./keys.js";
import { on, player, sheet, state } from "./studio.js";
import { SHARE, nextView, shareAfter, shareAt, viewFor } from "./views.js";
import { countOnsets, nextStep, zoomFor } from "./notesize.js";

// Small: a phone, on its side or not, or a tablet held upright. (The styles ask the same questions.)
export const lying = window.matchMedia("(max-width: 1000px) and (max-height: 500px)");
export const small = window.matchMedia(`(max-width: 900px), ${lying.media}`);
// Whether there is a finger to hit things with, and not a mouse.
export const touch = window.matchMedia("(pointer: coarse)");
// A phone. (All that is small and no phone has room for a little more.)
const phone = window.matchMedia(`(max-width: 700px), ${lying.media}`);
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
  // The focus doesn't go away with a pane that does.
  const { activeElement } = document;
  if (benches.contains(activeElement) && !activeElement.getClientRects().length) $(view === "sheet" ? "paper-wrap" : "roll").focus({ preventScroll: true });
}

for (const button of $("view-switch").children) button.addEventListener("click", () => showView(button.dataset.view));
shortcut("v", "Piano roll, both or score", () => showView(nextView(currentView(), views())));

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

// The button tells when something behind it is switched on. What that is depends on the room (app.css).
function markExtras() {
  const behind = player.metronome || (small.matches && !(player.hands.L && player.hands.R))
    || (phone.matches && ($("loop").getAttribute("aria-pressed") === "true" || $("speed").value !== "1"));
  $("transport-more").classList.toggle("in-use", behind);
}
new MutationObserver(markExtras).observe($("transport-extras"), { subtree: true, attributeFilter: ["aria-pressed"] });
$("speed").addEventListener("change", markExtras);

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
on("song", () => { $("song-facts").title = $("song-facts").textContent; });      // the head may be too narrow for all of it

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
let jumped = false;
player.addEventListener("seek", (e) => { jumped ||= !e.round; });
player.addEventListener("state", () => { jumped ||= player.playing; });
on("song", () => { jumped = false; });
on("frame", () => {
  if (jumped) sheet.jump();
  jumped = false;
});

// ---- how large the notes are ----------------------------------------------
let onsets;                        // how much happens in the bars of this song
on("song", (doc) => {
  // On a phone lying on its side the time signature stands for all that is in force.
  $("time-sign").replaceChildren(...doc.music.time_signature_name.split("/").map((n) => Object.assign(document.createElement("span"), { textContent: n })));
  // Not after every correction: the notes would change their size a little each time.
  const now = countOnsets(doc.music.noteheads);
  if (!onsets || !now || Math.abs(now.mean / onsets.mean - 1) > 0.15) onsets = now;
});
const sizeFor = (width, step) => zoomFor(width, { height: window.innerHeight, lying: lying.matches, onsets, step });
sheet.zoom = (width) => sizeFor(width, recall("notes", 0));

const sizes = { "notes-smaller": -1, "notes-larger": 1 };
const nextSize = (by) => nextStep(recall("notes", 0), by, (step) => sizeFor($("osmd").clientWidth || 800, step));
function markSizes() {
  for (const [id, by] of Object.entries(sizes)) $(id).setAttribute("aria-disabled", String(nextSize(by) === null));
}
for (const [id, by] of Object.entries(sizes)) {
  $(id).addEventListener("click", () => {
    const step = nextSize(by);
    if (step === null) return;
    remember("notes", step);
    markSizes();
    sheet.engrave();
  });
}
on("drawn", markSizes);

// ---- little room --------------------------------------------------------
// Then the tools (all of them, or the one that is used least), the facts about
// the song and the help are in the menu, and the way back to the detected
// notation is where it can be changed.
function place() {
  const menu = small.matches, focused = document.activeElement;
  for (const tool of ["practice-open", "stand-open", "original-open"]) {
    const inHead = !menu || (!phone.matches && tool !== "original-open");
    $(inHead ? "studio-tools" : "menu-tools").append($(tool));
  }
  if (menu) $("song-about").prepend($("song-facts")); else $("song").append($("song-facts"));
  $(menu ? "song-about" : "head-end").append($("help-open"));
  if (menu) $("notation").append($("reset-notation")); else $("notation-more").after($("reset-notation"));
  // What is moved loses the focus, even if it ends up where it was. It may be in the closed menu now.
  if (document.activeElement !== focused) focused.focus({ preventScroll: true });
  if (document.activeElement !== focused) $("song-more").focus({ preventScroll: true });
  arrange();
}
for (const query of [small, phone, upright]) query.addEventListener("change", () => { place(); markExtras(); });
place();
