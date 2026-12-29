// Using the page while the server is still waking up, or while there is no
// connection: nothing is lost, and people are told what they are waiting for.
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { join } from "node:path";
import { launch } from "./chrome.mjs";
import { openGate } from "./gate.mjs";

const { BASE_URL, SONG_ID } = process.env;
/** The page comes from somewhere quicker, but the app sleeps until the test wakes it up with gate.awake(). */
const asleep = (of = "/api/") => gate.sleep(Infinity, { of: (path) => path.startsWith("/api/") || path.startsWith(of) });
let browser, gate, page;
before(async () => { browser = await launch(); gate = await openGate(BASE_URL); });
after(async () => { await browser.close(); await gate.close(); });
beforeEach(async () => { gate.awake(); gate.forget(); page = await browser.page(); });
afterEach(async () => { await page.close(); });

/** What is said in one of the places for it, or "" while that isn't displayed. */
const said = (id) => page.eval((i) => { const el = document.getElementById(i); return el.offsetParent || el.getClientRects().length ? el.textContent : ""; }, id);
const until = (id, text) => page.waitFor((i, t) => document.getElementById(i).textContent.includes(t), { args: [id, text] });
const quiet = () => page.waitFor(() => [...document.querySelectorAll("[data-news]")].every((el) => !el.textContent));
const place = (selector) => page.eval((s) => document.querySelector(s).getBoundingClientRect().top, selector);
const firstVisit = async () => {
  await page.cdp("Storage.clearDataForOrigin", { origin: gate.url, storageTypes: "all" });
  await page.cdp("Network.setCacheDisabled", { cacheDisabled: true });
};

test("the page works at once, and says what the server is doing without moving", async () => {
  await firstVisit();
  asleep();
  await page.goto(gate.url);
  await page.waitFor(() => window.video2notes);
  const before = await place("#try-sample");
  await until("start-waiting", "waking up");
  assert.equal(await place("#try-sample"), before);
  gate.awake();
  await page.waitFor(() => document.querySelector("#library-list li"));
  assert.equal(await said("start-waiting"), "");
  assert.equal(await place("#try-sample"), before);
  assert.equal((await gate.took.soon("/api/ready")).length, 1, "it is asked to get everything else ready");
  assert.deepEqual(page.problems, []);
});

test("a press before the page's files are there shows at once that it counts, and is carried out once", async () => {
  await firstVisit();
  gate.sleep(Infinity, { of: (path) => path.endsWith("/js/main.js") });
  const loaded = page.goto(gate.url);
  await gate.took.soon("/js/main.js");
  await page.waitFor(() => window.early);
  await page.eval(() => { window.same = true; });
  const button = () => page.eval(() => [document.querySelector("#go").textContent, document.querySelector("#go").getAttribute("aria-busy")]);
  await page.upload("#file-input", [join(import.meta.dirname, "../../static/sample/ode-to-joy.mp4")]);
  await page.click("#go");
  await page.click("#go");
  assert.deepEqual(await button(), ["One moment", "true"]);
  gate.awake();
  await loaded;
  await gate.took.soon("POST /api/inspect");
  assert.deepEqual(await button(), ["Transcribe", null]);
  assert.equal(gate.took("POST /api/uploads").length, 1);
  assert.ok(await page.eval(() => window.same), "the browser hasn't sent the form by itself");
  await page.click("#cancel");
  assert.deepEqual(page.problems, []);
});

test("the songs of the last visit are there before the server", async () => {
  asleep();
  await page.goto(gate.url);
  await page.waitFor(() => document.querySelector("#library-list li"));
  await until("songs-waiting", "waking up");
  assert.equal(await said("start-waiting"), "", "it is said once");
  await page.eval(() => { document.querySelector("#library-list li").same = true; });
  // One is pressed: it opens as soon as the server can send it.
  const title = await page.eval(() => document.querySelector(".song-name").textContent);
  await page.click(".song-open");
  assert.equal(await page.eval(() => document.querySelector(".song-when").textContent), "Opening…");
  gate.awake();
  await page.waitFor(() => document.querySelector("#scene-studio:not([hidden])"));
  assert.equal(await page.eval(() => document.querySelector("#song-title").textContent), title);
  await page.click("#new-video");
  assert.notEqual(await page.eval(() => document.querySelector(".song-when").textContent), "Opening…");
  assert.ok(await page.eval(() => document.querySelector("#library-list li").same), "the list is only built anew when it is another one");
  assert.deepEqual(page.problems, []);
});

test("songs that can't be fetched don't look like no songs", async () => {
  await firstVisit();
  const broken = () => gate.fail(500, Infinity, { of: (path) => path === "/api/jobs", says: { error: "Something went wrong on the server." } });
  broken();
  await page.goto(gate.url);
  await until("library-note", "Something went wrong on the server.");
  assert.match(await page.eval(() => document.querySelector("#library").innerText), /^Your songs/);
  gate.awake();
  const library = await page.module("library.js"), refresh = () => page.eval(async (address) => (await import(address)).refresh(), library);
  await refresh();
  await page.waitFor(() => document.querySelector("#library-list li"));
  assert.doesNotMatch(await said("library-note"), /wrong/);
  // If it goes wrong later on, the songs stay where they are, before and after.
  await page.eval(() => { document.querySelector("#library-list li").same = true; });
  broken();
  await refresh();
  await until("library-note", "Something went wrong on the server.");
  gate.awake();
  await refresh();
  assert.doesNotMatch(await said("library-note"), /wrong/);
  assert.ok(await page.eval(() => document.querySelector("#library-list li").same), "nothing has changed, so nothing is built anew");
});

test("a link to a song says that the song is being opened, and never shows the start screen", async () => {
  await page.before(() => {
    window.scenes = new Set();
    const look = () => {
      const shown = [...document.querySelectorAll("main")].find((el) => el.getClientRects().length);
      if (shown) window.scenes.add(shown.id);
      requestAnimationFrame(look);
    };
    look();
  });
  asleep();
  await page.goto(`${gate.url}/#${SONG_ID}`);
  await until("opening-waiting", "waking up");
  assert.match(await page.eval(() => document.querySelector("#opening-title").textContent), /^Opening “.+”$/);
  gate.awake();
  await page.waitFor(() => document.querySelector("#scene-studio:not([hidden])"));
  assert.deepEqual(await page.eval(() => [...window.scenes]), ["scene-opening", "scene-studio"]);
});

test("a song that can't be had just now is there after a reload, one that is gone isn't asked for again", async () => {
  const instead = async (status, says) => {
    gate.fail(status, Infinity, { of: (path) => path.startsWith("/api/jobs/"), says });
    await page.goto("about:blank");
    await page.goto(`${gate.url}/#${SONG_ID}`);
    await until("start-error", says.error);
    return page.eval(() => location.hash);
  };
  assert.equal(await instead(404, { error_type: "not_found", error: "That song is no longer in your library." }), "");
  assert.equal(await instead(503, { error_type: "unavailable", error: "Your library can't be reached at the moment." }), `#${SONG_ID}`);
  gate.awake();
  await page.reload();
  await page.waitFor(() => document.querySelector("#scene-studio:not([hidden])"));
});

test("the way back is open while a song is on its way", async () => {
  asleep();
  await page.goto(`${gate.url}/#${SONG_ID}`);
  await page.waitFor(() => document.querySelector("#scene-opening:not([hidden])"));
  await page.click("#opening-back");
  gate.awake();
  await page.sleep(500);
  assert.equal(await page.eval(() => document.querySelector("#app").dataset.scene), "idle");
  assert.equal(await page.eval(() => location.hash), "");
});

test("what was pressed meanwhile is done as soon as the server is there, once", async () => {
  asleep("/static/sample");
  await page.goto(gate.url);
  await page.click("#try-sample");
  await until("work-waiting", "waking up");
  gate.awake();
  await page.waitFor(() => /MB of/.test(document.querySelector("#steps").textContent) || document.querySelector("#steps li[data-state=done]"));
  await quiet();
  assert.equal(gate.took("POST /api/uploads").length, 1);
  await page.click("#cancel");
  assert.deepEqual(page.problems, []);
});

test("errors of the platform don't reach anybody", async () => {
  await firstVisit();
  gate.fail(503, 3, { of: (path) => path.startsWith("/api/") });
  await page.goto(gate.url);
  await page.waitFor(() => document.querySelector("#library-list li"));
  // Nor does one in the middle of an upload, whoever says it: the piece is sent again.
  for (const says of [null, { error_type: "unavailable", error: "Not just now." }]) {
    gate.forget();
    gate.fail(503, 1, { of: (path) => path.includes("?offset="), says });
    await page.click("#try-sample");
    await page.waitFor(() => document.querySelector("#steps li[data-state=done]"));
    assert.equal(gate.took("PUT /api/uploads/").length, 2);
    await page.click("#cancel");
  }
  assert.equal(await page.eval(() => document.querySelector("#start-error").hidden), true);
});

test("a server that can't get everything ready is no news for anybody", async () => {
  gate.fail(503, Infinity, { of: (path) => path === "/api/ready", says: { ready: false, missing: ["connection to the library"] } });
  await page.goto(gate.url);
  await page.waitFor(() => document.querySelector("#library-list li"));
  await gate.took.soon("/api/ready");
  await page.sleep(2500);                                // long enough to say something, or to ask again
  assert.equal(gate.took("/api/ready").length, 1);
  await quiet();
  assert.equal(await page.eval(() => document.querySelector("#start-error").hidden), true);
  await page.click(".song-open");
  await page.waitFor(() => document.querySelector("#scene-studio:not([hidden])"));
});

test("without a connection there is a kind line, and everything goes on when it is back", async () => {
  await page.goto(gate.url);
  await page.waitFor(() => document.querySelector("#library-list li"));
  gate.forget();
  await page.eval(() => { Date.now = ((now) => () => now() + 3600000)(Date.now); });      // an hour later
  await page.network({ offline: true });
  await page.click(".song-open");
  await until("songs-waiting", "You're offline");
  await page.network({ offline: false });
  await page.waitFor(() => document.querySelector("#scene-studio:not([hidden])"));
  await quiet();
});
