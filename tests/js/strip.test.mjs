// Reading a block out of the strip of the video (static/js/strip.js).
import assert from "node:assert/strict";
import { test } from "node:test";
import { blockAround, handOfColour } from "../../static/js/strip.js";

const DARK = [8, 9, 12], BLUE = [30, 150, 230];
const mix = (a, b, f) => a.map((v, i) => v + (b[i] - v) * f);
/** Four columns of a lane, 200 rows long. paint(row, column) says how much of the block's colour is there. */
const lane = (paint, ground = DARK, colour = BLUE) =>
  [0, 1, 2, 3].map((column) => Array.from({ length: 200 }, (_, row) => mix(ground, colour, paint(row, column))));
const between = (from, to) => (row) => (row >= from && row < to ? 1 : 0);
const near = (a, b) => assert.ok(Math.abs(a - b) < 0.6, `${a} should be about ${b}`);

test("a block is found from anywhere in it", () => {
  const columns = lane(between(60, 95));
  for (const at of [62, 77, 92]) {
    const block = blockAround(columns, at);
    near(block.first, 60);
    near(block.end, 95);
  }
  assert.equal(blockAround(columns, 40), null, "beside it there is nothing");
  assert.equal(blockAround(columns, 0), null, "nor at the very edge of the video");
});

test("an end that falls between two rows is met more exactly than by a row", () => {
  const block = blockAround(lane((row) => (row === 95 ? 0.4 : between(60, 95)(row))), 80);
  assert.ok(block.end > 95.1 && block.end < 95.9, String(block.end));
});

test("a light background is as good as a dark one", () => {
  assert.ok(blockAround(lane(between(60, 95), [240, 240, 235]), 80));
});

test("smoke is not a block: it comes and goes slowly", () => {
  assert.equal(blockAround(lane((row) => Math.exp(-(((row - 80) / 25) ** 2)))  , 80), null);
  // On top of a block it doesn't matter.
  const block = blockAround(lane((row) => Math.max(between(60, 95)(row), 0.35 * Math.exp(-(((row - 80) / 25) ** 2)))), 80);
  near(block.first, 60);
  near(block.end, 95);
});

test("a block next door that reaches in from one side is not this key's", () => {
  assert.equal(blockAround(lane((row, column) => (column > 1 ? between(60, 95)(row) : 0)), 80), null);
});

test("in a busy lane, what the lane looks like in the rest of the song tells", () => {
  const known = (row) => row < 57 || row >= 98, usual = () => DARK;
  const columns = lane((row) => (known(row) ? 1 : between(60, 95)(row)));
  assert.equal(blockAround(columns, 80, known), null, "nothing to go by");
  const block = blockAround(columns, 80, known, usual);
  near(block.first, 60);
  near(block.end, 95);
  // A gap between two notes is not a block, however even it is.
  assert.equal(blockAround(lane((row) => (known(row) ? 1 : 0)), 80, known, usual), null);
});

test("how evenly a block fills the lane is told", () => {
  assert.ok(blockAround(lane(between(60, 95)), 80).uneven < 0.01);
  assert.ok(blockAround(lane((row, column) => between(60, 95)(row) * (column ? 1 : 0.8)), 80).uneven > 0.1);
});

test("the colour says which hand, unless both look alike", () => {
  const samples = { L: [BLUE, mix(BLUE, DARK, 0.1)], R: [[240, 140, 60]] };
  assert.equal(handOfColour([40, 140, 220], samples), "L");
  assert.equal(handOfColour([230, 150, 70], samples), "R");
  assert.equal(handOfColour([135, 145, 145], samples), null);
  assert.equal(handOfColour(BLUE, { L: [BLUE], R: [] }), null);
});
