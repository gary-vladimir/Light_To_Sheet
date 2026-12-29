// The page before and without its server: kept in the browser, one version at a
// time, and patient while the server wakes up.
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { launch } from "./chrome.mjs";
import { openGate } from "./gate.mjs";

const { BASE_URL } = process.env;
let browser, gate;
before(async () => { browser = await launch(); gate = await openGate(BASE_URL); });
after(async () => { await browser.close(); await gate.close(); });
beforeEach(() => { gate.awake(); gate.forget(); });

const ONE = "1111111111", TWO = "2222222222", THREE = "3333333333", FOUR = "4444444444";
let page;
const visit = (query = "?sw=1") => page.goto(`${gate.url}/${query}`);
const leave = () => page.goto("about:blank");
/** The versions of everything on the page: of the document, and of each module and stylesheet that was loaded. */
const versions = () => page.eval(() => [...new Set([
  ...[...document.querySelectorAll("[src^='/static/'], [href^='/static/']")].map((el) => (el.src || el.href).split("/")[4]),
  ...globalThis.editions.map((line) => line.split(" ")[0]),
  ...performance.getEntriesByType("resource").map((r) => r.name.match(/\/static\/([0-9a-f]{10})\//)?.[1]).filter(Boolean)])]);
/** Wait until a version has been installed completely and is in charge, so that the next visit gets it.
    (Chrome lets the worker before it finish first.) */
const kept = (version) => page.waitFor(async (name) => {
  const { active, waiting, installing } = (await navigator.serviceWorker.getRegistration()) || {};
  return !installing && !waiting && active?.state === "activated" && (await caches.keys()).includes(name);
}, { args: [`page-${version}`] });
/** The versions that are in the browser. */
const inStore = () => page.eval(async () => (await caches.keys()).filter((name) => name.startsWith("page-")).map((name) => name.slice(5)));

test("a returning visitor sees the page while the server is still asleep", async () => {
  gate.deploy(ONE);
  page = await browser.page();
  await visit();
  await kept(ONE);
  await leave();

  gate.sleep();
  gate.forget();
  await visit();
  await page.waitFor(() => window.video2notes);
  assert.deepEqual(await versions(), [ONE]);
  assert.deepEqual(gate.took("/static/"), [], "nothing had to be fetched again");
  assert.ok(gate.took("GET /").length > 0, "the server was asked, and wakes up");
});

test("it opens without any connection, also after an error page", async () => {
  await leave();
  gate.away();
  await visit();
  await page.waitFor(() => window.video2notes);
  assert.deepEqual(await versions(), [ONE]);
  gate.fail(503);
  await leave();
  await visit();
  await page.waitFor(() => window.video2notes);
  assert.equal(await page.eval(() => document.querySelector("#start-form").offsetParent !== null), true);
});

test("what is under /api/ always comes from the server", async () => {
  await visit();
  await page.waitFor(() => navigator.serviceWorker.controller);
  gate.forget();
  await page.eval(async () => { for (let i = 0; i < 2; i++) await fetch("/api/jobs?test"); });         // the page itself may be asking, too
  assert.equal(gate.took("GET /api/jobs?test").length, 2);
  const stored = await page.eval(async () => {
    const found = [];
    for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) found.push(new URL(request.url).pathname);
    return found;
  });
  assert.ok(stored.length > 25 && stored.every((path) => !path.startsWith("/api/")));
  gate.away({ of: (path) => path.startsWith("/api/") });
  assert.equal(await page.eval(() => fetch("/api/jobs").then(() => "answered", () => "failed")), "failed");
});

test("a new version shows at once when the server is awake, and is kept for the next visit", async () => {
  await leave();
  gate.deploy(TWO);
  await visit();
  await page.waitFor(() => window.video2notes);
  assert.deepEqual(await versions(), [TWO]);
  await kept(TWO);
  await leave();
  gate.away();
  await visit();
  await page.waitFor(() => window.video2notes);
  assert.deepEqual(await versions(), [TWO]);
});

test("a server that wakes up with a new version: the old page first, whole, and never twice", async () => {
  await leave();
  gate.deploy(THREE);
  gate.sleep();
  await visit();
  await page.waitFor(() => window.video2notes);
  assert.deepEqual(await versions(), [TWO]);
  await page.click("#url-input");                  // somebody is using it: it stays as it is
  gate.awake();
  await kept(THREE);
  assert.deepEqual(await versions(), [TWO]);
  await leave();
  gate.away();
  await visit();
  await page.waitFor(() => window.video2notes);
  assert.deepEqual(await versions(), [THREE]);
  assert.deepEqual(await inStore(), [TWO, THREE], "of the older ones only the last is still there, for tabs that show it");
});

test("a new version that doesn't arrive whole is not used", async () => {
  await leave();
  gate.deploy(FOUR);
  gate.fail(500, Infinity, { of: (path) => path.endsWith("/css/stand.css") });
  await visit();
  await page.waitFor(() => window.video2notes);
  assert.deepEqual(await versions(), [FOUR]);
  await gate.took.soon("/css/stand.css", 2);        // once for the page, once to be kept
  await page.waitFor(async (name) => !(await caches.keys()).includes(name), { args: [`page-${FOUR}`] });
  assert.deepEqual(await inStore(), [TWO, THREE]);
  await leave();
  gate.away();
  await visit();
  await page.waitFor(() => window.video2notes);
  assert.deepEqual(await versions(), [THREE], "the last whole one");
});
