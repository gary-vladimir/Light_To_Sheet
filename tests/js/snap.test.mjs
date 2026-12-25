// Where a note written by hand belongs (static/js/snap.js).
import assert from "node:assert/strict";
import { test } from "node:test";
import { gridOf, guessHand, lengthName, placeName, roomAt, snap, stepLength, stepTime, usualEnd } from "../../static/js/snap.js";

const near = (a, b, message) => assert.ok(Math.abs(a - b) < 1e-9, `${message || "should be equal"}: ${a} and ${b}`);
const note = (id, midi, start, end, hand = "R") => ({ id, midi, start, end, hand });

test("the sixteenths follow a player who slows down", () => {
  const grid = gridOf({ beats: [1, 1.4, 2.0], beats_per_bar: 4 });
  near(grid.time(0), 1);
  near(grid.time(2), 1.2, "the middle of a short beat");
  near(grid.time(6), 1.7, "the middle of a long one");
  near(grid.time(-4), 0.6, "before the first beat the pulse goes on as it was");
  near(grid.time(12), 2.6, "and after the last one");
  for (const k of [-5, -1, 0, 3, 4, 7.5, 8, 13]) near(grid.at(grid.time(k)), k, "there and back");
});

test("a beat in three has six sixteenths", () => {
  const grid = gridOf({ beats: [0, 0.6, 1.2], beats_per_bar: 2, compound: true });
  near(grid.time(1), 0.1);
  assert.equal(grid.perBar, 12);
  assert.equal(gridOf({ beats: [] }), null);
  assert.equal(gridOf(null), null);
});

test("one step goes to the sixteenth after the one a moment is named after", () => {
  const grid = gridOf({ beats: [0, 0.4, 0.8] });
  near(stepTime(grid, 0.2, 1), 0.3);
  near(stepTime(grid, 0.23, 1), 0.3);
  near(stepTime(grid, 0.23, -1), 0.1, "0.23 reads as 0.2, so the one before is 0.1");
  near(stepTime(null, 1, 1), 1.125, "without beats there is still a step");
});

test("a note gets longer and shorter by sixteenths, down to a touch of the key", () => {
  const grid = gridOf({ beats: [0, 0.4, 0.8] });
  near(stepLength(grid, 0.05, 0.27, 1), 0.35, "from two sixteenths to exactly three, wherever it starts");
  near(stepLength(grid, 0, 0.2, -1), 0.1);
  const touch = stepLength(grid, 0, 0.1, -1);
  assert.ok(touch > 0.03 && touch < 0.05, "less than a sixteenth");
  assert.equal(stepLength(grid, 0, touch, -1), touch, "and no shorter");
  near(stepLength(grid, 0, touch, 1), 0.1);
  near(stepLength(null, 1, 1.05, -1), 1.03);
});

test("lengths and places have names a musician uses", () => {
  const grid = gridOf({ beats: [0, 0.4, 0.8, 1.2, 1.6, 2, 2.4, 2.8, 3.2], beats_per_bar: 4 }), bars = [0, 1.6, 3.2];
  assert.deepEqual([[0, 0.2], [0, 0.41], [0, 0.9], [1, 1.02], [0, 1.6]].map(([a, b]) => lengthName(grid, a, b)),
    ["½ beat", "1 beat", "2¼ beats", "short", "4 beats"]);
  assert.deepEqual(placeName(grid, bars, 0), { bar: 1, beat: "1" });
  assert.deepEqual(placeName(grid, bars, 2.21), { bar: 2, beat: "2½" });
  assert.deepEqual(placeName(grid, bars, 1.58), { bar: 2, beat: "1" }, "a hair before the bar line belongs to it");
  assert.equal(placeName(grid, bars, -1), null);
  const threes = gridOf({ beats: [0, 0.6, 1.2], beats_per_bar: 2, compound: true });
  assert.equal(lengthName(threes, 0, 0.2), "⅓ beat");
  assert.equal(lengthName(null, 1, 1.5), "0.50 s");
});

test("a moment is drawn to a sixteenth, and rather to another note", () => {
  const grid = gridOf({ beats: [0, 0.4, 0.8] });
  assert.deepEqual(snap(0.11, { grid, reach: 0.02 }), { time: 0.1, to: "grid" });
  assert.deepEqual(snap(0.15, { grid, reach: 0.02 }), { time: 0.15, to: null }, "too far from anything: left alone");
  const chord = note(1, 60, 0.12, 0.5);
  assert.equal(snap(0.11, { grid, notes: [chord], reach: 0.02 }).time, 0.12, "as far from both: with the chord");
  assert.equal(snap(0.11, { grid, notes: [chord], reach: 0.02 }).to, chord);
  assert.equal(snap(0.101, { grid, notes: [chord], reach: 0.02 }).to, "grid", "right on the line: the line");
});

test("a start is drawn to a start, an end to an end", () => {
  const notes = [note(1, 60, 0, 1.0), note(2, 64, 1.02, 2)];
  assert.equal(snap(1.01, { notes, side: "end", reach: 0.05 }).to.id, 1);
  assert.equal(snap(1.01, { notes, side: "start", reach: 0.05 }).to.id, 2);
});

test("a key has room between its notes", () => {
  const notes = [note(1, 60, 1, 2), note(2, 60, 3, 4), note(3, 61, 0, 9)];
  assert.deepEqual(roomAt(notes, 60, 2.5), [2, 3]);
  assert.deepEqual(roomAt(notes, 60, 5), [4, Infinity]);
  assert.equal(roomAt(notes, 60, 1.5), null);
  assert.deepEqual(roomAt(notes, 60, 1.5, 1), [-Infinity, 3], "a note is not in its own way");
});

test("a note is half a beat long when nobody says, unless its key is struck again before", () => {
  const grid = gridOf({ beats: [0, 0.4, 0.8] });
  near(usualEnd(grid, 0.1), 0.3);
  near(usualEnd(grid, 0.1, 0.25), 0.25);
  near(usualEnd(null, 1), 1.25);
  assert.ok(usualEnd(grid, 0.1, 0.1001) > 0.12, "never shorter than a note can be");
});

test("the hand is the one that is nearest", () => {
  const notes = [note(1, 48, 0, 1, "L"), note(2, 52, 0, 1, "L"), note(3, 72, 0, 1, "R"), note(4, 76, 0, 1, "R")];
  assert.equal(guessHand(notes, 55, 0.5), "L");
  assert.equal(guessHand(notes, 69, 0.5), "R");
  assert.equal(guessHand(notes, 30, 0.5), "L");
  assert.equal(guessHand([], 40, 0), "L", "nobody around: low is left");
  assert.equal(guessHand([], 80, 0), "R");
});

test("what a hand plays close by counts more than what it did a while ago", () => {
  const notes = [note(1, 40, 0, 0.5, "L"), note(2, 64, 5, 5.5, "L"), note(3, 80, 5, 5.5, "R")];
  assert.equal(guessHand(notes, 66, 5.2), "L", "the left hand has moved up by now");
});

test("a hand is not stretched further than it goes, and an idle one takes what is far away", () => {
  const held = [note(1, 62, 0, 2, "R"), note(2, 74, 0, 2, "R"), note(3, 45, 0, 2, "L")];
  assert.equal(guessHand(held, 57, 1), "L", "seventeen keys below the right hand's top note");
  const alone = [note(1, 76, 0, 2, "R"), note(2, 79, 0, 2, "R")];
  assert.equal(guessHand(alone, 72, 1), "R");
  assert.equal(guessHand(alone, 48, 1), "L");
});
