// When the connection breaks in the middle of an answer. For long work: what the
// page asks for again, what it hears then, and when it gives up. The server is
// played by a script.
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { getJob, inspect, listJobs, transcribe, updateJob } from "../../static/js/api.js";

const settled = () => new Promise((r) => setImmediate(r));
/** Let time go by, with everything that happens meanwhile. */
async function pass(ms, step = 100) {
  for (let t = 0; t < ms; t += step) { mock.timers.tick(step); await settled(); }
}
const answer = (path, body, status = 200) => Object.defineProperty(
  new Response(body, { status, headers: { "Content-Type": "application/json" } }), "url", { value: `https://example.org${path}` });

let script, asked;                       // what the server says each time it is asked, and what it was asked for
const { fetch } = globalThis;
beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1e12 });
  asked = [];
  globalThis.fetch = async (path, { body, signal } = {}) => {
    signal?.throwIfAborted();
    if (path === "/api/config") return answer(path, "{}");
    asked.push(JSON.parse(body));
    const { says, then, status, error } = script[Math.min(asked.length, script.length) - 1];
    if (status) return answer(path, JSON.stringify(error), status);
    return answer(path, new ReadableStream({
      start(stream) {
        signal?.addEventListener("abort", () => stream.error(signal.reason));
        for (const event of says) stream.enqueue(new TextEncoder().encode(`${typeof event === "string" ? event : JSON.stringify(event)}\n`));
        if (then === "breaks") setTimeout(() => stream.error(new TypeError("network error")), 10);
        if (then === "ends") stream.close();
      },
    }));
  };
});
afterEach(() => { mock.timers.reset(); globalThis.fetch = fetch; });

const step = (fraction) => ({ event: "progress", stage: "roll", fraction });
const STARTED = { event: "started" }, PING = { event: "ping" }, DONE = { event: "done", job: { job_id: "1" } };
const order = { work_id: "1", upload_id: "2" };

/** Have it transcribed; tells what became of it so far. */
function begin(options) {
  const seen = { heard: [], job: null, error: null }, control = new AbortController();
  transcribe(order, (event) => seen.heard.push(event.fraction ?? event.event), control.signal, options)
    .then((job) => { seen.job = job; }, (error) => { seen.error = error; });
  return Object.assign(seen, { cancel: () => control.abort() });
}

test("after a break it goes on listening, and hears everything once", async () => {
  script = [{ says: [STARTED, step(0.1), PING, step(0.2)], then: "breaks" }, { says: [step(0.3)], then: "ends" }, { says: [DONE] }];
  const work = begin();
  await pass(1000);
  assert.deepEqual(work.heard, ["started", 0.1, 0.2, 0.3, "done"]);
  assert.deepEqual(work.job, { job_id: "1" });
  assert.deepEqual(asked, [order, { ...order, after: 3 }, { ...order, after: 4 }]);
});

test("a page that comes back asks for what has been going on from the beginning", async () => {
  script = [{ says: [STARTED, DONE] }];
  const work = begin({ again: true });
  await pass(200);
  assert.ok(work.job);
  assert.deepEqual(asked, [{ ...order, after: 0 }]);
});

test("a server that has forgotten it begins anew, and is counted anew", async () => {
  script = [{ says: [STARTED, step(0.1), step(0.2)], then: "breaks" }, { says: [STARTED, step(0.1)], then: "breaks" }, { says: [DONE] }];
  const work = begin();
  await pass(1000);
  assert.ok(work.job);
  assert.deepEqual(asked.map((body) => body.after), [undefined, 3, 2]);
});

test("a phone that was locked asks again as soon as it is unlocked", async () => {
  script = [{ says: [STARTED] }, { says: [DONE] }];
  const work = begin();
  await pass(20000);
  assert.equal(asked.length, 1);
  const { now } = Date;
  Date.now = () => now() + 60000;                    // a minute later by the clock, but the timers have stood still
  await pass(1500);
  assert.ok(work.job);
});

test("what isn't the server's is passed over", async () => {
  script = [{ says: [STARTED, "", "<html>", DONE] }];
  const work = begin();
  await pass(200);
  assert.deepEqual([work.heard, asked.length], [["started", "done"], 1]);
});

test("asked too soon, it waits by itself, and can be called off", async () => {
  script = [{ status: 429, error: { error_type: "rate_limited", error: "Give it 20 more seconds.", wait: 20 } }, { says: [STARTED, DONE] }];
  const work = begin();
  await pass(19000);
  assert.equal(asked.length, 1);
  await pass(1500);
  assert.ok(work.job);
  asked = [];
  const other = begin();
  await pass(1000);
  other.cancel();
  await settled();
  assert.equal(other.error.name, "AbortError", "at once: the next video may begin already");
  await pass(30000);
  assert.equal(asked.length, 1);
});

test("a page that had to make room for others asks now and then, and leaves them theirs", async () => {
  const crowded = { event: "ping", crowded: true };
  script = [{ says: [STARTED, step(0.1), crowded], then: "ends" }, ...Array(12).fill({ says: [crowded], then: "ends" }),
    { says: [step(0.2), PING], then: "breaks" }, { says: [DONE] }];
  const work = begin();
  await pass(9000);
  assert.equal(asked.length, 1);
  await pass(125000);
  assert.deepEqual([work.heard, work.error], [["started", 0.1, 0.2, "done"], null]);
  assert.deepEqual(asked.slice(1, 14), Array(13).fill({ ...order, after: 2, crowded: true }));
  assert.deepEqual(asked[14], { ...order, after: 3 }, "there was room for it at last");
});

test("what the server says about the video isn't asked again", async () => {
  script = [{ says: [STARTED, { event: "error", error_type: "no_notes", error: "No notes were found." }] }];
  const work = begin();
  await pass(5000);
  assert.deepEqual([work.error.type, work.error.message, asked.length], ["no_notes", "No notes were found.", 1]);
});

test("it gives up when it is in vain", async () => {
  script = [{ says: [STARTED, step(0.1)], then: "breaks" }];             // this very video breaks the server down
  const heavy = begin();
  await pass(60000);
  assert.deepEqual([heavy.error.type, asked.length], ["network", 3]);
  asked = [];
  script = [{ says: [], then: "breaks" }];                               // everything gets through but this
  const strange = begin();
  await pass(60000);
  assert.equal(strange.error.type, "network");
  assert.ok(asked.length > 5 && asked.length < 12);
});

test("half an answer is none", async () => {
  // Otherwise a song would have no score, and a change would count as saved.
  const half = () => new ReadableStream({ start(stream) {
    stream.enqueue(new TextEncoder().encode('{"job_id": "1", "transcr'));
    stream.error(new TypeError("network error"));
  } });
  for (const says of [half, () => '{"job_id": "1", "transcr', () => "", () => "<h1>Welcome to the Wi-Fi of this hotel</h1>"]) {
    globalThis.fetch = async (path) => answer(path, says());
    for (const ask of [() => getJob("1"), () => updateJob("1", { edits: {} }), () => listJobs()]) {
      await assert.rejects(ask, (error) => error.type === "network" && error.status === 0 && /Check your connection/.test(error.message));
    }
    // An error is one all the same, whoever's words these are.
    globalThis.fetch = async (path) => answer(path, says(), 404);
    await assert.rejects(() => getJob("1"), (error) => error.status === 404 && error.type === "unknown");
  }
});

test("a song that was called off while it came in is no error", async () => {
  const control = new AbortController();
  globalThis.fetch = async (path, { signal }) => answer(path, new ReadableStream({ start(stream) { signal.addEventListener("abort", () => stream.error(signal.reason)); } }));
  const error = getJob("1", control.signal).catch((err) => err);
  for (let i = 0; i < 5; i++) await settled();
  control.abort();
  assert.equal((await error).name, "AbortError");
});

test("looking at a video survives a break as well", async () => {
  script = [{ says: [STARTED], then: "breaks" }, { says: [{ event: "done", inspection: { found: true } }] }];
  let found;
  inspect({ upload_id: "2" }, () => {}).then((inspection) => { found = inspection; });
  await pass(1000);
  assert.deepEqual(found, { found: true });
  assert.ok(asked[0].work_id);
  assert.deepEqual(asked[1], { ...asked[0], after: 1 });
});
