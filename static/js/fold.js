// Things that stay folded away behind a button until they are wanted.
//
//   const menu = fold($("song-more"), $("song-panel"), { floating: true });
//
// The panel shows while it has the class "open". One that floats over the page
// closes by itself: on a click elsewhere, on Esc, and once something in it has
// been chosen. One that has its place in the page stays until its button is
// pressed again (or Esc, while the focus is in it).

import { shortcut } from "./keys.js";

/** Returns { open(), close(), isOpen() }. */
export function fold(button, panel, { floating = false } = {}) {
  const isOpen = () => panel.classList.contains("open");
  const set = (open) => {
    panel.classList.toggle("open", open);
    button.setAttribute("aria-expanded", String(open));
  };
  const close = () => {
    const inside = panel.contains(document.activeElement);
    set(false);
    if (inside) button.focus({ preventScroll: true });
  };
  const at = (el) => panel.contains(el) || button.contains(el);

  button.addEventListener("click", () => set(!isOpen()));
  shortcut("Escape", null, close, { anywhere: true, when: () => isOpen() && (floating || at(document.activeElement)) });
  if (floating) {
    document.addEventListener("pointerdown", (e) => { if (!at(e.target)) set(false); });
    panel.addEventListener("focusout", (e) => { if (e.relatedTarget && !at(e.relatedTarget)) set(false); });
    panel.addEventListener("click", (e) => { if (e.target.closest("button")) close(); });
  }
  return { open: () => set(true), close, isOpen };
}
