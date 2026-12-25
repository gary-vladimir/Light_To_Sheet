// How a page gets out of trouble by itself: when a new version comes out, when
// some of its files are missing, and when the service worker has to go.
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { launch } from "./chrome.mjs";
import { openGate } from "./gate.mjs";

const { BASE_URL, SONG_ID } = process.env;
let browser, gate, page;
before(async () => { browser = await launch(); gate = await openGate(BASE_URL); });
after(async () => { await browser.close(); await gate.close(); });
beforeEach(async () => {
  gate.awake(); gate.forget();
  gate.settings.worker = "on";
  page = await browser.page();
  await page.cdp("Storage.clearDataForOrigin", { origin: gate.url, storageTypes: "all" });       // a first visit
});
afterEach(async () => { await page.close(); });

const ONE = "1111111111", TWO = "2222222222", THREE = "3333333333", FOUR = "4444444444", FIVE = "5555555555";
const running = () => page.waitFor(() => window.video2notes);
const showing = (version) => page.waitFor((v) => globalThis.editions?.every((line) => line.startsWith(v)) && window.video2notes,
  { args: [version], timeout: 30000 });
const kept = (version) => page.waitFor(async (name) => (await caches.keys()).includes(name)
  && (await navigator.serviceWorker.getRegistration())?.active, { args: [`page-${version}`] });

test("a page that nobody has touched changes over to the new version by itself", async () => {
  gate.deploy(ONE);
  await page.goto(gate.url);
  await kept(ONE);
  await page.goto("about:blank");
  gate.deploy(TWO);
  gate.sleep();
  await page.goto(gate.url);
  await showing(ONE);                               // from the browser: the server is still waking up
  gate.awake();
  await showing(TWO);
});

test("a page in use changes over once it has been put aside for some minutes, not for a moment", async () => {
  await page.before(() => {
    // A page that can be put aside, and a clock that can be put forward.
    const { now } = Date, { setTimeout } = window, later = [];
    window.hide = () => {
      Object.defineProperty(document, "hidden", { get: () => true });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    window.setTimeout = (fn, ms, ...more) => (ms >= 20000 ? later.push({ fn, ms }) : setTimeout(fn, ms, ...more));
    window.wait = (passed) => {
      Date.now = () => now() + passed;
      for (const { fn, ms } of later) if (ms <= passed) fn();
    };
  });
  gate.deploy(ONE);
  await page.goto(gate.url);
  await kept(ONE);
  await page.goto("about:blank");
  gate.deploy(TWO);
  gate.sleep();
  await page.goto(gate.url);
  await showing(ONE);
  await page.click("#url-input");
  await page.eval(() => { window.told = new Promise((r) => navigator.serviceWorker.addEventListener("message", r, { once: true })).then(() => true); });
  gate.awake();
  await page.eval(() => window.told);
  await page.eval(() => { window.same = true; window.hide(); window.wait(60000); });
  await page.sleep(300);
  assert.equal(await page.eval(() => window.same), true, "the window for signing in may be open");
  await page.eval(() => { setTimeout(() => window.wait(301000), 0); });
  await showing(TWO);
});

test("on a full disk the version before makes room, and nobody is stuck with an old page", async () => {
  const room = (bytes) => page.cdp("Storage.overrideQuotaForOrigin", { origin: gate.url, quotaSize: Math.round(bytes) });
  const settled = (names) => page.waitFor(async (expected) => {
    const { active, installing, waiting } = await navigator.serviceWorker.getRegistration();
    return active && !installing && !waiting && String(await caches.keys()) === expected;
  }, { args: [names] });
  gate.deploy(ONE);
  await page.goto(gate.url);
  await kept(ONE);
  await room(1.5 * (await page.eval(() => navigator.storage.estimate())).usage);
  await page.goto("about:blank");
  gate.deploy(TWO);
  await page.goto(gate.url);
  await settled(`page-${TWO}`);
  await page.goto("about:blank");
  gate.sleep();
  await page.goto(gate.url);
  await showing(TWO);                               // it is there whole
  gate.awake();

  await room(1);
  await page.goto("about:blank");
  gate.deploy(FIVE);
  await page.goto(gate.url);
  await settled("");
  await page.goto("about:blank");
  await page.goto(gate.url);
  await showing(FIVE);                              // from the server, as long as there is no room for it
  await page.cdp("Storage.overrideQuotaForOrigin", { origin: gate.url });
});

test("switched off, the service worker takes itself and all that it kept away", async () => {
  gate.deploy(ONE);
  await page.goto(gate.url);
  await kept(ONE);
  await page.goto("about:blank");
  gate.settings.worker = "off";
  gate.deploy(TWO);
  gate.sleep();
  await page.goto(gate.url);
  await showing(ONE);                               // once more: nobody could tell it yet
  gate.awake();
  const gone = async () => !(await navigator.serviceWorker.getRegistration()) && !(await caches.keys()).length;
  await page.waitFor(gone, { timeout: 30000 });
  await page.goto("about:blank");
  await page.goto(gate.url);
  await showing(TWO);
  assert.equal(await page.eval(gone), true);
});

test("when a file is missing the page starts over, and says so if that doesn't help", async () => {
  gate.settings.worker = "off";                     // it would ask for the page as well, and be counted
  const opened = () => gate.took("GET /").filter((line) => line === "GET /").length;
  gate.deploy(THREE);
  gate.fail(500, Infinity, { of: (path) => path.endsWith("/js/tip.js") && opened() < 2 });
  await page.goto(gate.url);
  await running();
  assert.equal(opened(), 2);
  assert.equal(await page.eval(() => document.querySelector("#start-error").hidden), true);
  const all = gate.took("GET /"), before = all.slice(0, all.lastIndexOf("GET /")).filter((line) => line.endsWith("/js/tip.js"));
  assert.equal(before.length, 2, "it is asked for once more before that, or Safari wouldn't do it at all any more");

  await page.eval(() => sessionStorage.clear());
  await page.goto("about:blank");
  await page.cdp("Storage.clearDataForOrigin", { origin: gate.url, storageTypes: "all" });
  gate.forget();
  gate.deploy(FOUR);                                // nothing of it is in the browser yet
  gate.fail(500, Infinity, { of: (path) => path.endsWith("/js/tip.js") });
  await page.goto(`${gate.url}/#${SONG_ID}`);
  await page.waitFor(() => document.querySelector("#start-error").getClientRects().length);
  assert.match(await page.eval(() => document.querySelector("#start-error").innerText), /didn't load completely/);
  assert.equal(await page.eval(() => document.querySelector("#scene-opening").hidden), true, "no song is on its way any more");
  assert.equal(opened(), 2, "it doesn't go on for ever");
});

test("after going back to a version from before the service worker, people get to see it", async () => {
  gate.deploy(ONE);
  await page.goto(gate.url);
  await kept(ONE);
  await page.goto("about:blank");
  gate.settings.worker = "";                        // that server knows nothing of a worker
  gate.sleep();
  await page.goto(gate.url);
  await showing(ONE);                               // once more: nobody could tell it yet
  gate.awake();
  // Nobody has touched this page, so it changes over at once.
  await page.waitFor(() => document.title === "The page of yesterday");
  assert.deepEqual(await page.eval(async () => [Boolean(await navigator.serviceWorker.getRegistration()), await caches.keys()]), [false, []]);
});

test("a link shared with the installed app is in the form, and no longer in the address", async () => {
  await page.goto(`${gate.url}/?title=A+song&text=${encodeURIComponent("Listen: https://youtu.be/abcdefghijk?si=x")}`);
  await running();
  assert.equal(await page.eval(() => document.querySelector("#url-input").value), "https://youtu.be/abcdefghijk?si=x");
  assert.equal(await page.eval(() => location.href), `${gate.url}/`);
});
