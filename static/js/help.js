// The help: a few sentences on what can be done, and the keys for it. The
// sentences are in the page (index.html), the keys come from the features.

import { $, press } from "./util.js";
import { listShortcuts, shortcut } from "./keys.js";

const dialog = $("help-dialog");
const touch = window.matchMedia("(hover: none), (pointer: coarse)");

const make = (tag, ...content) => {
  const el = document.createElement(tag);
  el.append(...content);
  return el;
};

/** Keys to press: one combination, or one of several. What they have in common is said once: "Shift ← or →". */
function keysOf(ways) {
  const held = ways[0].slice(0, -1), same = ways.every((keys) => String(keys.slice(0, -1)) === String(held));
  return make("dt", ...ways.flatMap((keys, i) => [i ? " or " : "", ...(i && same ? keys.slice(-1) : keys).map((key) => make("kbd", key))]));
}

function showHelp(e) {
  for (const el of dialog.querySelectorAll(".press")) el.textContent = press();
  // Who only has fingers has no use for keys. Who asks with a key has a keyboard.
  $("help-keys").hidden = touch.matches && e.type !== "keydown";
  $("keys-list").replaceChildren(...[...listShortcuts()].map(([label, ways]) => make("div", keysOf(ways), make("dd", label))));
  dialog.showModal();
  dialog.scrollTop = 0;                                // wherever it was left the last time
}

$("help-open").addEventListener("click", showHelp);
shortcut("?", "Help", showHelp);
