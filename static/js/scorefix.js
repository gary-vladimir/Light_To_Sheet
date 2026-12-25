// Correcting in the score: with "Correct notes" on, a click on a notehead picks its
// note. The menu is the one of the piano roll (notemenu.js), and so are the keys.
// What was changed shows at once, by its colour; the score itself is engraved again a
// moment later, so several notes can be corrected in a row and the page is redrawn
// once for all of them. The menu stays where it is meanwhile. A note that is missing
// is put in on the piano roll, where the video shows it: the score leads there.

import { $, press } from "./util.js";
import { offLine } from "./card.js";
import { noteOf, now, onCorrected } from "./corrections.js";
import { setAdding } from "./editor.js";
import { copyOf, difference } from "./edits.js";
import { escapeFrom, shortcut } from "./keys.js";
import { addPane, closeMenu, followMenu, letGo, menuOpen, openMenu, paneReady, pick, pickNext, picked, sound } from "./notemenu.js";
import { on, player, sheet } from "./studio.js";
import { hideTip, showTip } from "./tip.js";
import { isStandingIn } from "./underneath.js";

const paper = $("paper"), wrap = $("paper-wrap");
const AWAY = 26;                       // pixels from a notehead to its menu, where that can't be off the line
const SAME = 14;                       // so few pixels apart, two taps are on the same spot

let fixing = false;
let engraved = copyOf(null);           // the corrections the score on the page was written with

// ---- the score as a place to pick notes in (see notemenu.js) -----------------------
let chosen = { id: null, nth: 0 };     // a note that is tied over has several heads: which of them was picked

function headOf(note) {
  const heads = sheet.headsOf(note.id);
  return heads[chosen.id === note.id ? Math.min(chosen.nth, heads.length - 1) : 0] || null;
}

/** Of some heads the first one of each note. */
function firstOnes(heads) {
  const seen = new Set();
  return heads.filter(({ id }) => noteOf(id) && !seen.has(id) && seen.add(id));
}

/** Go to a moment, and have the score follow at once. */
function goTo(time) {
  player.seek(time);
  sheet.setTime(player.time, player.playing);
  sheet.jump();
}

const pane = {
  el: $("sheet-pane"),
  visible: () => wrap.clientWidth > 0,
  ready: () => fixing && pane.visible(),
  select(id) {
    sheet.setPicked(id);
    if (id != null) offerToAdd(false);
  },
  showsRemoved: () => false,           // only until the score is engraved without it
  notes: () => firstOnes(sheet.bars.flatMap((bar) => (bar ? bar.heads : [])))
    .map((head) => ({ id: head.id, midi: head.midi, when: sheet.timeOf(head), gone: Boolean(noteOf(head.id).removed) })),
  reveal(note) {
    const head = headOf(note), box = pane.boxOf(note), { top, bottom } = pane.area();
    if (box && box.top >= top && box.bottom <= bottom - sheet.covered) return false;
    goTo(head && head.tied ? sheet.timeOf(head) : note.start);
    return Boolean(head);
  },
  changed(note, shape) { if (shape.start != null) goTo(note.start); },
  away: (note) => Boolean(headOf(note)) && !pane.boxOf(note),
  focus: () => wrap.focus({ preventScroll: true }),

  area() {
    const { left, top } = wrap.getBoundingClientRect();
    return { left, top, right: left + wrap.clientWidth, bottom: top + wrap.clientHeight };
  },
  boxOf(note) {
    const head = headOf(note);
    if (!head) return null;
    const { left, top } = paper.getBoundingClientRect(), area = pane.area(), from = top - sheet.ahead + head.y;
    if (from + head.h < area.top || from > area.bottom) return null;
    return { left: left + head.x, right: left + head.x + head.w, top: from, bottom: from + head.h };
  },
  spotFor(box, size, note) {
    const line = sheet.lineOf(headOf(note)), area = pane.area(), from = area.top - wrap.scrollTop - sheet.ahead;
    return offLine(box, { top: from + line.top, bottom: from + line.bottom }, size, area, AWAY);
  },
  origin() {
    const { left, top } = paper.getBoundingClientRect(), { drawing } = sheet;
    return { x: left, y: top, scale: drawing ? `${drawing.width} ${drawing.zoom}` : "" };
  },
  moving: () => sheet.ahead !== 0,
  cover(top) { sheet.cover(Math.max(0, Math.round(wrap.getBoundingClientRect().bottom - top))); },
};
addPane(pane);
wrap.addEventListener("scroll", () => followMenu(), { passive: true });

// ---- picking a note ------------------------------------------------------------
let last = null;                       // the last tap on heads: { x, y, turn }

sheet.on.pick = (heads, { x, y }) => {
  if (!fixing) return false;           // not correcting: a click jumps there
  const known = firstOnes(heads), was = picked();
  if (!known.length) {                 // perhaps there should be one: a jump, and an offer
    letGo();
    offerToAdd(true);
    return false;
  }
  // The heads of a chord lie close together under a finger. Whoever taps once more where one is picked means the next.
  const again = last && Math.hypot(x - last.x, y - last.y) < SAME;
  last = { x, y, turn: again ? last.turn + 1 : was && known.length > 1 && known[0].id === was.id ? 1 : 0 };
  const head = known[last.turn % known.length], note = noteOf(head.id);
  if (was && was.id === note.id) {
    if (menuOpen()) closeMenu(); else openMenu(pane);
    return true;
  }
  player.pause();
  chosen = { id: note.id, nth: sheet.headsOf(note.id).indexOf(head) };
  goTo(head.tied ? sheet.timeOf(head) : note.start);
  pick(note, { at: pane });
  if (!note.removed) sound(note.midi);
  return true;
};

const offerToAdd = (on) => { $("fix-offer").hidden = !on; };
$("fix-add").addEventListener("click", () => {
  offerToAdd(false);
  setAdding(true);
});

// The name of the note under the pointer.
sheet.on.hover = (head) => {
  const note = head && noteOf(head.id);
  if (!note) { hideTip(); return; }
  const box = paper.getBoundingClientRect();
  showTip(note, box.left + head.x + head.w / 2, box.top + head.y);
};
wrap.addEventListener("scroll", hideTip, { passive: true });
player.addEventListener("state", hideTip);               // the notes move on under the pointer
on("song", hideTip);

// ---- what was changed -------------------------------------------------------------
/** Colour the heads that say something else than the notes do by now, and those that were given a hand. */
function mark() {
  const marks = new Map();
  if (fixing) for (const [id, hand] of Object.entries(now.edits.hands)) marks.set(Number(id), hand);
  for (const id of difference(engraved, now.edits)) {
    const note = noteOf(id);
    marks.set(id, !note || note.removed ? "removed" : note.hand);
  }
  sheet.setMarks(marks, "corrected");
}
onCorrected(mark);
on("engraved", () => {
  engraved = copyOf(now.doc && now.doc.edits);
  mark();
});

// Engraved again, the note that is being changed may stand somewhere else. The menu stays, unless all of it has another size.
let size = "";
on("drawn", () => {
  const note = picked(), before = size;
  size = pane.origin().scale;
  if (!note || paneReady() !== pane) return;
  if (note.removed) letGo();
  else if (menuOpen() && !player.playing) pane.reveal(note);
  followMenu({ still: size === before });
});

// ---- on and off ---------------------------------------------------------------------
function setFixing(active, { byKey = false } = {}) {
  if (fixing === active) return;
  const within = pane.el.contains(document.activeElement);
  fixing = active;
  fixEscape(active);
  $("fix-mode").setAttribute("aria-pressed", String(active));
  $("fix-bar").hidden = !active;
  $("fix-lead").textContent = byKey ? "Press . for the next note, Enter to change it" : `${press()} a note to correct it`;
  paper.classList.toggle("fixing", active);
  last = null;
  offerToAdd(false);
  if (!active) letGo();
  mark();
  hideTip();
  // The button that was pressed is gone, or the bar it was in: the focus goes where the keys are of use.
  if (active) pane.focus(); else if (within) $("fix-mode").focus({ preventScroll: true });
}
const fixEscape = escapeFrom(() => setFixing(false));

$("fix-mode").addEventListener("click", (e) => {
  setFixing(!fixing, { byKey: !e.detail });
  if (fixing && !e.detail) pickNext(1);                  // there is nothing to click with: the first one from here on
});
$("fix-done").addEventListener("click", () => setFixing(false));
// The keys that go from note to note begin with it, where only the score shows.
for (const [key, direction] of [[",", -1], [".", 1]]) {
  shortcut(key, null, () => { setFixing(true, { byKey: true }); pickNext(direction); }, { when: () => !paneReady() && pane.visible() });
}
// It ends when the score goes out of sight. If the piano roll only stands in for it, to add
// a note or to check a place, it goes on afterwards.
let resting = false;
on("frame", () => {
  if (fixing && !pane.visible()) {
    setFixing(false);
    resting = isStandingIn();
  } else if (resting && !isStandingIn()) {
    resting = false;
    if (pane.visible()) setFixing(true);
  }
});
function stop() {
  resting = false;
  setFixing(false);
  hideTip();
}
on("open", stop);
on("leave", stop);
