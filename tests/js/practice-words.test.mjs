// What practising says, on whatever somebody plays: nobody may be left waiting without knowing why.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { howToBegin, howToGoOn, howToStart, listOf } from "../../static/js/practice-words.js";

const phone = { touch: true, piano: "", names: [], lost: [] }, desk = { ...phone, touch: false };
const TWO_LINES = 100;                 // letters that fit under the choices on a small phone

test("several things in a row", () => {
  assert.deepEqual([["C4"], ["C4", "E4"], ["C4", "E4", "G4"]].map(listOf), ["C4", "C4 and E4", "C4, E4 and G4"]);
});

describe("before the first key", () => {
  test("on the screen: with a finger or with the mouse", () => {
    assert.equal(howToBegin(phone, true), "Tap the marked keys to begin.");
    assert.equal(howToBegin(desk, true), "Click the marked keys to begin.");
  });

  test("on a digital piano, which has a name", () => {
    const connected = { ...desk, piano: "open", names: ["Privia"] };
    assert.equal(howToBegin(connected, true), "Listening to Privia. Play the marked keys to begin.");
    assert.equal(howToBegin(connected, false), "Listening to Privia. Play the marked keys to begin. The song won't wait.");
  });

  test("the page may listen, but nothing is connected", () => {
    assert.equal(howToBegin({ ...desk, piano: "open" }, true), "Click the marked keys to begin, or connect a digital piano by USB.");
  });

  test("when the browser has to be asked, won't allow it or can't", () => {
    assert.match(howToBegin({ ...desk, piano: "asking" }, true), /^If the browser asks/);
    assert.match(howToBegin({ ...phone, piano: "refused" }, true), /you can allow it in its settings.* Tap the marked keys to begin\.$/);
    assert.match(howToBegin({ ...desk, piano: "impossible" }, true), /^Click the marked keys to begin\. This browser can't/);
    assert.equal(howToBegin({ ...phone, piano: "impossible" }, true), "Tap the marked keys to begin.");
  });

  test("a song that doesn't wait is something to play along with, on any piano", () => {
    for (const piano of ["impossible", "", "open"]) {
      assert.equal(howToBegin({ ...phone, piano }, false), "Press play and play along. The song won't wait.");
    }
  });

  test("a piano that has gone", () => {
    assert.equal(howToBegin({ ...desk, piano: "open", lost: ["Privia"] }, true),
      "Privia isn't connected any more. Click the marked keys to begin.");
  });

  test("as part of a longer sentence", () => {
    assert.equal(`${howToStart(phone, true)} to go on from here.`, "Tap the marked keys to go on from here.");
    assert.equal(howToStart(phone, false), "Press play");
    assert.equal(howToStart({ ...phone, names: ["Privia"] }, false), "Play the marked keys");
  });
});

describe("when nothing comes", () => {
  test("a piano in the room can't be heard, and there are two ways on", () => {
    const says = howToGoOn(phone);
    assert.equal(says, "This page can't hear your piano. Tap the marked keys, or switch off Wait for me and play along.");
    assert.ok(says.length <= TWO_LINES);
  });

  test("a digital piano is connected but silent, or has gone", () => {
    assert.match(howToGoOn({ ...desk, names: ["Privia"] }), /^Nothing has come from Privia so far\. .* click the marked keys\.$/);
    assert.equal(howToGoOn({ ...phone, lost: ["Privia"] }), "Privia isn't connected any more. Connect it again, or tap the marked keys.");
  });
});
