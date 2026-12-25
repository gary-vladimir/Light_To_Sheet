// How large the score is written.
import assert from "node:assert/strict";
import { test } from "node:test";
import { STEPS, onsetsPerBar, zoomFor } from "../../static/js/notesize.js";

test("a phone gets notes one can read, smaller ones only for dense music", () => {
  const sparse = zoomFor(371, { onsets: 4 }), dense = zoomFor(371, { onsets: 8.2 });
  assert.ok(sparse > 0.8 && sparse <= 0.84, `${sparse}`);
  assert.ok(dense >= 0.66 && dense < 0.7, `${dense}`);
});

test("more width means larger notes and more bars on a line", () => {
  const widths = [320, 371, 560, 718, 1010, 1385, 1900], sizes = widths.map((w) => zoomFor(w));
  for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i] >= sizes[i - 1]);
  const units = widths.map((w, i) => w / sizes[i]);
  for (let i = 1; i < units.length; i++) assert.ok(units[i] >= units[i - 1] - 1e-9);
});

test("a phone on its side fits two lines", () => assert.equal(zoomFor(760, { lying: true }), 0.7));

test("every step makes a difference, within reason", () => {
  let before = 0;
  for (let step = STEPS.least; step <= STEPS.most; step++) {
    const zoom = zoomFor(371, { step });
    assert.ok(zoom > before && zoom >= 0.4 && zoom <= 2);
    before = zoom;
  }
});

test("onsets are counted once, however many notes they have", () => {
  assert.equal(onsetsPerBar([[0, 0, 1, 0, 60], [1, 0, 1, 0, 64], [2, 0, 2, 0, 48], [3, 0, 1, 24, 62], [4, 1, 1, 0, 60]]), 1.5);
  assert.equal(onsetsPerBar(), 0);
});
