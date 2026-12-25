// The keyboard shortcuts of the studio. A feature adds its own:
//
//   shortcut("l", "Loop", toggleLoop);
//   shortcut("Mod+z", "Undo", undo);                        // Cmd on a Mac, Ctrl elsewhere
//   shortcut("Escape", null, close, { when: isOpen, anywhere: true });
//
// Keys go by their names in KeyboardEvent.key; the space bar is "Space". The
// shortcut added last is asked first. One whose when() says no, or whose run()
// returns false, passes the key on to the next. The label is for the list in the
// help, and is what the button for the same thing says; a shortcut without one
// is left out of it.
//
// What opens and closes again adds its Escape when it opens and takes it back
// when it closes. So Escape closes what was opened last, and nothing below it.

import { scene } from "./scenes.js";

const shortcuts = [];
const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/**
 * @param options.when      a function; the shortcut only works while it returns true
 * @param options.anywhere  also while a field has the focus, or a button that would take the key
 * @returns a function that takes the shortcut back
 */
export function shortcut(keys, label, run, { when = () => true, anywhere = false } = {}) {
  const added = { keys, label, run, when, anywhere };
  shortcuts.unshift(added);
  return () => { shortcuts.splice(shortcuts.indexOf(added), 1); };
}

/**
 * Escape for something that opens and closes: returns a function to be told whether it is
 * open. It has the key while it is, and whatever was opened after it is asked first.
 * With when() it only has it while that is true.
 */
export function escapeFrom(close, { when } = {}) {
  let takeBack = null;
  return (open) => {
    if (open === Boolean(takeBack)) return;
    if (!open) takeBack();
    takeBack = open ? shortcut("Escape", null, close, { anywhere: true, when }) : null;
  };
}

function pressed(e) {
  const key = e.key === " " ? "Space" : e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const held = `${e.metaKey || e.ctrlKey ? "Mod+" : ""}${e.altKey ? "Alt+" : ""}`;
  // Shift counts when a shortcut asks for it, and is overlooked otherwise.
  return e.shiftKey ? [`${held}Shift+${key}`, `${held}${key}`] : [`${held}${key}`];
}

// A button that was clicked keeps the focus without showing it: nobody means it when
// they press the space bar. Nor does the score want a frame then. The browser would draw
// one with the next key, whatever that is, so it is asked as the focus comes.
let quiet = null;
function hush(el) {
  if (quiet) quiet.classList.remove("quiet");
  quiet = el;
  if (quiet) quiet.classList.add("quiet");
}
let pointing = false;                    // whether the mouse or a finger was used last, or a key
document.addEventListener("pointerdown", () => { pointing = true; }, true);
document.addEventListener("keydown", () => { pointing = false; }, true);
/** Whether the focus came to it by a click. Browsers draw a frame around a list even then. */
const clicked = (el) => !el.matches(":focus-visible") || (el.tagName === "SELECT" && pointing);
document.addEventListener("focusin", (e) => { if (e.target !== quiet) hush(clicked(e.target) ? e.target : null); });
document.addEventListener("focusout", () => { if (document.hasFocus()) hush(null); });       // else only another window has it for a while

// Whether what has the focus wants this key for itself. What is there to be pressed only
// wants the keys that press it, and a slider those that move it: all others still work. Of
// a slider or a list that was clicked nobody thinks any more, either; it keeps up and down.
const PRESS = [" ", "Enter"], UP_DOWN = ["ArrowUp", "ArrowDown"];
const MOVE = [...UP_DOWN, "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"];
function wanted(el, key) {
  if (["BUTTON", "SUMMARY"].includes(el.tagName) || el.type === "checkbox") return el !== quiet && PRESS.includes(key);
  if (el === quiet && (el.type === "range" || el.tagName === "SELECT")) return UP_DOWN.includes(key);
  if (el.type === "range") return MOVE.includes(key);
  return el.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName);
}

document.addEventListener("keydown", (e) => {
  if (scene() !== "studio" || e.defaultPrevented || document.querySelector("dialog[open]")) return;
  const busy = wanted(e.target, e.key);
  for (const keys of pressed(e)) {
    for (const s of [...shortcuts]) {
      if (s.keys !== keys || (busy && !s.anywhere) || !s.when()) continue;
      if (s.run(e) === false) continue;
      e.preventDefault();
      return;
    }
  }
});

// ---- the list of them, for the help -------------------------------------
const NAMES = { Mod: MAC ? "⌘" : "Ctrl", Alt: MAC ? "⌥" : "Alt", Shift: "Shift", ArrowLeft: "←", ArrowRight: "→",
                ArrowUp: "↑", ArrowDown: "↓", Escape: "Esc", PageUp: "Page ↑", PageDown: "Page ↓" };
const nameOf = (key) => NAMES[key] || (key.length === 1 ? key.toUpperCase() : key);

/** All shortcuts with a label, in the order they were added: Map of label -> [the names of the keys to press together, …]. */
export function listShortcuts() {
  const list = new Map();
  for (const { label, keys } of [...shortcuts].reverse()) {
    if (label) list.set(label, [...(list.get(label) || []), keys.split("+").map(nameOf)]);
  }
  return list;
}
