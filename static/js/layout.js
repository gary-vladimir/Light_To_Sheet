// How the studio shares out its room: which panes are showing and how wide,
// what folds away, and where the tools and the facts about the song go when
// there is little of it. What is chosen here is remembered on this device.

import { $, recall, remember } from "./util.js";
import { fold } from "./fold.js";
import { shortcut, showShortcuts } from "./keys.js";
import { on, player, sheet, state } from "./studio.js";
import { SHARE, nextView, shareAfter, shareAt, viewFor } from "./views.js";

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
on("song", (doc) => {
  const warnings = doc.warnings || [], id = state.job.job_id;
  const items = (list) => list.map((text) => Object.assign(document.createElement("li"), { textContent: text }));
  $("heads-up-line").textContent = warnings[0] || "";
  $("heads-up-count").textContent = warnings.length > 1 ? `and ${warnings.length - 1} more` : "";
  $("heads-up-rest").replaceChildren(...items(warnings.slice(1)));
  $("song-notes").replaceChildren(...items(warnings));
  $("heads-up").hidden = !warnings.length || recall("read", []).includes(id);
});
on("open", () => { $("heads-up").open = false; });
$("heads-up-done").addEventListener("click", () => {
  remember("read", [...recall("read", []), state.job.job_id].slice(-200));
  $("heads-up").hidden = true;
});

// ---- little room --------------------------------------------------------
// On a phone the tools and the facts about the song are in the menu.
function place() {
  (small.matches ? $("song-about") : $("song")).append($("song-facts"));
  if (small.matches) $("song-panel").prepend($("studio-tools")); else $("head-end").prepend($("studio-tools"));
  arrange();
}
for (const query of [small, upright]) query.addEventListener("change", place);
place();
