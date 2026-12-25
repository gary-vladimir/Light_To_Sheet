// Where bars begin and end in seconds, when the notes on the bar lines are struck early.
import assert from "node:assert/strict";
import { test } from "node:test";
import { barAt, barsIn, barSpan, barStarts, countBars, loopPieces } from "../../static/js/bars.js";

const note = (id, start, end = start + 0.4) => ({ id, midi: 60 + id, start, end, hand: "R" });
/** Three bars of two seconds. noteheads: [note, bar, staff, tick, midi, tied]. */
const song = {
  notes: [note(0, 0.99), note(1, 1.03), note(2, 2), note(3, 2.94, 5.5), note(4, 2.98), note(5, 5.02), note(6, 6.9, 7.4)],
  music: {
    measure_times: [1, 3, 5, 7],
    noteheads: [[0, 0, 1, 0, 60, 0], [1, 0, 2, 0, 61, 0], [2, 0, 1, 24, 62, 0], [3, 1, 2, 0, 63, 0], [4, 1, 1, 0, 64, 0],
      [3, 2, 2, 0, 63, 1], [5, 2, 1, 0, 65, 0], [6, 2, 1, 46, 66, 0]],
  },
};
const heard = ([from, to]) => song.notes.filter((n) => n.start >= from && n.start < to).map((n) => n.id);

test("a bar begins with its first note, also when that comes before the line", () => {
  assert.equal(countBars(song), 3);
  assert.deepEqual(barStarts(song), [0.99, 2.94, 5, 7]);           // not at 2.94 again, where only a tie arrives
});

test("repeating bars plays all of their notes and none of the next bar", () => {
  assert.deepEqual(heard(barSpan(song, 1, 1, 7.8)), [0, 1, 2]);
  assert.deepEqual(heard(barSpan(song, 2, 2, 7.8)), [3, 4]);
  assert.deepEqual(heard(barSpan(song, 1, 2, 7.8)), [0, 1, 2, 3, 4]);
  assert.deepEqual(barSpan(song, 3, 3, 7.8), [5, 7.8]);            // to the end, until the last note has faded
});

test("a time belongs to the bar that has been struck up", () => {
  assert.deepEqual([0, 0.99, 2.9, 2.94, 3, 4.98, 5, 7.5].map((t) => barAt(barStarts(song), t)), [0, 0, 0, 1, 1, 1, 2, 2]);
});

test("a passage is found again when its bars have other numbers", () => {
  // Beats of half a second, in bars of so many of them; the first bar line may come some beats late.
  const lines = (beats, late = 0) => Array.from({ length: 40 }, (_, bar) => (late + bar * beats) / 2);
  const passage = [lines(4)[8] - 0.04, lines(4)[12] - 0.02];              // bars 8 to 11 of a song in 4/4, struck a little early
  assert.deepEqual(barsIn(lines(4), passage), [8, 11]);
  assert.deepEqual(barsIn(lines(2), passage), [16, 23], "twice the tempo");
  assert.deepEqual(barsIn(lines(8), passage), [4, 5], "half of it");
  assert.deepEqual(barsIn(lines(4, 1), passage), [8, 11], "the bar lines a beat later");
  assert.deepEqual(barsIn(lines(3), passage), [11, 15], "in 3/4: from the bar line that is nearest to that nearest to its end");
  // Bars 7 to 10: at half the tempo they begin and end in the middle of a bar, and nothing of them is left out.
  assert.deepEqual(barsIn(lines(8), [lines(4)[7], lines(4)[11]]), [3, 5]);
  assert.deepEqual(barsIn(lines(16), [lines(4)[9], lines(4)[10]]), [2, 2], "less than half a bar is the bar it lies in");
  assert.deepEqual(barsIn(lines(4), [60, 90]), [30, 38], "to the end of the song, after the last line");
});

test("repeated bars lie on the paper in one piece for each line", () => {
  // Three bars in the first line, two in the second, one in the third.
  const bar = (line, x, w) => ({ line, x, y: 100 + 200 * line, w, h: 140, anchors: [], heads: [] });
  const bars = [bar(0, 10, 120), bar(0, 130, 100), bar(0, 230, 100), bar(1, 10, 160), bar(1, 170, 160), bar(2, 10, 90)];
  assert.deepEqual(loopPieces(bars, [1, 1]), [{ line: 0, x: 130, y: 100, w: 100, h: 140, begins: true, ends: true }]);
  assert.deepEqual(loopPieces(bars, [1, 5]), [
    { line: 0, x: 130, y: 100, w: 200, h: 140, begins: true, ends: false },
    { line: 1, x: 10, y: 300, w: 320, h: 140, begins: false, ends: false },
    { line: 2, x: 10, y: 500, w: 90, h: 140, begins: false, ends: true },
  ]);
  assert.deepEqual(loopPieces([null, ...bars], [0, 1]).map((piece) => piece.x), [10], "a bar that couldn't be measured");
  assert.deepEqual(loopPieces([], [0, 3]), []);
});
