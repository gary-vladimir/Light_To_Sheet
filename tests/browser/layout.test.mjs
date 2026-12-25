// The room in the studio: how much of it the music gets, on a desk and on a
// phone, and how the score follows the playhead.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { launch, openSong } from "./chrome.mjs";

const { BASE_URL, SONG_ID } = process.env;
const folder = mkdtempSync(join(tmpdir(), "v2n-print-"));
let browser, page;
before(async () => { browser = await launch(); });
after(async () => { await browser.close(); rmSync(folder, { recursive: true, force: true }); });

/** Open the song on a device of its own. What an earlier one has remembered is still there. */
async function open(size) {
  page = await browser.page(size);
  await openSong(page, BASE_URL, SONG_ID, { score: false });
  await ready();
}
const ready = () => page.waitFor(() => window.video2notes?.sheet.measureTimes.length && document.querySelector("#scene-studio:not([hidden])"));
const again = async () => { await page.reload(); await ready(); };
/** Wait for a score that fits the paper as it is now. */
const engraved = () => page.waitFor(() => {
  const { drawing } = window.video2notes.sheet, spare = drawing && document.querySelector("#osmd").clientWidth - drawing.width;
  return drawing && spare >= 0 && spare < 12 && document.querySelector("#paper-status").hidden;
}, { timeout: 40000 });

/** Which panes can be seen. */
const showing = () => page.eval(() => ["roll", "sheet"].filter((name) => document.querySelector(`#${name}-pane`).offsetWidth).join(" and "));

/** Whether the playhead is where the paper can be seen, and how far that is scrolled. */
const playhead = () => page.eval(() => {
  const paper = document.querySelector("#paper-wrap"), room = paper.getBoundingClientRect();
  const line = document.querySelector("#playhead").getBoundingClientRect();
  return { seen: line.height > 0 && line.top > room.top - 20 && line.bottom < room.bottom + 20, top: Math.round(paper.scrollTop) };
});
/** Wait until the paper has come to rest, with the playhead in view or out of sight. Resolves with how far it is scrolled. */
async function resting({ seen }) {
  await page.eval(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));       // has it set off?
  let before = null;
  for (const end = Date.now() + 8000; Date.now() < end; await page.sleep(120)) {
    const now = await playhead();
    if (now.seen === seen && before === now.top) return now.top;
    before = now.top;
  }
  throw new Error(`The playhead ${seen ? "never came into view" : "never left the view"}.`);
}
const arrived = () => resting({ seen: true });
/** Go to a bar, given as a part of the song. */
const jump = (part) => page.eval((p) => {
  const times = window.video2notes.sheet.measureTimes;
  window.video2notes.player.seek(times[Math.floor((times.length - 2) * p)] + 0.05);
}, part);

/** Print, and see to it that what comes out are the pages of the score. */
async function print() {
  await page.eval(() => addEventListener("beforeprint", () => { window.pages = document.querySelectorAll("#osmd svg").length; }, { once: true }));
  await page.pdf(join(folder, "score.pdf"));
  await page.waitFor(() => !document.documentElement.classList.contains("printing"));
  const printed = readFileSync(join(folder, "score.pdf"), "latin1").match(/\/Type\s*\/Page\b/g).length;
  assert.ok(printed > 0);
  assert.equal(printed, await page.eval(() => window.pages), "each page of the score is one of paper");
  await page.media({ print: true });
  assert.equal(await page.eval(() => getComputedStyle(document.documentElement).colorScheme), "light", "white margins");
  await page.media();
}
/** The buttons that can be seen in a part of the page, by their ids. */
const buttons = (part) => page.eval((part) => [...document.querySelectorAll(`${part} button`)].filter((el) => el.offsetWidth).map((el) => el.id), part);
/** What the help says, how far it is scrolled and whether its heading has the focus. */
const help = () => page.eval(() => {
  const dialog = document.querySelector("#help-dialog");
  return { text: dialog.innerText, top: dialog.scrollTop, begun: document.activeElement.id === "help-title" };
});
const fine = () => { assert.deepEqual(page.problems, []); return page.close(); };

describe("on a desk", () => {
  before(() => open({ width: 1280, height: 800 }));
  after(fine);

  test("piano roll, both or the score: the choice is remembered", async () => {
    assert.equal(await showing(), "roll and sheet");
    await page.key("v");
    assert.equal(await showing(), "sheet");
    await page.key("v");
    assert.equal(await showing(), "roll");
    await again();
    assert.equal(await showing(), "roll");
  });

  test("the score is engraved when it can be seen, and not twice", async () => {
    await page.waitFor(() => window.opensheetmusicdisplay);
    await page.sleep(200);
    assert.equal(await page.eval(() => document.querySelectorAll("#osmd svg").length), 0, "only the piano roll is showing");
    await page.eval(() => {
      const { sheet } = window.video2notes, engrave = sheet._engrave;
      window.engravings = 0;
      sheet._engrave = function () { window.engravings++; engrave.call(this); };
    });
    for (const view of ["both", "sheet", "roll", "both", "sheet", "both"]) {
      await page.click(`#tab-${view}`);
      if (view !== "roll") await engraved();
    }
    await page.click("#notation-more");
    await page.click("#notation-more");
    await page.sleep(400);
    assert.equal(await page.eval(() => window.engravings), 2, "one for each width");
  });

  test("it prints as pages, and nothing has moved afterwards", async () => {
    await jump(0.8);
    const top = await arrived();
    await print();
    const now = await arrived();
    assert.ok(Math.abs(now - top) <= 1, `${top} -> ${now}`);
  });

  test("the divider moves by mouse and by keyboard, and stays there", async () => {
    const share = async () => Math.round((await page.box("#roll-pane")).w / 12.8);
    const time = await page.eval(() => window.video2notes.player.time);
    await page.drag("#divider", { x: 1280 * 0.6, y: 400 });
    assert.equal(await share(), 60);
    await page.key("ArrowLeft");
    assert.equal(await share(), 58);
    assert.equal(await page.eval(() => window.video2notes.player.time), time, "the arrows didn't jump in the song");
    await again();
    assert.equal(await share(), 58);
  });

  test("the space bar plays, also after a click on a button", async () => {
    const now = () => page.eval(() => [window.video2notes.player.playing, document.querySelector("#loop").getAttribute("aria-pressed")]);
    await page.click("#loop");
    await page.key(" ");
    await page.waitFor(() => window.video2notes.player.playing);
    assert.deepEqual(await now(), [true, "true"]);
    await page.key(" ");
    assert.deepEqual(await now(), [false, "true"]);
    await page.key("Tab");
    await page.key("Tab", { shift: true });
    await page.key(" ");
    assert.deepEqual(await now(), [false, "false"], "but it presses the button one has gone to with Tab");
  });

  test("only who comes by keyboard sees a frame around the notes", async () => {
    const framed = (id) => page.eval((id) => {
      const el = document.querySelector(id);
      return [el === document.activeElement, getComputedStyle(el).outlineStyle !== "none"];
    }, id);
    for (const id of ["#paper-wrap", "#roll"]) {
      const { x, y, w, h } = await page.box(id);
      await page.click({ x: x + w / 2, y: y + h - 12 });
      await page.key("Home");
      assert.deepEqual(await framed(id), [true, false], id);
      await page.key("Tab");
      await page.key("Tab", { shift: true });
      assert.deepEqual(await framed(id), [true, true], id);
    }
  });

  test("the help opens at its top, every time: first what can be done, then the keys", async () => {
    await page.size({ width: 1280, height: 500 });                     // too low for all of it
    for (const open of [() => page.key("?"), () => page.click("#help-open")]) {
      await open();
      const { text, top, begun } = await help();
      assert.match(text, /^Help\s+Click a note in the piano roll/);
      assert.match(text, /Keys[^]*Loop/);
      assert.deepEqual([top, begun], [0, true]);
      assert.ok(await page.eval(() => { const el = document.querySelector("#help-dialog"); el.scrollTo(0, 9999); return el.scrollTop; }) > 0);
      await page.key("Escape");
    }
    await page.size({ width: 1280, height: 800 });
  });
});

describe("on a phone", () => {
  before(() => open({ width: 375, height: 812, mobile: true }));
  after(fine);

  test("nearly all of the screen is paper, or piano roll", async () => {
    assert.equal(await showing(), "sheet", "whatever a desk shows");
    for (const [width, height, least] of [[375, 812, 560], [812, 375, 280]]) {
      await page.size({ width, height, mobile: true });
      for (const [tab, pane] of [["#tab-roll", "#roll"], ["#tab-sheet", "#paper-wrap"]]) {
        await page.tap(tab);
        const { h } = await page.box(pane);
        assert.ok(h >= least, `${pane} is ${h} pixels high at ${width}×${height}`);
        assert.equal(await page.eval(() => document.documentElement.scrollWidth - innerWidth), 0, "nothing sticks out");
      }
      await page.eval(() => document.querySelector("#heads-up-done").click());      // read, if there was something to say
    }
    await page.size({ width: 375, height: 812, mobile: true });
    await engraved();
  });

  test("the menu begins with practising and ends with the help", async () => {
    await page.tap("#song-more");
    const rows = await buttons("#song-panel");
    assert.deepEqual([rows[0], ...rows.slice(-3)], ["practice-open", "rename", "how-read", "help-open"]);
    await page.tap("#help-open");
    const { text } = await help();
    assert.match(text, /^Help\s+Tap a note in the piano roll/);
    assert.doesNotMatch(text, /Keys/, "there is no keyboard");
    await page.tap("#help-dialog form button");
  });

  test("the song can be renamed from the menu", async () => {
    const title = await page.eval(() => document.querySelector("#song-title").textContent);
    await page.tap("#song-more");
    await page.tap("#rename");
    assert.deepEqual(await page.eval(() => [document.activeElement.id, String(getSelection())]), ["song-title", title]);
    assert.ok((await page.box("#song-title")).w > 240, "with room to write");
    await page.key("Escape");
    assert.deepEqual(await buttons("#view-switch"), ["tab-roll", "tab-sheet"]);
  });

  test("whoever jumps sees the place in the score, also while paused", async () => {
    await jump(0.95);
    assert.ok(await arrived() > 100);
    await jump(0);
    assert.equal(await arrived(), 0);
  });

  test("whoever scrolls is left alone, until they want back", async () => {
    await jump(0.7);
    await page.eval(() => window.video2notes.player.play());
    await arrived();
    await page.wheel("#paper-wrap", 0, -3000);
    const top = await resting({ seen: false });
    await page.sleep(500);
    assert.deepEqual(await playhead(), { seen: false, top }, "although the song plays on");
    await page.tap("#to-playhead");
    await arrived();
    assert.equal(await page.box("#to-playhead"), null, "the button has done its work");
    await page.eval(() => window.video2notes.player.pause());
  });

  test("the notes grow and shrink, and stay that way", async () => {
    const size = () => page.eval(() => window.video2notes.sheet.drawing?.zoom);
    const usual = await size();
    await page.tap("#notes-larger");
    await page.waitFor((zoom) => window.video2notes.sheet.drawing.zoom > zoom, { args: [usual] });
    await arrived();
    const larger = await size();
    await again();
    await engraved();
    assert.equal(await size(), larger);
    await page.tap("#notes-smaller");
    await page.waitFor((zoom) => window.video2notes.sheet.drawing.zoom === zoom, { args: [usual] });
  });

  test("it prints with the piano roll showing, too", async () => {
    await page.tap("#tab-roll");
    await again();                                                     // the score has not been engraved this time
    await page.waitFor(() => window.opensheetmusicdisplay);
    await print();
    assert.equal(await showing(), "roll");
  });
});
