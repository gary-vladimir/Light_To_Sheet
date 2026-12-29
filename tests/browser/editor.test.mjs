// Correcting notes in a real browser: adding what was missed, stretching and
// moving, places to check, undo and redo; by mouse, by keyboard and by finger.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launch, openSong } from "./chrome.mjs";

const { BASE_URL, SONG_ID } = process.env;
let browser, page;

/**
 * Stands between page and server. What is doubtful in a song depends on the song,
 * so here it is always the same: two blocks that were left out, and the fifth note.
 * The server knows nothing of them. With window.refusal set it takes no changes.
 */
function doubtful() {
  const { fetch } = window;
  let dismissed = [], kept = [];
  window.fetch = async (address, options = {}) => {
    if (!/\/api\/jobs\/[\w-]+$/.test(String(address))) return fetch(address, options);
    if (options.method === "PATCH") {
      if (window.refusal) return new Response(JSON.stringify({ error_type: "validation", error: window.refusal }), { status: 400 });
      const body = JSON.parse(options.body);
      if (body.edits) {
        ({ dismissed, kept } = body.edits);
        body.edits = { ...body.edits, dismissed: [], kept: [] };
      }
      options = { ...options, body: JSON.stringify(body) };
    }
    const response = await fetch(address, options);
    if (!response.ok) return response;
    const job = await response.json(), doc = job.transcription, [a, b] = [doc.detected[2], doc.detected[8]];
    const highest = Math.min(12 * Math.floor(doc.keyboard.midi_high / 12), 96);       // the last C of its keyboard
    doc.maybe = [{ midi: highest, start: a.start, end: a.start + 0.5, hand: "R", why: "Smoke hides most of it." },
      { midi: 33, start: b.start, end: b.start + 0.5, hand: "L", why: "faint" }];
    doc.edits = { ...doc.edits, dismissed, kept };
    doc.detected.forEach((n, i) => { n.unsure = i === 4; });
    for (const n of doc.notes) n.unsure = n.id === 4 && !kept.includes(4);
    return new Response(JSON.stringify(job), { status: response.status, headers: { "Content-Type": "application/json" } });
  };
}

const clear = () => fetch(`${BASE_URL}/api/jobs/${SONG_ID}`,
  { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ edits: {} }) });

before(async () => {
  await clear();
  browser = await launch();
  page = await browser.page({ width: 1280, height: 800 });
  await page.before(doubtful);
  await openSong(page, BASE_URL, SONG_ID);
});
after(async () => {
  await browser.close();
  await clear();
});

const text = (selector, on = page) => on.eval((s) => document.querySelector(s).textContent.trim(), selector);
const shown = (selector, on = page) => on.eval((s) => document.querySelector(s).getClientRects().length > 0, selector);
const added = (on = page) => on.eval(() => window.video2notes.roll.notes.filter((n) => n.id >= 1000000));
const noteOf = (id, on = page) => on.eval((id) => window.video2notes.roll.notes.find((n) => n.id === id), id);
/** What is ours to say about a note. (Its track and its colour in the video come from the server.) */
const shape = ({ id, midi, start, end, hand }) => ({ id, midi, start, end, hand });
const time = () => page.eval(() => window.video2notes.player.time);
/** Wait until the server has these corrections and sends them back: test is asked about the document. */
const saved = (test, on = page) => on.waitFor((test) => eval(test)(window.video2notes.state.job.transcription), { args: [String(test)], timeout: 60000 });
/** A key and a moment in window coordinates. */
const place = (midi, t, on = page) => on.eval((midi, t) => {
  const { roll } = window.video2notes, box = roll.canvas.getBoundingClientRect(), g = roll.geometry(), [left, width] = g.blockX(midi);
  return { x: box.left + left + width / 2, y: box.top + g.yOf(t) };
}, midi, t);
/** A white key and a moment in sight, with nothing near them and room for a few keys more on its right. */
const emptySpot = (on = page) => on.eval(() => {
  const { roll } = window.video2notes, box = roll.canvas.getBoundingClientRect(), g = roll.geometry();
  const near = (n, midi, t) => Math.abs(n.midi - midi) < 3 && n.end > t - 0.4 && n.start < t + 1.6;
  for (let y = g.laneH * 0.7; y > g.laneH * 0.4; y -= 5) {
    for (let midi = 84; midi > 40; midi--) {
      const t = g.timeAt(y), [left, width] = g.blockX(midi);
      if (![1, 3, 6, 8, 10].includes(midi % 12) && left > 40 && g.blockX(midi + 6)[0] < g.w - 20 && !roll.notes.some((n) => near(n, midi, t))) return { x: box.left + left + width / 2, y: box.top + y, midi, t };
    }
  }
  return null;
});

/** The middle of a note in sight that can go a few keys up. */
const noteSpot = (on = page) => on.eval(() => {
  const { roll } = window.video2notes, box = roll.canvas.getBoundingClientRect(), g = roll.geometry();
  for (const n of roll.notes) {
    const y = (g.yOf(n.start) + g.yOf(n.end)) / 2, [left, width] = g.blockX(n.midi), x = left + width / 2;
    if (y > 20 && y < g.laneH - 10 && n.midi < roll.high - 4 && roll.noteAt(x, y)?.id === n.id) return { x: box.left + x, y: box.top + y, id: n.id };
  }
  return null;
});

/** The middle of a notehead in sight that stands alone. */
const headSpot = (on = page) => on.eval(() => {
  const { sheet } = window.video2notes, [paper, wrap] = ["#paper", "#paper-wrap"].map((s) => document.querySelector(s).getBoundingClientRect());
  for (const { id, x, y, w, h } of sheet.bars.flatMap((bar) => (bar ? bar.heads : []))) {
    const down = paper.top + y + h / 2;
    if (down > wrap.top + 20 && down < wrap.bottom - 20 && sheet.headsAt(x + w / 2, y + h / 2, 18).length === 1 && sheet.headsOf(id).length === 1) return { x: paper.left + x + w / 2, y: down, id };
  }
  return null;
});
/** A place on the paper that is in sight, in a bar and with no notehead near it. */
const freePaper = (on = page) => on.eval(() => {
  const { sheet } = window.video2notes, [paper, wrap] = ["#paper", "#paper-wrap"].map((s) => document.querySelector(s).getBoundingClientRect());
  for (const bar of sheet.bars.filter(Boolean)) {
    const y = bar.y + bar.h / 2, down = paper.top + y;
    if (down < wrap.top + 20 || down > wrap.bottom - 20) continue;
    for (let x = bar.x + bar.w - 5; x > bar.x; x -= 3) if (!sheet.headsAt(x, y, 19).length) return { x: paper.left + x, y: down };
  }
  return null;
});
const rings = (on = page) => on.eval(() => document.querySelectorAll(".note-ring.picked").length);

test("a click puts a note where one was missed, and the score gets it too", async () => {
  const at = await time();
  await page.key("n");
  assert.equal(await page.eval(() => document.querySelector("#add-notes").getAttribute("aria-pressed")), "true");
  assert.equal(await page.eval(() => document.querySelector("#xray").checked), true, "the video shows where they are missing");
  const spot = await emptySpot();
  await page.click(spot);
  const [note, ...more] = await added();
  assert.equal(more.length, 0);
  assert.equal(note.midi, spot.midi);
  assert.ok(Math.abs(note.start - spot.t) < 0.2 && note.end - note.start > 0.05, `at ${spot.t}: from ${note.start} to ${note.end}`);
  assert.equal(await page.eval(() => window.video2notes.roll.selected), note.id);
  assert.equal(await text("#fixes-text"), "1 correction");

  await page.key("n");
  assert.equal(await page.eval(() => document.querySelector("#xray").checked), false, "and goes when they are all in");
  await saved((doc) => doc.edits.added.length === 1 && doc.notes.some((n) => n.id >= 1000000));
  await page.waitFor((id) => window.video2notes.sheet.bars.some((b) => b && b.heads.some((h) => h.id === id)), { args: [note.id], timeout: 60000 });
  assert.equal(await page.eval(() => window.video2notes.roll.selected), note.id, "it is still picked");
  assert.equal(await time(), at, "and the song is where it was");
});

test("it is stretched by its end, moved by its middle, and named by the keys", async () => {
  const [note] = await added();
  const end = await place(note.midi, note.end);
  await page.drag({ x: end.x, y: end.y + 1 }, { x: end.x, y: end.y - 60 });
  const longer = await noteOf(note.id);
  assert.ok(longer.end > note.end + 0.15, `${note.end} became ${longer.end}`);
  assert.equal(longer.start, note.start);

  const from = await place(longer.midi, (longer.start + longer.end) / 2), to = await place(longer.midi + 5, 0);
  await page.drag(from, { x: to.x, y: from.y });
  assert.equal((await noteOf(note.id)).midi, note.midi + 5);
  assert.equal((await noteOf(note.id)).start, note.start);

  await page.key("ArrowUp");
  await page.key("ArrowUp");
  await page.key("ArrowDown");
  assert.equal((await noteOf(note.id)).midi, note.midi + 6);
  const { hand } = await noteOf(note.id);
  await page.key("h");
  assert.notEqual((await noteOf(note.id)).hand, hand);
});

test("the menu does the same in small steps", async () => {
  const [note] = await added();
  await page.key("Enter");
  assert.ok(await shown("#note-menu"));
  await page.click("[data-step='pitch:-1']");
  await page.click("[data-step='length:1']");
  const now = await noteOf(note.id);
  assert.equal(now.midi, note.midi - 1);
  assert.ok(now.end > note.end);
  assert.ok((await text("#roll-line-text")).startsWith(`${await text("#note-menu-title")}, `), "the line above calls it the same");
  await page.key("Escape");
  assert.ok(!await shown("#note-menu"));
});

test("every step is undone and done again, up to undoing all", async () => {
  const [last] = await added();
  let steps = 0;
  while ((await added()).length && steps < 20) { await page.key("z", { meta: true }); steps++; }
  assert.ok(steps >= 6, `${steps} steps`);
  assert.equal(await shown("#fixes"), false);
  for (let i = 0; i < steps; i++) await page.key("z", { meta: true, shift: true });
  assert.deepEqual((await added()).map(shape), [shape(last)]);

  await page.click("#fixes-more");
  await page.waitFor(() => document.querySelector("#fixes-what").textContent === "1 note added. Saved with the song.");
  await page.click("#fixes-clear");
  assert.equal((await added()).length, 0);
  assert.equal(await page.eval(() => document.activeElement.id), "fixes-undo", "the focus is on what takes that back");
  await page.click("#fixes-undo");
  assert.deepEqual((await added()).map(shape), [shape(last)]);
  await page.click("#fixes-redo");
  await saved((doc) => doc.edits.added.length === 0);
});

test("without a pointer Enter puts one at the playhead", async () => {
  await page.key("n");
  await page.key("Enter");
  const [note, ...more] = await added();
  assert.equal(more.length, 0);
  assert.ok(Math.abs(note.start - await time()) < 0.2, `${note.start} at ${await time()}`);
  await page.key("ArrowRight", { shift: true });
  assert.ok((await noteOf(note.id)).end > note.end);
  await page.key("Escape");
  await page.key("Escape");
  assert.equal(await page.eval(() => document.querySelector("#add-notes").getAttribute("aria-pressed")), "false");
  await page.key("z", { meta: true });
  await page.key("z", { meta: true });
  assert.equal((await added()).length, 0);
});

test("a block of the video that has no note gives it its shape", async () => {
  await page.waitFor(() => window.video2notes.roll.image, { timeout: 30000 });
  // Every note in turn, as if it had been missed.
  const off = await page.eval(async (address) => {
    const { blockAt } = await import(address), { roll } = window.video2notes;
    roll.setXray(true);
    const read = roll.notes.slice(0, 60).map((n) => {
      const block = blockAt(n.midi, (n.start + n.end) / 2, roll.notes.filter((other) => other !== n));
      return block ? Math.max(Math.abs(block.start - n.start), Math.abs(block.end - n.end)) : 9;
    });
    roll.setXray(false);
    return read;
  }, await page.module("underneath.js"));
  assert.ok(off.length > 10 && off.filter((s) => s < 0.06).length >= off.length * 0.9, `off by ${off.map((s) => s.toFixed(2)).join(", ")}`);
});

test("a note picked in the score has the same menu", async () => {
  await page.waitFor(() => document.querySelector("#paper-status").hidden && !window.video2notes.sheet.bars.some((b) => b && b.heads.some((h) => h.id >= 1000000)), { timeout: 60000 });
  await page.click("#fix-mode");
  const head = await headSpot(), was = shape(await noteOf(head.id));
  await page.click(head);
  assert.ok(await shown("#note-menu"));
  assert.equal(await rings(), 1);
  const plus = await page.box("[data-step='pitch:1']"), there = { x: plus.x + plus.w / 2, y: plus.y + plus.h / 2 };
  for (let i = 1; i <= 3; i++) {
    await page.click(there);
    assert.equal((await noteOf(head.id)).midi, was.midi + i);
  }
  // Engraved again: the note stands somewhere else, and the menu is where it was.
  await page.waitFor((id, midi) => window.video2notes.sheet.headsOf(id).some((h) => h.midi === midi), { args: [head.id, was.midi + 3], timeout: 60000 });
  assert.deepEqual(await page.box("[data-step='pitch:1']"), plus);
  assert.equal(await rings(), 1);
  await page.click("#note-as-read");
  // (Where both hands have one colour, the pitch decides about the hand, and the server says which.)
  await page.waitFor((id, was) => {
    const note = window.video2notes.roll.notes.find((n) => n.id === id);
    return Object.keys(was).every((key) => note[key] === was[key]);
  }, { args: [head.id, was], timeout: 60000 });

  // Escape: first the menu, then the note, then correcting.
  const state = () => page.eval(() => [!document.querySelector("#note-menu").hidden, window.video2notes.roll.selected !== null, !document.querySelector("#fix-bar").hidden]);
  const states = [await state()];
  for (let i = 0; i < 3; i++) { await page.key("Escape"); states.push(await state()); }
  assert.deepEqual(states, [[true, true, true], [false, true, true], [false, false, true], [false, false, false]]);
  assert.equal(await page.eval(() => document.activeElement.id), "fix-mode");
});

test("where a note is missing in the score, the way leads to the piano roll and back", async () => {
  await page.click("#tab-sheet");
  await page.click("#fix-mode");
  assert.equal(await shown("#fix-offer"), false);
  await page.click(await freePaper());
  assert.ok(await shown("#fix-offer"));
  const there = await time();
  await page.click("#fix-add");
  assert.equal(await page.eval(() => document.querySelector("#add-notes").getAttribute("aria-pressed")), "true");
  assert.ok(Math.abs(await time() - there) < 0.01, "at the same place");
  await page.click(await emptySpot());
  assert.equal((await added()).length, 1);
  for (let i = 0; i < 3 && await shown("#roll"); i++) await page.key("Escape");             // its menu, the note, adding
  assert.equal(await shown("#roll"), false, "back in the score");
  assert.ok(await shown("#fix-bar"), "and still correcting");
  await page.key("z", { meta: true });
  await saved((doc) => doc.edits.added.length === 0);
  // Whoever ends correcting while adding isn't correcting afterwards.
  await page.click(await freePaper());
  await page.click("#fix-add");
  await page.click("#fix-done");
  await page.click("#add-notes");
  await page.sleep(100);
  assert.deepEqual([await shown("#roll"), await shown("#fix-bar")], [false, false]);
  await page.click("#tab-both");
});

test("the notes of the score can be reached without a pointer", async () => {
  const selected = () => page.eval(() => window.video2notes.roll.selected);
  await page.key("Home");
  await page.eval(() => document.querySelector("#fix-mode").focus());
  await page.key("Enter");
  const first = await selected();
  assert.notEqual(first, null, "it begins with the first one from here on");
  await page.key(".");
  const second = await selected();
  assert.notEqual(second, first);
  await page.key("Delete");
  assert.equal(await noteOf(second), undefined);
  assert.equal(await selected(), null);
  await page.key(".");
  const third = await selected();
  assert.ok(third !== null && third !== second && third !== first, "it goes on after the one that was removed");
  await page.key(",");
  assert.equal(await selected(), first);
  await page.key("Enter");
  assert.ok(await page.eval(() => document.querySelector("#note-menu").contains(document.activeElement)));
  for (let i = 0; i < 3; i++) await page.key("Escape");
  assert.equal(await page.eval(() => document.querySelector("#fix-mode").getAttribute("aria-pressed")), "false");
  await page.key("z", { meta: true });
  assert.ok(await noteOf(second));
});

test("undo and the count are there once, wherever one works", async () => {
  const where = () => page.eval(() => ["#fixes-undo", "#fixes"].map((s) => (document.querySelector(s).getClientRects().length ? document.querySelector(s).closest(".pane-bar").id : "")).join(" "));
  await page.click("#fixes-undo");
  await page.click("#fixes-redo");
  await page.click("#tab-sheet");
  await page.click("#fix-mode");
  const stood = await page.box("#fixes-undo"), head = await headSpot();
  await page.click(head);
  await page.key("Delete");
  assert.equal(await where(), "fix-bar fix-bar");
  assert.equal(await text("#fixes-text"), "1 correction");
  assert.deepEqual(await page.box("#fixes-undo"), stood, "what comes in with the first one moves nothing");
  await page.click("#fix-done");
  assert.equal(await where(), "sheet-bar sheet-bar", "it can still be undone");
  await page.click("#fixes-undo");
  assert.ok(await noteOf(head.id));
  await page.click("#tab-both");
  assert.equal(await where(), "roll-bar ");
});

test("doubtful places are asked about one after the other", async () => {
  assert.equal(await text("#doubts-count"), "3 places to check");
  await page.key("Home");
  await page.click("#doubts-open");
  assert.match(await text("#check-what"), /^C\d, right hand.*Smoke hides most of it\.$/);
  await page.key("y");
  assert.deepEqual((await added()).map((n) => n.midi), [await page.eval(() => window.video2notes.state.job.transcription.maybe[0].midi)]);
  await page.key("y");                                  // the note that isn't sure stays
  assert.match(await text("#check-what"), /^A1, left hand, bar \d+\.$/);
  await page.key("n");
  assert.equal(await shown("#check-card"), false);
  assert.equal(await shown("#doubts-open"), false);
  assert.equal(await text("#said"), "All places are checked.");
  await saved((doc) => doc.edits.dismissed.length === 1 && doc.edits.kept.length === 1 && doc.edits.added.length === 1);

  for (let i = 0; i < 3; i++) await page.key("z", { meta: true });
  assert.equal(await text("#doubts-count"), "3 places to check");
  await saved((doc) => doc.edits.added.length === 0);
});

test("whoever sees only the score hears of them, and nothing goes on out of sight", async () => {
  const on = (selector) => page.eval((s) => document.querySelector(s).getAttribute("aria-pressed"), selector);
  assert.equal(await shown("#places"), false, "the bar above the roll says it");
  await page.click("#tab-sheet");
  assert.equal(await text("#places"), "The video wasn't clear in 3 places. Check them");
  await page.click("#places-check");
  assert.ok(await shown("#check-card"));
  assert.equal(await shown("#places"), false);
  await page.click("#tab-sheet");
  await page.waitFor(() => !document.querySelector("#check-card").getClientRects().length);
  await page.key("y");
  assert.equal((await added()).length, 0, "nobody was asked any more");

  await page.key("n");
  assert.equal(await on("#add-notes"), "true");
  assert.ok(await shown("#roll"));
  await page.key("n");
  assert.equal(await shown("#roll"), false, "as it was before");
  assert.equal(await page.eval(() => document.activeElement.id), "paper-wrap");
  await page.key("n");
  await page.click("#tab-sheet");
  await page.waitFor(() => document.querySelector("#add-notes").getAttribute("aria-pressed") === "false");
  await page.click("#places-later");
  assert.equal(await shown("#places"), false);
  await page.click("#tab-both");
  assert.ok(await shown("#doubts-open"), "that is still there");
});

test("what the server refuses goes back, and it says why", async () => {
  await page.eval(() => { window.refusal = "That note is too long."; });
  const id = await page.eval(() => {
    const { roll, player } = window.video2notes, note = roll.notes[3];
    player.seek(note.start - 0.5);
    roll.select(note.id);
    roll.canvas.focus();
    return note.id;
  });
  await page.key("Delete");
  assert.equal(await noteOf(id), undefined);
  await page.waitFor(() => /^That/.test(document.querySelector("#said").textContent));
  assert.equal(await text("#said"), "That couldn't be saved, so it is back as it was. That note is too long.");
  assert.ok(await noteOf(id));
  await page.eval(() => { window.refusal = ""; });
});

test("notes awaited while practising keep their colour in the score, whatever is corrected", async () => {
  const tinted = () => page.eval(() => {
    const { player, sheet } = window.video2notes, next = Math.min(...player.notes.filter((n) => n.hand === "R" && n.start > player.time - 0.05).map((n) => n.start));
    return sheet.bars.flatMap((bar) => (bar ? bar.heads : [])).filter((h) => h.el.dataset.tint && Math.abs(window.video2notes.roll.notes.find((n) => n.id === h.id)?.start - next) < 0.05).map((h) => [h.id, h.el.dataset.tint]);
  });
  await page.key("Home");
  await page.click("#practice-open");
  await page.waitFor(() => window.video2notes.sheet.marks.awaited.size > 0);
  const awaited = await tinted();
  assert.ok(awaited.length > 0);
  const later = await page.eval(() => window.video2notes.roll.notes.findLast((n) => n.hand === "R").id);
  await page.eval(async (corrections, edits, id) => {
    const { correct, now } = await import(corrections), { remove } = await import(edits);
    correct(remove(now.edits, id));
  }, await page.module("corrections.js"), await page.module("edits.js"), later);
  assert.deepEqual(await tinted(), awaited, "right after it");
  await saved((doc) => doc.edits.deleted.length === 1);
  await page.waitFor((id) => document.querySelector("#paper-status").hidden && !window.video2notes.sheet.headsOf(id).length, { args: [later], timeout: 60000 });
  assert.deepEqual(await tinted(), awaited, "in the new score");
  await page.click("#fix-mode");
  assert.deepEqual(await tinted(), awaited, "while notes are corrected");
  await page.click("#fix-done");
  assert.deepEqual(await tinted(), awaited, "and after that");
  await page.click("#practice-done");
  assert.deepEqual(await tinted(), []);
  await page.key("z", { meta: true });
  await saved((doc) => doc.edits.deleted.length === 0);
  // Some songs begin with silence: on to where there are notes in sight.
  await page.eval(() => { const { player, roll } = window.video2notes; player.seek(roll.notes[3].start - 0.5); });
});

test("the menu stays under the pointer while its note is changed", async () => {
  const places = () => page.eval(() => [...document.querySelectorAll("#note-menu button")].map((button) => {
    const { x, y } = button.getBoundingClientRect();
    return `${button.id || button.dataset.step} ${Math.round(x)} ${Math.round(y)}`;
  }));
  for (const [width, height] of [[1440, 900], [1024, 768], [768, 1024]]) {
    await page.size({ width, height });
    await page.click("#tab-both");
    await page.sleep(300);
    const note = await noteSpot(), { midi, start } = await noteOf(note.id);
    await page.click(note);
    assert.equal(await page.eval(() => document.querySelector("#note-as-read").getAttribute("aria-disabled")), "true", "nothing to put back yet");
    const stood = await places(), { x, y, w, h } = await page.box("[data-step='pitch:1']");
    for (let i = 1; i <= 3; i++) {
      await page.click({ x: x + w / 2, y: y + h / 2 });
      await page.waitFor(() => window.video2notes.roll.goal === null);
      const now = await noteOf(note.id);
      // (Its end may differ for now: another note on that key ends it.)
      assert.deepEqual([now.midi, now.start], [midi + i, start], `press ${i} at ${width}`);
      assert.deepEqual(await places(), stood, `after press ${i} at ${width}`);
    }
    await page.click("#note-as-read");
    assert.equal((await noteOf(note.id)).midi, midi);
    assert.deepEqual(await places(), stood);
    await page.click("#note-done");
  }
  await page.size({ width: 1280, height: 800 });
});

test("the arrows scroll the score while it has the focus", async () => {
  const note = await noteSpot(), { midi } = await noteOf(note.id);
  await page.click(note);
  await page.key("Escape");
  await page.eval(() => document.querySelector("#paper-wrap").focus());
  await page.key("ArrowDown");
  assert.equal((await noteOf(note.id)).midi, midi);
  await page.eval(() => document.querySelector("#roll").focus());
  await page.key("ArrowDown");
  assert.equal((await noteOf(note.id)).midi, midi - 1);
  await page.key("z", { meta: true });
  await page.key("Escape");
});

test("asked by keyboard, the question has the focus, and one answer too many does nothing", async () => {
  await page.eval(() => document.querySelector("#doubts-open").focus());
  await page.key("Enter");
  assert.equal(await page.eval(() => document.activeElement.id), "check-yes");
  for (let i = 0; i < 4; i++) await page.key("n");
  assert.equal(await shown("#check-card"), false);
  assert.equal(await page.eval(() => document.querySelector("#add-notes").getAttribute("aria-pressed")), "false");
  assert.equal(await page.eval(() => document.activeElement.id), "roll", "the focus isn't lost");
  for (let i = 0; i < 3; i++) await page.key("z", { meta: true });
  assert.equal(await text("#doubts-count"), "3 places to check");
});

test("on a phone a finger adds and stretches, and the menu lies below", async () => {
  const phone = await browser.page({ width: 375, height: 812, mobile: true });
  await phone.before(doubtful);
  await openSong(phone, BASE_URL, SONG_ID);
  const count = (n) => phone.waitFor((n) => window.video2notes.roll.notes.filter((n) => n.id >= 1000000).length === n, { args: [n] });
  await phone.tap("#tab-roll");
  await phone.waitFor(() => document.querySelector("#add-notes").getClientRects().length);
  await phone.tap("#add-notes");
  await phone.waitFor(() => document.querySelector("#add-notes").getAttribute("aria-pressed") === "true");
  const spot = await emptySpot(phone);
  // Two fingers move the song, also when the second one is late and a note has begun to show.
  const touch = (type, ...touchPoints) => phone.cdp("Input.dispatchTouchEvent", { type, touchPoints });
  const second = { x: spot.x - 60, y: spot.y };
  await touch("touchStart", spot);
  await count(1);
  await touch("touchStart", spot, second);
  await count(0);
  await touch("touchEnd");

  await phone.swipe(spot, { x: spot.x, y: spot.y - 120 });
  await count(1);
  const [note] = await added(phone);
  assert.equal(note.midi, spot.midi);
  assert.ok(note.end - note.start > 0.35, `from ${note.start} to ${note.end}`);
  await phone.waitFor(() => document.querySelector("#note-menu").getClientRects().length);
  const menu = await phone.box("#note-menu");
  assert.ok(menu.x === 0 && menu.w === 375 && menu.y + menu.h === 812 && menu.h < 220, JSON.stringify(menu));
  // Past the edge of what is showing: the picture goes along, and where the keyboard ends it grows.
  const last = await phone.eval(() => window.video2notes.roll.high);
  const outside = await phone.eval((id, steps) => {
    const { roll } = window.video2notes, button = document.querySelector("[data-step='pitch:1']"), missing = [];
    for (let i = 0; i < steps; i++) {
      button.click();
      const n = roll.notes.find((n) => n.id === id), g = roll.geometry(), [left, width] = g.blockX(n.midi);
      if (left < 0 || left + width > g.w) missing.push(n.midi);
    }
    return missing;
  }, note.id, last + 3 - note.midi);
  assert.deepEqual(outside, []);
  assert.equal((await noteOf(note.id, phone)).midi, Math.min(last + 3, 108));

  await phone.tap("#note-remove");
  await count(0);
  await phone.tap("#fixes-undo");
  await count(1);
  await saved((doc) => doc.edits.added.length === 1, phone);

  // What is asked about stands well in sight, above the card that asks.
  await phone.eval(() => window.video2notes.player.seek(window.video2notes.player.start));
  await phone.tap("#doubts-open");
  await phone.sleep(700);
  assert.match(await text("#check-what", phone), /^C\d/);
  const seen = await phone.eval(() => {
    const { roll, state } = window.video2notes, [{ midi, start }] = state.job.transcription.maybe, g = roll.geometry(), [left, width] = g.blockX(midi);
    return { left, right: g.w - left - width, above: g.yOf(start), below: document.querySelector("#check-card").getBoundingClientRect().top - roll.canvas.getBoundingClientRect().top - g.yOf(start) };
  });
  assert.ok(seen.left >= 0 && seen.right >= 0 && seen.above > 150 && seen.below > 60, JSON.stringify(seen));
  // The finger leaves no highlight behind: the next question would look answered.
  const first = await text("#check-what", phone);
  await phone.tap("#check-later");
  await phone.waitFor((first) => document.querySelector("#check-what").textContent !== first, { args: [first] });
  const [pressed, other] = await phone.eval(() => ["#check-later", "#check-no"].map((s) => getComputedStyle(document.querySelector(s)).backgroundColor));
  assert.equal(pressed, other);
  await phone.tap("#check-done");

  // The same menu for the notes of the score. What it covers can't be reached with the Tab key either.
  await phone.eval(() => localStorage.clear());          // that the places can wait was said in the other window
  await phone.tap("#tab-sheet");
  await phone.waitFor(() => window.video2notes.sheet.bars.some((b) => b && b.heads.length) && document.querySelector("#paper-status").hidden, { timeout: 60000 });
  await phone.tap("#fix-mode");
  const head = await headSpot(phone);
  await phone.tap(head);
  await phone.waitFor(() => document.querySelector("#note-menu").getClientRects().length);
  assert.equal(await phone.eval(() => window.video2notes.roll.selected), head.id);
  const { y, w } = await phone.box("#note-menu"), ring = await phone.box(".note-ring.picked");
  assert.ok(w === 375 && ring.y + ring.h < y, `the note at ${ring.y} is above the menu at ${y}`);
  assert.equal(await phone.eval(() => document.querySelector("#transport").inert), true);
  await phone.tap("#note-done");
  assert.equal(await phone.eval(() => document.querySelector("#transport").inert), false);
  // Away to add one, or to check a place, and back to correcting.
  await phone.tap(await freePaper(phone));
  for (const [there, back] of [["#fix-add", "#add-notes"], ["#places-check", "#check-done"]]) {
    await phone.tap(there);
    await phone.waitFor(() => !document.querySelector("#fix-bar").getClientRects().length);
    assert.ok(await shown("#roll", phone));
    await phone.tap(back);
    await phone.waitFor(() => document.querySelector("#fix-bar").getClientRects().length);
  }
  // With every place checked there is room for the count, and what it unfolds stays within the window.
  const unfolds = async (bar, width) => {
    await phone.waitFor((bar) => document.querySelector(`${bar} #fixes`)?.getClientRects().length, { args: [bar] });
    await phone.tap("#fixes-more");
    const { x, w } = await phone.box("#fixes-panel");
    assert.ok(x >= 0 && x + w <= width, `${bar}: from ${x} to ${x + w} of ${width}`);
    await phone.tap("#fixes-more");
  };
  await phone.tap("#places-check");
  for (let i = 0; i < 3; i++) await phone.tap("#check-no");
  await unfolds("#fix-bar", 375);
  await phone.tap("#tab-roll");
  await unfolds("#roll-bar", 375);
  // In a wider window there is also room for it beside a place that is still to be checked.
  await phone.tap("#fixes-undo");
  for (const width of [527, 580, 620]) {
    await phone.size({ width, height: 812, mobile: true });
    assert.ok(await shown("#doubts-open", phone));
    await unfolds("#roll-bar", width);
  }
  assert.deepEqual(phone.problems, []);
  await phone.close();
});

test("nothing went wrong on the way", () => assert.deepEqual(page.problems, []));
