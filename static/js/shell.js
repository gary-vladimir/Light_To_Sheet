// Opening the page at once, even while the server is still waking up: what the
// page knows from the start, telling people what they are waiting for, the
// service worker that keeps the page (static/sw.js), and changing over to a new
// version of it.

import { $ } from "./util.js";
import { scene } from "./scenes.js";
import { server } from "./server.js";

/** What the server wrote into the page (src/page.py): sign-in or not, the limits. */
export const settings = JSON.parse($("settings").textContent);

// ============================================================
// While the server isn't there
// ============================================================
// Said where people look at that moment: on the start screen in the library's
// place, or beside its title when the songs are there already, and wherever
// something is on its way.
const NEWS = {
  waking: {
    start: "The server is waking up, which takes a few seconds. You can choose a video already.",
    songs: "The server is waking up",
    going: "The server is waking up. One moment.",
  },
  broken: {
    start: "The connection broke off. This page tries to get it back.",
    songs: "The connection broke off",
    going: "The connection broke off. This goes on as soon as it is back.",
  },
  offline: {
    start: "You're offline. Everything is back as soon as you're connected again.",
    songs: "You're offline",
    going: "You're offline, so this has to wait.",
  },
  lost: {
    start: "The server isn't answering at the moment. This page keeps trying.",
    songs: "The server isn't answering",
    going: "The server isn't answering. Still trying.",
  },
};
const places = [...document.querySelectorAll("[data-news]")];

server.follow((state, held) => {
  for (const place of places) {
    // Who is playing a song doesn't need the server, unless something was asked of it.
    const matters = held || place.id !== "studio-waiting";
    place.textContent = (matters && NEWS[state]?.[place.dataset.news]) || "";
  }
});

// The server answers as soon as it can give out the page, and only then loads
// what songs and videos take. While a request is open it gets on with that;
// otherwise Google hardly gives it any processor time, and the next press waits.
let preparing = false;
function prepare() {
  if (server.state !== "awake") { preparing = false; return; }           // it may have slept in between
  if (preparing || document.hidden) return;
  preparing = true;
  fetch("/api/ready", { cache: "no-store" }).catch(() => {});
}
server.follow(prepare);
document.addEventListener("visibilitychange", prepare);

// Somebody is here: have the server ready before it is needed. (Robots look at
// a page without touching it, and needn't wake anybody.)
for (const type of ["pointermove", "pointerdown", "keydown"]) {
  addEventListener(type, () => server.wake(), { capture: true, passive: true });
}
// And don't let them wait for the next try when the connection is back, or when
// they look at the page again: a phone that was locked has lost its connection.
addEventListener("online", () => server.nudge());
document.addEventListener("visibilitychange", () => { if (!document.hidden) server.nudge(); });

/** A link that was shared with the installed app (share_target in the manifest). It is taken out of the address. */
export function takeShared() {
  const shared = new URLSearchParams(location.search);
  const text = ["url", "text", "title"].map((part) => shared.get(part) || "").join(" ").trim();
  if (text) history.replaceState(null, "", location.pathname + location.hash);
  return (text.match(/https?:\/\/[^\s<>"]+/) || [""])[0];
}

// ============================================================
// The service worker
// ============================================================
const VERSION = (import.meta.url.match(/\/static\/([0-9a-f]{10})\//) || [])[1];
const workers = navigator.serviceWorker;          // missing in some private windows

async function keepPage() {
  // Everything that is needed now comes first.
  if (document.readyState !== "complete") await new Promise((r) => addEventListener("load", r, { once: true }));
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
// time the page is opened. A page that is never closed looks for it when somebody
// comes back to it, and changes over by itself: at the very start if nobody has
// touched it yet, or once it has been put aside for some minutes. (On a phone the
// window for signing in or choosing a video hides the page as well, but not for long.)
const LONG = 30 * 60 * 1000;
const ASIDE = 5 * 60 * 1000;
let newer = false, touched = Boolean(window.early.pressed), left = 0;
for (const type of ["pointerdown", "keydown", "dragenter"]) {
  addEventListener(type, () => { touched = true; }, { once: true, capture: true, passive: true });
}
const atRest = () => scene() === "idle" && !$("url-input").value && $("chosen").hidden && !document.querySelector("dialog[open]");

function changeOver() {
  const aside = document.hidden && Date.now() - left >= ASIDE;
  if (!newer || !atRest() || (touched && !aside)) return;
  const last = Number(sessionStorage.getItem("changed over") || 0);
  if (Date.now() - last < 60000) return;            // two servers with different versions: don't go back and forth
  sessionStorage.setItem("changed over", String(Date.now()));
  location.reload();
}

if (workers) {
  workers.addEventListener("message", ({ data }) => {
    if (!data || data.version === undefined || data.version === VERSION) return;
    newer = true;
    changeOver();
  });
}
document.addEventListener("visibilitychange", async () => {
  if (document.hidden) {
    left = Date.now();
    setTimeout(changeOver, ASIDE + 100);
    return;
  }
  const away = Date.now() - left;
  setTimeout(() => { if (!document.hidden) server.wake(); }, 1000);      // not for a tab that is only passed by
  if (away > LONG) workers?.controller?.postMessage({ look: true });
});
