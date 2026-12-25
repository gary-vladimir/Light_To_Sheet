// The page as it is in production, with sign-in: whose songs show when, and
// what happens to a link or a press before it is known who somebody is.
// Firebase is played by a few lines of our own; nothing goes to Google.
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { launch } from "./chrome.mjs";
import { openGate } from "./gate.mjs";

const { BASE_URL, SONG_ID } = process.env;
let browser, gate, page;
before(async () => {
  browser = await launch();
  gate = await openGate(BASE_URL);
  gate.settings.auth = true;             // (the server behind it takes everybody)
});
after(async () => { await browser.close(); await gate.close(); });
beforeEach(async () => { gate.awake(); gate.forget(); unreachable = false; page = await browser.page(); await firebase(); });
afterEach(async () => { await page.close(); });

const APP = "export const initializeApp = (config) => config;";
const AUTH = `
  const google = window.google;          // { user, after, popup }: who is signed in, how long it takes to say so, what the window does
  const auth = { get currentUser() { return google.known ? google.user && person(google.user) : null; } };
  const person = (name) => ({ uid: name, displayName: name, email: name + "@example.com", photoURL: "",
    getIdToken: async () => { if (google.token) throw Object.assign(new Error(google.token), { code: google.token }); return "token of " + name; } });
  let tell;
  export const getAuth = () => auth;
  export class GoogleAuthProvider {}
  export function onAuthStateChanged(_, fn) { tell = fn; setTimeout(() => { google.known = true; fn(auth.currentUser); }, google.after); }
  export async function signInWithPopup() {
    google.asked = (google.asked || 0) + 1;
    if (google.popup) throw Object.assign(new Error("Firebase: Error (" + google.popup + ")."), { code: google.popup });
    google.user = "ada"; tell(auth.currentUser);
  }
  export async function signOut() { google.user = null; tell(null); }`;

/** Answer for Google's servers, or don't. */
let unreachable = false;
async function firebase() {
  page._hooks.push((method, params) => {
    if (method !== "Fetch.requestPaused") return;
    if (unreachable) { page.cdp("Fetch.failRequest", { requestId: params.requestId, errorReason: "ConnectionFailed" }); return; }
    const body = params.request.url.endsWith("firebase-app.js") ? APP : AUTH;
    page.cdp("Fetch.fulfillRequest", { requestId: params.requestId, responseCode: 200, body: Buffer.from(body).toString("base64"),
      responseHeaders: [{ name: "Content-Type", value: "text/javascript" }, { name: "Access-Control-Allow-Origin", value: "*" }] });
  });
  await page.cdp("Fetch.enable", { patterns: [{ urlPattern: "https://www.gstatic.com/*" }] });
}
const google = (more) => page.before((settings) => { window.google = { user: null, after: 0, ...settings }; }, more);
const visible = (selector) => page.eval((s) => { const el = document.querySelector(s); return Boolean(el.getClientRects().length) && getComputedStyle(el).visibility === "visible"; }, selector);
const songs = () => page.eval(() => document.querySelector("#library").hidden ? 0 : document.querySelectorAll("#library-list li").length);
const known = () => page.waitFor(() => document.querySelector("#account.known"));
const messages = () => page.eval(() => document.querySelector("#start-error").hidden ? "" : document.querySelector("#start-error").innerText);

test("a visitor who isn't signed in wakes nobody up before doing something", async () => {
  await google({ after: 300 });
  await page.goto(gate.url);
  await page.waitFor(() => window.video2notes);
  assert.equal(await visible("#sign-in"), false, "it isn't known yet");
  const height = await page.eval(() => document.querySelector(".topbar").offsetHeight);
  await known();
  assert.equal(await visible("#sign-in"), true);
  assert.equal(await page.eval(() => document.querySelector(".topbar").offsetHeight), height, "and nothing moves when it is");
  await page.sleep(300);
  assert.deepEqual(gate.took("/api/"), []);
  await page.move("#url-input");
  await gate.took.soon("/api/ready");
  assert.deepEqual(gate.took("/api/"), ["GET /api/config", "GET /api/ready"]);
});

test("a press before that is carried out, after signing in", async () => {
  await google({ after: 700 });
  await page.goto(gate.url);
  await page.click("#try-sample");
  await page.waitFor(() => document.querySelector("#scene-working:not([hidden])"));
  assert.equal(await page.eval(() => window.google.asked), 1);
  await page.waitFor(() => performance.getEntriesByType("resource").some((r) => r.name.endsWith("/api/uploads")));
  await page.click("#cancel");
  await page.waitFor(() => document.querySelector("#library-list li"));
  assert.equal(await page.eval(() => document.querySelector("#user-name").textContent), "ada");
});

test("the songs of the person who was here last show at once, and only while it is the same person", async () => {
  await google({ user: "ada", after: 600 });
  await page.goto(gate.url);
  await page.waitFor(() => document.querySelector("#library-list li"), { timeout: 500 });
  await known();
  assert.ok(await songs() > 0);
  await page.click("#sign-out");
  await page.waitFor(() => document.querySelector("#library").hidden);
  assert.equal(await page.eval(() => localStorage.getItem("video2notes.library")), "null");

  // Signed out elsewhere, or someone else is signed in now: gone as soon as that is known.
  for (const user of [null, "grace"]) {
    await page.eval(() => localStorage.setItem("video2notes.library",
      JSON.stringify({ owner: "ada", persistent: true, jobs: [{ job_id: "1", title: "Hers", created_at: "2026-01-01" }] })));
    await google({ user, after: 300 });
    await page.goto("about:blank");
    await page.goto(gate.url);
    await page.waitFor(() => document.querySelector("#library-list li"));
    await known();
    assert.ok(!(await page.eval(() => document.querySelector("#library-list").textContent)).includes("Hers"));
  }
});

test("a link to a song waits for the sign-in and then opens", async () => {
  await google({});
  await page.goto(`${gate.url}/#${SONG_ID}`);
  await page.waitFor(() => !document.querySelector("#start-error").hidden);
  assert.match(await messages(), /Sign in to open this song/);
  await page.click("#sign-in");
  await page.waitFor(() => document.querySelector("#scene-studio:not([hidden])"));
  assert.equal(await page.eval(() => document.querySelector("#start-error").hidden), true);
  assert.deepEqual(page.problems, []);
});

test("whoever is signed in stays so when the server can't check it for a moment", async () => {
  const failing = (times) => gate.fail(503, times, { of: (path) => path.startsWith("/api/jobs"),
    says: { error_type: "unavailable", error: "Your sign-in can't be checked at the moment. Please try again in a minute." } });
  await google({ user: "ada" });
  await page.before(() => localStorage.removeItem("video2notes.library"));      // so that the songs come from the server
  failing(2);
  await page.goto(gate.url);
  await page.waitFor(() => document.querySelector("#library-list li"));
  assert.equal(await messages(), "", "nobody has to know");
  failing(Infinity);
  await page.click(".song-open");
  await page.waitFor(() => !document.querySelector("#start-error").hidden);
  assert.match(await messages(), /^Your sign-in can't be checked at the moment/);
  assert.equal(await visible("#sign-in"), false);
  assert.ok(await songs() > 0);
  gate.awake();
  await page.click(".song-open");
  await page.waitFor(() => document.querySelector("#scene-studio:not([hidden])"));
});

test("what goes wrong with signing in is said in plain words", async () => {
  await google({ popup: "auth/popup-blocked" });
  await page.goto(gate.url);
  await known();
  await page.click("#sign-in");
  await page.waitFor(() => !document.querySelector("#start-error").hidden);
  assert.match(await messages(), /Sign-in didn't work.\s+Your browser blocked the window for it/);
  // Closing the window is an answer, not a mistake.
  await page.eval(() => { window.google.popup = "auth/popup-closed-by-user"; });
  await page.click("#try-sample");
  await page.sleep(100);
  assert.equal(await messages(), "");
  assert.equal(await page.eval(() => document.querySelector("#app").dataset.scene), "idle");
});

test("on an iPhone's home screen nobody waits for a window that never answers", async () => {
  await google({});
  await page.before(() => Object.defineProperty(navigator, "standalone", { value: true }));
  await page.goto(gate.url);
  await known();
  await page.click("#sign-in");
  await page.waitFor(() => !document.querySelector("#start-error").hidden);
  assert.match(await messages(), /Sign-in didn't work.\s+.*Open this page in Safari/);
  assert.equal(await page.eval(() => window.google.asked), undefined);
});

test("the page is there without Google, and signing in comes later", async () => {
  await google({});
  unreachable = true;
  gate.sleep(Infinity, { of: (path) => path.startsWith("/api/") });
  await page.goto(gate.url);
  await page.waitFor(() => window.video2notes);
  assert.equal(await messages(), "");
  unreachable = false;                                  // it was only a bad moment
  gate.awake();
  await known();
  assert.equal(await visible("#sign-in"), true);
  assert.equal(await messages(), "");
});
