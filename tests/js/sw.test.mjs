// The service worker's decisions, with stand-ins for the browser around it.
// (tests/browser/shell.test.mjs has the real thing.)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, mock, test } from "node:test";
import vm from "node:vm";

const SOURCE = readFileSync(new URL("../../static/sw.js", import.meta.url), "utf8");
const HERE = "https://video2notes.test", OURS = "aaaaaaaaaa", NEXT = "bbbbbbbbbb";
const html = (version, more = {}) => new Response(`<script src="/static/${version}/js/main.js"></script>`, { headers: { "Content-Type": "text/html" }, ...more });
const absolute = (request) => new URL(typeof request === "string" ? request : request.url, HERE).href;

/** Cache storage, as far as the worker uses it. room.files: how many files fit in. */
function cacheStorage(fetch, room) {
  const all = new Map();
  const fits = (more) => {
    if ([...all.values()].reduce((sum, kept) => sum + kept.size, more) > room.files) throw new DOMException("Quota exceeded.", "QuotaExceededError");
  };
  const open = async (name) => {
    if (!all.has(name)) all.set(name, new Map());
    const kept = all.get(name);
    return {
      match: async (request) => kept.get(absolute(request))?.clone(),
      put: async (request, response) => { fits(1); kept.set(absolute(request), response); },
      delete: async (request) => kept.delete(absolute(request)),
      keys: async () => [...kept.keys()].map((url) => ({ url })),
      addAll: async (urls) => {
        const answers = await Promise.all(urls.map((url) => fetch(url)));
        if (answers.some((a) => !a.ok)) throw new TypeError("Request failed");
        fits(urls.length);
        urls.forEach((url, i) => kept.set(absolute(url), answers[i]));
      },
    };
  };
  return {
    open, keys: async () => [...all.keys()], delete: async (name) => all.delete(name),
    match: async (request) => { for (const kept of all.values()) if (kept.has(absolute(request))) return kept.get(absolute(request)).clone(); },
    content: (name) => [...(all.get(name)?.keys() || [])],
  };
}

/** A worker of our version, in a browser with this network: net(url) gives a Response, or throws. */
function start(net, room = { files: Infinity }) {
  const listeners = {}, asked = [], did = { updates: 0, told: [] };
  const fetch = async (request, options) => { asked.push(absolute(request)); return net(absolute(request), options); };
  const caches = cacheStorage(fetch, room);
  const self = {
    PAGE: { version: OURS, files: ["js/main.js", "css/app.css"] },
    location: new URL(HERE), addEventListener: (type, fn) => { listeners[type] = fn; }, skipWaiting: async () => { did.skipped = true; },
    registration: { update: async () => { did.updates++; }, unregister: async () => { did.left = true; },
      navigationPreload: { enable: async () => { did.preload = true; } } },
    clients: { claim: async () => {}, matchAll: async () => [{ postMessage: (message) => did.told.push(message) }] },
  };
  vm.runInNewContext(SOURCE, { self, caches, fetch, URL, Response, Error, setTimeout, console });
  /** Hand the worker an event; answers with what it responded and whatever it still wanted to finish. */
  const send = (type, fields = {}) => {
    const waits = [];
    const event = { ...fields, waitUntil: (p) => waits.push(p), respondWith: (p) => { event.answer = p; } };
    listeners[type](event);
    return { answer: event.answer, done: async () => { for (let i = 0; i < waits.length; i++) await waits[i]; } };
  };
  const get = (url, more = {}) => send("fetch", { request: { url: absolute(url), method: "GET", mode: "cors", ...more } });
  return { caches, asked, did, send, get, visit: (path = "/", more = {}) => get(path, { mode: "navigate", ...more }) };
}

const server = (version = OURS) => async (url) => {
  const { pathname } = new URL(url);
  if (pathname === "/") return html(version);
  if (pathname === "/sw.js") return new Response("a worker");
  return pathname.startsWith(`/static/${version}/`) ? new Response(`file of ${version}`) : new Response("gone", { status: 404 });
};
async function installed(net = server(), { empty = false } = {}) {
  let now = net;
  const worker = start((...args) => now(...args));
  if (!empty) await worker.send("install").done();
  await worker.send("activate").done();
  worker.asked.length = 0;
  return Object.assign(worker, { network(next) { now = next; } });
}
const settled = () => new Promise((r) => setImmediate(r));

beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
afterEach(() => mock.timers.reset());

test("it keeps one version whole, and takes over", async () => {
  const worker = await installed();
  assert.deepEqual(worker.caches.content(`page-${OURS}`), [`${HERE}/`, `${HERE}/static/${OURS}/js/main.js`, `${HERE}/static/${OURS}/css/app.css`]);
  assert.ok(worker.did.skipped && worker.did.preload);
  assert.equal(worker.did.told[0].version, OURS);
});

test("when anything is missing, nothing is kept and it is not used", async () => {
  const broken = async (url) => (url.endsWith("app.css") ? new Response("", { status: 503 }) : server()(url));
  const offline = async (url) => { if (url.endsWith("main.js")) throw new TypeError("Failed to fetch"); return server()(url); };
  for (const net of [broken, offline, server(NEXT), async () => new Response("Error", { status: 500 })]) {
    const worker = start(net);
    await assert.rejects(worker.send("install").done());
    assert.deepEqual(await worker.caches.keys(), []);
    assert.ok(!worker.did.skipped);
  }
});

test("with a full disk the version before makes room, and an old page never stays for good", async () => {
  const before = async (worker) => { await (await worker.caches.open("page-1")).put("/", html("1")); await worker.caches.open("others"); };
  const room = { files: 3 }, worker = start(server(), room);                   // the page and its two files
  await before(worker);
  await worker.send("install").done();
  assert.deepEqual(await worker.caches.keys(), [`page-${OURS}`]);

  const none = start(server(), { files: 1 });
  await before(none);
  await assert.rejects(none.send("install").done(), { name: "QuotaExceededError" });
  assert.deepEqual(await none.caches.keys(), []);
  // The worker before is still in charge then, with nothing left to show: it lets the server answer.
  const old = await installed(server(NEXT), { empty: true });
  assert.match(await (await old.visit().answer).text(), new RegExp(NEXT));
});

test("the page comes from the server if it answers in time", async () => {
  const worker = await installed();
  worker.network(async () => new Response("fresh from the server", { headers: { "X-From": "server" } }));
  assert.equal((await worker.visit("/?anything").answer).headers.get("X-From"), "server");
  // What the server refuses on purpose is not covered up.
  worker.network(async () => new Response("no", { status: 404 }));
  assert.equal((await worker.visit().answer).status, 404);
});

test("the kept page shows when the server is slow, away, or only its platform answers", async () => {
  const worker = await installed();
  let wake;
  worker.network(() => new Promise((r) => { wake = r; }));
  const slow = worker.visit();
  let shown = null;
  slow.answer.then((page) => { shown = page; });
  await settled();
  mock.timers.tick(300);
  await settled();
  assert.equal(shown, null, "the server gets a moment");
  mock.timers.tick(100);
  await settled();
  assert.match(await shown.text(), new RegExp(OURS));
  wake(html(OURS));
  await slow.done();
  assert.equal(worker.did.updates, 0);

  worker.network(async () => { throw new TypeError("Failed to fetch"); });
  assert.match(await (await worker.visit().answer).text(), new RegExp(OURS));
  for (const status of [429, 500, 502, 503, 504]) {
    worker.network(async () => new Response("Error", { status }));
    assert.match(await (await worker.visit().answer).text(), new RegExp(OURS), String(status));
  }
});

test("another version on the server is fetched for the next visit, however late it answers", async () => {
  const worker = await installed();
  worker.network(server(NEXT));
  const quick = worker.visit();
  assert.match(await (await quick.answer).text(), new RegExp(NEXT));
  await quick.done();
  assert.equal(worker.did.updates, 1);

  let wake;
  worker.network(() => new Promise((r) => { wake = r; }));
  const slow = worker.visit();
  await settled();
  mock.timers.tick(1000);
  assert.match(await (await slow.answer).text(), new RegExp(OURS));
  worker.network(server(NEXT));
  wake(html(NEXT));                                     // the page may be closed by now
  await slow.done();
  assert.equal(worker.did.updates, 2);
  await worker.send("message", { data: { look: true } }).done();      // or it has been open for days
  assert.equal(worker.did.updates, 3);
  assert.ok(!worker.did.left);
});

test("back at a version from before there was a worker, it goes, with all that it kept", async () => {
  const before = async (url) => (new URL(url).pathname === "/" ? new Response("the page of yesterday") : new Response("Not Found", { status: 404 }));
  const worker = await installed();
  await worker.caches.open("others");
  worker.did.told.length = 0;
  worker.network(before);
  const visit = worker.visit();
  assert.equal(await (await visit.answer).text(), "the page of yesterday");
  await visit.done();
  assert.ok(worker.did.left);
  assert.equal(worker.did.updates, 0);
  assert.deepEqual(await worker.caches.keys(), []);
  assert.deepEqual({ ...worker.did.told[0] }, { version: "" }, "a page that is open hears of it");

  // An error is no version, and neither is a server that says nothing about its worker.
  for (const status of [404, 403, 503]) {
    const other = await installed();
    other.network(async (url) => (new URL(url).pathname === "/" && status !== 503 ? new Response("no", { status }) : new Response("Error", { status })));
    await other.visit().done();
    assert.ok(!other.did.left, String(status));
  }
  const half = await installed();
  half.network(async (url) => (new URL(url).pathname === "/" ? html(NEXT) : new Response("Error", { status: 503 })));
  await half.visit().done();
  assert.ok(!half.did.left);
  assert.equal((await half.caches.keys()).length, 1);
});

test("a request the browser has already sent ahead is used", async () => {
  const worker = await installed();
  const { answer } = worker.send("fetch", { request: { url: `${HERE}/`, method: "GET", mode: "navigate" }, preloadResponse: Promise.resolve(html(OURS, { status: 203 })) });
  assert.equal((await answer).status, 203);
  assert.deepEqual(worker.asked, []);
});

test("when nothing is ever heard of it, as in Safari, the server is asked again, and a new version still gets through", async () => {
  const worker = await installed();
  worker.network(server(NEXT));
  const visit = worker.send("fetch", { request: { url: `${HERE}/`, method: "GET", mode: "navigate" }, preloadResponse: new Promise(() => {}) });
  await settled();
  mock.timers.tick(400);
  assert.match(await (await visit.answer).text(), new RegExp(OURS));
  let over = false;
  visit.done().then(() => { over = true; });
  for (let i = 0; i < 10; i++) await settled();
  assert.ok(over, "until then the next worker has to wait");
  assert.equal(worker.did.updates, 1);
});

test("files come from their own version, and only from there", async () => {
  const worker = await installed();
  assert.equal(await (await worker.get(`/static/${OURS}/js/main.js`).answer).text(), `file of ${OURS}`);
  assert.deepEqual(worker.asked, []);
  worker.network(server(NEXT));
  assert.equal(await (await worker.get(`/static/${NEXT}/js/main.js`).answer).text(), `file of ${NEXT}`);
  assert.equal((await worker.get("/static/cccccccccc/js/main.js").answer).status, 404);
  assert.equal(worker.caches.content(`page-${OURS}`).length, 3, "nothing of another version gets in between");
});

test("it stays out of everything else", async () => {
  const worker = await installed();
  const passed = [worker.get("/api/jobs"), worker.get("/api/config"), worker.visit("/api/jobs/1/files/song.mid"), worker.visit("/other"),
    worker.get("/static/js/main.js"), worker.get("/"), worker.get("/sw.js"),
    worker.get(`/static/${OURS}/js/main.js`, { method: "HEAD" }), worker.visit("/", { method: "POST" }),
    worker.get("https://identitytoolkit.googleapis.com/v1/accounts:lookup"), worker.get("https://securetoken.googleapis.com/v1/token"),
    worker.get("https://light-to-sheet.firebaseapp.com/__/auth/iframe.js"), worker.get("https://cdn.jsdelivr.net/npm/thing@latest/x.js")];
  for (const { answer } of passed) assert.equal(answer, undefined);
});

test("only the version before is kept beside its own", async () => {
  const worker = start(server());
  for (const name of ["page-1", "others", "page-2", "page-3"]) await worker.caches.open(name);
  await worker.send("install").done();
  await worker.send("activate").done();
  assert.deepEqual(await worker.caches.keys(), ["others", "page-3", `page-${OURS}`]);
});

const NOTATION = "https://cdn.jsdelivr.net/npm/opensheetmusicdisplay@1.9.0/build/opensheetmusicdisplay.min.js";
const FONTS = "https://fonts.googleapis.com/css2?family=Fraunces&display=swap";

test("pinned files of other servers are kept the first time they are used, errors are not", async () => {
  const worker = await installed();
  worker.network(async () => new Response("busy", { status: 503 }));
  assert.equal((await worker.get(NOTATION).answer).status, 503);
  worker.network(async (url, options) => new Response(`renderer, ${options.mode}`));
  const first = worker.get(NOTATION, { mode: "no-cors" });
  assert.equal(await (await first.answer).text(), "renderer, cors");
  await first.done();
  worker.network(async () => { throw new TypeError("Failed to fetch"); });
  assert.equal(await (await worker.get(NOTATION).answer).text(), "renderer, cors");
});

test("the list of fonts shows as it was, and is brought up to date behind it", async () => {
  const worker = await installed();
  let edition = 1;
  worker.network(async () => new Response(`fonts ${edition++}`));
  const read = async () => { const got = worker.get(FONTS); const text = await (await got.answer).text(); await got.done(); return text; };
  assert.deepEqual([await read(), await read(), await read()], ["fonts 1", "fonts 1", "fonts 2"]);
  worker.network(async () => { throw new TypeError("Failed to fetch"); });
  assert.equal(await read(), "fonts 3");
});

test("what the page had loaded before is fetched for keeping, but nothing it shouldn't have", async () => {
  const worker = await installed();
  worker.network(async (url) => new Response(url));
  await worker.send("message", { data: { keep: [NOTATION, FONTS, "https://evil.test/x.js", `${HERE}/api/jobs`] } }).done();
  assert.deepEqual(worker.caches.content("others").sort(), [NOTATION, FONTS].sort());
  await worker.send("message", { data: null }).done();
});

test("what is kept from others doesn't grow for ever", async () => {
  const worker = await installed();
  worker.network(async (url) => new Response(url));
  for (let i = 0; i < 50; i++) {
    const got = worker.get(`https://fonts.gstatic.com/s/font${i}.woff2`);
    await got.answer;
    await got.done();
  }
  const kept = worker.caches.content("others");
  assert.equal(kept.length, 40);
  assert.ok(kept.at(-1).endsWith("font49.woff2"));
});
