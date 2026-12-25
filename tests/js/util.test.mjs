// The small shared helpers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inForce, recall, remember } from "../../static/js/util.js";

test("what the score is written in, in a few words", () => {
  const music = { time_signature_name: "3/4", bpm: 99.8, key: { name: "A major" } };
  assert.equal(inForce(music), "3/4, 100 BPM, A major");
  assert.equal(inForce({ ...music, key: null }), "3/4, 100 BPM");
});

test("choices are remembered, even where nothing can be stored", () => {
  assert.equal(recall("nothing yet", 7), 7);
  remember("a choice", ["x", 2]);
  assert.deepEqual(recall("a choice", null), ["x", 2]);
});
