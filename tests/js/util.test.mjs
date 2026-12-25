// The small shared helpers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { clock, duration, factsOf, inForce, recall, remember } from "../../static/js/util.js";

test("what the score is written in, in a few words", () => {
  const music = { time_signature_name: "3/4", bpm: 99.8, key: { name: "A major" } };
  assert.equal(inForce(music), "3/4, 100 BPM, A major");
  assert.equal(inForce({ ...music, key: null }), "3/4, 100 BPM");
});

test("a length is worded as the player's clock counts it", () => {
  assert.deepEqual([36.02, 119.7, 141, 180.4].map((s) => duration(s)), ["36 s", "1 min 59 s", "2 min 21 s", "3 min"]);
  assert.equal(duration(undefined), "");
});

test("choices are remembered, even where nothing can be stored", () => {
  assert.equal(recall("nothing yet", 7), 7);
  remember("a choice", ["x", 2]);
  assert.deepEqual(recall("a choice", null), ["x", 2]);
});

test("a song's facts: its length as the player shows it, and only what is out of the ordinary besides", () => {
  const doc = { summary: { notes: 850 }, music: { keys: [{ name: "E major", bar: 0 }] }, keyboard: { n_keys: 88 } };
  assert.equal(factsOf(doc, 141.9), "2 min 21 s, 850 notes");
  assert.equal(clock(141.9), "2:21");
  assert.equal(factsOf({ ...doc, keyboard: { n_keys: 61 } }, 35), "35 s, 850 notes, read from a keyboard of 61 keys");
  const keys = [{ name: "A major", bar: 0 }, { name: "E major", bar: 29 }];
  assert.equal(factsOf({ ...doc, music: { keys } }, 60), "1 min, 850 notes, A major, then E major from bar 30");
  assert.equal(factsOf({ ...doc, summary: { notes: 1 } }, 4), "4 s, 1 note");
});
