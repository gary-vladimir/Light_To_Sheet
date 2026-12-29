// The way of corrections to the server (static/js/draft.js): two devices with the
// same song, a line that loses things, and pages that are closed at any moment.
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { Draft } from "../../static/js/draft.js";
import { add, copyOf, sameEdits, takenApart } from "../../static/js/edits.js";

beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
afterEach(() => mock.timers.reset());
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
/** Let time pass, without waiting for it. */
async function pass(ms, step = 50) {
  for (let t = 0; t < ms; t += step) {
    mock.timers.tick(step);
    for (let i = 0; i < 25; i++) await null;               // whoever waits for something that is there by now goes on
  }
}

/** The server, with one song: it does with corrections what app.py does. */
class Server {
  edits = copyOf({});
  changes = 0;
  refuses = () => "";
  version(edits = this.edits) { return JSON.stringify([...takenApart(edits)].map(String).sort()); }
  song() { return { transcription: { edits: copyOf(this.edits), edits_version: this.version() } }; }
  change({ edits, edits_version: based, edits_sent: before }) {
    const refusal = this.refuses(edits);
    if (refusal) throw Object.assign(new Error(refusal), { status: 400, type: "validation" });
    const known = [based, this.version(edits), before && this.version(before)];
    if (based !== undefined && !known.includes(this.version())) {
      throw Object.assign(new Error("Changed elsewhere."), { status: 409, type: "changed_elsewhere", job: this.song() });
    }
    this.edits = copyOf(edits);
    this.changes++;
    return this.song();
  }
}

/** A device, with a page that has the song open. */
class Device {
  /**
   * trips says how long a request takes to get there and back, fates what becomes of
   * it: "lost" on the way there, "unheard" on the way back. One for each request, and
   * when they have run out it is 100 ms and all right.
   */
  constructor(server, { trips = [], fates = [], kept = new Map() } = {}) {
    Object.assign(this, { server, trips, fates, kept, said: [], both: 0, requests: [], touched: new Set() });
    this.open();
  }
  open() {
    const page = { open: true }, shelf = {
      recall: (name, usual) => (this.kept.has(name) ? JSON.parse(this.kept.get(name)) : usual),
      remember: (name, value) => { if (page.open) { this.kept.set(name, JSON.stringify(value)); this.touched.add(name); } },
      forget: (name) => { if (page.open) { this.kept.delete(name); this.touched.add(name); } },
      remembered: (beginning) => [...this.kept.keys()].filter((name) => name.startsWith(beginning)),
    };
    this.page = page;
    const draft = this.draft = new Draft("song", (id, body, options) => this.ask(page, body, options), { visit: `visit ${Math.random()}`, shelf });
    if (draft.agree(this.server.song().transcription)) this.both++;
    draft.follow({
      renewed: (job, both) => { if (job) assert.equal(draft.agree(job.transcription), false); if (both) this.both++; },
      say: (text) => this.said.push(text) });
  }
  async ask(page, body, { atOnce = false } = {}) {
    if (!page.open) return new Promise(() => {});
    const text = JSON.stringify(body);
    this.requests.push(JSON.parse(text));
    const change = () => this.server.change(JSON.parse(text));
    return atOnce ? this.carry(page, change) : this.inTurn(page, change);
  }
  inTurn(page, change) {
    const answer = (page.turn || Promise.resolve()).then(() => this.carry(page, change));
    page.turn = answer.then(() => {}, () => {});
    return answer;
  }
  async carry(page, change) {
    const [there, back] = this.trips.shift() || [100, 100], fate = this.fates.shift();
    await pause(there);
    let answer = null, error = null;
    if (fate !== "lost") try { answer = change(); } catch (e) { error = e; }
    await pause(back);
    if (!page.open) return new Promise(() => {});              // nobody is there any more
    if (fate) throw Object.assign(new Error("No connection."), { status: 0 });
    if (error) throw error;
    return answer;
  }
  /** Something else was changed, the tempo for example. The answer brings the corrections of that moment along. */
  async look() {
    const { page, draft } = this, job = await this.inTurn(page, () => this.server.song()).catch(() => null);
    if (job && draft.agree(job.transcription)) this.both++;
  }
  /** The page is closed; suddenly, if the device had no time to say so. */
  close(suddenly = false) {
    if (!suddenly) this.draft.hurry();
    this.page.open = false;
  }
  correct(more) { return this.draft.change(copyOf({ ...this.draft.edits, ...more })); }
}
const is = (edits, other, why = "") => assert.ok(sameEdits(edits, other), `${why} ${JSON.stringify(edits)}\nis not ${JSON.stringify(other)}`);

test("changes are sent together, a moment after the last one", async () => {
  const server = new Server(), one = new Device(server);
  one.correct({ deleted: [1] });
  await pass(500);
  one.correct({ deleted: [1, 2] });
  await pass(700);
  assert.equal(one.requests.length, 0);
  await pass(600);
  assert.deepEqual(one.requests.map((r) => r.edits.deleted), [[1, 2]]);
  is(server.edits, { deleted: [1, 2] });
  assert.ok(one.draft.saved && !one.kept.size, "nothing is left over on the device");
});

test("a correction made on one device isn't wiped out by the other", async () => {
  const server = new Server(), one = new Device(server), other = new Device(server);
  one.correct({ deleted: [5, 6, 7] });
  await pass(3000);
  other.correct({ deleted: [20] });
  await pass(3000);
  is(server.edits, { deleted: [5, 6, 7, 20] });
  is(other.draft.edits, server.edits);
  assert.deepEqual([one.both, other.both], [0, 1]);
  // Undo takes back what was done here, and only that.
  other.draft.undo();
  assert.equal(other.draft.undo(), null);
  is(other.draft.edits, { deleted: [5, 6, 7] });
  one.correct({ deleted: [5, 6, 7, 8] });
  await pass(6000);
  is(server.edits, { deleted: [5, 6, 7, 8] });
});

test("undo doesn't take back what was done elsewhere to the same note", async () => {
  const server = new Server(), one = new Device(server);
  one.correct({ deleted: [1] });
  await pass(2000);
  const other = new Device(server);
  other.correct({ deleted: [], hands: { 1: "L" } });
  await pass(2000);
  one.correct({ deleted: [1, 2] });
  await pass(3000);
  is(one.draft.edits, { deleted: [2], hands: { 1: "L" } });
  one.draft.undo();
  is(one.draft.edits, { hands: { 1: "L" } });
  assert.equal(one.draft.undo(), null, "before that there is only what has been changed since");
});

test("the answer to something else brings the other device's corrections along", async () => {
  const server = new Server(), one = new Device(server), other = new Device(server);
  one.correct({ deleted: [1] });
  await pass(2000);
  other.look();
  await pass(300);
  is(other.draft.edits, { deleted: [1] });
  assert.ok(other.both === 1 && other.draft.saved);
});

test("such an answer is out of date when something has been sent since", async () => {
  const server = new Server(), one = new Device(server), other = new Device(server);
  other.correct({ deleted: [9] });
  await pass(2000);
  one.correct({ deleted: [1] });                                       // goes out at 900, but waits for its turn
  await pass(100);
  other.draft.undo();                                                  // is there at 1100
  await pass(750);
  one.look();                                                          // still sees the 9, at 950
  await pass(250);
  one.correct({ deleted: [...one.draft.edits.deleted, 2] });
  await pass(5000);
  is(server.edits, { deleted: [1, 2] });
  is(one.draft.edits, server.edits);
});

test("what was left over on a device is merged with what has changed since", async () => {
  const server = new Server(), one = new Device(server, { fates: ["lost"] }), other = new Device(server);
  one.correct({ hands: { 3: "L" } });
  await pass(2000);
  one.close();
  other.correct({ deleted: [4] });
  await pass(3000);
  one.open();
  is(one.draft.edits, { hands: { 3: "L" }, deleted: [4] });
  await pass(1000);
  is(server.edits, { hands: { 3: "L" }, deleted: [4] });
  assert.ok(one.both === 1 && one.draft.saved && !one.kept.size);
});

test("two tabs each keep what they couldn't save", async () => {
  const server = new Server(), one = new Device(server, { fates: ["lost"] }), other = new Device(server, { fates: ["lost", "lost"], kept: one.kept });
  one.correct({ deleted: [1] });
  other.correct({ hands: { 2: "L" } });
  await pass(2000);
  one.correct({ deleted: [1, 3] });
  one.close(true);
  other.close(true);
  one.open();
  is(one.draft.edits, { deleted: [1, 3], hands: { 2: "L" } });
  await pass(1000);
  is(server.edits, { deleted: [1, 3], hands: { 2: "L" } });
  assert.equal(one.kept.size, 0);
});

test("a page that is closed in the middle of a request leaves nothing behind", async () => {
  for (const trips of [[], [[600, 100], [50, 100]]]) {                 // the second time the newer one is faster
    const server = new Server(), one = new Device(server, { trips });
    one.correct({ deleted: [1] });
    await pass(1000);
    one.correct({ deleted: [1, 2] });
    one.close();
    await pass(3000);
    is(server.edits, { deleted: [1, 2] });
    one.open();
    await pass(3000);
    is(one.draft.edits, { deleted: [1, 2] });
    assert.ok(one.both === 0 && !one.kept.size, "its own changes aren't anybody else's");
  }
});

test("a page that is put aside sends what there is, and goes on", async () => {
  for (const trips of [[[100, 100], [600, 100]], [[100, 600], [100, 100]]]) {
    const server = new Server(), one = new Device(server, { trips });
    one.correct({ deleted: [1] });
    await pass(950);
    one.correct({ deleted: [1, 2] });
    one.draft.hurry();
    await pass(200);
    one.draft.undo();
    await pass(5000);
    is(server.edits, { deleted: [1] }, "what was undone stays undone:");
    assert.equal(one.both, 0);
  }
});

test("it is put aside, something is undone, and it is closed", async () => {
  const server = new Server(), one = new Device(server, { trips: [[300, 300], [300, 300], [300, 300]] });
  one.correct({ deleted: [1] });
  await pass(950);
  one.correct({ deleted: [1, 2] });
  one.draft.hurry();
  await pass(100);
  one.draft.undo();
  one.close();
  await pass(3000);
  is(server.edits, { deleted: [1] });
});

test("what an earlier visit had sent arrives late", async () => {
  const server = new Server(), one = new Device(server, { trips: [[400, 100], [500, 100]] });
  one.correct({ deleted: [1] });
  await pass(950);                                                     // goes out at 900, to be there at 1300
  one.correct({ deleted: [2] });
  one.close(true);
  one.open();                                                          // and this one at 1450
  await pass(5000);
  is(server.edits, { deleted: [2] });
  assert.equal(one.both, 0);
});

test("what was taken back here may well be done elsewhere later", async () => {
  const server = new Server(), one = new Device(server), other = new Device(server);
  one.correct({ hands: { 1: "R" } });
  await pass(1050);                                                    // is there, but it isn't answered in time,
  one.correct({ hands: {} });
  one.close(true);
  one.open();
  await pass(150);                                                     // and neither is this
  one.close(true);
  is(server.edits, {});
  one.open();
  other.look();
  await pass(500);
  other.correct({ hands: { 1: "R" } });
  await pass(3000);
  one.look();
  await pass(500);
  is(server.edits, { hands: { 1: "R" } });
  is(one.draft.edits, server.edits);
});

test("something that had been taken back arrives after all, and is taken back again", async () => {
  const server = new Server(), one = new Device(server, { trips: [[900, 100]] });
  one.correct({ deleted: [1] });
  await pass(950);                                                     // is there at 1800
  one.draft.undo();
  one.close(true);
  one.open();
  assert.ok(one.draft.saved, "as far as one can see");
  await pass(1000);
  is(server.edits, { deleted: [1] });
  one.look();
  await pass(3000);
  is(server.edits, {});
  is(one.draft.edits, {});
  assert.equal(one.both, 0);
});

test("something comes from another device, and is gone again before the answer", async () => {
  const server = new Server(), one = new Device(server, { trips: [[100, 100], [100, 100], [900, 100]] }), other = new Device(server);
  other.correct({ deleted: [9] });                                     // is there at 1000
  await pass(100);
  one.correct({ deleted: [1] });                                       // comes too late, at 1100
  await pass(900);
  other.draft.undo();                                                  // is there at 2000
  one.correct({ deleted: [1, 2] });
  one.draft.hurry();                                                   // too late as well
  await pass(700);
  is(one.draft.edits, { deleted: [1, 2, 9] });                         // goes out at 1200, to be there at 2100
  await pass(5000);
  is(server.edits, { deleted: [1, 2] });
  is(one.draft.edits, server.edits);
});

test("a lost answer is no change from elsewhere", async () => {
  const server = new Server(), one = new Device(server, { fates: ["unheard"] });
  one.correct({ deleted: [1] });
  await pass(1200);
  is(server.edits, { deleted: [1] });
  one.draft.undo();
  one.correct({ hands: { 2: "L" } });
  await pass(6000);
  is(server.edits, { hands: { 2: "L" } }, "what was undone stays undone:");
  assert.equal(one.both, 0);
  assert.deepEqual(one.said, ["No connection. Your corrections are kept here and saved once it is back.", "Saved."]);
});

test("what the server refuses goes back, and nothing else does", async () => {
  const server = new Server(), one = new Device(server), other = new Device(server);
  one.correct({ deleted: [1] });
  await pass(2000);
  other.correct({ deleted: [9] });
  await pass(3000);
  one.correct({ deleted: [1, 2] });                                    // brings in the 9
  await pass(3000);
  is(one.draft.edits, { deleted: [1, 2, 9] });
  server.refuses = (edits) => edits.deleted.includes(3) && "That note is too long.";
  one.correct({ deleted: [1, 2, 3, 9] });
  await pass(2000);
  is(one.draft.edits, { deleted: [1, 2, 9] });
  assert.equal(one.said.at(-1), "That couldn't be saved, so it is back as it was. That note is too long.");
  one.draft.undo();
  is(one.draft.edits, { deleted: [1, 9] });
});

test("after a lost answer it goes back to what the server has", async () => {
  const server = new Server(), one = new Device(server, { fates: ["unheard"] });
  server.refuses = (edits) => edits.deleted.includes(2) && "Not this one.";
  one.correct({ deleted: [1] });
  await pass(1050);
  one.correct({ deleted: [1, 2] });
  await pass(9000);
  is(server.edits, { deleted: [1] });
  is(one.draft.edits, server.edits);
  assert.equal(one.said.at(-1), "That couldn't be saved, so it is back as it was. Not this one.");
});

test("one correction that is refused doesn't cost the others", async () => {
  // Without a connection there may be many at once. The server only says that something is wrong with them.
  for (const bad of [[7], [1], [25], [3, 4, 20]]) {
    const server = new Server(), one = new Device(server, { fates: Array(100).fill("lost") });
    server.refuses = (edits) => edits.deleted.some((id) => bad.includes(id)) && "Not this one.";
    one.correct({ hands: { 99: "L" } });
    for (let id = 1; id <= 25; id++) {
      one.correct({ deleted: [...one.draft.edits.deleted, id] });
      await pass(1500);
    }
    assert.ok(!one.draft.saved && server.changes === 0);
    one.fates = [];
    await pass(120000, 100);
    const good = Array.from({ length: 25 }, (_, i) => i + 1).filter((id) => !bad.includes(id));
    is(server.edits, { hands: { 99: "L" }, deleted: good }, `without ${bad}:`);
    is(one.draft.edits, server.edits);
    assert.ok(one.draft.saved && !one.kept.size);
    assert.equal(one.said.filter((text) => text.endsWith("so it is back as it was. Not this one.")).length, bad.length, "each is told of");
    // It is gone for good: no step back or forth brings it in again.
    while (one.draft.undo()) assert.ok(!one.draft.edits.deleted.some((id) => bad.includes(id)));
    while (one.draft.redo()) assert.ok(!one.draft.edits.deleted.some((id) => bad.includes(id)));
    is(one.draft.edits, server.edits);
  }
});

test("a correction that is refused after the song was left is told of when it is opened again", async () => {
  const server = new Server(), one = new Device(server, { fates: ["lost", "lost"] });
  server.refuses = (edits) => edits.deleted.includes(2) && "Not this one.";
  one.correct({ deleted: [1, 2, 3, 4] });
  await pass(1000);
  one.draft.leave();
  await pass(60000, 100);
  assert.ok(!one.draft.saved && one.kept.size, "nobody has been told yet");
  one.close(true);
  one.open();
  await pass(10000);
  is(server.edits, { deleted: [1, 3, 4] });
  is(one.draft.edits, server.edits);
  assert.ok(one.draft.saved && !one.kept.size);
  assert.equal(one.said.at(-1), "That couldn't be saved, so it is back as it was. Not this one.");
});

test("two devices, a bad line, and now and then something that is refused: all that is good arrives", async () => {
  for (let seed = 1; seed <= 8; seed++) {
    const any = chance(seed), server = new Server(), devices = [new Device(server), new Device(server)];
    const ids = Array.from({ length: 40 }, (_, i) => i + 1), isBad = (id) => id % 6 === 0;
    server.refuses = (edits) => edits.deleted.some(isBad) && "Not this one.";
    for (const id of ids) {
      const one = devices[any(2)];
      one.fates.push(...[["lost"], ["unheard"], ["lost", "unheard", "lost"], [], [], []][any(6)]);
      one.correct({ deleted: [...one.draft.edits.deleted, id] });
      if (any(10) === 0) { one.close(any(2) === 0); await pass(any(3000)); one.open(); }
      await pass(any(2500));
    }
    for (const one of devices) one.fates = [];
    await pass(100000, 100);
    is(server.edits, { deleted: ids.filter((id) => !isBad(id)) }, `seed ${seed}:`);
    for (const { draft, kept } of devices) assert.ok(draft.saved && !kept.size && !draft.edits.deleted.some(isBad), `seed ${seed}`);
  }
});

test("whatever the server says, nothing is forgotten that may still be saved", async () => {
  // Whoever has these numbers isn't always our server, and not everything it says is about the corrections.
  const answers = [[400, "unknown"], [400, "unreadable"], [401, "auth"], [403, "unknown"], [404, "unknown"], [405, "unknown"], [409, "no_score"],
    [409, "changed_elsewhere"], [413, "unknown"], [429, "busy"], [500, "unknown"], [502, "unknown"], [503, "unavailable"], [0, "network"], [undefined, undefined]];
  for (const [status, type] of answers) {
    const server = new Server(), one = new Device(server), change = server.change.bind(server);
    server.change = () => { throw Object.assign(new Error("Something else."), { status, type }); };
    one.correct({ deleted: [1] });
    await pass(1500);
    one.correct({ deleted: [1, 2] });
    await pass(20000, 100);
    is(one.draft.edits, { deleted: [1, 2] }, `${status} ${type}:`);
    assert.ok(!one.draft.saved && one.kept.size, `${status} ${type}: it is kept on the device`);
    assert.match(one.said.at(-1), /Your corrections are kept here|They are kept here/);
    one.close(true);                                                   // even when the page is closed meanwhile
    server.change = change;
    one.open();
    await pass(2000);
    is(server.edits, { deleted: [1, 2] }, `${status} ${type}:`);
    assert.ok(one.draft.saved && !one.kept.size);
  }
});

test("only when the song was deleted there is nothing left to save", async () => {
  const server = new Server(), one = new Device(server);
  one.correct({ deleted: [1] });
  await pass(2000);
  server.change = () => { throw Object.assign(new Error("That song is no longer in your library."), { status: 404, type: "not_found" }); };
  one.correct({ deleted: [1, 2] });
  await pass(2000);
  is(one.draft.edits, { deleted: [1] });
  assert.ok(one.draft.saved && !one.kept.size);
  assert.equal(one.said.at(-1), "That couldn't be saved, so it is back as it was. That song is no longer in your library.");
  const asked = one.requests.length;
  await pass(60000, 1000);
  assert.equal(one.requests.length, asked, "it isn't tried again");
});

test("whoever needs all of it saved doesn't have to wait for a pause", async () => {
  const server = new Server(), one = new Device(server), other = new Device(server);
  const settle = async (device) => {
    let all;
    device.draft.settle().then((saved) => { all = saved; });
    for (let i = 0; i < 40 && all === undefined; i++) await pass(50);
    return all;
  };
  assert.equal(await settle(one), true);
  assert.equal(one.requests.length, 0);
  one.correct({ deleted: [1] });
  assert.equal(await settle(one), true);
  is(server.edits, { deleted: [1] });
  // Something older is under way, and another device was faster.
  other.correct({ deleted: [2] });
  await pass(950);
  other.correct({ deleted: [2, 3] });
  assert.equal(await settle(other), true);
  is(server.edits, { deleted: [1, 2, 3] });
  // Without a connection it says so, instead of waiting for one.
  one.fates.push("lost");
  one.correct({ deleted: [1, 4] });
  assert.equal(await settle(one), false);
});

test("a server that says nothing of versions is told nothing of them", async () => {
  const server = new Server();
  server.song = () => ({ transcription: { edits: copyOf(server.edits) } });
  const one = new Device(server);
  one.correct({ deleted: [1] });
  await pass(2000);
  is(server.edits, { deleted: [1] });
  assert.deepEqual(Object.keys(one.requests[0]), ["edits"]);
});

// ---- anything at all, in any order -------------------------------------------------
/** Made-up numbers, the same at every run. */
function chance(seed) {
  let at = seed * 7919 + 1;
  return (n) => { at = (at * 1103515245 + 12345) % 2147483648; return Math.floor((at / 2147483648) * n); };
}

/** The set without what it says about notes that somebody else looks after. */
const only = (edits, mine) => {
  const e = copyOf(edits), keep = (part) => Object.fromEntries(Object.entries(e[part]).filter(([id]) => mine(Number(id))));
  return { deleted: e.deleted.filter(mine), hands: keep("hands"), changed: keep("changed"), added: e.added.filter((n) => mine(n.id)) };
};

/**
 * Two people let loose on one song. Each looks after ten notes and those they add
 * themselves; shared are notes that both work on. Beside every device a plain
 * record is kept of what it should show of its own.
 */
async function letLoose(seed, { shared = 0, alone = false } = {}) {
  const any = chance(seed), server = new Server(), doc = { settings: {} };
  const rough = { trips: { shift: () => [20 + any(900), 20 + any(900)] }, fates: { shift: () => ["lost", "unheard", "", "", ""][any(5)] } };
  const people = [0, 1].map((side) => {
    const device = new Device(server, rough), own = new Set(Array.from({ length: 10 }, (_, i) => side * 10 + i));
    return { side, device, own, should: { now: copyOf({}), past: [], future: [] }, last: new Map() };
  });
  let count = 0;
  const act = async ({ side, device, own, should, last }) => {
    const { draft } = device, what = any(13), next = copyOf(draft.edits);
    const id = shared && any(3) === 0 ? 20 + any(shared) : side * 10 + any(10);
    const say = (edits) => {
      edits.deleted = edits.deleted.filter((i) => i !== id);
      delete edits.hands[id];
      delete edits.changed[id];
      if (kind === 0) edits.deleted.push(id);
      if (kind === 1) edits.hands[id] = hand;
      if (kind === 2) edits.changed[id] = { midi };
      return edits;
    };
    const kind = any(4), hand = "LR"[any(2)], midi = 40 + any(40);
    const step = (now) => { if (sameEdits(now, should.now)) return; should.past.push(should.now); should.future = []; should.now = now; };
    if (what < 5) {
      if (draft.change(say(next)) && id < 20) step(say(copyOf(should.now)));
      if (id >= 20) last.set(id, JSON.stringify([kind, kind === 1 && hand, kind === 2 && midi]));
    } else if (what < 7) {
      const note = { midi: 30 + any(50), start: 10 * ++count, end: 10 * count + 1, hand: "R" }, number = draft.freeId();
      own.add(number);
      draft.change(add(doc, next, note, number)[0]);
      step(add(doc, should.now, note, number)[0]);
    } else if (what === 7 && should.now.added.length) {
      const gone = should.now.added[any(should.now.added.length)].id, without = (edits) => copyOf({ ...edits, added: edits.added.filter((n) => n.id !== gone) });
      draft.change(without(draft.edits));
      step(without(should.now));
    } else if (what === 8 && !shared) {
      draft.undo();
      if (should.past.length) { should.future.push(should.now); should.now = should.past.pop(); }
    } else if (what === 9 && !shared) {
      draft.redo();
      if (should.future.length) { should.past.push(should.now); should.now = should.future.pop(); }
    } else if (what === 10 && any(3) === 0) {
      device.close(any(2) === 0);
      await pass(any(1500));
      device.open();
      Object.assign(should, { past: [], future: [] });
    } else if (what === 11) {
      device.look();
    } else if (what === 12) {
      draft.hurry();
    }
  };
  const check = (when) => {
    for (const { device, own, should } of people) is(only(device.draft.edits, (id) => own.has(id)), should.now, `${when}, seed ${seed}:`);
  };
  for (let i = 0; i < 40; i++) {
    await act(people[alone ? 0 : any(2)]);
    check(`after ${i + 1} steps`);
    await pass(any(4) ? any(300) : any(2500));
    check("a moment later");
  }
  // The line is fine again, and in the end both have looked once more.
  for (const { device } of people) device.fates = [];
  for (let i = 0; i < 90 && !people.every(({ device }) => device.draft.saved); i++) await pass(1000, 100);
  await pass(5000, 100);
  for (const { device } of people) {
    assert.ok(device.draft.saved && !device.kept.size, `everything is saved, seed ${seed}`);
    device.draft.agree(server.song().transcription);
    is(device.draft.edits, server.edits, `both have the same, seed ${seed}:`);
  }
  check("in the end");
  return { server, people };
}

test("whatever happens on the way, everybody's corrections arrive as they left them", async () => {
  for (let seed = 1; seed <= 25; seed++) await letLoose(seed);
});

test("somebody who is alone never hears of another device", async () => {
  for (let seed = 101; seed <= 115; seed++) {
    const { people: [{ device }] } = await letLoose(seed, { alone: true });
    assert.equal(device.both, 0, `seed ${seed}`);
  }
});

test("where both correct the same note, it ends up as one of them left it", async () => {
  for (let seed = 201; seed <= 215; seed++) {
    const { server, people } = await letLoose(seed, { shared: 4 });
    for (let id = 20; id < 24; id++) {
      const { deleted, hands, changed } = server.edits, kind = deleted.includes(id) ? 0 : hands[id] ? 1 : changed[id] ? 2 : 3;
      const stands = JSON.stringify([kind, kind === 1 && hands[id], kind === 2 && changed[id].midi]);
      const left = people.map(({ last }) => last.get(id)).filter(Boolean);
      assert.ok(left.includes(stands) || (kind === 3 && !left.length), `note ${id} is ${stands}, they left it as ${left}, seed ${seed}`);
    }
  }
});

test("two tabs on one device each keep their own, and the next visit takes up what both have left", async () => {
  const server = new Server(), kept = new Map(), fates = Array(20).fill("lost");
  const one = new Device(server, { kept }), other = new Device(server, { kept, fates });
  one.touched.clear();
  other.touched.clear();
  one.correct({ deleted: [1] });
  other.correct({ deleted: [2] });
  assert.equal(kept.size, 2);
  await pass(3000);
  is(server.edits, { deleted: [1] });
  assert.equal(kept.size, 1, "the first one is saved, the second still waits");
  assert.deepEqual([...one.touched].filter((name) => other.touched.has(name)), [], "or what one has finished with could come back through the other");
  one.fates.push(...fates);
  one.correct({ deleted: [1, 3] });
  one.close(true);
  other.close(true);
  assert.equal(kept.size, 2);

  const next = new Device(server, { kept });
  await pass(3000);
  is(server.edits, { deleted: [1, 2, 3] });
  assert.ok(next.draft.saved && !kept.size, "nothing is left over on the device");
});
