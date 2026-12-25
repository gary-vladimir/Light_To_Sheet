// Where the picture of the original video goes (static/js/picture.js).
import assert from "node:assert/strict";
import { test } from "node:test";
import { blockOf, cutAt, heightOf, keyIn, pictureOver } from "../../static/js/picture.js";

const KEYBOARD = { frame_width: 1280, frame_height: 720, x_left: 40, x_right: 1240, y_top: 500, y_bottom: 600 };
const near = (a, b, what = "") => assert.ok(Math.abs(a - b) < 0.01, `${what} ${a}, not ${b}`);

test("the keys of the video stand over those of the roll", () => {
  const p = pictureOver([100, 700], KEYBOARD, 16 / 9);             // half the size
  near(p.left + 40 * 0.5, 100, "first key");
  near(p.left + 1240 * 0.5, 700, "last key");
  near(p.height, 360);
});

test("a larger copy of the video fits just as well", () => {
  // Measured on 1280 × 720, but the file may be 1920 × 1080: only its shape counts.
  assert.deepEqual(pictureOver([0, 600], KEYBOARD, 1920 / 1080), pictureOver([0, 600], KEYBOARD, 1280 / 720));
});

test("no sliver is left beside the picture, but a real gap is", () => {
  const p = pictureOver([0, 600], { ...KEYBOARD, x_left: -5, x_right: 1275 }, 16 / 9);
  near(p.left, 0);
  assert.ok(p.left + p.width >= 600 - 1e-9);
  assert.ok(pictureOver([0, 600], { ...KEYBOARD, x_left: -100 }, 16 / 9).left > 40);
});

test("without a keyboard the picture fills the width", () => {
  assert.deepEqual(pictureOver([0, 320], undefined, 16 / 9), { left: 0, width: 320, height: 180 });
});

test("when it is cut, the keys stay and the sky goes", () => {
  assert.equal(cutAt(360, 360, KEYBOARD), 0);
  assert.equal(cutAt(360, 400, KEYBOARD), -20, "with room to spare it stands in the middle");
  near(cutAt(360, 200, KEYBOARD), 345 - 200, "the window ends below the white keys, at 690 of 720");
  near(cutAt(360, 120, KEYBOARD), 250 + 60 - 120, "when it is low, half of it still shows notes on their way");
  assert.equal(cutAt(360, 200, { ...KEYBOARD, y_top: 100, y_bottom: 200 }), 0, "it never begins above the picture");
  assert.equal(cutAt(360, 200, undefined), 160, "mostly the keys are at the bottom");
});

test("the video leaves room for what stands below it", () => {
  const usual = { whole: 364, room: 704, below: 200 };
  assert.equal(heightOf(usual), 296);
  assert.equal(heightOf({ ...usual, whole: 211 }), 211, "no higher than the whole picture");
  assert.equal(heightOf({ ...usual, share: 75 }), 364);
  assert.equal(heightOf({ ...usual, room: 500, share: 75 }), 300);
  assert.equal(heightOf({ ...usual, share: 5 }), 120, "and it stays large enough to be of use");
  assert.equal(heightOf({ ...usual, room: 280 }), 120);
});

test("a note is outlined where it falls", () => {
  // C4 to E4: three white keys of 20 pixels and the black ones between them.
  const keyboard = { ...KEYBOARD, midi_low: 60, midi_high: 64, white_edges: [100, 120, 140, 160], black_width_px: 12,
                     black_keys: [{ midi: 61, x: 119 }, { midi: 63, x: 141 }] };
  assert.deepEqual(keyIn(keyboard, 60), [100, 20]);
  assert.deepEqual(keyIn(keyboard, 64), [140, 20]);
  assert.deepEqual(keyIn(keyboard, 61), [113, 12]);
  assert.equal(keyIn(keyboard, 65), null, "not on this keyboard");
  assert.equal(keyIn(keyboard, 58), null);

  const note = { midi: 62, start: 10, end: 11 };
  assert.deepEqual(blockOf(note, 8, keyboard, 100), { x: 120, y: 200, width: 20, height: 100 }, "two seconds before it lands");
  assert.deepEqual(blockOf(note, 10, keyboard, 100), { x: 120, y: 400, width: 20, height: 100 }, "at the keys");
  assert.deepEqual(blockOf(note, 10.5, keyboard, 100), { x: 120, y: 450, width: 20, height: 50 }, "partly gone into them");
  assert.equal(blockOf(note, 11.1, keyboard, 100), null, "over");
  assert.equal(blockOf(note, 4, keyboard, 100), null, "still above the picture");
});
