// The computed piano strings: tuning, colour, how they fade, and what the browser gets to play.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HIGHEST, LAST_DAMPER, LOWEST, SAMPLES, damper, decay, level, partial, pitch, place, room, sampleFor, speed, stiffness, strike,
  touch } from "../../static/js/strings.js";

const KEYS = Array.from({ length: HIGHEST - LOWEST + 1 }, (_, i) => LOWEST + i);
const cents = (a, b) => 1200 * Math.log2(a / b);
const near = (value, wanted, slack, what) => assert.ok(Math.abs(value - wanted) <= slack, `${what}: ${value} is not ${wanted} ± ${slack}`);

/** One key worked out to the end. */
function struck(sample) {
  const work = strike(sample);
  let step;
  do step = work.next(); while (!step.done);
  return step.value;
}

/** How strong a frequency is in a stretch of samples (seconds), as an amplitude. */
function strength(samples, rate, hz, from, to) {
  const a = Math.round(from * rate), n = Math.round((to - from) * rate);
  let re = 0, im = 0;
  for (let i = 0; i < n; i++) {
    const x = samples[a + i] * (1 - Math.cos(2 * Math.PI * i / n)), w = 2 * Math.PI * hz * i / rate;
    re += x * Math.cos(w);
    im += x * Math.sin(w);
  }
  return 2 * Math.hypot(re, im) / n;
}

const db = (ratio) => 20 * Math.log10(ratio);
const loudness = (samples, rate, from, to) => {
  const part = samples.subarray(Math.round(from * rate), Math.round(to * rate));
  return Math.sqrt(part.reduce((sum, x) => sum + x * x, 0) / part.length);
};

test("the keys are tuned like a grand piano: A4 is 440 Hz, octaves are a trifle wide", () => {
  near(pitch(69), 440, 1e-9, "A4");
  for (const midi of KEYS) {
    const wide = cents(pitch(midi), 440 * 2 ** ((midi - 69) / 12));      // against equal temperament
    assert.ok(wide > -6 && wide < 34, `${midi} is ${wide} cents off`);
    if (midi >= 40 && midi <= 76) near(wide, 0, 3, `key ${midi}, in cents`);
    if (midi > LOWEST) assert.ok(pitch(midi) > pitch(midi - 1));
  }
  // Octaves are tuned until they stop beating: the second partial of the lower key against the first of the upper one.
  for (let midi = 45; midi <= 84; midi++) near(cents(partial(midi, 2), pitch(midi + 12)), 0, 3, `octave from ${midi}`);
});

test("stiffness pulls high partials sharp, most of all in short strings", () => {
  for (const midi of KEYS) {
    near(partial(midi, 1), pitch(midi), 1e-9, `first partial of ${midi}`);
    for (let n = 2; n < 20; n++) assert.ok(partial(midi, n) / n > partial(midi, n - 1) / (n - 1));
  }
  near(cents(partial(69, 10), 4400), 57, 12, "tenth partial of A4, in cents");
  assert.ok(stiffness(96) > 8 * stiffness(69) && stiffness(21) > stiffness(33));
});

test("the colour goes from many partials in the bass to little but the fundamental up high", () => {
  const strongest = (midi) => Math.max(...[1, 2, 3, 4, 5, 6].map((n) => level(midi, n)));
  assert.ok(level(21, 1) < strongest(21) - 15, "the lowest string hardly sounds at its own pitch");
  for (const midi of KEYS.filter((k) => k >= 45)) assert.ok(level(midi, 1) > strongest(midi) - 6, `fundamental of ${midi}`);
  const high = (midi) => [4, 5, 6, 7, 8, 9].reduce((sum, n) => sum + level(midi, n) / 6, 0);
  for (const midi of [33, 45, 57, 69]) assert.ok(high(midi + 24) < high(midi) - 8, `high partials two octaves above ${midi} are weaker`);
  for (const midi of [21, 45, 60]) assert.ok(level(midi, 250) < level(midi, 64) - 10, "and it goes on falling beyond the table");
});

test("high notes and high partials fade first, and all of them in two stages", () => {
  for (const midi of KEYS) {
    const { fast, slow, share } = decay(midi, 1);
    assert.ok(slow < fast / 3 && share > 0 && share < 0.5);
    assert.ok(decay(midi, 8).fast > fast);
    if (midi > 39) assert.ok(fast > decay(midi - 1, 1).fast);
  }
  near(decay(60, 1).fast, 17, 5, "middle C, dB per second");
});

test("a harder touch is louder and brighter, and a normal one leaves the sound as it is", () => {
  const normal = touch(60, 1);
  near(normal.gain, 1, 1e-9, "gain");
  near(normal.edge, 0, 1e-9, "edge");
  for (const s of [0.1, 0.4, 0.8, 1.2]) {
    assert.ok(touch(60, s + 0.2).gain > touch(60, s).gain);
    assert.ok(touch(60, s + 0.2).edge > touch(60, s).edge);
  }
  assert.ok(touch(60, 0).gain > 0 && touch(60, 0).gain < 0.01, "even no touch at all is a number");
});

test("low strings are to the left and take longer to stop; the shortest have no damper", () => {
  for (const midi of KEYS.slice(1)) assert.ok(place(midi) >= place(midi - 1) && damper(midi) <= damper(midi - 1));
  assert.ok(place(LOWEST) < -0.2 && place(HIGHEST) > 0.2 && Math.abs(place(62)) < 0.05);
  for (const midi of KEYS) near(damper(midi) * Math.log(10), 0.1, 0.045, `seconds until ${midi} is 20 dB down`);
  assert.equal(HIGHEST - LAST_DAMPER, 19);
});

test("every key has a computed one next to it, played a semitone faster or slower at most", () => {
  for (const midi of KEYS) {
    const index = sampleFor(midi);
    assert.ok(Math.abs(SAMPLES[index].midi - midi) <= 1);
    near(cents(speed(index, midi) * partial(SAMPLES[index].midi, 1), pitch(midi)), 0, 1e-6, `pitch of ${midi}`);
  }
  for (const [index, { midi, rate }] of SAMPLES.entries()) {
    // Between two samples browsers draw a straight line; the false tone that adds has to stay below hearing.
    assert.ok(db((pitch(midi) / (rate - pitch(midi))) ** 2) < -59, `mirror of ${midi}`);
    assert.equal(sampleFor(midi), Math.min(index, sampleFor(HIGHEST)));
  }
  const bytes = SAMPLES.reduce((sum, { rate, seconds }) => sum + 4 * rate * seconds, 0);
  assert.ok(bytes < 30e6, `${(bytes / 1e6).toFixed(1)} MB for all of them`);
});

test("a computed string starts from silence, is in tune, fades in two stages and ends in silence", () => {
  for (const sample of [SAMPLES[sampleFor(40)], SAMPLES[sampleFor(61)], SAMPLES[sampleFor(85)]]) {
    const { midi, rate, seconds } = sample, out = struck(sample), hz = pitch(midi);
    assert.equal(out.length, Math.round(rate * seconds));
    assert.ok(out.every(Number.isFinite));
    assert.ok(Math.abs(out[0]) < 1e-9);
    const peak = out.reduce((most, x) => Math.max(most, Math.abs(x)), 0);
    assert.ok(peak > 0.03 && peak < 0.6, `peak ${peak}`);
    assert.ok(Math.abs(out.at(-1)) < 1e-4 * peak && loudness(out, rate, seconds - 0.05, seconds) < 1e-3 * peak, "no step at the end");

    // The strongest spot around the pitch is the pitch.
    const at = [-6, -4, -2, 0, 2, 4, 6].map((c) => [strength(out, rate, hz * 2 ** (c / 1200), 0.05, 1.2), c]);
    assert.ok(Math.abs(at.sort((a, b) => b[0] - a[0])[0][1]) <= 2, `pitch of ${midi}`);

    // Dropping quickly at first and slowly later on.
    const window = 0.15, now = (t) => db(strength(out, rate, hz, t, t + window)), { fast } = decay(midi, 1);
    const early = (now(0.05) - now(0.45)) / 0.4, late = (now(seconds * 0.45) - now(seconds * 0.6)) / (seconds * 0.15);
    near(early, fast, fast * 0.35, `first drop of ${midi}, dB per second`);
    assert.ok(late < fast * 0.6, `${midi} later on: ${late} dB per second`);
  }
});

test("a string can be worked out in small portions", () => {
  const work = strike(SAMPLES[sampleFor(60)]);
  let portions = 0;
  while (!work.next().done) portions++;
  assert.ok(portions > 20);
});

test("the room keeps the level and stays in the background, at any rate", () => {
  for (const rate of [44100, 48000]) {
    const ears = room(rate), early = Math.round(rate * 0.004);
    const energy = (ear, from, to = ear.length) => ear.subarray(from, to).reduce((sum, x) => sum + x * x, 0);
    for (const ear of ears) {
      near(energy(ear, 0, early), 1, 0.03, "what comes straight from the board");
      near(10 * Math.log10(energy(ear, early)), -20, 2, "the room, in dB");
      assert.ok(energy(ear, Math.round(rate * 0.5)) < 1e-4);
    }
    assert.notDeepEqual(ears[0], ears[1]);
  }
});
