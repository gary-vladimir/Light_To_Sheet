// The room in the studio: how much of it the music gets, on a desk and on a
// phone, and how the score follows the playhead.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { engraved, launch, openSong } from "./chrome.mjs";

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
      if (view !== "roll") await engraved(page);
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

  test("put away while it scrolls by itself, the score comes back at the playhead", async () => {
    await page.size({ width: 1280, height: 480 });          // or a short song has nothing to scroll
    await engraved(page);
    await jump(0);
    await arrived();
    await page.eval(async () => {
      const { player, sheet } = window.video2notes, { lines, view } = sheet.follower;
      player.seek(sheet.measureTimes[lines.find((line) => line.bottom > view.height).first] + 0.05);
      while (!sheet.follower.ahead) await new Promise(requestAnimationFrame);
      await new Promise((done) => setTimeout(done, 100));
      document.querySelector("#tab-roll").click();
    });
    await page.sleep(100);
    await page.click("#tab-both");
    await arrived();
    assert.equal(await page.box("#to-playhead"), null, "nobody has scrolled");
    await page.size({ width: 1280, height: 800 });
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

  test("whoever has set the volume or the speed with the mouse has the keys for the song again", async () => {
    const now = () => page.eval(() => {
      const { player } = window.video2notes, value = (id) => document.getElementById(id).value;
      return { playing: player.playing, looping: Boolean(player.loop), time: player.time, volume: value("volume"), speed: value("speed") };
    });
    const { x, y, w, h } = await page.box("#volume");
    const moved = () => page.drag({ x: x + w * 0.8, y: y + h / 2 }, { x: x + w * 0.5, y: y + h / 2 });
    const chosen = async () => { await page.click("#speed"); await page.key("Escape"); };         // the list itself is the system's
    for (const use of [moved, chosen]) {
      await use();
      await page.key("l");
      await page.key(" ");
      const { playing, looping } = await now();
      assert.deepEqual([playing, looping], [true, true], use.name);
      await page.key(" ");
      await page.key("l");
      const before = await now();
      await page.key("ArrowRight");
      assert.deepEqual(await now(), { ...before, time: before.time + 2 }, use.name);
      await page.key("Home");
    }
    // Reached with Tab, the slider has the arrows.
    await page.eval(() => document.activeElement.blur());
    await page.eval(() => document.querySelector("#hand-R").focus());
    await page.key("Tab");
    const before = await now();
    await page.key("ArrowLeft");
    const after = await now();
    assert.equal(after.time, before.time);
    assert.ok(Number(after.volume) < Number(before.volume));
  });

  test("Escape closes what lies on top, and a menu goes with its song", async () => {
    const open = () => page.eval(() => [["adding", document.querySelector("#add-notes").getAttribute("aria-pressed") === "true"],
      ["menu", document.querySelector("#song-panel").classList.contains("open")]].filter(([, on]) => on).map(([name]) => name).join(" and "));
    const menu = async () => { await page.eval(() => document.querySelector("#song-more").focus()); await page.key("Enter"); };
    await page.key("n");
    await menu();
    assert.equal(await open(), "adding and menu");
    await page.key("Escape");
    assert.equal(await open(), "adding");
    const title = () => page.eval(() => document.querySelector("#song-title").textContent), before = await title();
    await page.click("#song-title");
    await page.type("Another ");
    assert.notEqual(await title(), before);
    await page.key("Escape");
    assert.deepEqual([await title(), await open()], [before, "adding"], "it only calls off the new title");
    await page.key("Escape");
    assert.equal(await open(), "");
    await menu();
    await page.key("Tab", { shift: true });
    assert.equal(await open(), "", "gone with the focus, backwards too");
    await menu();
    await page.eval(() => document.querySelector("#new-video").click());
    await page.waitFor(() => document.querySelector("#app").dataset.scene === "idle");
    assert.equal(await open(), "");
    await openSong(page, BASE_URL, SONG_ID);
  });

  test("the list of songs gives a song the length that the studio does", async () => {
    const { title, facts, clock } = await page.eval(() => ({ title: window.video2notes.state.job.title,
      facts: document.querySelector("#song-facts").textContent, clock: document.querySelector("#t-end").textContent }));
    const length = facts.split(",")[0], [minutes, seconds] = clock.split(":").map(Number);
    assert.equal(length, [minutes && `${minutes} min`, seconds && `${seconds} s`].filter(Boolean).join(" "));
    await page.click("#new-video");
    const rows = () => page.eval((title) => [...document.querySelectorAll("#library-list li")]
      .filter((li) => li.querySelector(".song-name").textContent === title).map((li) => li.querySelector(".song-meta").textContent), title);
    await page.waitFor(() => document.querySelector("#library-list li"));
    assert.ok((await rows()).some((meta) => meta.split(", ").includes(length)), `${await rows()} — ${length}`);
    await openSong(page, BASE_URL, SONG_ID);
  });

  test("a loop stays with its music when its bars get other numbers", async () => {
    const loop = () => page.eval(() => ({ span: window.video2notes.player.loop, bars: ["#loop-from", "#loop-to"].map((id) => Number(document.querySelector(id).value)) }));
    const changed = () => page.waitFor(() => !document.querySelector(".busy") && document.querySelector("#paper-status").hidden, { timeout: 40000 });
    await jump(0.4);
    await page.key("l");
    const before = await loop(), [from, to] = before.bars, bar = (before.span[1] - before.span[0]) / (to - from + 1);
    await page.click("#notation-more");
    await page.click('[data-tempo="2"]');
    await changed();
    const faster = await loop();
    assert.notDeepEqual(faster.bars, before.bars);
    for (const end of [0, 1]) assert.ok(Math.abs(faster.span[end] - before.span[end]) < bar / 2, `${before.span} -> ${faster.span}`);
    await page.click("#reset-notation");
    await changed();
    assert.deepEqual(await loop(), before);
    assert.equal(await page.eval(() => document.activeElement.id), "notation-more", "the button that had the focus is gone");
    await page.click("#notation-more");
    await page.key("l");
  });

  test("whatever can take the focus has a name, and the heading is called what the song is called", async () => {
    await page.cdp("Accessibility.enable");
    const { nodes } = await page.cdp("Accessibility.getFullAXTree");
    const told = nodes.filter((node) => !node.ignored).map((node) => ({
      role: node.role.value, name: (node.name?.value ?? "").trim(), focusable: Boolean(node.properties?.find((p) => p.name === "focusable")?.value.value),
    }));
    assert.deepEqual(told.filter((node) => node.focusable && !node.name), []);
    assert.deepEqual(told.filter((node) => node.role === "heading").map((node) => node.name), [await page.eval(() => window.video2notes.state.job.title)]);
    await page.cdp("Accessibility.disable");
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
    await engraved(page);
  });

  test("no field has letters so small that an iPhone would enlarge the page for it", async () => {
    const small = await page.eval(() => [...document.querySelectorAll('select, textarea, input:not([type="checkbox"], [type="range"], [type="file"]), [contenteditable]')]
      .map((el) => `${el.id} ${getComputedStyle(el).fontSize}`).filter((line) => parseFloat(line.split(" ")[1]) < 16));
    assert.deepEqual(small, []);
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
    await jump(0.8);                                                   // none of it can be seen from the top, in a short song either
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
    await engraved(page);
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

describe("on every screen", () => {
  const SCREENS = [[1440, 900], [1024, 768], [768, 1024, true], [375, 812, true], [812, 375, true]];
  let press;                                   // click or tap, whichever there is
  /** Go through all of them, with one of the views showing. */
  async function everywhere(tab, look) {
    for (const [width, height, mobile = false] of SCREENS) {
      await page.size({ width, height, mobile });
      await page.eval(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));       // the buttons find their places
      press = (target) => (mobile ? page.tap(target) : page.click(target));
      await press(tab);
      await look(`${width}×${height}`, width);
      assert.equal(await page.eval(() => document.documentElement.scrollWidth - innerWidth), 0, "nothing sticks out");
    }
  }
  before(() => open({ width: 1440, height: 900 }));
  after(fine);

  test("the tools are in the head as far as there is room", async () => {
    const shown = [];
    await everywhere("#tab-sheet", async () => { shown.push((await buttons("#studio-tools")).length); });
    assert.deepEqual(shown, [3, 3, 2, 0, 0]);
  });

  test("a tool keeps the focus when the window gets another shape, and its menu has it when there is no room", async () => {
    await page.size({ width: 1180, height: 820 });                    // a tablet, before it is turned
    await page.waitFor(() => document.querySelector("#stand-open").offsetWidth);       // it comes with the score
    await page.eval(() => document.querySelector("#stand-open").focus());
    for (const [width, height, has] of [[820, 1180, "stand-open"], [1180, 820, "stand-open"], [375, 812, "song-more"]]) {
      await page.size({ width, height });
      await page.eval(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.equal(await page.eval(() => document.activeElement.id), has, `${width}×${height}`);
    }
  });

  test("Loop stays where it is when it is pressed, and nothing else moves", async () => {
    // The overview gives way, and on a phone lying on its side nobody minds the volume.
    const places = () => page.eval(() => [...document.querySelectorAll("#transport :is(button, select)")].filter((el) => el.offsetWidth)
      .map((el) => [el.id, ...["left", "top", "width", "height"].map((side) => Math.round(el.getBoundingClientRect()[side]))].join(" ")));
    await everywhere("#tab-sheet", async (screen, width) => {
      const folded = !(await page.box("#loop"));
      assert.equal(folded, width < 700 || width === 812, `${screen}: Loop is in the bar where there is room for it`);
      if (folded) await press("#transport-more");
      const before = await places();
      await press("#loop");
      assert.ok(await page.box("#loop-to"), "the bars can be chosen");
      assert.deepEqual(await places(), before, screen);
      await press("#loop");
      assert.equal(await page.box("#loop-to"), null, "the same spot again ends it");
      if (folded) await press("#transport-more");
    });
  });

  test("while notes are added, what to do is said above them, never on top", async () => {
    await everywhere("#tab-roll", async (screen) => {
      await press("#add-notes");
      const { over, ...found } = await page.eval(() => {
        const [text, bar, roll] = ["#roll-line-text", "#roll-bar", "#roll"].map((id) => document.querySelector(id).getBoundingClientRect());
        return {
          said: /^(Click|Tap) where a note is missing/.test(document.querySelector("#roll-line-text").textContent),
          seen: text.width > 0 && text.bottom <= bar.bottom && text.right <= innerWidth,
          above: bar.bottom <= roll.top + 1,
          over: document.querySelector("#said").textContent,
        };
      });
      assert.deepEqual(found, { said: true, seen: true, above: true }, screen);
      assert.equal(over, "", screen);
      await press("#add-notes");
    });
  });

  test("the repeated bars are marked in the score, whatever becomes of it", async () => {
    await jump(0);
    const { last } = await page.eval(() => ({ last: window.video2notes.sheet.measureTimes.length - 1 }));
    const to = Math.min(6, last);
    /** The marks and the bars from 2 to this one, by where they begin, end, and how they are told apart. */
    const look = (to) => page.eval((to) => {
      const paper = document.querySelector("#paper").getBoundingClientRect(), lines = new Map();
      for (const bar of window.video2notes.sheet.bars.slice(1, to)) lines.set(bar.line, [lines.get(bar.line)?.[0] ?? bar.x, bar.x + bar.w].map(Math.round));
      return {
        marks: [...document.querySelectorAll(".loop-mark")].map((el) => {
          const { left, right } = el.getBoundingClientRect();
          return [left - paper.left, right - paper.left].map(Math.round);
        }),
        bars: [...lines.values()],
        ends: [document.querySelectorAll(".loop-mark.begins").length, document.querySelectorAll(".loop-mark.ends").length],
      };
    }, to);
    await page.eval((to) => {
      document.querySelector("#loop").click();
      for (const [id, bar] of [["loop-to", to], ["loop-from", 2]]) {
        document.getElementById(id).value = bar;
        document.getElementById(id).dispatchEvent(new Event("change"));
      }
    }, to);
    await everywhere("#tab-sheet", async (screen) => {
      await engraved(page);
      const { marks, bars, ends } = await look(to);
      assert.ok(marks.length, screen);
      assert.deepEqual(marks, bars, `${screen}: one for each line, as long as the bars`);
      assert.deepEqual(ends, [1, 1]);
    });
    await page.eval(() => document.querySelector("#loop").click());
    assert.deepEqual((await look(to)).marks, []);
  });
});
