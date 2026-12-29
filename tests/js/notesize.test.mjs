// How large the score is written.
import assert from "node:assert/strict";
import { test } from "node:test";
import { STEPS, countOnsets, largestFor, nextStep, zoomFor } from "../../static/js/notesize.js";

test("a phone gets notes one can read, smaller ones only for dense music", () => {
  const sparse = zoomFor(371, { onsets: { mean: 4, most: 8 } }), dense = zoomFor(371, { onsets: { mean: 8.2, most: 16 } });
  assert.ok(sparse > 0.8 && sparse <= 0.84, `${sparse}`);
  assert.ok(dense >= 0.66 && dense < 0.7, `${dense}`);
});

test("more width means larger notes and more bars on a line", () => {
  const widths = [320, 371, 560, 718, 1010, 1385, 1900], sizes = widths.map((w) => zoomFor(w));
  for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i] >= sizes[i - 1]);
  const units = widths.map((w, i) => w / sizes[i]);
  for (let i = 1; i < units.length; i++) assert.ok(units[i] >= units[i - 1] - 1e-9);
});

test("three lines fit on a screen, two on a phone on its side", () => {
  const line = 245;                                                  // pixels at size 1, chord names included
  assert.ok(zoomFor(1385, { height: 900 }) * line * 3 < 900 - 160);
  assert.ok(zoomFor(1900, { height: 1080 }) * line * 3 < 1080 - 160);
  assert.ok(zoomFor(1900, { height: 1080 }) > zoomFor(1385, { height: 900 }));
  assert.ok(zoomFor(760, { height: 375, lying: true }) * line * 2 < 375);
});

test("on a wide screen every step makes a difference", () => {
  let before = 0;
  for (let step = STEPS.least; step <= STEPS.most; step++) {
    const zoom = zoomFor(1385, { step });
    assert.ok(zoom > before && zoom >= 0.4 && zoom <= 2);
    before = zoom;
  }
});

test("the notes grow until the busiest bar fills a line", () => {
  const busy = { mean: 8.2, most: 16 }, sizeOf = (step) => zoomFor(371, { onsets: busy, step });
  assert.ok(sizeOf(STEPS.most) > 0.8 && sizeOf(STEPS.most) < sizeOf(0) * 1.13 ** STEPS.most);
  // Measured on real songs: with 14 or 16 onsets in a bar the notes keep clear of each other on 390 pixels and more.
  for (const most of [14, 16]) assert.ok(371 / largestFor(371, { most }) >= 390);
  // … but one bar beyond all measure doesn't make everything small.
  assert.ok(zoomFor(371, { onsets: { mean: 5, most: 60 } }) > 0.8);
});

test("a step that changes nothing is skipped", () => {
  const sizeOf = (step) => Math.min(1.2, 1 + step * 0.1);              // as large as it gets from step 2 on
  assert.equal(nextStep(1, 1, sizeOf), 2);
  assert.equal(nextStep(2, 1, sizeOf), null);
  assert.equal(nextStep(5, -1, sizeOf), 1);                          // chosen on a larger screen
  assert.equal(nextStep(STEPS.least, -1, sizeOf), null);
  assert.equal(nextStep(0, -1, sizeOf, { least: 0, most: 8 }), null, "where others count the steps differently");
});

test("onsets are counted once, however many notes they have", () => {
  assert.deepEqual(countOnsets([[0, 0, 1, 0, 60], [1, 0, 1, 0, 64], [2, 0, 2, 0, 48], [3, 0, 1, 24, 62], [4, 1, 1, 0, 60]]), { mean: 1.5, most: 2 });
  assert.equal(countOnsets(), undefined);
});
