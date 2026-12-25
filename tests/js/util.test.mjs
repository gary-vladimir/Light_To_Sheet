// The small shared helpers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inForce, recall, remember } from "../../static/js/util.js";

const music = (more = {}) => ({ time_signature_name: "3/4", bpm: 99.8, key: { name: "A major" }, alternatives: [], ...more });

test("what the score is written in, in a few words", () => {
  assert.equal(inForce(music()), "3/4, 100 BPM, A major");
  assert.equal(inForce(music({ key: null })), "3/4, 100 BPM");
});

test("a close call gets a question mark, until the person has decided", () => {
  const time = music({ alternatives: [{ time_signature: "4/4", bpm: 100 }] });
  const tempo = music({ alternatives: [{ time_signature: "3/4", bpm: 50 }] });
  assert.equal(inForce(time), "3/4?, 100 BPM, A major");
  assert.equal(inForce(tempo), "3/4, 100 BPM?, A major");
  assert.equal(inForce(time, { time_signature: "3/4" }), "3/4, 100 BPM, A major");
});

test("choices are remembered, even where nothing can be stored", () => {
  assert.equal(recall("nothing yet", 7), 7);
  remember("a choice", ["x", 2]);
  assert.deepEqual(recall("a choice", null), ["x", 2]);
});
