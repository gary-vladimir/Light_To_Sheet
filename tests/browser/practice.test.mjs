// Practising in a real browser: with a MIDI keyboard that isn't there, and on the keys of a phone.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launch, openSong } from "./chrome.mjs";

const { BASE_URL, SONG_ID } = process.env;
let browser, page;
before(async () => {
  browser = await launch();
  page = await browser.page({ width: 1280, height: 800 });
  await page.before(plugIn);
  await openSong(page, BASE_URL, SONG_ID);
});
after(() => browser.close());

/** Runs in the page before anything else: a browser with a digital piano, which window.piano plays. It has to be asked, once. */
function plugIn() {
  const input = { id: "1", name: "Test Piano", state: "connected", onmidimessage: null };
  const send = (...data) => input.onmidimessage?.({ data: new Uint8Array(data) });
  window.piano = { down: (midi) => send(0x90, midi, 80), up: (midi) => send(0x80, midi, 0) };
  const access = { inputs: new Map([["1", input]]), onstatechange: null };
  let state = "prompt";
  Object.defineProperty(navigator, "requestMIDIAccess", { value: async () => { state = "granted"; return access; } });
  navigator.permissions.query = async () => ({ state });
  window.piano.plug = (state) => { input.state = state; access.onstatechange(); };
}

const look = () => page.eval(() => {
  const { player, roll } = window.video2notes;
  return { time: player.time, playing: player.playing, waiting: player.waiting, hold: player.holdAt, loop: player.loop,
    rate: player.rate, lit: [...roll.keyColors], shown: roll.shown, says: document.querySelector("#practice-say").textContent };
});
/** What practising puts on the page and has to take away again. */
const extras = () => page.eval(() => {
  const { player, roll, overview, sheet } = window.video2notes;
  return [{ ...player.mine }, roll.layers.length, roll.tools.length, roll.shown, overview.lane, sheet.marks.awaited.size];
});
const says = (pattern) => page.waitFor((p) => new RegExp(p).test(document.querySelector("#practice-say").textContent), { args: [pattern.source] });
const isShown = (selector) => page.eval((s) => Boolean(document.querySelector(s).offsetParent), selector);

/** What is to be played: the times and keys of the first moments of the right hand. */
const moments = async () => page.eval(async (steps) => {
  const { momentsOf } = await import(steps);
  return momentsOf(window.video2notes.state.job.transcription, "R").slice(0, 40).map((m) => ({ t: m.t, bar: m.bar, keys: [...m.keys.keys()] }));
}, await page.module("practice-steps.js"));

/** Play these on the keyboard, each once the song has got there, and those of one bar only after a pause. */
const play = (list, { slowBar = -1, pause = 0 } = {}) => page.eval(async (list, slowBar, pause) => {
  const { player } = window.video2notes, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const { t, bar, keys } of list) {
    while (player.playing && player.time < t - 0.02) await sleep(5);
    if (bar === slowBar) await sleep(pause);
    for (const midi of keys) window.piano.down(midi);
    await sleep(40);
    for (const midi of keys) window.piano.up(midi);
  }
}, list, slowBar, pause);

const space = async () => { await page.eval(() => document.activeElement.blur()); await page.key(" "); };

let bare;
test("somebody who plays and isn't heard is told so, and how to go on", async () => {
  bare = await extras();
  await page.click("#hand-L");                          // muted, which nothing would show while practising
  await page.click("#practice-open");
  await says(/^Click the marked keys to begin\.$/);
  assert.deepEqual([await isShown("#hand-L"), await isShown("#practice-lead"), await page.eval(() => window.video2notes.player.hands)],
    [false, true, { L: true, R: true }], "one choice of hands");
  // Nine seconds later, without waiting for them.
  await page.eval(() => {
    const { now } = performance;
    performance.now = () => now.call(performance) + 9000;
    window.video2notes.state.dirty = true;
  });
  await says(/^This page can't hear your piano\. Click .* or switch off Wait for me/);
  await page.click("#practice-wait");
  await says(/^Press play and play along/);
  await page.click("#practice-wait");
  await page.click("#practice-midi");
  await says(/^Listening to Test Piano\. Play the marked keys/);
  assert.equal(await isShown("#practice-midi"), false);
});

test("the first notes start the song, and it waits for the next ones", async () => {
  const [first, second, third] = await moments();
  assert.deepEqual([(await look()).playing, (await look()).hold], [false, first.t]);
  await play([first]);
  await page.waitFor(() => window.video2notes.player.waiting);
  await page.sleep(300);
  const { time, playing } = await look();
  assert.deepEqual([time, playing], [second.t, true], "it stands still, however long it takes");
  await play([second]);
  await page.waitFor((t) => window.video2notes.player.time === t, { args: [third.t] });
});

test("a key lights up in the colour of the hand, any other one in none", async () => {
  await page.waitFor(() => window.video2notes.player.waiting);
  const { hold } = await look(), [key] = (await moments()).find((m) => m.t === hold).keys;
  await page.eval(() => window.piano.down(108));
  const wrong = await look();
  assert.deepEqual([wrong.lit.length, wrong.lit[0][0], wrong.time], [1, 108, hold]);
  await page.eval((midi) => { window.piano.up(108); window.piano.down(midi); }, key);
  const right = await look();
  assert.equal(right.lit[0][0], key);
  assert.ok(["#ff8a3d", "#c9682a"].includes(right.lit[0][1]) && right.lit[0][1] !== wrong.lit[0][1]);
  await page.eval((midi) => window.piano.up(midi), key);
  assert.equal((await look()).lit.length, 0);
});

/** Where notes are drawn above the keys: those to be played now, and one that comes later (null when there is none). */
const falling = async () => page.eval(async (steps) => {
  const { momentsOf } = await import(steps);
  const { player, roll, state } = window.video2notes, g = roll.geometry(), box = roll.canvas.getBoundingClientRect();
  const middle = (n) => { const [left, width] = g.blockX(n.midi); return { x: box.x + left + width / 2, y: box.y + (Math.min(g.yOf(n.start), g.laneH) + Math.max(g.yOf(n.end), 0)) / 2 }; };
  const inSight = state.job.transcription.notes.filter((n) => n.midi >= roll.low && n.midi <= roll.high);
  const awaited = momentsOf(state.job.transcription, "R").find((m) => m.t === player.holdAt)?.notes || [];
  const now = inSight.filter((n) => awaited.some((m) => m.id === n.id));
  const later = inSight.find((n) => g.yOf(n.start) < g.laneH - 50 && g.yOf(n.start) > 20 && now.every((m) => Math.abs(m.midi - n.midi) > 2));
  return { now: now.map(middle), later: later ? middle(later) : null, line: box.y + g.laneH };
}, await page.module("practice-steps.js"));
const waits = () => page.waitFor(() => window.video2notes.player.waiting && !window.video2notes.roll.keyColors.size);
const goesOnFrom = (hold) => page.waitFor((hold) => window.video2notes.player.waiting && window.video2notes.player.holdAt > hold, { args: [hold] });
/** Go on through the song to where a later note is in sight as well. */
async function toLater() {
  for (const { t } of await moments()) {
    await page.eval((t) => window.video2notes.player.seek(t), t);
    await page.sleep(60);
    const spots = await falling();
    if (spots.later) return spots;
  }
  return assert.fail("no such place");
}
const menuOpen = () => isShown("#note-menu");

test("a click on a note at the keys plays it, once more too, and one that is still to come can be corrected", async () => {
  await waits();
  const { hold } = await look();
  for (const spot of (await falling()).now) await page.click(spot);
  await goesOnFrom(hold);
  assert.equal(await menuOpen(), false);
  await page.click((await toLater()).later);
  await page.waitFor(() => !document.querySelector("#note-menu").hidden);
  await page.key("Escape");
  await space();
});

test("a piano that goes away is missed, and heard again when it is back", async () => {
  await page.click('#view-switch [data-view="sheet"]');
  await says(/^Waiting for/);                           // whoever has a piano doesn't need the drawn keys
  await page.eval(() => window.piano.plug("disconnected"));
  await says(/^The keys are out of sight\. Choose Both/);
  await page.click('#view-switch [data-view="both"]');
  await says(/^Test Piano isn't connected any more\. .* click the marked keys\.$/);
  await page.eval(() => window.piano.plug("connected"));
  await says(/^Waiting for/);
});

test("in the end it says what was hard, the next time too, and repeats that more slowly", async () => {
  await space();
  await page.key("Home");
  const list = await moments(), slowBar = list[4].bar;
  await play(list.filter((m) => m.bar <= slowBar + 1), { slowBar, pause: 700 });
  await space();
  await says(new RegExp(`^Bar ${slowBar + 1} held you up`));
  assert.equal(await page.eval(() => document.querySelector("#practice-act").textContent), "Repeat it at ¾ speed");
  await page.click("#practice-done");
  await page.key("p");
  await says(new RegExp(`^Last time bar ${slowBar + 1} held you up`));

  await page.click("#practice-act");
  const { loop, rate, time, playing } = await look();
  const inside = list.filter((m) => m.t >= loop[0] - 0.05 && m.t < loop[1] - 0.07);
  assert.deepEqual([rate, time, playing], [0.75, loop[0], false]);
  assert.ok(inside.length && inside.every((m) => m.bar === slowBar));
  await play(inside);
  await page.waitFor((t) => window.video2notes.player.waiting && window.video2notes.player.time === t, { args: [inside[0].t] });
  await space();
  await says(/better than last time/);
  // After a change of the tempo a bar line may lie elsewhere: that is no reason to forget the way back.
  await page.eval(() => { const { player } = window.video2notes, [from, to] = player.loop; player.setLoop([from, to + 0.1]); });
  await page.click("#practice-whole");
  assert.deepEqual([(await look()).loop, (await look()).rate], [null, 1]);
});

test("without waiting, the song runs on and what was hit is counted", async () => {
  await page.click("#practice-wait");
  await page.key("Home");
  const list = (await moments()).slice(0, 6), missed = list.splice(3, 1)[0];
  assert.equal((await look()).hold, null);
  await play(list);
  await page.waitFor((t) => window.video2notes.player.time > t, { args: [list[4].t + 0.4] });
  await space();
  const all = [...list, missed].reduce((sum, m) => sum + m.keys.length, 0);
  await says(new RegExp(`You hit \\d+ of \\d+ notes`));
  const [, hit, of] = (await look()).says.match(/(\d+) of (\d+)/).map(Number);
  assert.deepEqual([of - hit >= missed.keys.length, of >= all], [true, true]);
  await page.click("#practice-wait");
});

test("switched off, nothing of it stays", async () => {
  await page.click("#practice-done");
  assert.deepEqual([(await look()).hold, await isShown("#practice-bar")], [null, false]);
  assert.deepEqual(await extras(), bare);
  assert.deepEqual(await page.eval(() => window.video2notes.player.hands), { L: false, R: true }, "and the left hand is muted again");
});

test("a song for one hand doesn't change which one is practised in the others", async () => {
  const parts = await page.eval(() => {
    const { notes } = window.video2notes.state.job.transcription, hands = notes.map((n) => n.hand), opener = document.querySelector("#practice-open");
    const chosen = () => { opener.click(); const { part } = document.querySelector("#practice-bar [data-part][aria-pressed=true]").dataset; opener.click(); return part; };
    for (const n of notes) n.hand = "L";
    const here = chosen();
    notes.forEach((n, i) => { n.hand = hands[i]; });
    return [here, chosen()];
  });
  assert.deepEqual(parts, ["L", "R"]);
});

test("nothing went wrong on the way", () => assert.deepEqual(page.problems, []));

test("on a phone the keys on the screen are played", async () => {
  await page.close();
  page = await browser.page({ width: 375, height: 812, mobile: true });
  await openSong(page, BASE_URL, SONG_ID);
  await page.tap("#song-more");
  await page.tap("#practice-open");
  await page.waitFor(() => window.video2notes.roll.shown);
  assert.deepEqual([await isShown("#osmd"), await isShown("#roll")], [true, true], "the score stays in view");

  for (const { t, keys } of (await moments()).slice(0, 4)) {
    await page.waitFor((t) => window.video2notes.player.holdAt === t, { args: [t] });
    await page.waitFor(() => !window.video2notes.player.playing || window.video2notes.player.waiting);
    for (const midi of keys) {
      const spot = await page.waitFor((midi) => {
        const { roll } = window.video2notes, g = roll.geometry(), [x, width] = g.keyX(midi), box = roll.canvas.getBoundingClientRect();
        const still = window.lastX === x;                 // they may still be moving there
        window.lastX = x;
        const y = g.laneH + g.keysH * ([1, 3, 6, 8, 10].includes(midi % 12) ? 0.4 : 0.8);
        return still && midi >= roll.low && midi <= roll.high && { x: box.x + x + width / 2, y: box.y + y, width: g.w / roll.whites };
      }, { args: [midi] });
      assert.ok(spot.width >= 36, "wide enough for a finger");
      await page.tap(spot);
    }
  }
  assert.ok((await look()).playing);

  // A finger lands a little too high, or on a note that is still to come: no menu may cover the keys.
  await waits();
  const { hold } = await look(), { now, line } = await falling();
  for (const { x } of now) await page.tap({ x, y: line - 10 });
  await goesOnFrom(hold);
  const { later } = await toLater(), { time } = await look();
  await page.tap(later);
  await page.sleep(200);
  assert.deepEqual([await menuOpen(), await page.eval(() => window.video2notes.roll.selected), (await look()).time, (await look()).playing],
    [false, null, time, true]);
  await page.swipe(later, { x: later.x, y: later.y - 40 });
  assert.ok((await look()).time < time, "but the lanes can be dragged as ever");
  assert.deepEqual(page.problems, []);
});
