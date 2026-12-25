// Things that stay folded away behind a button until they are wanted.
//
//   const menu = fold($("song-more"), $("song-panel"), { floating: true });
//
// The panel shows while it has the class "open". One that floats over the page
// closes by itself: on a click elsewhere, on Esc, once something in it has been
// chosen, and when the song is left. One that has its place in the page stays
// until its button is pressed again (or Esc, while the focus is in it).

import { shortcut } from "./keys.js";
import { onScene } from "./scenes.js";

/** Returns { open(), close(), isOpen() }. */
export function fold(button, panel, { floating = false } = {}) {
  const isOpen = () => panel.classList.contains("open");
  let takeBack = null;                                 // its Escape, which it has while it is open
  const set = (open) => {
    if (open === isOpen()) return;
    panel.classList.toggle("open", open);
    button.setAttribute("aria-expanded", String(open));
    if (open) takeBack = shortcut("Escape", null, close, { anywhere: true, when: () => floating || at(document.activeElement) });
    else takeBack();
  };
  const close = () => {
    const inside = panel.contains(document.activeElement);
    set(false);
    if (inside) button.focus({ preventScroll: true });
  };
  const at = (el) => panel.contains(el) || button.contains(el);

  button.addEventListener("click", () => set(!isOpen()));
  if (floating) {
    document.addEventListener("pointerdown", (e) => { if (!at(e.target)) set(false); });
    for (const el of [button, panel]) el.addEventListener("focusout", (e) => { if (e.relatedTarget && !at(e.relatedTarget)) set(false); });
    panel.addEventListener("click", (e) => { if (e.target.closest("button")) close(); });
    onScene(() => set(false));
  }
  return { open: () => set(true), close, isOpen };
}
