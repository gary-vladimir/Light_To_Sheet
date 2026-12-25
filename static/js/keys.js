// The keyboard shortcuts of the studio. A feature adds its own:
//
//   shortcut("l", "Repeat a few bars", toggleLoop);
//   shortcut("Mod+z", "Undo a correction", undo);           // Cmd on a Mac, Ctrl elsewhere
//   shortcut("Escape", null, close, { when: isOpen, anywhere: true });
//
// Keys go by their names in KeyboardEvent.key; the space bar is "Space". The
// shortcut added last is asked first. One whose when() says no, or whose run()
// returns false, passes the key on to the next. Without a label a shortcut is
// left out of the list that "?" shows.

import { $ } from "./util.js";
import { scene } from "./scenes.js";

const shortcuts = [];
const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/**
 * @param options.when      a function; the shortcut only works while it returns true
 * @param options.anywhere  also while a field has the focus, or a button that would take the key
 */
export function shortcut(keys, label, run, { when = () => true, anywhere = false } = {}) {
  shortcuts.unshift({ keys, label, run, when, anywhere });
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
document.addEventListener("focusin", (e) => { if (e.target !== quiet) hush(e.target.matches(":focus-visible") ? null : e.target); });
document.addEventListener("focusout", () => { if (document.hasFocus()) hush(null); });       // else only another window has it for a while

// Whether what has the focus wants this key for itself. A button and a tick box
// only want to be pressed; the arrows and letters still work while they have it.
function wanted(el, key) {
  if (el.tagName === "BUTTON" || el.type === "checkbox") return el !== quiet && (key === " " || key === "Enter");
  return el.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName);
}

document.addEventListener("keydown", (e) => {
  if (scene() !== "studio" || e.defaultPrevented || document.querySelector("dialog[open]")) return;
  const busy = wanted(e.target, e.key);
  for (const keys of pressed(e)) {
    for (const s of shortcuts) {
      if (s.keys !== keys || (busy && !s.anywhere) || !s.when()) continue;
      if (s.run(e) === false) continue;
      e.preventDefault();
      return;
    }
  }
});

// ---- the list of them, behind "?" ------------------------------------
const NAMES = { Mod: MAC ? "⌘" : "Ctrl", Alt: MAC ? "⌥" : "Alt", Shift: "Shift", ArrowLeft: "←", ArrowRight: "→",
                ArrowUp: "↑", ArrowDown: "↓", Escape: "Esc", PageUp: "Page ↑", PageDown: "Page ↓" };

export function showShortcuts() {
  const list = $("keys-list");
  list.textContent = "";
  const byLabel = new Map();
  for (const s of [...shortcuts].reverse()) {
    if (s.label) byLabel.set(s.label, [...(byLabel.get(s.label) || []), s.keys]);
  }
  for (const [label, combinations] of byLabel) {
    const keys = document.createElement("dt"), what = document.createElement("dd");
    combinations.forEach((combination, i) => {
      if (i) keys.append(" or ");
      for (const key of combination.split("+")) {
        const cap = document.createElement("kbd");
        cap.textContent = NAMES[key] || (key.length === 1 ? key.toUpperCase() : key);
        keys.append(cap);
      }
    });
    what.textContent = label;
    list.append(keys, what);
  }
  $("keys-dialog").showModal();
}
shortcut("?", "Show this list", showShortcuts);
