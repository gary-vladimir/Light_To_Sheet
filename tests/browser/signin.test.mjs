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
  const google = window.google;          // { user, unsaid, popup, token, slow }: who is signed in, whether that waits for say(), what the window does
  const auth = { get currentUser() { return google.known ? google.user && person(google.user) : null; } };
  const person = (name) => ({ uid: name, displayName: name, email: name + "@example.com", photoURL: "",
    getIdToken: async () => { google.wanted = true; await google.slow; if (google.token) throw Object.assign(new Error(google.token), { code: google.token }); return "token of " + name; } });
  let tell;
  export const getAuth = () => auth;
  export class GoogleAuthProvider {}
  export function onAuthStateChanged(_, fn) { tell = fn; google.say = () => { google.known = true; fn(auth.currentUser); }; if (!google.unsaid) setTimeout(google.say); }
  export async function signInWithPopup() {
    google.asked = (google.asked || 0) + 1;
    if (google.popup) throw Object.assign(new Error("Firebase: Error (" + google.popup + ")."), { code: google.popup });
    google.user = "ada"; tell(auth.currentUser);
  }
  // In this tab, or in another one: Firebase tells them all, and it is still so on the next page.
  google.change = (user) => { google.user = user; sessionStorage.setItem("signed in", JSON.stringify(user)); tell(auth.currentUser); };
  export const signOut = async () => google.change(null);`;

/** Answer for Google's servers, or don't. */
let unreachable = false;
const refused = [];
async function firebase() {
  page._hooks.push((method, params) => {
    if (method !== "Fetch.requestPaused") return;
    if (unreachable) { refused.push(params.resourceType); page.cdp("Fetch.failRequest", { requestId: params.requestId, errorReason: "ConnectionFailed" }); return; }
    const body = params.request.url.endsWith("firebase-app.js") ? APP : AUTH;
    page.cdp("Fetch.fulfillRequest", { requestId: params.requestId, responseCode: 200, body: Buffer.from(body).toString("base64"),
      responseHeaders: [{ name: "Content-Type", value: "text/javascript" }, { name: "Access-Control-Allow-Origin", value: "*" }] });
  });
  await page.cdp("Fetch.enable", { patterns: [{ urlPattern: "https://www.gstatic.com/*" }] });
}
const google = (more) => page.before((settings) => {
  if (location.protocol === "about:") return;
  const changed = sessionStorage.getItem("signed in");
  window.google = { user: null, ...settings, ...(changed && { user: JSON.parse(changed) }) };
}, more);
const visible = (selector) => page.eval((s) => { const el = document.querySelector(s); return Boolean(el.getClientRects().length) && getComputedStyle(el).visibility === "visible"; }, selector);
const songs = () => page.eval(() => document.querySelector("#library").hidden ? 0 : document.querySelectorAll("#library-list li").length);
const known = () => page.waitFor(() => document.querySelector("#account.known"));
/** Google says who is signed in, after google({ unsaid: true }). */
const say = async () => { await page.waitFor(() => Boolean(window.google.say)); await page.eval(() => window.google.say()); };
const messages = () => page.eval(() => document.querySelector("#start-error").hidden ? "" : document.querySelector("#start-error").innerText);

test("a visitor who isn't signed in wakes nobody up before doing something", async () => {
  await google({ unsaid: true });
  await page.goto(gate.url);
  await page.waitFor(() => window.video2notes);
  assert.equal(await visible("#sign-in"), false, "it isn't known yet");
  const height = await page.eval(() => document.querySelector(".topbar").offsetHeight);
  await say();
  await known();
  assert.equal(await visible("#sign-in"), true);
  assert.equal(await page.eval(() => document.querySelector(".topbar").offsetHeight), height, "and nothing moves when it is");
  await page.sleep(300);
  assert.deepEqual(gate.took("/api/"), []);
  await page.move("#url-input");
  await gate.took.soon("/api/ready");
  assert.deepEqual(gate.took("/api/"), ["GET /api/config", "GET /api/ready"]);
});

test("a press before that shows at once that it counts, and is carried out after signing in", async () => {
  await google({ unsaid: true });
  await page.goto(gate.url);
  await page.waitFor(() => window.video2notes);
  const button = () => page.eval(() => { const b = document.querySelector("#try-sample"); return [b.textContent, b.getAttribute("aria-busy")]; });
  await page.click("#try-sample");
  assert.deepEqual(await button(), ["One moment", "true"]);
  await say();
  await page.waitFor(() => document.querySelector("#scene-working:not([hidden])"));
  assert.deepEqual(await button(), ["Try it with a sample", null]);
  assert.equal(await page.eval(() => window.google.asked), 1);
  await page.waitFor(() => performance.getEntriesByType("resource").some((r) => r.name.endsWith("/api/uploads")));
  await page.click("#cancel");
  await page.waitFor(() => document.querySelector("#library-list li"));
  assert.equal(await page.eval(() => document.querySelector("#user-name").textContent), "ada");
  await gate.took.soon("DELETE /api/uploads/");          // or else it gets into the next test
});

test("pressed twice before it is known who is signed in, it is still one video", async () => {
  await google({ user: "ada", unsaid: true });
  await page.goto(gate.url);
  await page.waitFor(() => window.video2notes);
  await page.click("#try-sample");
  await page.click("#try-sample");
  await say();
  await gate.took.soon("PUT /api/uploads/");
  await page.sleep(300);
  await page.click("#cancel");
  assert.equal(gate.took("POST /api/uploads").length, 1);
  await gate.took.soon("DELETE /api/uploads/");          // or else it gets into the next test
});

test("a video that was called off doesn't get in the way of the next one", async () => {
  await google({ user: "ada" });
  await page.goto(gate.url);
  await page.waitFor(() => document.querySelector("#library-list li"));
  await page.eval(() => {                                // Google takes its time with the next token
    window.google.slow = new Promise((r) => { window.google.answers = r; });
    window.google.wanted = false;
  });
  await page.click("#try-sample");
  await page.waitFor(() => window.google.wanted);
  await page.click("#cancel");
  await page.click("#try-sample");
  await page.eval(() => window.google.answers());
  await page.waitFor(() => document.querySelector("#steps li[data-step=survey][data-state=active]"));
  assert.equal(await page.eval(() => document.querySelector("#app").dataset.scene), "working");
  assert.deepEqual(gate.took("DELETE"), []);
  await page.click("#cancel");
  await gate.took.soon("DELETE /api/uploads/");
});

test("when Google doesn't answer at all, the press doesn't hang", async () => {
  await google({ unsaid: true });
  await page.before(() => {
    const { setTimeout } = window;
    window.setTimeout = (fn, ms, ...more) => setTimeout(fn, ms === 10000 ? 300 : ms, ...more);        // our patience, shortened
  });
  await page.goto(gate.url);
  await page.waitFor(() => window.video2notes);
  await page.click("#try-sample");
  await page.waitFor(() => !document.querySelector("#start-error").hidden);
  assert.match(await messages(), /^Google isn't answering, so you can't sign in just now/);
  assert.equal(await page.eval(() => document.querySelector("#try-sample").textContent), "Try it with a sample");
});

test("signing out clears the screen, whatever was on it", async () => {
  const begin = async (path = "") => {
    await page.eval(() => { if (location.protocol !== "about:") sessionStorage.removeItem("signed in"); });       // so it is Ada again
    await page.goto("about:blank");
    await page.goto(gate.url + path);
    await known();
    await page.eval(() => { window.same = true; });
  };
  const cleared = async (next = "") => {
    await page.waitFor(() => !window.same && window.video2notes && document.querySelector("#account.known"));
    const left = await page.eval(() => [document.querySelector("#app").dataset.scene, location.hash, document.title.split(" ")[0],
      document.querySelector("#user-name").textContent, document.querySelector("#chosen").hidden, document.querySelector("#file-input").files.length]);
    assert.deepEqual(left, ["idle", "", "video2notes", next, true, 0]);
    assert.ok(!(await page.eval(() => document.body.innerText)).includes("ada"));
  };
  await google({ user: "ada" });
  await begin(`/#${SONG_ID}`);
  await page.waitFor(() => window.video2notes.roll.notes.length);
  gate.forget();
  await page.eval(async (corrections, edits) => {
    const { correct, now } = await import(corrections), { remove } = await import(edits);
    correct(remove(now.edits, now.notes[0].id));
    window.google.change("grace");                                 // in another tab, and she is somebody else
  }, await page.module("corrections.js"), await page.module("edits.js"));
  await cleared("grace");
  assert.deepEqual(gate.took("PATCH"), [], "nothing of the one goes out in the name of the other");
  const waiting = await page.eval((name) => Object.keys(localStorage).filter((key) => key.startsWith(name)), `video2notes.corrections.${SONG_ID}.`);
  assert.equal(waiting.length, 1, "it waits until she is back");
  await page.eval((name) => localStorage.removeItem(name), waiting[0]);

  await begin();
  await page.upload("#file-input", [new URL("../../static/sample/ode-to-joy.mp4", import.meta.url).pathname]);
  await page.eval(() => window.google.change(null));
  await cleared();
  assert.equal(await page.eval(() => document.querySelector("#library-list").children.length), 0);

  await begin();
  await page.click("#try-sample");
  await page.waitFor(() => document.querySelector("#steps li[data-step=survey][data-state=active]"));
  await page.click("#sign-out");
  await cleared();
});

test("the songs of the person who was here last show at once, and only while it is the same person", async () => {
  await google({ user: "ada", unsaid: true });
  await page.goto(gate.url);
  await say();
  await page.waitFor(() => document.querySelector("#library-list li"));
  await page.goto("about:blank");
  await page.goto(gate.url);
  await page.waitFor(() => document.querySelector("#library-list li"));
  await say();
  await known();
  assert.ok(await songs() > 0);
  await page.eval(() => { window.same = true; });
  await page.click("#sign-out");                    // which loads the page anew
  await page.waitFor(() => !window.same && document.querySelector("#library")?.hidden);
  assert.equal(await page.eval(() => localStorage.getItem("video2notes.library")), "null");

  // Signed out elsewhere, or someone else is signed in now: gone as soon as that is known.
  for (const user of [null, "grace"]) {
    await page.waitFor(() => window.video2notes);
    await page.eval(() => {
      sessionStorage.clear();
      localStorage.setItem("video2notes.library",
        JSON.stringify({ owner: "ada", persistent: true, jobs: [{ job_id: "1", title: "Hers", created_at: "2026-01-01" }] }));
    });
    await google({ user, unsaid: true });
    await page.goto("about:blank");
    await page.goto(gate.url);
    await page.waitFor(() => document.querySelector("#library-list").textContent.includes("Hers"));
    await say();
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

test("when Google was so slow that Safari has forgotten the press, one more is asked for", async () => {
  await google({ unsaid: true, popup: "auth/popup-blocked" });
  await page.goto(gate.url);
  await page.waitFor(() => window.video2notes);
  await page.click("#try-sample");
  await page.sleep(600);
  await say();
  await page.waitFor(() => !document.querySelector("#start-error").hidden);
  assert.match(await messages(), /^Google is ready now\.\s+Press “Try it with a sample” once more to sign in\./);
  await page.click("#try-sample");
  await page.waitFor(() => window.google.asked === 2 && /allow pop-ups/.test(document.querySelector("#start-error").innerText));      // so it wasn't that
  await page.eval(() => { window.google.popup = null; });
  await page.click("#try-sample");
  await page.waitFor(() => document.querySelector("#scene-working:not([hidden])"));
  await page.click("#cancel");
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
  const before = refused.length;
  gate.awake();
  for (let i = 0; i < 100 && refused.length === before; i++) await page.sleep(20);
  assert.ok(refused.length > before, "it is tried again as soon as the server answers");
  assert.ok(!refused.includes("Script"), "Safari never asks again for a module that it couldn't get once");
  unreachable = false;                                  // it was only a bad moment
  await known();
  assert.equal(await visible("#sign-in"), true);
  assert.equal(await messages(), "");
});
