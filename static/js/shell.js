// Opening the page at once, even while the server is still waking up: what the
// page knows from the start, the service worker that keeps it (static/sw.js),
// and changing over to a new version of it.

import { $ } from "./util.js";
import { scene } from "./scenes.js";
import { server } from "./server.js";

/** What the server wrote into the page (src/page.py): sign-in or not, the limits. */
export const settings = JSON.parse($("settings").textContent);

const VERSION = (import.meta.url.match(/\/static\/([0-9a-f]{10})\//) || [])[1];
const workers = navigator.serviceWorker;          // missing in some private windows

// ============================================================
// The service worker
// ============================================================
async function keepPage() {
  // Once everything that is needed now has been loaded, and the server is there to give it out.
  if (document.readyState !== "complete") await new Promise((r) => addEventListener("load", r, { once: true }));
  await server.ready();
  const first = !workers.controller;
  await workers.register("/sw.js", { updateViaCache: "none" });
  if (!first) return;
  // It hasn't seen what the page fetched from others before it was there: the fonts, say.
  const { active } = await workers.ready;
  const others = performance.getEntriesByType("resource").map((r) => r.name).filter((url) => !url.startsWith(location.origin));
  active.postMessage({ keep: [...new Set(others)] });
}

async function dropPage() {
  const registration = await workers.getRegistration("/");
  if (!registration) return;
  await registration.unregister();
  for (const name of await caches.keys()) if (/^(page-.*|others)$/.test(name)) await caches.delete(name);
}

// While developing it is only there when asked for: /?sw=1.
const wanted = settings.worker === "on" || (settings.worker === "ask" && new URLSearchParams(location.search).has("sw"));
if (workers) (wanted ? keepPage() : dropPage()).catch((err) => console.info("The page isn't kept in this browser:", err.message));

// ============================================================
// A new version
// ============================================================
// It is fetched in the background while the old one is in use, and shows the next
// time the page is opened. A page that is never closed changes over by itself:
// at the very start if nobody has touched it yet, or later while nobody is looking.
let newer = false, touched = false;
for (const type of ["pointerdown", "keydown", "dragenter"]) {
  addEventListener(type, () => { touched = true; }, { once: true, capture: true, passive: true });
}
const atRest = () => scene() === "idle" && !$("url-input").value && $("chosen").hidden && !document.querySelector("dialog[open]");

function changeOver() {
  if (!newer || !atRest() || (touched && !document.hidden)) return;
  const last = Number(sessionStorage.getItem("changed over") || 0);
  if (Date.now() - last < 60000) return;            // two servers with different versions: don't go back and forth
  sessionStorage.setItem("changed over", String(Date.now()));
  location.reload();
}

if (workers) {
  workers.addEventListener("message", ({ data }) => {
    if (!data || !data.version || data.version === VERSION) return;
    newer = true;
    changeOver();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) setTimeout(changeOver, 20000);
  });
}
