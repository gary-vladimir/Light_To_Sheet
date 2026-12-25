// Following the playhead through the score.
import assert from "node:assert/strict";
import { test } from "node:test";
import { glide, isNear, lineInView, outOfSight, sameSpot, scrollFor, wentRound } from "../../static/js/follow.js";

// Ten lines of 150 pixels with 10 between them, below a title of 80; 600 pixels can be seen.
const lines = Array.from({ length: 10 }, (_, i) => ({ top: 80 + i * 160, bottom: 230 + i * 160 }));
const view = (top, height = 600) => ({ top, height, end: 1700 - height });

test("nothing moves while the line can be read", () => {
  assert.equal(scrollFor(lines, 0, view(0)), null);
  assert.equal(scrollFor(lines, 2, view(0)), null);
  assert.equal(scrollFor(lines, 4, view(700)), null);
});

test("a jump out of view brings the line to the top", () => {
  assert.equal(scrollFor(lines, 4, view(0)), 80 + 4 * 160 - 12);
  assert.equal(scrollFor(lines, 2, view(900)), 80 + 2 * 160 - 12);
});

test("the first line comes with the title, the last ones at the end of the paper", () => {
  assert.equal(scrollFor(lines, 0, view(500)), 0);
  assert.equal(scrollFor(lines, 9, view(0)), 1100);
  assert.equal(scrollFor(lines, 9, view(1100)), null);
});

test("while it plays the next line is in view, too", () => {
  assert.equal(scrollFor(lines, 1, view(0), true), null);            // lines 2 and 3 can be seen
  assert.equal(scrollFor(lines, 3, view(0), true), 80 + 3 * 160 - 12);
  assert.equal(scrollFor(lines, 9, view(1100), true), null);         // there is no next one
});

test("where two lines don't fit, the current one is at the top and stays there", () => {
  const top = scrollFor(lines, 3, view(0, 250), true);
  assert.equal(top, 80 + 3 * 160 - 12);
  assert.equal(scrollFor(lines, 3, view(top, 250), true), null);
});

test("a line higher than the view doesn't make it tremble", () => {
  const top = scrollFor(lines, 5, view(0, 100), true);
  assert.equal(scrollFor(lines, 5, view(top, 100), true), null);
});

test("near places are glided to, far ones are there at once", () => {
  assert.ok(isNear(700, view(0)));
  assert.ok(!isNear(1100, view(0)));
});

test("a glide sets off gently and arrives, also at a target that moves", () => {
  let place = { at: 0, speed: 0 }, target = 300, frames = 0;
  const path = [0];
  while (place.at !== target && frames++ < 200) {
    place = glide(place, target, 16);
    path.push(place.at);
    if (frames === 5) target = 500;
  }
  assert.equal(place.at, 500);
  assert.ok(frames < 50, `took ${frames} frames`);
  assert.ok(path[1] - path[0] < path[3] - path[2], "faster on the way than at the start");
  assert.ok(path.every((at, i) => !i || at >= path[i - 1]), "never back and forth");
});

test("the way back is offered on the right side", () => {
  assert.equal(outOfSight(lines[0], view(700)), "above");
  assert.equal(outOfSight(lines[8], view(0)), "below");
  assert.equal(outOfSight(lines[1], view(0)), "");
  assert.equal(outOfSight(undefined, view(0)), "");
});

test("the eyes are on the playhead's line, or on the first that shows", () => {
  assert.equal(lineInView(lines, 1, view(0)), 1);
  assert.equal(lineInView(lines, 0, view(700)), 4);
  assert.equal(lineInView(lines, 0, view(5000)), 9);
});

test("a passage going round is not a jump", () => {
  const loop = [10, 18];
  assert.ok(wentRound(17.95, 10, loop));
  assert.ok(!wentRound(12, 10, loop));                                // somebody went back to its start
  assert.ok(!wentRound(17.95, 14, loop));
  assert.ok(!wentRound(17.95, 10, null));
});

test("laid out anew, a line is as far down as before, and whole", () => {
  assert.equal(sameSpot(lines[5], 200, view(0)), lines[5].top - 200);
  assert.equal(sameSpot(lines[5], 560, view(0)), lines[5].top - 450);          // it was the last one, half of it showing
  assert.equal(sameSpot(lines[5], -40, view(0)), lines[5].top + 40);
  assert.equal(sameSpot(lines[0], 300, view(0)), 0);
  assert.equal(sameSpot(lines[9], 10, view(0)), 1100);
});
