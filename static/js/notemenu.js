// The note that is picked, in the piano roll or in the score: a small menu beside
// it (on a phone at the bottom of the window), and the keys that change it. Dragging
// it into shape is in editor.js, picking it in the score in scorefix.js.

import { $, clamp } from "./util.js";
import { Card, beside } from "./card.js";
import { correct, noteOf, now, onCorrected } from "./corrections.js";
import { FIRST_ADDED, asIn, isAsRead, limitsOf, nameOf, neighbour, remove, reshape } from "./edits.js";
import { tellOf } from "./fixbar.js";
import { escapeFrom, shortcut } from "./keys.js";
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
/**
 * A pane is where a note can be picked: the piano roll, and the score while it is being
 * corrected (scorefix.js). It has what a card needs to know (see card.js), and
 *
 *   el                its part of the page
 *   visible()         whether it is on the page just now
 *   ready()           whether notes can be picked in it just now
 *   notes()           those that can: { id, midi, when }, with the moment the music gets there (gone: only until now)
 *   select(id)        marks the note that is picked (null: none)
 *   showsRemoved()    whether a note is still to be seen once it is taken out
 *   reveal(note)      brings a note into sight; says whether anything had to move
 *   changed(note, shape)   follows a note that was given another shape
 *   away(note)        whether it has been moved out of sight
 *   focus()           takes the keyboard's focus
 */
export const rollPane = {
  el: $("roll-pane"),
  visible: inSight,
  ready: inSight,
  notes: () => (roll.xray ? [...now.notes, ...now.removed] : now.notes).map(({ id, midi, start }) => ({ id, midi, when: start })),
  select: (id) => roll.select(id),
  showsRemoved: () => roll.xray,
  reveal: (note) => roll.reveal(note),
  changed: (note) => roll.reveal(note),
  away: (note) => !rollPane.boxOf(note),
  focus: () => roll.canvas.focus({ preventScroll: true }),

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

const panes = [rollPane];
export const addPane = (one) => panes.push(one);
let pane = rollPane;                   // where the note was picked

/** Where a key means a note: where the focus is, or where one was picked last, or wherever one can be; null when that is nowhere. */
export function paneReady() {
  const ready = panes.filter((one) => one.ready());
  return ready.find((one) => one.el.contains(document.activeElement)) || ready.find((one) => one === pane) || ready[0] || null;
}

/** The note that is picked, or null. */
export const picked = () => (roll.selected == null ? null : noteOf(roll.selected));

/** The key of the note that was picked last, even when it isn't any more. */
export const lastKey = () => left && left.midi;
let left = null;                       // that note, as in notes(), and in time where the song was when it was let go

/** Pick a note, in one of the panes; with menu, open its menu as well. */
export function pick(note, { menu: open = true, at = paneReady() } = {}) {
  hideTip();
  if (at) pane = at;
  for (const one of panes) one.select(note.id);
  noteEscape(true);
  tell();
  if (open) openMenu(); else closeMenu();
}

/** Nothing is picked any more. */
export function letGo() {
  closeMenu();
  if (roll.selected != null && left) Object.assign(left, pane.notes().find((n) => n.id === left.id), { time: roll.goal ?? player.time });
  for (const one of panes) one.select(null);
  noteEscape(false);
  tell();
}
const noteEscape = escapeFrom(letGo);

/** Say which note is picked: in the bar where there is room, and to whoever can't see the roll. */
function tell() {
  const note = picked();
  if (!note) { tellOf(null); return; }
  left = { id: note.id, midi: note.midi, when: note.start };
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
  if (changed) pane.changed(changed, shape);             // the picture goes along with it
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
const before = new Map();              // what was in force before a note was taken out, by its id
function takeOut(note) {
  before.set(note.id, now.edits);
  correct(remove(now.edits, note.id));
}
const putBack = (note) => correct(asIn(now.edits, note.removed ? before.get(note.id) : null, note.id));

// ---- the menu ----------------------------------------------------------------
export const menuOpen = () => card.open;

export function openMenu(at = pane) {
  if (!picked()) return;
  pane = at;
  fill();
  card.show(picked, pane);
  menuEscape(true);
  if (asSheet.matches) pane.reveal(picked());            // it may lie over the note now
}

export function closeMenu() {
  if (!menuOpen()) return;
  const inside = menu.contains(document.activeElement);
  card.hide();
  menuEscape(false);
  if (inside) pane.focus();
}
const menuEscape = escapeFrom(closeMenu);

/** Out of the way for a moment, while the note is being dragged. */
export const veilMenu = (veiled) => menu.classList.toggle("veiled", veiled);

const isOff = (button) => button.getAttribute("aria-disabled") === "true";

/**
 * What the menu says. What can't be done just now is greyed out, not left out: nothing
 * in it changes places. (Not with "disabled": the button that was pressed would lose the focus.)
 */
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
  for (const button of menu.querySelectorAll("[data-step], #note-hand")) button.setAttribute("aria-disabled", String(out));
  $("note-as-read").setAttribute("aria-disabled", String(out || isAsRead(edits, note.id)));
}

menu.addEventListener("click", (e) => {
  const button = e.target.closest("button"), note = picked();
  if (!button || !note || isOff(button)) return;
  if (button.dataset.step) {
    const [what, direction] = button.dataset.step.split(":");
    pane.reveal(note);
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
  const [first] = (stepped || []).map(noteOf).filter(Boolean).sort((a, b) => a.start - b.start), seen = paneReady() || panes.find((one) => one.visible());
  if (first && seen && !player.playing) seen.reveal(first);
  if (roll.selected == null) return;
  const note = picked();
  // Gone, or taken out and not to be seen.
  if (!note || (note.removed && !pane.showsRemoved())) { letGo(); return; }
  tell();
  if (!menuOpen()) return;
  fill();
  card.stay();
});
/**
 * The picture may have moved. The menu goes along, until its note is out of sight;
 * with still it stays, because it was the note that changed.
 */
export function followMenu({ still = false } = {}) {
  if (!menuOpen()) return;
  if (still) card.stay();
  if (!card.pane.ready()) letGo();
  else if (!asSheet.matches && card.pane.away(picked())) closeMenu();
  else card.follow();
}
on("frame", () => followMenu());
asSheet.addEventListener("change", () => {
  if (!menuOpen()) return;
  fill();
  card.place();
});
document.addEventListener("pointerdown", (e) => {
  if (roll.selected != null && !menu.contains(e.target) && !panes.some((one) => one.ready() && one.el.contains(e.target))) letGo();
});
on("open", () => {
  letGo();
  left = null;
  before.clear();
});
on("leave", letGo);
player.addEventListener("state", () => { if (player.playing) closeMenu(); });

// ---- the keys ------------------------------------------------------------------
const editing = () => Boolean(paneReady() && picked());
// With the focus on the score these two scroll it, as long as nothing is corrected there.
const upAndDown = () => editing() && (paneReady().el.contains(document.activeElement) || !$("sheet-pane").contains(document.activeElement));

/** Do something to the picked note; if it has scrolled away, the first press only brings it back. */
const act = (what) => () => {
  const note = picked();
  pane = paneReady();
  player.pause();
  if (!pane.reveal(note) && !note.removed) what(note);
};
const forPicked = (keys, label, what, when = editing) => shortcut(keys, label, act(what), { when });

/** Pick the next note, or the one before: from the one that is picked, or was until now, or from where the song is. */
export function pickNext(direction) {
  const at = paneReady();
  if (!at) return;
  const all = at.notes(), here = { when: player.time - 0.01 * direction, midi: 64 - 64 * direction };
  const from = picked() || (left && left.time === player.time) ? all.find((n) => n.id === left.id) || left : here;
  const next = neighbour(all.filter((n) => !n.gone), from, direction);
  if (!next) return;
  player.pause();
  at.reveal(noteOf(next.id));
  pick(noteOf(next.id), { menu: menuOpen(), at });
  sound(next.midi);
}
shortcut(",", "Pick the note before or after", () => pickNext(-1), { when: paneReady });
shortcut(".", "Pick the note before or after", () => pickNext(1), { when: paneReady });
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
  openMenu(paneReady());
  [...menu.querySelectorAll("[data-step], .note-actions button")].find((button) => !button.hidden && !isOff(button)).focus({ preventScroll: true });
}, { when: editing });
