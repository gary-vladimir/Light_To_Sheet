// The note that is picked in the piano roll: a small menu beside it (on a phone
// at the bottom of the window), and the keys that change it. Dragging it into
// shape is in editor.js.

import { $, clamp } from "./util.js";
import { Card, beside } from "./card.js";
import { correct, noteOf, now, onCorrected, tellOf } from "./corrections.js";
import { FIRST_ADDED, asRead, isAsRead, limitsOf, nameOf, remove, reshape } from "./edits.js";
import { shortcut } from "./keys.js";
import { gridOf, lengthName, placeName, stepLength, stepTime } from "./snap.js";
import { on, player, roll } from "./studio.js";
import { hideTip } from "./tip.js";

// Where there is little room the menu is a sheet at the bottom, clear of the notes.
export const asSheet = window.matchMedia("(max-width: 640px), (max-height: 520px)");
export const newCard = (el) => new Card(el, { docked: () => asSheet.matches, under: [$("transport")] });

const menu = $("note-menu"), card = newCard(menu);

/** Whether the roll is on the page just now. */
export const inSight = () => roll.canvas.clientWidth > 0;

const AWAY = 26, KEYS = 3;             // pixels from a note to its card, and keys on top of that: its pitch may be about to change
/** The piano roll, for a card to lie over (see card.js). */
export const rollPane = {
  area: () => roll.canvas.getBoundingClientRect(),
  boxOf(note) {
    const g = roll.geometry(), [left, width] = g.blockX(note.midi), box = rollPane.area();
    const ahead = ((roll.goal ?? g.time) - g.time) * g.pps, top = g.yOf(note.end) + ahead, bottom = g.yOf(note.start) + ahead;
    if (bottom < 0 || top > g.laneH) return null;
    return { left: box.left + left, right: box.left + left + width, top: box.top + Math.max(top, 0), bottom: box.top + Math.min(bottom, g.laneH) };
  },
  spotFor: (note, size) => beside(note, size, rollPane.area(), AWAY + KEYS * roll.canvas.clientWidth / roll.whites),
  origin() {
    const g = roll.geometry(), box = rollPane.area();
    return { x: box.left + g.keyX(60)[0], y: box.top + g.yOf(0), scale: `${g.pps} ${roll.whites} ${g.w} ${g.h}` };
  },
  moving: () => roll.goal !== null,
  cover(top) {
    const over = rollPane.area().top + roll.geometry().laneH - top;
    roll.covered = over > 20 ? over : 0;                 // a little of it doesn't matter
  },
};

/** The note that is picked, or null. */
export const picked = () => (roll.selected == null ? null : noteOf(roll.selected));

/** The key of the note that was picked last, even when it isn't any more. */
export const lastKey = () => key;
let key = null;

/** Pick a note; with menu, open its menu as well. */
export function pick(note, { menu: open = true } = {}) {
  hideTip();
  roll.select(note.id);
  tell();
  if (open) openMenu(); else closeMenu();
}

/** Nothing is picked any more. */
export function letGo() {
  closeMenu();
  if (roll.selected != null) roll.select(null);
  tell();
}

/** Say which note is picked: in the bar where there is room, and to whoever can't see the roll. */
function tell() {
  const note = picked();
  if (!note) { tellOf(null); return; }
  key = note.midi;
  const { music } = now.doc, grid = gridOf(music), place = placeName(grid, music.measure_times, note.start);
  const length = lengthName(grid, note.start, note.end);
  tellOf(`${nameOf(now.doc, note.midi)}, ${note.removed ? "removed" : `${note.hand === "L" ? "left" : "right"} hand`}, `
    + `${length === "short" ? "a short note" : length}${place ? ` in bar ${place.bar}` : ""}`);
}

// ---- hearing it ------------------------------------------------------------
let quiet = () => {};
/** Strike a key for a moment, instead of the one struck before. */
export function sound(midi, seconds = 0.6) {
  quiet();
  quiet = player.strike(midi, 1, seconds);
}

// ---- changing it -----------------------------------------------------------
/** Give a note another pitch, start, end or hand. Small steps in a row are undone together. */
export function change(note, shape, together = "") {
  if (shape.midi != null && shape.midi !== note.midi) sound(shape.midi);
  correct(reshape(now.doc, now.edits, note.id, shape), together && `${together} ${note.id}`);
  const changed = noteOf(note.id);
  if (changed) roll.reveal(changed);                     // the picture goes along with it
}

const steps = {
  pitch(note, direction) {
    const { low, high } = limitsOf(now.doc);
    change(note, { midi: clamp(note.midi + direction, low, high) }, "pitch");
  },
  start(note, direction) {
    const grid = gridOf(now.doc.music), limits = limitsOf(now.doc);
    const start = Math.max(stepTime(grid, note.start, direction), limits.from);
    // It keeps its length as it is written, not to the hundredth of a second.
    const end = grid ? grid.time(grid.at(note.end) + grid.at(start) - grid.at(note.start)) : note.end + start - note.start;
    if (end <= limits.to) change(note, { start, end }, "start");
  },
  length(note, direction) {
    const end = stepLength(gridOf(now.doc.music), note.start, note.end, direction);
    change(note, { end: Math.min(end, limitsOf(now.doc).to) }, "length");
  },
};

const toOtherHand = (note) => change(note, { hand: note.hand === "L" ? "R" : "L" });
const takeOut = (note) => correct(remove(now.edits, note.id));
const putBack = (note) => correct(asRead(now.edits, note.id));

// ---- the menu ----------------------------------------------------------------
export const menuOpen = () => card.open;

export function openMenu() {
  if (!picked()) return;
  fill();
  card.show(picked, rollPane);
  if (roll.covered) roll.reveal(picked());
}

export function closeMenu() {
  if (!menuOpen()) return;
  const inside = menu.contains(document.activeElement);
  card.hide();
  if (inside) $("roll").focus({ preventScroll: true });
}

/** Out of the way for a moment, while the note is being dragged. */
export const veilMenu = (veiled) => menu.classList.toggle("veiled", veiled);

/** What the menu says. What can't be done just now is greyed out, not left out: nothing in it changes places. */
function fill() {
  const note = picked(), { doc, edits } = now, grid = gridOf(doc.music), place = placeName(grid, doc.music.measure_times, note.start);
  const other = note.hand === "L" ? "right" : "left", brief = asSheet.matches, out = Boolean(note.removed);
  $("note-menu-title").textContent = `${note.name || nameOf(doc, note.midi)}, ${out ? "removed" : note.hand === "L" ? "left hand" : "right hand"}`;
  $("note-pitch").textContent = note.name || nameOf(doc, note.midi);
  $("note-start").textContent = place ? `bar ${place.bar}, beat ${place.beat}` : `${note.start.toFixed(2)} s`;
  $("note-length").textContent = lengthName(grid, note.start, note.end);
  $("note-hand").textContent = brief ? `To the ${other} hand` : `Move to the ${other} hand`;
  $("note-as-read").textContent = brief ? "As it was read" : "Back to how it was read";
  $("note-as-read").hidden = note.id >= FIRST_ADDED;     // nobody has read that one
  $("note-remove").textContent = out ? (brief ? "Put it back" : "Put this note back") : brief ? "Remove" : "Remove this note";
  for (const button of menu.querySelectorAll("[data-step], #note-hand")) button.disabled = out;
  $("note-as-read").disabled = out || isAsRead(edits, note.id);
}

menu.addEventListener("click", (e) => {
  const button = e.target.closest("button"), note = picked();
  if (!button || !note) return;
  if (button.dataset.step) {
    const [what, direction] = button.dataset.step.split(":");
    roll.reveal(note);
    steps[what](note, Number(direction));
  } else if (button.id === "note-hand") {
    toOtherHand(note);
  } else if (button.id === "note-as-read" || note.removed) {
    if (button.id !== "note-done") putBack(note);
  } else if (button.id === "note-remove") {
    takeOut(note);
  }
  if (button.id === "note-done") letGo();
});

onCorrected((stepped) => {
  // Undo and redo show what they did.
  const [first] = (stepped || []).map(noteOf).filter(Boolean).sort((a, b) => a.start - b.start);
  if (first && !player.playing) roll.reveal(first);
  if (roll.selected == null) return;
  const note = picked();
  // Gone, or taken out and not to be seen.
  if (!note || (note.removed && !roll.xray)) { letGo(); return; }
  tell();
  if (!menuOpen()) return;
  fill();
  card.stay();
});
// The menu goes along when the picture is moved, until its note is out of sight.
on("frame", () => {
  if (!menuOpen()) return;
  if (!inSight()) letGo();
  else if (!asSheet.matches && !rollPane.boxOf(picked())) closeMenu();
  else card.follow();
});
asSheet.addEventListener("change", () => {
  if (!menuOpen()) return;
  fill();
  card.place();
});
document.addEventListener("pointerdown", (e) => {
  if (roll.selected != null && !menu.contains(e.target) && !$("roll-pane").contains(e.target)) letGo();
});
on("open", () => { letGo(); key = null; });
on("leave", letGo);
player.addEventListener("state", () => { if (player.playing) closeMenu(); });

// ---- the keys ------------------------------------------------------------------
const editing = () => inSight() && Boolean(picked());
// With the focus on the score these two scroll it.
const upAndDown = () => editing() && !$("sheet-pane").contains(document.activeElement);

/** Do something to the picked note; if it has scrolled away, the first press only brings it back. */
const act = (what) => () => {
  const note = picked();
  player.pause();
  if (!roll.reveal(note) && !note.removed) what(note);
};
const forPicked = (keys, label, what, when = editing) => shortcut(keys, label, act(what), { when });

/** Pick the next note, or the one before; without one, the first from here on. */
function pickNext(direction) {
  const all = roll.xray ? [...now.notes, ...now.removed].sort((a, b) => a.start - b.start || a.midi - b.midi) : now.notes;
  const at = all.findIndex((n) => n.id === roll.selected);
  const next = at >= 0 ? at + direction : direction > 0 ? all.findIndex((n) => n.start >= player.time - 0.01)
    : all.findLastIndex((n) => n.start < player.time);
  if (!all[next]) return;
  player.pause();
  roll.reveal(all[next]);
  pick(all[next], { menu: menuOpen() });
  sound(all[next].midi);
}
shortcut(",", "Pick the note before or after", () => pickNext(-1), { when: inSight });
shortcut(".", "Pick the note before or after", () => pickNext(1), { when: inSight });
forPicked("ArrowUp", "Change the pitch of the picked note", (note) => steps.pitch(note, 1), upAndDown);
forPicked("ArrowDown", "Change the pitch of the picked note", (note) => steps.pitch(note, -1), upAndDown);
forPicked("Alt+ArrowLeft", "Move it to an earlier or later moment", (note) => steps.start(note, -1));
forPicked("Alt+ArrowRight", "Move it to an earlier or later moment", (note) => steps.start(note, 1));
forPicked("Shift+ArrowLeft", "Make it shorter or longer", (note) => steps.length(note, -1));
forPicked("Shift+ArrowRight", "Make it shorter or longer", (note) => steps.length(note, 1));
forPicked("h", "Give it to the other hand", toOtherHand);
forPicked("Delete", "Remove it", takeOut);
forPicked("Backspace", null, takeOut);
shortcut("Enter", "Open its menu", () => {
  openMenu();
  menu.querySelector("button[data-step]:not([hidden]), .note-actions button:not([hidden])").focus({ preventScroll: true });
}, { when: editing });
shortcut("Escape", null, letGo, { when: () => roll.selected != null, anywhere: true });
shortcut("Escape", null, closeMenu, { when: menuOpen, anywhere: true });
