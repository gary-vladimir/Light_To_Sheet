// The way from the start page to a song: what is on the first screen, what is
// said while a video is read, where the focus goes, and what a finger finds.
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { launch } from "./chrome.mjs";
import { openGate } from "./gate.mjs";

const { BASE_URL } = process.env;
const SAMPLE = fileURLToPath(new URL("../../static/sample/ode-to-joy.mp4", import.meta.url));
const PHONE = { width: 375, height: 812, mobile: true }, LYING = { width: 812, height: 375, mobile: true };
let browser, gate, page;
before(async () => { browser = await launch(); gate = await openGate(BASE_URL); });
after(async () => { await browser.close(); await gate.close(); });
afterEach(async () => { gate.awake(); assert.deepEqual(page.problems, []); await page.close(); });

const TITLES = ["River Song (Piano Tutorial) as slow as it gets, with all of the notes and both of the hands", "Ode to Joy", "Prelude in C", "A Waltz", "Ragtime", "Lullaby"];
const SONGS = TITLES.map((title, i) => ({ job_id: `00000000-0000-4000-8000-00000000000${i}`, title, created_at: `2026-0${i + 1}-20T12:00:00+00:00`, legacy: false,
  source_type: "upload", source_url: null, summary: { seconds: 154.2 + i, key: "F♯ minor", notes: 850, bpm: 111.1, time_signature: "3/4" } }));

/** Speak for the server: these are the songs, and of a transcription it says what window.tell() is given. */
const pretend = (songs, remembered) => page.before((songs, remembered) => {
  if (remembered) localStorage.setItem("video2notes.library", JSON.stringify({ owner: "", jobs: songs, persistent: false }));
  const real = window.fetch, answer = (address, body) => Object.defineProperty(new Response(body), "url", { value: new URL(address, location).href });
  window.fetch = async (address, options) => {
    if (/\/api\/jobs$/.test(address)) {
      if (window.name === "late") await new Promise((r) => { window.deliver = r; });
      return answer(address, JSON.stringify({ jobs: songs, persistent: false }));
    }
    if (!/\/api\/process$/.test(address)) return real(address, options);
    return answer(address, new ReadableStream({ start(stream) {
      window.tell = (stage, fraction, message = "") => stream.enqueue(new TextEncoder().encode(`${JSON.stringify({ event: "progress", stage, fraction, message })}\n`));
    } }));
  };
}, songs, remembered);
const tell = (...words) => page.eval((words) => { window.tell(...words); }, words);
const until = (selector, text) => page.waitFor((s, t) => document.querySelector(s).textContent.includes(t), { args: [selector, text], timeout: 60000 });
const focus = () => page.eval(() => document.activeElement.id || document.activeElement.tagName);
const scene = (name) => page.waitFor((name) => document.querySelector("#app").dataset.scene === name, { args: [name], timeout: 60000 });
const places = () => page.eval(() => ["h1", "#start-form", "#try-sample"].map((s) => Math.round(document.querySelector(s).getBoundingClientRect().top)));

/** What is too small for a finger: controls that are hit on less than 40 pixels across or down, whatever they look like. */
const tooSmall = (where) => page.eval((where) => {
  const small = [];
  for (const el of document.querySelectorAll(`${where} :is(a[href], button, select, input:not([type="file"]))`)) {
    const thing = el.type === "checkbox" ? el.closest("label") : el;
    if (!thing.getClientRects().length) continue;
    thing.scrollIntoView({ block: "center" });
    const b = thing.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2;
    const reach = (dx, dy, from = x) => { let n = 0; while (n < 40 && thing.contains(document.elementFromPoint(from + n * dx, y + n * dy))) n++; return n; };
    const places = el.type === "range" ? [0.1, 0.3, 0.5, 0.7, 0.9].map((part) => b.left + part * b.width) : [x];      // a slider is taken anywhere on its way
    const across = reach(-1, 0) + reach(1, 0) - 1, down = Math.min(...places.map((from) => reach(0, -1, from) + reach(0, 1, from) - 1));
    if (across < 40 || down < 40) small.push(`${el.id || el.title || el.className}: ${across} × ${down}`);
  }
  scrollTo(0, 0);
  return small;
}, where);

/** What a screen reader calls the things of one kind. */
async function names(kind) {
  const { nodes } = await page.cdp("Accessibility.getFullAXTree");
  return nodes.filter((node) => !node.ignored && node.role?.value === kind).map((node) => node.name?.value || "");
}

test("whoever comes back sees their songs at once, with length and key", async () => {
  for (const [size, least] of [[PHONE, 4], [LYING, 2]]) {
    page = await browser.page(size);
    await pretend(SONGS, true);
    await page.goto(BASE_URL);
    await page.waitFor(() => document.querySelector("#library-list li"));
    const { whole, cut, facts, tall, wide } = await page.eval(() => {
      const all = (s) => [...document.querySelectorAll(s)], name = document.querySelector(".song-name");
      return {
        whole: all("#library-list li").filter((li) => li.getBoundingClientRect().bottom <= innerHeight).length,
        cut: all(".song-meta, .song-when, .library-note").filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent),
        facts: document.querySelector(".song-meta").textContent,
        tall: name.clientHeight / parseFloat(getComputedStyle(name).lineHeight),
        wide: document.documentElement.scrollWidth - innerWidth,
      };
    });
    assert.ok(whole >= least, `${whole} songs are to be seen on ${size.width} × ${size.height}`);
    assert.deepEqual(cut, []);
    assert.equal(facts, "2 min 34 s, F♯ minor");
    assert.ok(tall < 2.2, `a long title takes ${tall} lines`);
    assert.ok(wide <= 0, `the page is ${wide} pixels too wide`);
    if (size === PHONE) assert.deepEqual(await tooSmall(":is(.topbar, #scene-idle)"), []);
    assert.deepEqual(page.problems, []);
    if (size === PHONE) await page.close();
  }
});

test("nothing on the start page moves when its files or the songs come late", async () => {
  const slowly = async (url) => { await page.cdp("Page.navigate", { url }); await page.waitFor(() => location.protocol === "http:" && document.readyState !== "loading" && document.querySelector("#try-sample")); };
  page = await browser.page(PHONE);
  await pretend(SONGS, true);
  gate.sleep(Infinity, { of: (path) => path.includes("/js/") });
  await slowly(gate.url);
  const before = await places();
  gate.awake();
  await page.waitFor(() => document.querySelector("#library-list li"));
  assert.deepEqual(await places(), before);
  await page.close();

  // The first visit, or one from a new phone: the introduction stays until the page is opened anew.
  page = await browser.page(PHONE);
  await page.before(() => { window.name = "late"; localStorage.clear(); });
  await pretend(SONGS, false);
  await slowly(gate.url);
  await page.waitFor(() => window.deliver);
  const first = await places();
  await page.eval(() => window.deliver());
  await page.waitFor(() => document.querySelector("#library-list li"));
  assert.deepEqual(await places(), first);
});

test("the alignment can be used by finger and by ear, and reading a video says how far it is", async () => {
  page = await browser.page(PHONE);
  await pretend([], false);
  await page.goto(BASE_URL);
  await page.waitFor(() => window.video2notes);
  await page.upload("#file-input", [SAMPLE]);
  await page.waitFor(() => !document.querySelector("#chosen").hidden);
  await page.click("#go");
  assert.equal(await focus(), "work-title");
  await until("#fetch-label", "Upload the video");
  await scene("align");
  assert.equal(await focus(), "align-title");
  assert.deepEqual(await tooSmall("#scene-align"), []);
  assert.deepEqual((await names("slider")).slice(-1), ["Straighten"]);
  for (const name of ["One key fewer on the left", "One key more on the right"]) assert.ok((await names("button")).includes(name), name);

  await page.click("#align-go");
  await page.waitFor(() => window.tell);
  assert.equal(await focus(), "work-title");
  assert.deepEqual(await names("progressbar"), ["Reading your video"]);
  const note = (step) => page.eval((step) => document.querySelector(`[data-step="${step}"] .step-note`).textContent, step);
  await tell("survey", 1, "Found 88 keys (A0–C8)");
  await tell("roll", 0, "Reading the falling notes");
  await tell("roll", 0.345, "Reading the falling notes");
  await until("#steps", "0:12 of 0:36");
  assert.deepEqual(await page.eval(() => [...document.querySelectorAll("#steps-said p")].map((p) => p.textContent)),
    ["Find the keyboard", "Found 88 keys (A0–C8)", "Read the falling notes"], "each step is told once, and what it found out");
  await tell("notes", 1, "110 notes");
  await until("#steps", "110 notes");
  // Saving is a matter of a moment. Only when it takes longer there is something to say.
  const busy = "Your library can't be reached just now. Trying again.";
  await tell("render", 1, "Done");
  await tell("save", 0, "");
  for (let i = 0; i < 3; i++) await tell("save", 0, busy);
  await until("#steps", busy);
  assert.deepEqual(await page.eval(() => [...document.querySelectorAll("#steps-said p")].slice(-2).map((p) => p.textContent)), ["Save to your songs", busy]);
  // The server begins again: after a restart, or because the notes fall faster than it thought.
  await tell("roll", 0.1);
  await until("#steps", "Once more, 0:03 of 0:36");
  assert.deepEqual([await note("survey"), await note("notes"), await note("save")], ["Found 88 keys (A0–C8)", "", ""]);

  // Something pulses to say that it goes on, but not for whoever wants less motion.
  const motion = () => page.eval(() => getComputedStyle(document.querySelector('#steps [data-state="active"]'), "::before").animationName);
  assert.equal(await motion(), "pulse");
  await page.media({ reducedMotion: true });
  assert.equal(await motion(), "none");

  assert.deepEqual(await tooSmall("#scene-working"), []);
  await page.click("#cancel");
  assert.equal(await page.eval(() => document.activeElement === document.querySelector("#scene-idle h1")), true);
});

test("a video can be dropped anywhere on the start page", async () => {
  page = await browser.page({ width: 1280, height: 800 });
  await page.goto(BASE_URL);
  await page.waitFor(() => window.video2notes);
  const chosen = () => page.eval(() => (document.querySelector("#chosen").hidden ? "" : document.querySelector("#chosen-name").textContent));
  await page.drop("h1", [SAMPLE]);
  assert.equal(await chosen(), "ode-to-joy.mp4");
  assert.equal(await page.eval(() => document.querySelector("#start-form").classList.contains("dragging")), false);
  await page.click("#clear-file");
  assert.equal(await chosen(), "");
});

test("the sample is called the sample, and words have a ground of their own in front of the falling notes", async () => {
  page = await browser.page(LYING);
  await pretend([], false);
  await page.goto(BASE_URL);
  await page.waitFor(() => window.video2notes);
  const bare = (...places) => page.eval((places) => places.filter((s) => {
    const el = document.querySelector(s);
    return el.getClientRects().length && !(parseFloat(getComputedStyle(el).backgroundColor.split("/")[1]) >= 0.85);
  }), places);
  assert.deepEqual(await bare(".lede", ".fineprint"), []);
  await page.click("#try-sample");
  assert.equal(await page.eval(() => document.querySelector("#work-title").textContent), "Opening the sample");
  assert.equal(await page.eval(() => document.querySelector("#fetch-label").textContent), "Fetch the sample");
  await page.waitFor(() => window.tell, { timeout: 60000 });
  assert.equal(await page.eval(() => document.querySelector("#work-title").textContent), "Reading the sample");
  assert.equal(await page.eval(() => document.querySelector("#steps-said p").textContent), "Reading the sample", "the title has the focus already, so it is said");
  assert.deepEqual(await bare("#steps", "#cancel"), []);
  // All of it on one screen, also on a phone's side.
  const low = await page.eval(() => Math.max(...["#steps", "#meter", "#cancel"].map((s) => document.querySelector(s).getBoundingClientRect().bottom)));
  assert.ok(low <= LYING.height, `it reaches down to ${low}`);
  await page.click("#cancel");
});

test("a song opens with the focus on it, its keys work at once, and every row of its menu answers for itself", async () => {
  page = await browser.page(PHONE);
  await page.goto(BASE_URL);
  await page.waitFor(() => document.querySelector("#library-list li"));
  await page.click(".song-open");
  await scene("studio");
  assert.equal(await focus(), "scene-studio");
  assert.deepEqual(await names("main"), [await page.eval(() => document.querySelector("#song-title").textContent)]);
  await page.key(" ");
  await page.waitFor(() => window.video2notes.player.playing);
  await page.key(" ");
  await page.click("#song-more");
  await page.waitFor(() => document.querySelector("#song-panel button").getClientRects().length);
  const others = await page.eval(() => [...document.querySelectorAll("#song-panel button")].filter((row) => row.getClientRects().length).flatMap((row) => {
    const { top, bottom, left, width } = row.getBoundingClientRect();
    return [top + 2, bottom - 2].filter((y) => document.elementFromPoint(left + width / 2, y)?.closest("button") !== row).map((y) => `${row.textContent.trim().slice(0, 30)} at ${y}`);
  }));
  assert.deepEqual(others, []);
  await page.key("Escape");
  await page.click("#new-video");
  await scene("idle");
  assert.equal(await page.eval(() => document.activeElement === document.querySelector("#scene-idle h1")), true);
});
