// Corrections as data (static/js/edits.js).
import assert from "node:assert/strict";
import { test } from "node:test";
import { FIRST_ADDED, History, add, asIn, asRead, copyOf, corrected, countEdits, describeEdits, describeNote, difference, isAsRead, limitsOf, neighbour, openDoubts,
  remove, removedNotes, reshape, sameEdits, settle } from "../../static/js/edits.js";

/** A song of four notes, as the server sends it: an octave up, with nothing corrected. */
function song({ transpose = 0, more = {} } = {}) {
  const detected = [[60, 1, 1.5, "L"], [64, 1, 1.5, "R"], [67, 2, 2.5, "R"], [60, 3, 3.5, "L"]]
    .map(([midi, start, end, hand]) => ({ midi, start, end, hand, velocity: 70 }));
  return { detected, settings: { transpose }, edits: {}, music: { key: { fifths: 0 } },
    notes: detected.map((n, id) => ({ ...n, id, midi: n.midi + transpose, name: "?" })), ...more };
}
const brief = (notes) => notes.map((n) => `${n.id}:${n.midi} ${n.start}-${n.end} ${n.hand}`);

test("without corrections the notes are the server's own", () => {
  const doc = song();
  corrected(doc, {}).forEach((n) => assert.equal(n, doc.notes[n.id], "the same object, with all it carries"));
  assert.deepEqual(corrected({ notes: [{ midi: 1 }] }, {}), [{ midi: 1 }], "a song without a detected list is left alone");
});

test("a note is reshaped, and is no correction any more once it is back", () => {
  const doc = song();
  let edits = reshape(doc, {}, 2, { midi: 68, end: 2.75 });
  assert.deepEqual(edits.changed, { 2: { midi: 68, end: 2.75 } });
  const note = corrected(doc, edits).find((n) => n.id === 2);
  assert.deepEqual([note.midi, note.start, note.end, note.name, note.changed], [68, 2, 2.75, "G♯4", true]);
  assert.equal(isAsRead(edits, 2), false);
  edits = reshape(doc, edits, 2, { midi: 67 });
  assert.deepEqual(edits.changed, { 2: { end: 2.75 } });
  edits = reshape(doc, edits, 2, { end: 2.5 });
  assert.equal(countEdits(edits), 0);
  assert.ok(sameEdits(edits, {}));
});

test("pitches are stored as detected and shown transposed", () => {
  const doc = song({ transpose: 12 });
  const edits = reshape(doc, {}, 0, { midi: 73 });
  assert.deepEqual(edits.changed, { 0: { midi: 61 } });
  assert.equal(corrected(doc, edits).find((n) => n.id === 0).midi, 73);
  const [more, id] = add(doc, edits, { midi: 80, start: 4, end: 5, hand: "R" });
  assert.equal(more.added[0].midi, 68);
  assert.equal(corrected(doc, more).find((n) => n.id === id).midi, 80);
  assert.equal(removedNotes(doc, remove(more, 2))[0].midi, 79);
});

test("a hand is only a correction when the engine chose the other one", () => {
  const doc = song();
  let edits = reshape(doc, {}, 0, { hand: "R" });
  assert.deepEqual(edits.hands, { 0: "R" });
  assert.equal(corrected(doc, edits)[0].hand, "R");
  assert.deepEqual(reshape(doc, edits, 0, { hand: "L" }).hands, {});
  // The server has worked the correction in and says what it had chosen itself.
  const later = song({ more: { edits } });
  Object.assign(later.notes[0], { hand: "R", auto_hand: "L" });
  assert.deepEqual(reshape(later, edits, 0, { hand: "L" }).hands, {});
  assert.equal(corrected(later, {})[0].hand, "L", "undone here before the server knows");
});

test("notes are added, changed and taken out again", () => {
  const doc = song();
  let [edits, id] = add(doc, {}, { midi: 72, start: 1.0004, end: 1.5, hand: "R" });
  assert.equal(id, FIRST_ADDED);
  assert.deepEqual(edits.added, [{ id, midi: 72, start: 1, end: 1.5, hand: "R" }]);
  let second;
  [edits, second] = add(doc, edits, { midi: 74, start: 2, end: 2.5, hand: "L" });
  assert.equal(second, id + 1);
  edits = reshape(doc, edits, id, { midi: 71, hand: "L" });
  assert.deepEqual(edits.added[0], { id, midi: 71, start: 1, end: 1.5, hand: "L" });
  assert.deepEqual(brief(corrected(doc, edits)), ["0:60 1-1.5 L", "1:64 1-1.5 R", `${id}:71 1-1.5 L`, "2:67 2-2.5 R",
    `${second}:74 2-2.5 L`, "3:60 3-3.5 L"]);
  assert.equal(countEdits(edits), 2);
  edits = remove(edits, second);
  assert.equal(add(doc, edits, { midi: 1, start: 0, end: 1, hand: "R" })[1], second, "the highest used and one more");
  assert.equal(add(doc, edits, { midi: 1, start: 0, end: 1, hand: "R" }, second + 1)[1], second + 1, "or as told");
});

test("a removed note forgets its other corrections and comes back as it was read", () => {
  const doc = song();
  let edits = reshape(doc, reshape(doc, {}, 1, { hand: "L" }), 1, { start: 1.25 });
  assert.equal(countEdits(edits), 1, "one note, however much was done to it");
  edits = remove(edits, 1);
  assert.deepEqual([edits.deleted, edits.hands, edits.changed], [[1], {}, {}]);
  assert.equal(corrected(doc, edits).length, 3);
  assert.deepEqual(removedNotes(doc, edits).map((n) => [n.id, n.midi, n.removed]), [[1, 64, true]]);
  assert.ok(sameEdits(asRead(edits, 1), {}));
});

test("a note put back before the server knows gets the nearest hand", () => {
  const doc = song({ more: { edits: { deleted: [3] } } });
  doc.notes.splice(3, 1);
  doc.detected[3].hand = "R";                      // a video in one colour: what was drawn says nothing
  assert.equal(corrected(doc, {}).find((n) => n.id === 3).hand, "L");
});

test("where notes meet on a key, the later one ends the earlier", () => {
  const doc = song();                                                     // 60 sounds from 1 to 1.5 and from 3 to 3.5
  const [early] = add(doc, {}, { midi: 60, start: 2.8, end: 3.2, hand: "R" });
  assert.deepEqual(brief(corrected(doc, early)).slice(-2), [`${FIRST_ADDED}:60 2.8-3 R`, "3:60 3-3.5 L"]);
  const [late] = add(doc, {}, { midi: 60, start: 1.25, end: 1.75, hand: "R" });
  assert.deepEqual(brief(corrected(doc, late)).slice(0, 3), ["0:60 1-1.25 L", "1:64 1-1.5 R", `${FIRST_ADDED}:60 1.25-1.75 R`]);
  // A note that is dragged over another one covers it; dragged on, it leaves it as it was.
  const over = reshape(doc, {}, 0, { midi: 64 });
  assert.deepEqual(brief(corrected(doc, over)), ["0:64 1-1.5 L", "2:67 2-2.5 R", "3:60 3-3.5 L"]);
  assert.deepEqual(brief(corrected(doc, reshape(doc, over, 0, { midi: 65 }))).slice(0, 2), ["1:64 1-1.5 R", "0:65 1-1.5 L"]);
});

test("a note that is made shorter stops there, any other rings on as long as the pedal was down", () => {
  const doc = song();
  doc.detected[2].ring = doc.notes[2].ring = 0.4;                        // from 2 to 2.5, silent at 2.9
  const ring = (shape, more = {}) => corrected(doc, reshape(doc, more, 2, shape)).find((n) => n.id === 2).ring;
  assert.equal(ring({ end: 2.3 }), 0);
  assert.ok(Math.abs(ring({ end: 2.7 }) - 0.2) < 1e-9, "longer");
  assert.equal(ring({ end: 3.2 }), 0, "longer than the pedal");
  assert.equal(ring({ midi: 70 }), 0.4);
  assert.ok(Math.abs(ring({ start: 1.8, end: 2.3 }) - 0.6) < 1e-9, "earlier, and just as long");
  assert.equal(ring({ start: 1, end: 1.5 }), 0, "before all this");
  const [added] = add(doc, {}, { midi: 67, start: 2.6, end: 3, hand: "R" });
  assert.ok(Math.abs(corrected(doc, added).find((n) => n.id === 2).ring - 0.1) < 1e-9, "until the key is struck again");
  assert.equal(corrected(doc, {}).find((n) => n.id === 2), doc.notes[2]);
});

test("a time the engine gave more exactly than a hand can is still the same time", () => {
  const doc = song();
  Object.assign(doc.detected[2], { start: 2.0004, end: 2.5004 });
  Object.assign(doc.notes[2], { start: 2.0004, end: 2.5004 });
  assert.deepEqual(reshape(doc, {}, 2, { start: 2.0004, end: 2.75 }).changed, { 2: { end: 2.75 } });
});

test("a note stays on the piano and within the song", () => {
  assert.deepEqual(limitsOf(song({ transpose: 12, more: { video: { duration: 10 } } })), { low: 33, high: 120, from: 0, to: 19.9 });
  assert.equal(limitsOf(song()).to, 13.4, "no word on the video: from the last note on");
});

test("one note goes back to what another set says about it, the others stay", () => {
  const doc = song(), before = reshape(doc, {}, 1, { midi: 65, hand: "L" });
  const [with_, id] = add(doc, before, { midi: 70, start: 4, end: 5, hand: "R" });
  let edits = remove(remove(reshape(doc, with_, 2, { midi: 69 }), 1), id);
  edits = asIn(edits, with_, 1);
  assert.deepEqual([edits.changed, edits.hands, edits.deleted, edits.added], [{ 1: { midi: 65 }, 2: { midi: 69 } }, { 1: "L" }, [], []]);
  assert.deepEqual(asIn(edits, with_, id).added, with_.added);
  assert.deepEqual(asIn(edits, null, 1).changed, { 2: { midi: 69 } });
});

test("corrections are told in a few words", () => {
  assert.equal(describeEdits({}), "");
  assert.equal(describeEdits({ deleted: [1, 2], hands: { 3: "L", 4: "L" }, changed: { 4: { midi: 60 } }, added: [{ id: FIRST_ADDED }], dismissed: [0], kept: [7] }),
    "1 note added, 1 changed, 1 moved to the other hand, 2 removed, 2 places checked");
  assert.equal(describeEdits({ deleted: [1, 2], kept: [7] }), "2 notes removed, 1 place checked");
  assert.equal(describeEdits({ dismissed: [0] }), "1 place checked");
});

test("a note has the name the server has given it, and otherwise one that suits the key", () => {
  const flat = { music: { key: { fifths: -1 } } };
  assert.equal(describeNote(flat, { midi: 65, hand: "L", name: "E♯4" }), "E♯4, left hand");
  assert.equal(describeNote(flat, { midi: 70, hand: "R" }), "B♭4, right hand");
  assert.equal(describeNote(flat, { midi: 70, hand: "R", removed: true }), "B♭4, removed");
});

test("sets are compared by what they say, not by how they are written", () => {
  const a = { deleted: [3, 1], hands: { 5: "L" }, changed: { 7: { start: 1, midi: 64 } } };
  const b = { deleted: [1, 3], hands: { 5: "L" }, changed: { 7: { midi: 64, start: 1 } }, added: [], kept: [] };
  assert.ok(sameEdits(a, b));
  assert.deepEqual(difference(a, b), []);
  assert.ok(!sameEdits(a, { ...b, deleted: [1] }));
  const changed = copyOf(a);
  changed.hands[6] = "R";
  changed.changed[7].midi = 65;
  changed.added.push({ id: FIRST_ADDED, midi: 60, start: 1, end: 2, hand: "R" });
  assert.deepEqual(difference(a, changed).sort((x, y) => x - y), [6, 7, FIRST_ADDED]);
});

test("a set that is changed leaves the one before alone", () => {
  const doc = song(), before = { deleted: [], hands: {}, changed: { 2: { midi: 68 } }, added: [], dismissed: [], kept: [] };
  const kept = JSON.stringify(before);
  reshape(doc, before, 2, { start: 2.1 });
  remove(before, 2);
  asRead(before, 2);
  add(doc, before, { midi: 60, start: 0, end: 1, hand: "L" });
  assert.equal(JSON.stringify(before), kept);
});

const doubtful = () => {
  const doc = song({ transpose: 12, more: { maybe: [
    { midi: 72, start: 5, end: 5.5, hand: "R", why: "Half hidden by smoke" }, { midi: 60, start: 1.2, end: 1.4, hand: "L", why: "" },
    { midi: 50, start: 0.2, end: 0.6, hand: "L", why: "" }] } });
  doc.detected[2].unsure = doc.notes[2].unsure = true;
  return doc;
};

test("doubts are open until somebody has settled them", () => {
  const doc = doubtful();
  const open = (edits) => openDoubts(doc, edits, corrected(doc, edits)).map((d) => d.key);
  assert.deepEqual(open({}), ["maybe:2", "note:2", "maybe:0"], "in the order of the song; not where a note already stands");
  const [first, second, third] = openDoubts(doc, {}, corrected(doc, {}));
  assert.deepEqual([first.midi, third.why], [62, "Half hidden by smoke"]);

  let [edits, id] = settle(doc, {}, first, true);
  assert.deepEqual(edits.added, [{ id, midi: 50, start: 0.2, end: 0.6, hand: "L" }]);
  assert.deepEqual(open(edits), ["note:2", "maybe:0"]);
  [edits, id] = settle(doc, edits, second, true);
  assert.deepEqual([edits.kept, id], [[2], 2]);
  [edits, id] = settle(doc, edits, third, false);
  assert.deepEqual([edits.dismissed, id], [[0], null]);
  assert.deepEqual(open(edits), []);
  assert.equal(countEdits(edits), 1, "the note that came in: whoever finds that all is well has corrected nothing");

  assert.deepEqual(settle(doc, {}, second, false)[0].deleted, [2], "a note in the song that isn't one is taken out");
  for (const shape of [{ midi: 80 }, { hand: "L" }]) {
    assert.deepEqual(open(reshape(doc, {}, 2, shape)), ["maybe:2", "maybe:0"], "who corrects a note has looked at it");
  }
});

test("a note that was confirmed is doubtful again when that is undone", () => {
  const doc = doubtful();
  delete doc.notes[2].unsure;                                            // the server has worked it in by now
  doc.edits = { kept: [2] };
  const open = (edits) => openDoubts(doc, edits, corrected(doc, edits)).map((d) => d.key);
  assert.ok(!open(doc.edits).includes("note:2"));
  assert.ok(open({}).includes("note:2"));
});

test("from note to note: in the order of the music, a chord from its lowest note up", () => {
  const notes = [[7, 2, 64], [1, 1, 60], [3, 2, 60], [2, 1, 67], [9, 2, 72]].map(([id, when, midi]) => ({ id, when, midi }));
  const walk = (from, direction) => {
    const seen = [];
    for (let at = neighbour(notes, from, direction); at; at = neighbour(notes, at, direction)) seen.push(at.id);
    return seen;
  };
  assert.deepEqual(walk({ when: 0, midi: 0 }, 1), [1, 2, 3, 7, 9]);
  assert.deepEqual(walk({ when: 9, midi: 0 }, -1), [9, 7, 3, 2, 1]);
  // From one that isn't there any more, because it has been removed or moved.
  assert.equal(neighbour(notes, { when: 2, midi: 62 }, 1).id, 7);
  assert.equal(neighbour(notes, { when: 2, midi: 62 }, -1).id, 3);
  assert.equal(neighbour([], { when: 0, midi: 0 }, 1), null);
});

test("undo and redo walk back and forth, and a new change forgets what was undone", () => {
  const history = new History();
  let now = "a";
  const change = (next) => { history.push(now); now = next; };
  change("b");
  change("c");
  now = history.undo(now);
  now = history.undo(now);
  assert.equal(now, "a");
  assert.equal(history.undo(now), null);
  now = history.redo(now);
  assert.equal(now, "b");
  change("d");
  assert.equal(history.redo(now), null);
  assert.equal(history.undo(now), "b");
});
