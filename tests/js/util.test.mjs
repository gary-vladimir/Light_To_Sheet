// The small shared helpers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { duration, inForce, recall, remember } from "../../static/js/util.js";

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
