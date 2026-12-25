// Which keys a small screen shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { keysToShow } from "../../static/js/key-window.js";

const PIANO = [21, 108];
const [C3, C4, D4, E4, F4, Fs4, G4, C5, D5, E5, G5] = [48, 60, 62, 64, 65, 66, 67, 72, 74, 76, 79];
const shows = ([low, high], ...keys) => assert.ok(keys.every((midi) => midi >= low && midi <= high), `${keys} not in ${low} to ${high}`);

test("everything, where there is room for it", () => {
  assert.deepEqual(keysToShow([[C4]], 52, PIANO), PIANO);
  assert.deepEqual(keysToShow([[C4]], 20, [C4, C5]), [C4, C5]);
});

test("the next notes in the middle, with as many of the later ones as fit", () => {
  assert.deepEqual(keysToShow([[E4]], 9, PIANO), [57, 71]);                       // A3 to B4
  assert.deepEqual(keysToShow([[C4], [E4], [G4], [D5]], 9, PIANO), [C4, D5]);
  const shown = keysToShow([[C4], [E4], [G4], [E5], [C4]], 9, PIANO);
  shows(shown, C4, E4, G4);
  assert.ok(shown[1] < E5);
});

test("it stays where it is as long as the next notes are in view", () => {
  const shown = keysToShow([[C4], [G4]], 9, PIANO);
  assert.equal(keysToShow([[D4], [G5]], 9, PIANO, shown), shown);
  assert.equal(keysToShow([], 9, PIANO, shown), shown);
  shows(keysToShow([[G5]], 9, PIANO, shown), G5);
  assert.notDeepEqual(keysToShow([[D4]], 12, PIANO, shown), shown, "there is room for more now");
});

test("a black key is shown with both its neighbours", () => {
  for (const [low, high] of [[C4, F4], [G4, C5]]) {
    const shown = keysToShow([[Fs4]], 4, PIANO, [low, high]);
    shows(shown, F4, G4);
  }
});

test("a chord that is too wide comes in parts, beginning with the larger one", () => {
  const chord = [C3, C4 + 12, E5, G5];
  const shown = keysToShow([chord], 9, PIANO);
  shows(shown, C5, E5, G5);
  assert.equal(keysToShow([[C3, G5]], 9, PIANO, shown), shown, "some of it can still be played here");
  shows(keysToShow([[C3]], 9, PIANO, shown), C3);
});

test("it never leaves the keyboard, and has something to show without any notes", () => {
  assert.deepEqual(keysToShow([[21]], 9, PIANO), [21, 35]);
  assert.deepEqual(keysToShow([[108]], 9, PIANO), [95, 108]);
  shows(keysToShow([], 9, PIANO), C4);
});
