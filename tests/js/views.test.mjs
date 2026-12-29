// Which panes show, and how they share the room.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SHARE, nextView, shareAfter, shareAt, viewFor } from "../../static/js/views.js";

const WIDE = ["roll", "both", "sheet"], PHONE = ["roll", "sheet"];

test("the views come round in turn", () => {
  assert.deepEqual(["roll", "both", "sheet"].map((v) => nextView(v, WIDE)), ["both", "sheet", "roll"]);
  assert.deepEqual(PHONE.map((v) => nextView(v, PHONE)), ["sheet", "roll"]);
});

test("where there is no room for both, the score stays", () => {
  assert.equal(viewFor("both", PHONE), "sheet");
  assert.equal(viewFor("roll", PHONE), "roll");
  assert.equal(viewFor("both", WIDE), "both");
  assert.equal(viewFor("something kept by another version", WIDE), "sheet");
});

test("the divider goes where it is dragged, but neither pane disappears", () => {
  assert.equal(shareAt(500, 1000), 50);
  assert.equal(shareAt(333, 1000), 33.3);
  assert.equal(shareAt(-40, 1000), SHARE.least);
  assert.equal(shareAt(1200, 1000), SHARE.most);
  assert.equal(shareAt(10, 0), SHARE.usual);
});

test("the divider follows the keys", () => {
  assert.equal(shareAfter("ArrowRight", 45), 47);
  assert.equal(shareAfter("ArrowUp", 45), 43);
  assert.equal(shareAfter("ArrowLeft", SHARE.least), SHARE.least);
  assert.equal(shareAfter("End", 45), SHARE.most);
  assert.equal(shareAfter("Enter", 70), SHARE.usual);
  assert.equal(shareAfter("x", 45), null);
});
