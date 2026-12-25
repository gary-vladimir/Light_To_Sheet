// Where the picture of the original video goes (static/js/picture.js).
import assert from "node:assert/strict";
import { test } from "node:test";
import { cutAt, heightOf, pictureOver } from "../../static/js/picture.js";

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
  const cut = cutAt(360, 200, KEYBOARD);
  near(cut, 345 - 200, "the window ends below the white keys, at 690 of 720");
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
