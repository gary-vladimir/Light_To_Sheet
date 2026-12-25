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

/** Runs in the page before anything else: a browser with a keyboard, which window.piano plays. */
function plugIn() {
  const input = { id: "1", name: "Test Piano", state: "connected", onmidimessage: null };
  const send = (...data) => input.onmidimessage?.({ data: new Uint8Array(data) });
  window.piano = { down: (midi) => send(0x90, midi, 80), up: (midi) => send(0x80, midi, 0) };
  const access = { inputs: new Map([["1", input]]), onstatechange: null };
  Object.defineProperty(navigator, "requestMIDIAccess", { value: async () => access });
}

const look = () => page.eval(() => {
  const { player, roll } = window.video2notes;
  return { time: player.time, playing: player.playing, waiting: player.waiting, hold: player.holdAt, loop: player.loop,
    rate: player.rate, lit: [...roll.keyColors], shown: roll.shown, says: document.querySelector("#practice-say").textContent };
});
/** What practising puts on the page and has to take away again. */
const extras = () => page.eval(() => {
  const { player, roll, overview, sheet } = window.video2notes;
  return [{ ...player.mine }, roll.layers.length, roll.tools.length, roll.shown, overview.lane, sheet.marks.size];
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
test("the first notes start the song, and it waits for the next ones", async () => {
  bare = await extras();
  await page.click("#practice-open");
  await says(/Listening to Test Piano/);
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
  assert.deepEqual(page.problems, []);
});
