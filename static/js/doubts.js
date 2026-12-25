// Places to check: blocks the engine left out but that may well be notes, and
// notes it kept without being sure. The bar above the roll says how many there
// are, and a line under the head where only the score shows; checking goes from
// one to the next, shows the video underneath and asks. Every answer can be undone
// like a correction.

import { $, recall, remember } from "./util.js";
import { correct, freeId, now, onCorrected, say } from "./corrections.js";
import { nameOf, settle } from "./edits.js";
import { isAdding, setAdding } from "./editor.js";
import { hint } from "./fixbar.js";
import { escapeFrom, shortcut } from "./keys.js";
import { currentView } from "./layout.js";
import { asSheet, inSight, letGo, menuOpen, newCard, rollPane, sound } from "./notemenu.js";
import { HAND_COLOR } from "./roll.js";
import { gridOf, placeName } from "./snap.js";
import { on, player, roll, state } from "./studio.js";
import { underneath } from "./underneath.js";

const TOO_MANY_MS = 1500;    // so soon after the last answer a Y or N is one too many, and not meant for anything else

let checking = null;         // while checking: { list: keys of all there were at first, at: key of the one shown, putBack }
let before = [];             // keys of those that were open until now
let answered = -Infinity;    // when the last question was (performance.now)

const card = newCard($("check-card"));
const current = () => (checking && now.doubts.find((d) => d.key === checking.at)) || null;

// ---- one after the other -------------------------------------------------------
function start(first = null, { byKey = false } = {}) {
  if (checking || !now.doubts.length) return;
  setAdding(false);
  letGo();
  player.pause();
  const doubt = first || now.doubts.find((d) => d.end > player.time) || now.doubts[0];
  checking = { list: now.doubts.map((d) => d.key), at: null, putBack: underneath(() => {
    go(doubt);
    if (byKey) $("check-yes").focus({ preventScroll: true });
  }) };
  $("doubts-open").setAttribute("aria-pressed", "true");
  checkEscape(true);
  hint("");
}

function stopChecking() {
  if (!checking) return;
  const { putBack } = checking, inside = $("check-card").contains(document.activeElement);
  checking = null;
  checkEscape(false);
  card.hide();
  $("doubts-open").setAttribute("aria-pressed", "false");
  showButton();
  hint(null);
  putBack();
  state.dirty = true;
  if (inside) [$("doubts-open"), $("places-check"), roll.canvas, $("paper-wrap")].find((el) => el.clientWidth)?.focus({ preventScroll: true });
}

const checkEscape = escapeFrom(stopChecking);

/** Correcting the roll is over for now, for something that needs the room: no adding, no checking, no note picked. */
export function doneCorrecting() {
  setAdding(false);
  stopChecking();
  letGo();
}

function go(doubt) {
  checking.at = doubt.key;
  roll.reveal(doubt, true);
  if (showCard()) card.show(current, rollPane, { stay: true });
  sound(doubt.midi);
}

/** On to the next one that is open, round and round until there is none. */
function next() {
  if (!checking) return;
  const { list, at } = checking, from = list.indexOf(at);
  for (let i = 1; i <= list.length; i++) {
    const doubt = now.doubts.find((d) => d.key === list[(from + i) % list.length]);
    if (doubt) { go(doubt); return; }
  }
  answered = performance.now();
  stopChecking();
  say("All places are checked.", 4000);
}

/** Ask about the present one, unless the menu of a note is open. Says whether it does. */
function showCard() {
  const doubt = current();
  if (!doubt || menuOpen()) { card.hide(); return false; }
  const place = placeName(gridOf(now.doc.music), now.doc.music.measure_times, doubt.start);
  const what = [`${nameOf(now.doc, doubt.midi)}, ${doubt.hand === "L" ? "left" : "right"} hand${place ? `, bar ${place.bar}` : ""}.`,
    /\s/.test(doubt.why) ? doubt.why.replace(/\.?$/, ".") : ""].join(" ").trim();
  if ($("check-what").textContent !== what) $("check-what").textContent = what;         // said aloud whenever it changes
  $("check-count").textContent = `${checking.list.indexOf(doubt.key) + 1} of ${checking.list.length}`;
  if (card.open) card.follow(); else card.show(current, rollPane);
  return true;
}

function reply(isNote) {
  const doubt = current();
  if (!doubt) return;
  correct(settle(now.doc, now.edits, doubt, isNote, freeId())[0]);
  next();
}

$("doubts-open").addEventListener("click", (e) => (checking ? stopChecking() : start(null, { byKey: !e.detail })));
$("places-check").addEventListener("click", (e) => {
  start(null, { byKey: !e.detail });
  if (e.detail) roll.canvas.focus({ preventScroll: true });              // this button is gone
});
$("places-later").addEventListener("click", () => {
  remember("later", [...recall("later", []), state.job.job_id].slice(-200));
  showButton();
  $("paper-wrap").focus({ preventScroll: true });
});
$("check-yes").addEventListener("click", () => reply(true));
$("check-no").addEventListener("click", () => reply(false));
$("check-later").addEventListener("click", next);
$("check-done").addEventListener("click", stopChecking);
shortcut("y", "It's a note, while checking places", () => reply(true), { when: () => Boolean(current()) });
shortcut("n", "Not a note, while checking places", () => reply(false), { when: () => Boolean(current()) });
for (const key of ["y", "n"]) shortcut(key, null, () => {}, { when: () => performance.now() - answered < TOO_MANY_MS });

function showButton() {
  const count = now.doubts.length;
  $("doubts-open").hidden = !count;
  $("doubts-count").textContent = `${count} ${count === 1 ? "place" : "places"} to check`;
  $("doubts-short").textContent = `${count} to check`;
  $("places").hidden = !count || Boolean(checking) || currentView() !== "sheet" || recall("later", []).includes(state.job?.job_id);
  $("places-text").textContent = `The video wasn't clear in ${count === 1 ? "one place" : `${count} places`}.`;
  $("places-check").textContent = count === 1 ? "Check it" : "Check them";
}
new MutationObserver(showButton).observe($("benches"), { attributeFilter: ["data-view"] });

onCorrected((stepped) => {
  showButton();
  // An answer that was taken back is asked for again.
  const again = stepped && checking && now.doubts.find((d) => !before.includes(d.key));
  before = now.doubts.map((d) => d.key);
  if (again) go(again); else if (checking) showCard();
});
on("frame", () => {
  if (checking && !inSight()) stopChecking();            // somebody has gone over to the score
  if (checking) showCard();
});
asSheet.addEventListener("change", () => card.place());
on("open", stopChecking);
on("leave", stopChecking);

// ---- on the roll -------------------------------------------------------------------
roll.addLayer({
  draw(ctx, g) {
    if (!checking && !roll.xray) return;
    const at = current();
    for (const d of now.doubts) {
      if (d.end < g.time || d.start > g.time + roll.window) continue;
      const [left, width] = g.blockX(d.midi), top = g.yOf(d.end), height = Math.max(g.yOf(d.start) - top - 1, 3), out = d === at ? 3 : 0.5;
      ctx.strokeStyle = HAND_COLOR[d.hand];
      ctx.lineWidth = d === at ? 2.5 : 1.5;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.roundRect(left - out, top - out, width + 2 * out, height + 2 * out, 4);
      ctx.stroke();
    }
  },
});

// A click on one asks about that one.
roll.addTool({
  down({ x, y }) {
    if (isAdding() || !(checking || roll.xray) || roll.noteAt(x, y, 1)) return null;
    const g = roll.geometry(), doubt = now.doubts.find((d) => {
      const [left, width] = g.blockX(d.midi);
      return y < g.laneH && x > left - 6 && x < left + width + 6 && y > g.yOf(d.end) - 6 && y < g.yOf(d.start) + 6;
    });
    return doubt ? { up: () => (checking ? go(doubt) : start(doubt)) } : null;
  },
});
