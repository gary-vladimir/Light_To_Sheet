// What is printed and saved is the song as it is on the screen, however short the
// time since the last change; and the paper never shows another song's score.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launch, openSong } from "./chrome.mjs";

const { BASE_URL, SONG_ID } = process.env;
const SECOND = "11111111-2222-4333-8444-555555555555";      // the same song, under another number and title
let browser, page;
before(async () => {
  browser = await launch();
  page = await browser.page({ width: 1280, height: 800 });
  await page.before((id, second) => {
    window.printed = [];
    window.print = () => {
      window.dispatchEvent(new Event("beforeprint"));
      window.printed.push(window.video2notes.sheet.xml);
      window.dispatchEvent(new Event("afterprint"));
    };
    window.slow = 0;                        // milliseconds that a change takes to get to the server
    window.hold = null;                     // a promise: scores wait for it
    window.gone = false;                    // scores can't be had
    const fetch = window.fetch.bind(window);
    window.fetch = async (address, options) => {
      const url = String(address.url || address), other = url.includes(second);
      const isScore = url.includes("sheet.musicxml");
      if ((options?.method || address.method) === "PATCH" && window.slow) await new Promise((r) => setTimeout(r, window.slow));
      if (isScore && window.gone) return new Response('{"error": "gone"}', { status: 404, headers: { "Content-Type": "application/json" } });
      if (isScore && window.hold) await window.hold;
      const answer = await fetch(other ? url.replace(second, id) : address, options);
      if (!other || !/json/.test(answer.headers.get("Content-Type"))) return answer;
      return new Response(JSON.stringify({ ...(await answer.json()), job_id: second, title: "The second song" }), { headers: { "Content-Type": "application/json" } });
    };
  }, SONG_ID, SECOND);
  await openSong(page, BASE_URL, SONG_ID);
});
after(() => browser.close());

const engraved = () => page.waitFor(() => document.querySelector("#paper-status").hidden && document.querySelector("#osmd svg"), { timeout: 60000 });
const press = (words) => page.eval((words) => [...document.querySelectorAll("#downloads button")].find((b) => b.textContent.startsWith(words)).click(), words);
const status = () => page.eval(() => ({ shown: !document.querySelector("#paper-status").hidden, says: document.querySelector("#paper-status").textContent }));

test("a new title is on the page that is printed right after it", async () => {
  const before = await page.eval(() => document.querySelector("#song-title").textContent);
  await page.eval(() => { window.slow = 800; });
  await page.eval(() => {
    const title = document.querySelector("#song-title");
    title.focus();
    title.textContent = "Quick Brown Fox";
    title.blur();
  });
  await press("Print");
  await page.waitFor(() => window.printed.length === 1, { timeout: 30000 });
  assert.match(await page.eval(() => window.printed[0]), /Quick Brown Fox/);
  await page.eval((name) => {
    const title = document.querySelector("#song-title");
    title.focus();
    title.textContent = name;
    title.blur();
  }, before);
  await page.waitFor((name) => window.video2notes.state.job.title === name, { args: [before] });
  await engraved();
});

test("so is a setting, and pressing twice prints once", async () => {
  await page.eval(() => {
    window.printed = [];
    const chords = document.querySelector("#set-chords");
    chords.checked = false;
    chords.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await press("Print");
  await press("Print");
  await page.waitFor(() => window.printed.length, { timeout: 30000 });
  await page.sleep(500);
  assert.deepEqual(await page.eval(() => window.printed.map((xml) => /<harmony/.test(xml))), [false]);
  await page.eval(() => { window.slow = 0; document.querySelector("#set-chords").click(); });
  await page.waitFor(() => window.video2notes.state.job.transcription.settings.chord_names);
  await engraved();
});

test("where nothing gets printed the score is as it was before", async () => {
  const strip = () => page.eval(() => [document.querySelectorAll("#osmd svg").length, document.querySelector("#osmd").offsetWidth, document.documentElement.className]);
  const before = await strip();
  await page.eval(() => { window.prints = window.print; window.print = () => { window.asked = true; }; });      // as in an app that can't
  await press("Print");
  await page.waitFor(() => window.asked, { timeout: 30000 });
  assert.deepEqual(await strip(), before);
  await page.eval(() => { window.print = window.prints; });
});

test("so is a correction, and a file has it too", async () => {
  const pitches = (xml) => xml.split("<pitch>").length;
  const before = await page.eval(() => { window.printed = []; window.slow = 800; return window.video2notes.sheet.xml; });
  const spot = await page.eval(() => {
    const { roll, player } = window.video2notes, box = roll.canvas.getBoundingClientRect(), g = roll.geometry();
    const note = roll.notes.find((n) => {
      const [left, width] = g.blockX(n.midi), y = (g.yOf(n.start) + g.yOf(n.end)) / 2;
      return n.start > player.time && y > 20 && y < g.laneH - 10 && roll.noteAt(left + width / 2, y)?.id === n.id;
    });
    const [left, width] = g.blockX(note.midi);
    return { x: box.left + left + width / 2, y: box.top + (g.yOf(note.start) + g.yOf(note.end)) / 2 };
  });
  await page.click(spot);
  await page.key("Delete");
  await press("Print");
  await page.waitFor(() => window.printed.length, { timeout: 30000 });
  assert.ok(pitches(await page.eval(() => window.printed[0])) < pitches(before));
  assert.equal(await page.eval(() => window.video2notes.state.job.transcription.edits.deleted.length), 1);

  await page.key("z", { meta: true });
  await page.eval(() => {
    window.saved = null;
    URL.createObjectURL = (blob) => { window.saved = blob; return "data:,"; };
    HTMLAnchorElement.prototype.click = () => {};
  });
  await press("Download MusicXML");
  await page.waitFor(() => window.saved, { timeout: 30000 });
  assert.equal(pitches(await page.eval(() => window.saved.text())), pitches(before));
  await page.eval(() => { window.slow = 0; });
  await engraved();
});

test("another song's score is not shown under this one's title", async () => {
  await page.eval(() => { window.hold = new Promise((go) => { window.letGo = go; }); });
  await page.eval((id) => { location.hash = id; }, SECOND);
  await page.waitFor(() => document.querySelector("#song-title").textContent === "The second song");
  assert.equal(await page.eval(() => document.querySelectorAll("#osmd svg").length), 0);
  assert.deepEqual(await status(), { shown: true, says: "Engraving…" });
  // Left before it is there.
  await page.eval(() => document.querySelector("#new-video").click());
  await page.eval(() => { window.hold = null; window.letGo(); });
  await page.sleep(300);
  assert.deepEqual(page.problems, []);
});

test("a score that can't be had says so, and can be tried again", async () => {
  await page.eval(() => { window.gone = true; });
  await page.eval((id) => { location.hash = id; }, SECOND);
  await page.waitFor(() => /couldn't be loaded/.test(document.querySelector("#paper-status").textContent), { timeout: 30000 });
  assert.equal((await status()).shown, true);
  await page.eval(() => { window.gone = false; });
  await page.click("#paper-status button");
  await engraved();
  assert.ok(await page.eval(() => window.video2notes.sheet.bars.length > 4));
  page.problems.length = 0;                                  // Chrome mentions the 404
});
