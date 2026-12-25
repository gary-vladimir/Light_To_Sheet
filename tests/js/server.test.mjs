// Waiting for a server that may be asleep, unreachable or answering through its platform.
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { Server, notOurs } from "../../static/js/server.js";

const from = (path, response) => Object.defineProperty(response, "url", { value: `https://example.org${path}` });
const page = (status) => from("/api/jobs", new Response("<h1>Error</h1>", { status, headers: { "Content-Type": "text/html" } }));
const json = (status, body = {}) => from("/api/jobs", new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
const settled = () => new Promise((r) => setImmediate(r));
/** Let time go by, with everything that happens meanwhile. */
async function pass(ms, step = 50) {
  for (let t = 0; t < ms; t += step) { mock.timers.tick(step); await settled(); }
}

beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1e12 }));
afterEach(() => mock.timers.reset());

/** A server with a list of what the page was told. */
function make(ask, more = {}) {
  const server = new Server({ ask, ...more });
  const told = [];
  server.follow((state) => { if (state !== (told.at(-1) || "unknown")) told.push(state); });
  return { server, told };
}
/** What became of a promise so far. */
function watch(promise) {
  const seen = { value: undefined, error: null, done: false };
  promise.then((value) => Object.assign(seen, { value, done: true }), (error) => Object.assign(seen, { error, done: true }));
  return seen;
}

test("nobody is bothered when the server answers right away", async () => {
  const { server, told } = make(async () => true);
  const ready = watch(server.ready());
  await pass(100);
  assert.ok(ready.done && server.awake);
  assert.deepEqual(told, ["awake"]);
});

test("a sleeping server is asked once, and what was waiting goes on when it is there", async () => {
  let asked = 0;
  const { server, told } = make(() => { asked++; return new Promise((r) => setTimeout(() => r(true), 7000)); });
  const first = watch(server.ready()), second = watch(server.ready());
  await pass(1400);
  assert.deepEqual(told, []);
  await pass(400);
  assert.deepEqual(told, ["waking"]);
  await pass(5000);
  assert.ok(!first.done);
  await pass(400);
  assert.ok(first.done && second.done);
  assert.deepEqual(told, ["waking", "awake"]);
  assert.equal(asked, 1);
});

test("errors of the platform are not the server's answer", async () => {
  assert.ok(notOurs(page(503)) && notOurs(page(429)) && notOurs(page(500)));
  assert.ok(notOurs(page(522)), "Cloudflare has numbers of its own");
  assert.ok(!notOurs(json(500)) && !notOurs(json(429)) && !notOurs(page(404)) && !notOurs(json(200)));

  const { server } = make(() => new Promise(() => {}));     // the question itself hangs
  const answers = [page(503), page(429), page(500), json(200, { jobs: [] })];
  let sent = 0;
  const got = watch(server.patiently(async () => answers[sent++]));
  await pass(3000);
  assert.equal(got.value.status, 200);
  assert.equal(sent, 4);
  assert.ok(server.awake, "any answer of the server proves that it is awake");
});

test("a request is not repeated once our server has spoken, whatever it says", async () => {
  for (const answer of [json(500), json(404), json(401), page(404)]) {
    const { server } = make(async () => true);
    let sent = 0;
    const got = watch(server.patiently(async () => { sent++; return answer; }));
    await pass(3000);
    assert.equal(got.value, answer);
    assert.equal(sent, 1);
  }
});

test("our server may say that something isn't there just now: it is asked again, but not for ever", async () => {
  for (const asleep of [true, false]) {
    const { server, told } = make(async () => true);
    if (!asleep) server.answered();
    const answers = [json(503), json(503), json(200)];
    let sent = 0;
    const got = watch(server.patiently(async () => answers[sent++]));
    await pass(3000);
    assert.equal(got.value.status, 200);
    assert.equal(sent, 3);

    const refused = watch(server.patiently(async () => { sent++; return json(503, { error: "Not now" }); }));
    await pass(3000);
    assert.deepEqual(await refused.value.json(), { error: "Not now" });
    assert.equal(sent, 6);
    assert.deepEqual(told, ["awake"], "which is no reason to say that the server isn't there");
  }
});

test("what the server has tried to get for a while isn't asked for again at once", async () => {
  const { server } = make(async () => true);
  server.answered();
  let sent = 0;
  const slowly = (answer) => async () => { sent++; await new Promise((r) => setTimeout(r, 10000)); return answer(); };
  const ours = watch(server.patiently(slowly(() => json(503, { error: "Not now" }))));
  await pass(10500);
  assert.deepEqual([ours.value?.status, sent], [503, 1]);
  sent = 0;
  const theirs = watch(server.patiently(slowly(() => page(503))));
  await pass(32000);
  assert.deepEqual([theirs.value?.status, sent], [503, 3], "the platform may have looked for a server all that time");
});

test("a file that came from elsewhere says nothing about the server", async () => {
  const { server } = make(() => new Promise(() => {}));
  const got = watch(server.patiently(async () => from("/static/sample/song.mp4", new Response("a video"))));
  await pass(100);
  assert.equal(got.value.status, 200);
  assert.ok(!server.awake);
});

test("an answer that doesn't say where it came from is passed on all the same", async () => {
  const { server } = make(async () => false);
  const got = watch(server.patiently(async () => new Response("{}")));
  await settled();
  assert.ok(got.done && !got.error && !server.awake);
});

test("a question that is still open doesn't say that the server sleeps once it has answered another", async () => {
  const { server, told } = make(() => new Promise((r) => setTimeout(() => r(false), 9000)));
  server.wake();
  await pass(1000);
  server.answered();
  await pass(12000);
  assert.deepEqual(told, ["awake"]);
});

test("after a connection broke, what comes next waits until the server answers again", async () => {
  let there = true;
  const { server, told } = make(async () => there, { online: () => there });
  server.answered();
  there = false;
  server.disconnected();
  const ready = watch(server.ready());
  await pass(60000);
  assert.ok(!ready.done);
  there = true;
  await pass(5500);
  assert.ok(ready.done);
  assert.deepEqual(told, ["awake", "unknown", "offline", "awake"]);
});

test("a server that was there a moment ago isn't called a sleeper", async () => {
  let there = true;
  const { server, told } = make(async () => there);
  server.answered();
  there = false;
  server.disconnected();
  server.ready();
  await pass(60000);
  assert.deepEqual(told, ["awake", "unknown", "broken"]);
  there = true;
  await pass(5500);
  there = false;
  await pass(20 * 60000, 1000);
  server.ready();
  await pass(2000);
  assert.deepEqual(told.slice(3), ["awake", "unknown", "waking"], "but later it may sleep again");
});

test("as soon as anyone gets through, everyone tries again at once", async () => {
  let there = false;
  const { server } = make(async () => there);
  let sent = 0;
  const got = watch(server.patiently(async () => { sent++; return there ? json(200) : page(503); }));
  await pass(20000);
  const before = sent;
  there = true;
  server.answered();
  await settled();
  await settled();
  assert.ok(got.done);
  assert.equal(sent, before + 1);
});

test("without a connection it waits for it, however long that takes", async () => {
  let online = false;
  const send = async () => { if (!online) throw new TypeError("Failed to fetch"); return json(200); };
  const { server, told } = make(async () => (await send()).ok, { online: () => online });
  const ready = watch(server.ready()), read = watch(server.patiently(send));
  await pass(100);
  assert.deepEqual(told, ["offline"], "that is known at once");
  await pass(120000, 1000);
  assert.deepEqual(told, ["offline"]);
  assert.ok(!ready.done && !read.done);
  online = true;
  server.nudge();
  await pass(100);
  assert.ok(ready.done && read.value.status === 200);
  assert.deepEqual(told, ["offline", "awake"]);
});

test("back online, the server gets its time to wake up", async () => {
  let online = false, there = false;
  const { server, told } = make(async () => { if (!online) throw new TypeError("Failed to fetch"); return there; }, { online: () => online });
  server.wake();
  await pass(60000, 1000);
  online = true;
  server.nudge();
  await pass(1000);
  assert.deepEqual(told, ["offline", "unknown"]);
  await pass(1000);
  assert.equal(told.at(-1), "waking");
  there = true;
  await pass(5000);
  assert.equal(told.at(-1), "awake");
});

test("an app on this very computer needs no network", async () => {
  const { server, told } = make(async () => true, { online: () => false });
  await server.ready();
  assert.equal((await server.patiently(async () => json(200))).status, 200);
  assert.deepEqual(told, ["awake"]);
});

test("a page left open for days doesn't pester a server that is gone", async () => {
  let asked = 0, there = false;
  const { server } = make(async () => { asked++; return there; });
  server.wake();
  await pass(5 * 60 * 1000, 1000);
  assert.ok(asked < 30, `asked ${asked} times in the first minutes`);
  asked = 0;
  await pass(60 * 60 * 1000, 10000);
  assert.ok(asked <= 60, `asked ${asked} times in an hour`);
  // But somebody who presses something doesn't wait for the next turn.
  there = true;
  const ready = watch(server.ready());
  await settled();
  await settled();
  assert.ok(ready.done);
});

test("a server that stays away is called lost, and still asked", async () => {
  let there = false;
  const { server, told } = make(async () => there);
  const ready = watch(server.ready());
  const read = watch(server.patiently(async () => (there ? json(200) : page(503))));
  await pass(60000);
  assert.deepEqual(told, ["waking", "lost"]);
  assert.ok(!ready.done && !read.done);
  there = true;
  await pass(6000);
  assert.ok(ready.done && read.value.status === 200);
});

test("whoever tells people about it knows whether something is waiting", async () => {
  const { server } = make(() => new Promise((r) => setTimeout(() => r(true), 5000)));
  const seen = [];
  server.follow((state, held) => seen.push(`${state}${held ? ", held up" : ""}`));
  server.wake();                                            // somebody moved the mouse
  await pass(2000);
  assert.deepEqual(seen, ["waking"]);
  server.ready();                                           // now they have pressed something
  await pass(4000);
  assert.deepEqual(seen, ["waking", "waking, held up", "awake, held up", "awake"]);
});

test("with a server that is known to be awake, a failure shows after two more tries", async () => {
  const { server } = make(async () => true);
  server.answered();
  let sent = 0;
  const got = watch(server.patiently(async () => { sent++; throw new TypeError("Failed to fetch"); }));
  await pass(2000);
  assert.ok(got.error instanceof TypeError);
  assert.equal(sent, 3);
});

test("waiting can be called off without disturbing the others", async () => {
  const { server } = make(() => new Promise((r) => setTimeout(() => r(true), 5000)));
  const leaving = new AbortController();
  const mine = watch(server.ready(leaving.signal)), other = watch(server.ready());
  const read = watch(server.patiently(async () => page(503), leaving.signal));
  await pass(1000);
  leaving.abort();
  await settled();
  assert.equal(mine.error?.name, "AbortError");
  assert.equal(read.error?.name, "AbortError");
  await pass(5000);
  assert.ok(other.done && !other.error);
  await assert.rejects(new Server({ ask: async () => false }).ready(AbortSignal.abort()), { name: "AbortError" });
});

test("after a long silence the server is asked again before something is sent", async () => {
  let asked = 0;
  const { server } = make(async () => { asked++; return true; });
  await server.ready();
  await pass(5 * 60 * 1000, 5000);
  await server.ready();
  assert.equal(asked, 1);
  await pass(6 * 60 * 1000, 5000);
  await server.ready();
  assert.equal(asked, 2);
});
