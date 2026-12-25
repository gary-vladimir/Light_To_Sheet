// The same song open twice, in two tabs or on two devices: what is corrected
// here and there comes together, and a score is shown with the song it belongs to.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launch, openSong } from "./chrome.mjs";

const { BASE_URL, SONG_ID } = process.env;
const SONG = `${BASE_URL}/api/jobs/${SONG_ID}`;
let browser;

/** Corrections as another device would send them: whatever is there, and this. */
async function elsewhere(edits) {
  const { transcription } = await (await fetch(SONG)).json();
  await fetch(SONG, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ edits: { ...transcription.edits, ...edits } }) });
}
const deleted = async () => (await (await fetch(SONG)).json()).transcription.edits.deleted;
async function onServer(ids, why) {
  for (let i = 0; i < 100; i++) {
    if (JSON.stringify(await deleted()) === JSON.stringify(ids)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.deepEqual(await deleted(), ids, why);
}

/**
 * The song in a tab of its own, where it first has three notes that are easy to hit. With window.offline
 * set, no change gets out; with window.strange, somebody else answers: a list of [status, text].
 */
async function open() {
  const page = await browser.page({ width: 1280, height: 800 });
  await page.before(() => {
    const { fetch } = window;
    window.fetch = async (address, options = {}) => {
      const change = options.method === "PATCH";
      if (change && window.offline) throw new TypeError("Failed to fetch");
      const [status, text] = (change && window.strange?.shift()) || [];
      return status ? new Response(text, { status }) : fetch(address, options);
    };
  });
  await openSong(page, BASE_URL, SONG_ID, { score: false });
  await page.waitFor(() => window.video2notes.roll.notes.length);
  for (let t = 0; (await inSight(page)).length < 3; t += 0.5) {
    assert.ok(t < 30, "there are three such notes at once");
    await page.eval((t) => window.video2notes.player.seek(t), t);
  }
  return page;
}

/** Notes in sight that are easy to hit. */
const inSight = (page) => page.eval(() => {
  const { roll } = window.video2notes, box = roll.canvas.getBoundingClientRect(), g = roll.geometry();
  return roll.notes.map((n) => {
    const top = g.yOf(n.end), y = (top + g.yOf(n.start)) / 2, [left, width] = g.blockX(n.midi), x = left + width / 2;
    return { id: n.id, x: box.left + x, y: box.top + y, good: top > 20 && y < g.laneH - 30 && roll.noteAt(x, y, 0)?.id === n.id };
  }).filter((n) => n.good).sort((a, b) => a.id - b.id);
});
/** Go to this tab, click on a note and take it out. */
async function remove(page, note) {
  await page.cdp("Page.bringToFront");
  await page.click(note);
  assert.equal(await page.eval(() => window.video2notes.roll.selected), note.id);
  await page.key("Delete");
}
const has = (page, id) => page.eval((id) => window.video2notes.roll.notes.some((n) => n.id === id), id);
const said = (page) => page.eval(() => document.querySelector("#said").textContent);
/** What went wrong, except for the answer that says another device was faster. */
const problems = (page) => page.problems.filter((problem) => !/ answered 409$/.test(problem));

/** Until the page knows that everything is saved, and has nothing left over on this device. */
const settled = (page) => page.waitFor((key) => !Object.keys(localStorage).some((name) => name.includes(key)), { args: [`corrections.${SONG_ID}`] });

const clear = () => fetch(SONG, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ edits: {} }) });
before(async () => {
  await clear();
  browser = await launch();
});
after(async () => {
  await browser.close();
  await clear();
});

test("two tabs with the same song: nothing that was corrected in one is lost in the other", async () => {
  const one = await open(), other = await open(), [a, b, c] = await inSight(one);
  await remove(one, a);
  await onServer([a.id]);
  await remove(other, b);
  await onServer([a.id, b.id], "what the first tab had taken out stays out");
  await other.waitFor(() => /^This song was also corrected/.test(document.querySelector("#said").textContent));
  assert.equal(await has(other, a.id), false, "and is gone in the second tab too");
  assert.equal(await other.eval(() => document.querySelector("#fixes-text").textContent), "2 corrections");

  // Undoing is only about what was done in this tab.
  await other.key("z", { meta: true });
  await onServer([a.id]);
  assert.equal(await other.eval(() => document.querySelector("#fixes-undo").getAttribute("aria-disabled")), "true");

  await remove(one, c);
  await onServer([a.id, c.id]);
  await settled(one);
  assert.deepEqual([...problems(one), ...problems(other)], []);
  await one.close();
  await other.close();
});

test("a correction outlives whatever comes back in place of the server's answer", async () => {
  await clear();
  const page = await open(), [a, b] = await inSight(page);
  await page.eval(() => { window.strange = [[404, "<h1>Not Found</h1>"], [200, '{"job_id": "1']]; });
  await remove(page, a);
  await page.waitFor(() => /They are kept here/.test(document.querySelector("#said").textContent));
  await remove(page, b);
  await onServer([a.id, b.id].sort((x, y) => x - y));
  await settled(page);
  assert.deepEqual([await has(page, a.id), await has(page, b.id), await page.eval(() => window.strange.length)], [false, false, 0]);
  assert.deepEqual(problems(page), []);
  await page.close();
});

test("what couldn't be sent is kept, and laid over what has been corrected since", async () => {
  await clear();
  const page = await open(), [a, b] = await inSight(page);
  await page.eval(() => { window.offline = true; });
  await remove(page, a);
  await page.waitFor(() => /^No connection/.test(document.querySelector("#said").textContent));
  await page.close();
  await elsewhere({ deleted: [b.id] });

  const again = await open();
  assert.deepEqual([await has(again, a.id), await has(again, b.id)], [false, false]);
  assert.match(await said(again), /^This song was also corrected/);
  await onServer([a.id, b.id].sort((x, y) => x - y));
  await settled(again);
  assert.deepEqual(problems(again), []);
});

/**
 * Open the song while somebody else changes it: each time this page asks for the score, another
 * one of these metres is chosen just before. Resolves to what the page shows in the end.
 */
async function openWhile(metres) {
  await clear();
  const page = await browser.page({ width: 1280, height: 800 });
  await page.before((song, metres) => {
    const { fetch } = window;
    window.asked = 0;
    window.fetch = async (address, options) => {
      if (/sheet\.musicxml\?version=/.test(address)) {
        window.asked++;
        const settings = { time_signature: metres.shift() };
        if (settings.time_signature) await fetch(song, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ settings }) });
      }
      return fetch(address, options);
    };
  }, SONG, metres);
  await openSong(page, BASE_URL, SONG_ID);
  const shown = await page.eval(() => {
    const { sheet, state } = window.video2notes, { music } = state.job.transcription;
    const drawn = sheet.bars.flatMap((bar) => (bar ? bar.heads : [])).length;
    return { metre: music.time_signature_name, control: document.querySelector("#set-time").value, known: drawn / music.noteheads.length, asked: window.asked };
  });
  shown.said = await said(page);
  assert.deepEqual(problems(page), []);
  await page.close();
  await fetch(SONG, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ settings: {} }) });
  return shown;
}

test("a score that has become another one since the song was fetched is shown with the song as it is now", async () => {
  assert.deepEqual(await openWhile(["2/4"]), { metre: "2/4", control: "2/4", known: 1, asked: 2, said: "" });
  assert.deepEqual(await openWhile(["2/4", "6/8"]), { metre: "6/8", control: "6/8", known: 1, asked: 3, said: "" });
});

test("when it becomes another one again and again, that has an end", async () => {
  const { asked, known } = await openWhile(["2/4", "6/8", "3/4", "2/4", "6/8"]);
  assert.equal(asked, 3);
  assert.ok(known < 1);
});
