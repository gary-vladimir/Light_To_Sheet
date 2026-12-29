// The studio in a real browser: opening a song, playing, correcting, re-notating.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launch, openSong } from "./chrome.mjs";

const { BASE_URL, SONG_ID } = process.env;
let browser, page;
before(async () => {
  browser = await launch();
  page = await browser.page({ width: 1280, height: 800 });
  await openSong(page, BASE_URL, SONG_ID);
});
after(() => browser.close());

const text = (selector) => page.eval((s) => document.querySelector(s).textContent, selector);
const engraved = () => page.waitFor(() => document.querySelector("#paper-status").hidden && !document.querySelector(".busy"));
/** A point on a note of the roll, in window coordinates. */
const noteSpot = (skip = null) => page.eval((skip) => {
  const roll = window.video2notes.roll, box = roll.canvas.getBoundingClientRect(), g = roll.geometry();
  for (const n of roll.notes) {
    const y = (g.yOf(n.start) + g.yOf(n.end)) / 2, [left, width] = g.blockX(n.midi), x = left + width / 2;
    if (n.id !== skip && y > 20 && y < g.laneH - 10 && roll.noteAt(x, y)?.id === n.id) return { x: box.left + x, y: box.top + y, id: n.id, hand: n.hand };
  }
  return null;
}, skip);

test("a song opens with its score and roll", async () => {
  const seen = await page.eval(() => ({ notes: window.video2notes.roll.notes.length, bars: window.video2notes.sheet.bars.length,
    heads: window.video2notes.sheet.bars.flatMap((b) => (b ? b.heads : [])).length }));
  assert.ok(seen.notes > 20 && seen.bars > 4);
  assert.ok(seen.heads >= seen.notes, "every note has a head that can be pointed at");
});

test("it plays, pauses and jumps", async () => {
  await page.eval(() => document.activeElement.blur());
  await page.key(" ");
  await page.waitFor(() => window.video2notes.player.time > window.video2notes.player.start + 0.3);
  await page.key(" ");
  assert.equal(await page.eval(() => window.video2notes.player.playing), false);
  await page.key("Home");
  await page.key("ArrowRight");
  assert.ok(Math.abs(await page.eval(() => window.video2notes.player.time - window.video2notes.player.start) - 2) < 0.01);
  await page.key("l");
  assert.equal(await page.eval(() => window.video2notes.player.loop.length), 2);
  await page.key("l");
  assert.equal(await page.eval(() => window.video2notes.player.loop), null);
});

test("a note moves to the other hand and back", async () => {
  const note = await noteSpot();
  await page.click(note);
  await page.click("#note-hand");
  await page.waitFor((id, hand) => window.video2notes.roll.notes.find((n) => n.id === id).hand !== hand, { args: [note.id, note.hand] });
  await engraved();
  assert.match(await text("#fixes-text"), /^1 correction$/);
  await page.eval(() => document.activeElement.blur());
  await page.key("z", { meta: true });
  await page.waitFor((id, hand) => window.video2notes.roll.notes.find((n) => n.id === id).hand === hand, { args: [note.id, note.hand] });
  await engraved();
});

test("the score is written anew in another metre", async () => {
  const change = (value) => page.eval((v) => {
    const select = document.querySelector("#set-time");
    select.value = v;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);
  await change("3/4");
  await page.waitFor(() => window.video2notes.state.job.transcription.music.time_signature_name === "3/4");
  await engraved();
  await page.click("#reset-notation");
  await page.waitFor(() => !window.video2notes.state.job.transcription.settings.time_signature);
  await engraved();
});

test("settings changed in quick succession build on each other", async () => {
  const settings = () => page.eval(() => window.video2notes.state.job.transcription.settings);
  await page.eval(() => {
    const change = (id, set) => {
      const el = document.querySelector(id);
      set(el);
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };
    change("#set-chords", (el) => { el.checked = false; });
    change("#set-time", (el) => { el.value = "3/4"; });
    for (let i = 0; i < 2; i++) document.querySelector("[data-shift='1']").click();
  });
  await page.waitFor(() => !document.querySelector("#notation").classList.contains("busy"), { timeout: 60000 });
  const { chord_names, time_signature, downbeat_shift } = await settings();
  assert.deepEqual({ chord_names, time_signature, downbeat_shift }, { chord_names: false, time_signature: "3/4", downbeat_shift: 2 });
  await page.eval(() => document.querySelector("#reset-notation").click());
  await page.waitFor(() => !window.video2notes.state.job.transcription.settings.time_signature, { timeout: 60000 });
  await engraved();
});

test("a song without its video takes nothing from the one that is opened next", async () => {
  const offered = await page.eval(async (studio) => {
    const { openJob, state } = await import(studio), { job } = state, { fetch } = window;
    let answer;
    window.fetch = async (address, options) => {
      if (!String(address).includes("/another/")) return fetch(address, options);
      if (String(address).endsWith("/roll.jpg")) await new Promise((done) => { answer = done; });
      return new Response("", { status: 404 });
    };
    const wait = (ms) => new Promise((done) => setTimeout(done, ms));
    openJob({ ...job, job_id: "another" });
    while (!answer) await wait(10);
    openJob(job);
    answer();
    await wait(200);
    window.fetch = fetch;
    return !document.querySelector("#xray").disabled;
  }, await page.module("studio.js"));
  assert.ok(offered);
  await engraved();
});

test("how it was read is told in the studio, and nowhere else", async () => {
  await page.eval(() => {                                // the picture for it takes its time
    const { fetch } = window;
    window.fetch = async (address, options) => {
      const answer = await fetch(address, options);
      if (String(address).endsWith("/keyboard.jpg")) await new Promise((done) => { window.arrive = done; });
      return answer;
    };
  });
  const ask = async () => {
    await page.click("#song-more");
    await page.click("#how-read");
    await page.waitFor(() => window.arrive);
  };
  const told = () => page.eval(() => document.querySelector("#keyboard-dialog").open);
  await ask();
  await page.eval(() => { window.arrive(); window.arrive = null; });
  await page.waitFor(() => document.querySelector("#keyboard-dialog").open && document.querySelector("#keyboard-img").naturalWidth);
  assert.match(await text("#keyboard-text"), /^Found \d+ keys, /);
  await page.key("Escape");
  assert.equal(await told(), false);

  await ask();
  await page.click("#new-video");
  await page.eval(() => window.arrive());
  await page.sleep(300);
  assert.equal(await told(), false, "the song isn't open any more");
});

test("nothing went wrong on the way", () => assert.deepEqual(page.problems, []));
