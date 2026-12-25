// Where a card goes, and when it stays (static/js/card.js).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Card, beside, meets, offLine } from "../../static/js/card.js";

const area = { left: 0, top: 100, right: 650, bottom: 800 }, size = { w: 260, h: 230 };
const note = (left, top, width = 12, height = 60) => ({ left, top, right: left + width, bottom: top + height });
const rect = ({ left, top }) => ({ left, top, right: left + size.w, bottom: top + size.h });

test("a card stands on the right of its note, or on the left when only there is room", () => {
  assert.deepEqual(beside(note(100, 400), size, area, 60), { left: 172, top: 315 });
  assert.deepEqual(beside(note(500, 400), size, area, 60), { left: 180, top: 315 });
});

test("where neither side has all the room it keeps as far away as it can", () => {
  assert.equal(beside(note(310, 400), size, area, 90).left, 382, "against the edge on the right");
  assert.equal(beside(note(335, 400), size, area, 90).left, 8, "and on the left");
});

test("a card stays inside, also when the note lies at the edge", () => {
  assert.equal(beside(note(100, 100, 12, 5), size, area, 60).top, 108);
  assert.equal(beside(note(100, 790, 12, 10), size, area, 60).top, 562);
  assert.deepEqual(beside(note(40, 60), size, { left: 0, top: 0, right: 200, bottom: 150 }, 20), { left: 8, top: 8 }, "with too little room for it, too");
});

test("in the score a card leaves the line of its note free: below it, or above, or beside the note", () => {
  const head = note(300, 300, 12, 10);
  assert.deepEqual(offLine(head, { top: 250, bottom: 400 }, size, area, 26), { left: 176, top: 408 });
  assert.deepEqual(offLine(note(300, 700, 12, 10), { top: 600, bottom: 780 }, size, area, 26), { left: 176, top: 362 });
  assert.deepEqual(offLine(head, { top: 200, bottom: 700 }, size, area, 26), beside(head, size, area, 26), "a line that fills the window");
  assert.equal(offLine(note(20, 300, 12, 10), { top: 250, bottom: 400 }, size, area, 26).left, 8, "never over the edge");
});

// ---- a card without a page: an element that can be put somewhere, over a picture that can be moved ----
function setUp({ docked = false } = {}) {
  const listeners = {}, under = { inert: false, getBoundingClientRect: () => ({ top: 740 }) };
  const el = {
    hidden: true, style: {}, offsetWidth: size.w, offsetHeight: size.h, hovered: false,
    matches: () => el.hovered,
    addEventListener: (type, fn) => { listeners[type] = fn; },
    getBoundingClientRect: () => (el.style.left ? rect({ left: parseFloat(el.style.left), top: parseFloat(el.style.top) }) : { ...rect({ left: 0, top: 610 }) }),
  };
  const picture = { x: 0, y: 0, scale: "", gliding: false, covered: Infinity, note: note(100, 400) };
  const pane = {
    area: () => area, boxOf: (n) => n, spotFor: (box, size) => beside(box, size, area, 60),
    origin: () => ({ x: picture.x, y: picture.y, scale: picture.scale }), moving: () => picture.gliding,
    cover: (top) => { picture.covered = top; },
  };
  const move = (dx, dy) => {
    picture.x += dx; picture.y += dy;
    const n = picture.note;
    picture.note = { left: n.left + dx, right: n.right + dx, top: n.top + dy, bottom: n.bottom + dy };
  };
  const card = new Card(el, { docked: () => docked, under: [under] });
  return { card, el, pane, picture, move, under, listeners, at: () => [parseFloat(el.style.left), parseFloat(el.style.top)] };
}

test("it stays where it is while its note is being changed", () => {
  const { card, el, pane, picture, move, at } = setUp();
  card.show(() => picture.note, pane);
  const before = at();
  el.hovered = true;
  for (let i = 0; i < 8; i++) {                          // semitone by semitone towards the card, and under it
    picture.note = note(picture.note.left + 12, 400);
    card.stay();
    card.follow();
    assert.deepEqual(at(), before);
  }
  // The bar above grows with the first correction, and leaves the picture less room.
  picture.scale = "a little lower";
  card.stay();
  card.follow();
  assert.deepEqual(at(), before);
  // A longer glide, to keep the note in view.
  picture.gliding = true;
  card.stay();
  for (let i = 0; i < 5; i++) { move(0, 30); card.follow(); }
  picture.gliding = false;
  move(0, 3);
  card.follow();
  assert.deepEqual(at(), before);
});

test("it goes along when the picture is moved, also past the edge and back", () => {
  const { card, pane, picture, move, at } = setUp();
  card.show(() => picture.note, pane);
  const [left, top] = at();
  move(0, 50);
  card.follow();
  assert.deepEqual(at(), [left, top + 50]);
  move(0, 400);
  card.follow();
  assert.equal(at()[1], 562, "it stops at the edge");
  move(0, -400);
  card.follow();
  assert.deepEqual(at(), [left, top + 50]);
  picture.scale = "closer";
  picture.note = note(300, 300);
  card.follow();
  assert.deepEqual(at(), [...Object.values(beside(picture.note, size, area, 60))], "looked at from closer, it is placed anew");
});

test("it makes way for its note, but not from under the pointer", () => {
  const { card, el, pane, picture, listeners, at } = setUp();
  card.show(() => picture.note, pane);
  const before = at();
  el.hovered = true;
  picture.note = note(before[0] + 40, 400);
  card.stay();
  card.follow();
  assert.deepEqual(at(), before);
  el.hovered = false;
  listeners.pointerleave({ pointerType: "mouse" });
  assert.notDeepEqual(at(), before);
  assert.ok(!meets(rect({ left: at()[0], top: at()[1] }), picture.note));
  // Changed with a key: at once.
  picture.note = note(at()[0] + 40, 400);
  card.stay();
  card.follow();
  assert.ok(!meets(rect({ left: at()[0], top: at()[1] }), picture.note));
});

test("for the next question it stays, if it is near and leaves the note free", () => {
  const { card, pane, picture, at } = setUp();
  card.show(() => picture.note, pane);
  const before = at();
  const next = (n) => { picture.note = n; card.show(() => picture.note, pane, { stay: true }); return at(); };
  assert.deepEqual(next(note(80, 500)), before);
  assert.notDeepEqual(next(note(before[0] + 100, 400)), before, "it would hide this one");
  const [left] = next(note(20, 400));
  assert.ok(next(note(620, 400))[0] > left, "too far away");
  assert.ok(620 - (at()[0] + size.w) < 100);
});

test("with little room it lies at the bottom, and what it hides can't be reached", () => {
  const { card, pane, picture, el, under } = setUp({ docked: true });
  card.show(() => picture.note, pane);
  assert.equal(el.style.left, "");
  assert.equal(picture.covered, 610);
  assert.equal(under.inert, true);
  card.hide();
  assert.equal(picture.covered, Infinity);
  assert.equal(under.inert, false);
});
