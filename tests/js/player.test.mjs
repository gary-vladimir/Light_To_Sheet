// The player's clock: holding, leaping and repeating, with a piano that only takes notes of what it is asked to play.
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { Player } from "../../static/js/player.js";

let player, ctx, struck, ticks, running;
const near = (a, b, by = 0.02) => assert.ok(Math.abs(a - b) <= by, `${a} is not about ${b}`);

beforeEach(() => {
  mock.timers.enable({ apis: ["setInterval"] });
  struck = [];
  ticks = [];
  running = 0;
  ctx = { currentTime: 100, state: "running", resume: async () => { ctx.state = "running"; } };
  player = new Player();
  player._audio = function () {
    this._ctx = ctx;
    this._piano = {
      voices: [],
      play(midi, when, length, strength) {
        const voice = { midi, when, length, strength, stopped: false, stop() { this.stopped = true; } };
        struck.push(voice);
        this.voices.push(voice);
        return voice;
      },
    };
    this._audio = () => ctx;
    return ctx;
  };
  player._tick = (when, accent) => ticks.push([when, accent]);
  // A note every half second, the hands in turn; a beat every half second as well.
  const notes = Array.from({ length: 16 }, (_, i) => ({ midi: 60 + i, start: 1 + i / 2, end: 1.4 + i / 2, hand: i % 2 ? "L" : "R" }));
  player.load(notes, 0.5, 10);
  player.setBeats(Array.from({ length: 20 }, (_, i) => i / 2), 4);
});
afterEach(() => {
  player.pause();
  mock.timers.reset();
});

/** Time goes by, on the clock of the sound and on that of the page. */
function run(seconds) {
  for (let i = 0; i < Math.round(seconds * 100); i++) {
    ctx.currentTime += 0.01;
    if (++running % 3 === 0) mock.timers.tick(30);
  }
}
const heard = () => struck.filter((voice) => !(voice.stopped && voice.when > ctx.currentTime)).map((voice) => voice.midi);

test("it stands still at a hold and goes on from there", async () => {
  player.setHold(2);
  await player.play();
  run(1);
  near(player.time, 1.44);
  assert.equal(player.waiting, false);
  run(3);
  assert.equal(player.time, 2);
  assert.ok(player.playing && player.waiting);
  near(player.waited, 2.44);
  assert.deepEqual(heard(), [60, 61], "what begins at the hold waits as well");
  player.setHold(null);
  assert.equal(heard().at(-1), 62, "and comes in at once when it goes on");
  run(1);
  near(player.time, 3);
  assert.equal(player.waited, 0);
});

test("leaping ahead leaves out what lies between, and lets ring what sounds", async () => {
  await player.play();
  run(0.7);                                        // 1.14: the first note sounds, the second isn't due
  player.leap(2);
  near(player.time, 2);
  run(0.1);
  assert.deepEqual(heard(), [60, 62]);
  assert.equal(struck[0].stopped, false);
});

test("the hand somebody plays is left to them", async () => {
  player.mine = { L: false, R: true };
  await player.play();
  run(2);
  assert.deepEqual(heard(), [61, 63]);
});

test("a jump past a hold drops it, a jump back keeps it", async () => {
  player.setHold(3);
  player.seek(1);
  assert.equal(player.holdAt, 3);
  player.seek(4);
  assert.equal(player.holdAt, null);
});

test("the metronome is silent while the song waits", async () => {
  player.setMetronome(true);
  player.setHold(2);
  await player.play();
  run(5);
  assert.equal(ticks.length, 3, "at half a second, one, and one and a half");
  player.setHold(null);
  assert.equal(ticks.length, 4);
  near(ticks[3][0], ctx.currentTime);
});

test("whoever listens can tell the loop coming round from a jump", async () => {
  const seeks = [];
  player.addEventListener("seek", (e) => {
    seeks.push(e.round);
    if (e.round) player.setHold(1.5);              // what practising does: the next round waits again
  });
  player.setLoop([1, 2]);
  await player.play();
  run(3);
  assert.deepEqual(seeks, [true]);
  assert.equal(player.time, 1.5);
  player.seek(1.2);
  assert.deepEqual(seeks, [true, false]);
});

test("playing from the end, or from past the loop, is a jump to the start", async () => {
  const seeks = [];
  player.addEventListener("seek", () => seeks.push(player.time));
  player.seek(10);
  await player.play();
  assert.deepEqual(seeks, [10, 0.5]);
  player.pause();
  player.seek(5);
  player.setLoop([2, 4]);
  await player.play();
  assert.deepEqual(seeks.slice(2), [5, 2]);
});

test("asked to play twice while the sound wakes up, it starts once", async () => {
  ctx.state = "suspended";
  let states = 0;
  player.addEventListener("state", () => states++);
  await Promise.all([player.play(), player.play()]);
  assert.equal(states, 1);
  player.pause();
  const before = struck.length;
  run(1);
  assert.equal(struck.length, before);
});

test("a sound that was taken away is woken up as well", async () => {
  ctx.state = "interrupted";                       // what Safari says after a call or another app
  await player.play();
  assert.equal(ctx.state, "running");
  run(1);
  near(player.time, 1.44);
});

test("the song sounds on while the page stands still", async () => {
  await player.play();
  run(0.3);
  player.bridge(2);
  ctx.currentTime += 1.9;                            // nothing on the page gets a turn meanwhile
  run(0.2);
  assert.equal(struck.length, 5);
  struck.forEach((voice, i) => near(voice.when, 100.56 + i / 2, 0.001));
  player.pause();
  assert.equal(heard().length, 4, "what was to come after that doesn't");
});
