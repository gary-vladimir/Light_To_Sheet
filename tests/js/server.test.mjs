// Waiting for a server that may be asleep, unreachable or answering through its platform.
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { Server, notOurs } from "../../static/js/server.js";

const page = (status) => new Response("<h1>Error</h1>", { status, headers: { "Content-Type": "text/html" } });
const json = (status, body = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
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
  server.follow((state) => told.push(state));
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
  assert.ok(!notOurs(json(500)) && !notOurs(json(429)) && !notOurs(page(404)) && !notOurs(json(200)));

  const { server } = make(() => new Promise(() => {}));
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
  let online = false, asked = 0;
  const { server, told } = make(async () => { asked++; return true; }, { online: () => online });
  const ready = watch(server.ready());
  const read = watch(server.patiently(async () => { if (!online) throw new TypeError("Failed to fetch"); return json(200); }));
  await pass(120000, 1000);
  assert.deepEqual(told, ["offline"]);
  assert.equal(asked, 0);
  assert.ok(!ready.done && !read.done);
  online = true;
  server.nudge();
  await pass(100);
  assert.ok(ready.done && read.value.status === 200);
  assert.equal(told.at(-1), "awake");
});

test("a server that stays away is called lost, and still asked", async () => {
  let there = false;
  const { server, told } = make(async () => there);
  const ready = watch(server.ready());
  const read = watch(server.patiently(async () => page(503)));
  await pass(60000);
  assert.deepEqual(told, ["waking", "lost"]);
  assert.equal(read.value.status, 503, "a request gives up in the end");
  assert.ok(!ready.done);
  there = true;
  await pass(6000);
  assert.ok(ready.done);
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
