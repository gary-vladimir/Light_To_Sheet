// The same song corrected on two devices (static/js/merge.js).
import assert from "node:assert/strict";
import { test } from "node:test";
import { FIRST_ADDED, History, copyOf, difference, sameEdits } from "../../static/js/edits.js";
import { fitting } from "../../static/js/merge.js";

const same = (a, b, why) => assert.ok(sameEdits(a, b), `${why || ""} ${JSON.stringify(a)}\nis not ${JSON.stringify(b)}`);
const note = (id, midi, start, end, hand = "R") => ({ id: FIRST_ADDED + id, midi, start, end, hand });

test("what was done on both sides is all in it", () => {
  const agreed = { deleted: [1], hands: { 2: "L" }, changed: { 3: { midi: 60 } }, added: [note(1, 70, 1, 2)], dismissed: [0], kept: [4] };
  const mine = { ...agreed, deleted: [1, 11], hands: { 2: "L", 12: "R" }, added: [note(1, 70, 1, 2), note(2, 71, 3, 4)], kept: [4, 14] };
  const theirs = { ...agreed, deleted: [1, 21], changed: { 3: { midi: 60 }, 23: { start: 1.5 } }, added: [note(1, 70, 1, 2), note(3, 72, 5, 6)], dismissed: [0, 2] };
  same(fitting(theirs, agreed)(mine), { deleted: [1, 11, 21], hands: { 2: "L", 12: "R" }, changed: { 3: { midi: 60 }, 23: { start: 1.5 } },
    added: [note(1, 70, 1, 2), note(2, 71, 3, 4), note(3, 72, 5, 6)], dismissed: [0, 2], kept: [4, 14] });
  assert.equal(fitting(agreed, agreed)(mine), mine, "nothing was done elsewhere: the very same set");
});

test("what was taken back on one side stays taken back", () => {
  const agreed = { deleted: [1, 2], hands: { 3: "L" }, changed: { 4: { end: 2 } }, added: [note(1, 70, 1, 2), note(2, 71, 1, 2)], dismissed: [0, 1] };
  const mine = { ...agreed, deleted: [2], hands: {}, added: [note(2, 71, 1, 2)], dismissed: [1] };
  const theirs = { ...agreed, deleted: [1], changed: {}, added: [note(1, 70, 1, 2)], dismissed: [0] };
  same(fitting(theirs, agreed)(mine), {});
});

test("what was changed on both sides is as it is here", () => {
  const agreed = { hands: { 5: "L" }, added: [note(1, 70, 1, 2)] };
  const cases = [
    [{ hands: { 5: "L" }, changed: { 5: { midi: 61 } } }, { hands: { 5: "R" } }],
    [{ hands: { 5: "L", 6: "L" } }, { changed: { 6: { midi: 62 } } }],
    [{ deleted: [6] }, { hands: { 5: "L", 6: "R" } }],
    [{ hands: { 5: "L", 6: "R" } }, { deleted: [6] }],
    [{ hands: {} }, { deleted: [5] }],
    [{ added: [note(1, 72, 1, 2)] }, { added: [note(1, 70, 1, 3)] }],
    [{ added: [note(1, 72, 1, 2)] }, { added: [] }],
    [{ added: [] }, { added: [note(1, 72, 1, 2)] }],
    // It's a note, says one, and the other: not a note.
    [{ kept: [7] }, { deleted: [7] }],
    [{ deleted: [7] }, { kept: [7] }],
  ];
  for (const [here, there] of cases) {
    const mine = { ...agreed, ...here };
    same(fitting({ ...agreed, ...there, dismissed: [3] }, agreed)(mine), { ...mine, dismissed: [3] });
  }
});

test("a note that is confirmed here and corrected there is both", () => {
  const theirs = { hands: { 7: "L" }, changed: { 8: { midi: 60 } } };
  same(fitting(theirs, {})({ kept: [7, 8] }), theirs, "who corrects a note has looked at it");
});

test("two notes that were given the same number are two notes", () => {
  const [mine, theirs] = [{ added: [note(0, 60, 1, 2)] }, { added: [note(0, 72, 5, 6, "L")] }];
  const both = fitting(theirs, {}, { another: () => FIRST_ADDED + 99 })(mine);
  same(both, { added: [note(0, 72, 5, 6, "L"), note(99, 60, 1, 2)] }, "the one the server knows keeps its number");
  same(fitting(mine, {})(mine), mine, "the same note, as another tab left it, is one");
});

test("a missed note that was added on both sides is one note", () => {
  const mine = { added: [note(1, 60, 1, 2)] };
  const added = (...theirs) => fitting({ added: theirs }, {})(mine).added.map((n) => n.id - FIRST_ADDED).sort();
  assert.deepEqual(added(note(2, 60, 1.02, 1.9)), [1], "as it is here");
  assert.deepEqual(added(note(2, 60, 1.9, 3)), [1, 2], "one after the other on the same key");
  assert.deepEqual(added(note(2, 61, 1, 2)), [1, 2]);
  // There it has taken the place of the one from here, which nobody has touched since.
  same(fitting({ added: [note(2, 60, 1, 2.2)] }, mine)(mine), { added: [note(2, 60, 1, 2.2)] });
  // They have both, and that on purpose.
  const theirs = { added: [note(1, 60, 1, 2), note(2, 60, 1.4, 2)] };
  same(fitting(theirs, {})(mine), theirs);
});

test("what was sent from here without an answer is nobody else's", () => {
  const sent = { deleted: [1], added: [note(1, 60, 1, 2)] };
  // It did arrive. Since then the note was taken out again here.
  const mine = { deleted: [1, 2] }, fit = fitting(sent, {}, { sent: [sent] });
  assert.equal(fit(mine), mine);
  // And another device has built upon it.
  const theirs = { deleted: [1, 5], added: [note(1, 60, 1, 2), note(2, 64, 1, 2)] };
  same(fitting(theirs, {}, { sent: [{}, sent] })(mine), { deleted: [1, 2, 5], added: [note(2, 64, 1, 2)] });
});

test("both devices end up with the same", () => {
  const agreed = { deleted: [1], added: [note(1, 60, 1, 2)] };
  const phone = { deleted: [1, 2], added: [note(1, 60, 1, 2.5), note(10, 64, 3, 4)] };
  const laptop = { deleted: [], hands: { 2: "L" }, added: [note(1, 61, 1, 2), note(20, 64, 3.01, 4.1), note(21, 65, 3, 4)] };
  // The phone was faster; the laptop puts both together and sends that; the phone hears of it with its next change.
  const there = fitting(phone, agreed)(laptop), next = { ...phone, dismissed: [0] };
  same(fitting(there, phone)(next), { ...there, dismissed: [0] });
});

// ---- undo and redo ----------------------------------------------------------------
/** Everything that can be stepped through, from the first to the last. */
const steps = (history, now) => [...history.past, now, ...[...history.future].reverse()];

test("undoing takes back what was done here, and nothing from elsewhere", () => {
  const history = new History();
  let now = copyOf({});
  const change = (more) => { history.push(now); now = copyOf({ ...now, ...more }); };
  change({ deleted: [1] });
  change({ deleted: [1, 2] });
  const agreed = now, older = new Set(history.past);
  change({ hands: { 3: "L" } });
  change({ deleted: [1, 2, 4] });

  const fit = fitting({ deleted: [1, 2, 9], hands: { 5: "R" } }, agreed), merged = fit(now);
  same(merged, { deleted: [1, 2, 4, 9], hands: { 3: "L", 5: "R" } });
  const after = history.fitted((set) => fit(set, older.has(set)), merged);
  const all = steps(after, merged);
  assert.deepEqual(all.map((set) => [...set.deleted].sort()), [[9], [1, 9], [1, 2, 9], [1, 2, 9], [1, 2, 4, 9]]);
  assert.ok(all.every((set) => set.hands[5] === "R"));
  // All the way back, and forth again.
  let at = merged;
  while (after.past.length) at = after.undo(at);
  same(at, { deleted: [9], hands: { 5: "R" } });
  while (after.future.length) at = after.redo(at);
  same(at, merged);
});

test("a step that comes to nothing isn't one any more", () => {
  const [first, second] = [{ hands: { 1: "L" } }, { hands: { 1: "L" }, deleted: [2] }];
  const history = new History([{}, first], []);                          // the hand of 1, then 2 was taken out; both sides had that
  const theirs = { changed: { 1: { midi: 60 } }, deleted: [2] };          // there, 1 was put right in another way since
  const fit = fitting(theirs, second), merged = fit(second);
  same(merged, theirs);
  const after = history.fitted((set) => fit(set, true), merged);
  assert.equal(after.past.length, 1, "undoing the hand would take back what was done there");
  same(after.past[0], { changed: { 1: { midi: 60 } } });
});

test("whatever is done on both sides, nothing is lost and nothing comes from nowhere", () => {
  // Made-up numbers that are the same every time.
  let seed = 7;
  const any = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  let number = 0;
  const step = (edits, side) => {
    const next = copyOf(edits), id = any(12);
    const [clean, what] = [() => { delete next.hands[id]; delete next.changed[id]; next.deleted = next.deleted.filter((i) => i !== id); next.kept = next.kept.filter((i) => i !== id); }, any(7)];
    if (what === 0) { clean(); next.deleted.push(id); }
    if (what === 1) { clean(); next.hands[id] = "LR"[any(2)]; }
    if (what === 2) { clean(); next.changed[id] = { midi: 40 + any(40) }; }
    if (what === 3) clean();
    if (what === 4) next.added.push(note((side + 1) * 1000 + number++, 21 + any(88), 100 * number, 100 * number + 1));      // none at the same time
    if (what === 5 && next.added.length) next.added.splice(any(next.added.length), 1);
    if (what === 6) { const i = any(6); next.dismissed = next.dismissed.includes(i) ? next.dismissed.filter((d) => d !== i) : [...next.dismissed, i]; }
    return next;
  };
  const says = (edits, id) => JSON.stringify([edits.deleted.includes(id), edits.hands[id], edits.changed[id], edits.added.find((n) => n.id === id)]);
  for (let round = 0; round < 300; round++) {
    const history = new History();
    let now = copyOf({});
    const change = () => { const next = step(now, 0); if (!sameEdits(next, now)) { history.push(now); now = next; } };
    for (let i = any(6); i > 0; i--) change();
    const agreed = now, older = new Set(history.past);
    for (let i = any(6); i > 0; i--) change();
    let theirs = agreed;
    for (let i = any(6); i > 0; i--) theirs = step(theirs, 1);

    const fit = fitting(theirs, agreed), merged = fit(now), here = new Set(difference(agreed, now)), there = new Set(difference(agreed, theirs));
    for (const id of new Set([...here, ...there, ...difference({}, merged)])) {
      assert.equal(says(merged, id), says(here.has(id) ? now : theirs, id), `note ${id} of round ${round}`);
    }
    for (let i = 0; i < 6; i++) {
      const [was, mine, other] = [agreed, now, theirs].map((edits) => edits.dismissed.includes(i));
      assert.equal(merged.dismissed.includes(i), mine !== was ? mine : other);
    }
    const all = steps(history.fitted((set) => fit(set, older.has(set)), merged), merged);
    all.slice(1).forEach((set, i) => {
      const changed = difference(all[i], set);
      assert.ok(!sameEdits(all[i], set), "every step does something");
      for (const id of changed) assert.ok(!there.has(id) || here.has(id), `undoing changes note ${id}, which only the other side has changed (round ${round})`);
    });
  }
});
