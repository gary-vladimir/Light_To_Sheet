// The service worker. It keeps the page and its files in the browser, so that
// someone who comes back sees the page at once, even while the server is still
// waking up or the network is gone.
//
// The server puts a line above this one: self.PAGE = { version, files }. So a
// worker stands for one version of the page. It keeps that version whole or not
// at all: when its installation fails, the browser throws it away, and the
// worker before it stays in charge. And because all files have the version in
// their address, new and old ones never meet in one page.
//
// Everything under /api/ (sign-in, uploads, progress) and everything that isn't
// a plain GET passes by untouched. How to get rid of all this in an emergency:
// DEPLOYMENT.md, "Switching the service worker off". Going back to a version from
// before there was a service worker takes nothing: this one then goes by itself.

const { version, files } = self.PAGE;
const MINE = `page-${version}`;
const OTHERS = "others";                 // fonts, the notation renderer, the sign-in library
// ms for the network, before the kept page is shown. A server that is awake and
// not too far away makes it, and then a new version shows at once.
const PATIENCE = 350;

// Addresses on other servers that give the same file for ever …
const LASTING = [/^https:\/\/cdn\.jsdelivr\.net\/npm\/[^/]+@\d+\.\d+\.\d+\//,
  /^https:\/\/www\.gstatic\.com\/firebasejs\//, /^https:\/\/fonts\.gstatic\.com\//];
// … and one that is brought up to date now and then: which font files there are.
const CHANGING = /^https:\/\/fonts\.googleapis\.com\/css2\?/;
const isOther = (url) => CHANGING.test(url) || LASTING.some((address) => address.test(url));

self.addEventListener("install", (event) => {
  event.waitUntil(keepPage().then(() => self.skipWaiting()));
});

async function keepPage() {
  try {
    await fetchPage();
  } catch (err) {
    if (err.name !== "QuotaExceededError") throw err;
    // There isn't room for two versions. Without the one before, the page comes
    // from the server for once; with it, nobody would ever get past it.
    for (const name of await caches.keys()) await clear(name);
    await fetchPage();
  }
}

/** Throws a cache away, file by file: as a whole it would take up its room for as long as the worker before has it open. */
async function clear(name) {
  const cache = await caches.open(name);
  await Promise.all((await cache.keys()).map((request) => cache.delete(request)));
  await caches.delete(name);
}

async function fetchPage() {
  try {
    const cache = await caches.open(MINE);
    // While a new version is being published, a server with the other one may answer.
    const page = await fetch("/", { cache: "no-cache" });
    if (!page.ok || !isMine(await page.clone().text())) throw new Error(`The server has another version than ${version}.`);
    await cache.put("/", page);
    await cache.addAll(files.map((name) => `/static/${version}/${name}`));
  } catch (err) {
    await caches.delete(MINE);
    throw err;
  }
}

const isMine = (html) => html.includes(`/static/${version}/`);

self.addEventListener("activate", (event) => event.waitUntil(takeOver()));

async function takeOver() {
  // The version before may still be open in a tab: it goes when the next one comes.
  const older = (await caches.keys()).filter((name) => name.startsWith("page-") && name !== MINE);
  await Promise.all(older.slice(0, -1).map((name) => caches.delete(name)));
  // Lets the browser ask the server while it is still starting this worker.
  if (self.registration.navigationPreload) await self.registration.navigationPreload.enable();
  await self.clients.claim();
  await tellPages(version);
}

/** Which version there is from now on. A page with another one changes over when it suits (shell.js). */
async function tellPages(now) {
  for (const page of await self.clients.matchAll()) page.postMessage({ version: now });
}

self.addEventListener("fetch", (event) => {
  const { request } = event, { origin, pathname } = new URL(request.url);
  if (request.method !== "GET") return;
  if (origin !== self.location.origin) {
    if (isOther(request.url)) event.respondWith(openOther(event));
  } else if (pathname === "/" && request.mode === "navigate") {
    event.respondWith(openPage(event));
  } else if (/^\/static\/[0-9a-f]{10}\//.test(pathname)) {
    event.respondWith(openFile(request));
  }
});

/** The page as the server has it; the kept one if that takes too long, or goes wrong. */
async function openPage(event) {
  const kept = await (await caches.open(MINE)).match("/");
  if (!kept) return (await event.preloadResponse) || fetch(event.request);
  const answer = askServer(event);
  event.waitUntil(answer);
  return (await Promise.race([answer, new Promise((r) => setTimeout(r, PATIENCE))])) || kept;
}

/** The server's answer, or null when there is none or only an error of the platform. */
async function askServer(event) {
  try {
    const answer = (await sentAhead(event)) || (await fetch(event.request));
    if (answer.status === 429 || answer.status >= 500) return null;
    const copy = answer.clone();
    event.waitUntil(copy.text().then((html) => isMine(html) || (answer.ok && follow())).catch(() => {}));
    return answer;
  } catch {
    return null;
  }
}

/**
 * What came of the request that the browser had sent ahead, if that is known soon.
 * Once the kept page shows, Safari never says so any more (WebKit bug 258196).
 * This worker would wait for ever then, and the one of a new version for this one.
 */
const sentAhead = (event) => Promise.race([event.preloadResponse, new Promise((r) => setTimeout(r, PATIENCE))]);

/**
 * The server has another version of the page, and so another worker. The browser
 * looks for that by itself, but not when the page is closed before a sleeping
 * server has woken up.
 */
async function follow() {
  const { status } = await fetch("/sw.js", { cache: "no-store" });
  if (status !== 404) return self.registration.update();
  // A version from before there was a worker. A browser keeps the one it has, even
  // when it is gone from the server, and would show this version for ever.
  for (const name of await caches.keys()) await caches.delete(name);
  await self.registration.unregister();
  await tellPages("");
}

async function openFile(request) {
  return (await caches.match(request.url, { ignoreVary: true })) || fetch(request);
}

async function openOther(event) {
  const { url } = event.request;
  const kept = await (await caches.open(OTHERS)).match(url, { ignoreVary: true });
  if (kept && !CHANGING.test(url)) return kept;
  const fresh = keepOther(url);
  event.waitUntil(fresh.catch(() => {}));
  return kept || fresh.catch(() => fetch(event.request));
}

/** Fetch a file from another server and keep it. Asked for openly (CORS), or an error couldn't be told from a file. */
async function keepOther(url) {
  const answer = await fetch(url, { mode: "cors", credentials: "omit" });
  if (answer.ok) {
    const cache = await caches.open(OTHERS);
    await cache.put(url, answer.clone()).catch(() => {});         // no room left: then not
    const all = await cache.keys();
    await Promise.all(all.slice(0, -40).map((oldest) => cache.delete(oldest)));
  }
  return answer;
}

self.addEventListener("message", (event) => {
  // Somebody came back to a page that had been open for long: is there a new version?
  if (event.data && event.data.look) event.waitUntil(follow().catch(() => {}));
  // What the page had already fetched from others before there was a worker.
  const addresses = (event.data && event.data.keep) || [];
  event.waitUntil(Promise.allSettled(addresses.filter(isOther).map(async (url) => {
    if (!(await caches.match(url, { ignoreVary: true }))) await keepOther(url);
  })));
});
