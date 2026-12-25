// The music stand in a real browser: whole lines on every page, all the ways to turn one, and nothing left behind.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launch, openSong } from "./chrome.mjs";

const { BASE_URL, SONG_ID } = process.env;
const PHONE = { width: 375, height: 812, dpr: 2, mobile: true }, LYING = { width: 812, height: 375, dpr: 2, mobile: true };
let browser, page;
before(async () => {
  browser = await launch();
  page = await browser.page({ width: 1280, height: 800 });
  await page.before(() => {
    localStorage.setItem("video2notes.stand.size", "8");         // large notes, so that a short song has pages to turn too
    window.awake = 0;                                            // how often somebody keeps the screen on
    const request = async () => { window.awake++; return { release: async () => { window.awake--; } }; };
    Object.defineProperty(navigator, "wakeLock", { value: { request } });
  });
  await openSong(page, BASE_URL, SONG_ID);
});
after(() => browser.close());

const open = async () => {
  await page.eval(() => document.querySelector("#stand-open").click());
  await laidOut();
};
const laidOut = () => page.waitFor(() => document.querySelector(".stand-pane svg") && !document.querySelector("#stand .stand-waiting"));
/** Give the window another size, and wait for the sheets that are laid out for it. */
const resize = async (size) => {
  await page.eval(() => { for (const pane of document.querySelectorAll(".stand-pane")) pane.classList.add("before"); });
  await page.size(size);
  await page.waitFor(() => document.querySelector(".stand-pane:not(.before) svg") && !document.querySelector("#stand .stand-waiting"));
};
/** After two more pictures, everything that waits for the next one has been done. */
const drawn = () => page.eval(async () => { for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame); });
const close = async () => {
  await page.key("Escape");
  await page.waitFor(() => !document.querySelector("#stand").open && !document.fullscreenElement && !history.state?.stand);
};
/** The numbers at the foot: "3–4 / 9" is { from: 3, to: 4, of: 9 }. */
const number = () => page.eval(() => {
  const [, from, to, of] = /^(\d+)(?:–(\d+))? \/\s(\d+)$/.exec(document.querySelector("#stand-number").textContent);
  return { from: +from, to: +(to || from), of: +of };
});
const turned = async (from) => {
  await page.waitFor((n) => document.querySelector("#stand-number").textContent.startsWith(`${n}`), { args: [from] });
  await page.waitFor(() => !document.querySelector(".stand-pane").getAnimations({ subtree: true }).length);
};

/** What stands in the strip beside the pages, as somebody sees it: { "stand-close": 0.5, … }, and the words when they are there. */
const strip = () => page.eval(() => {
  const seen = {};
  for (const el of document.querySelector("#stand-tools").children) {
    const { visibility, opacity } = getComputedStyle(el);
    if (visibility === "visible" && +opacity > 0) seen[el.id] = +(+opacity).toFixed(2);
  }
  return seen;
});

test("the first time it says how to turn, beside the notes; and under a finger the way out and the music stay in sight", async () => {
  await page.media({ reducedMotion: true });
  await page.size(LYING);
  await open();
  for (const size of [LYING, PHONE]) {
    if (size === PHONE) await resize(PHONE);
    const said = await page.eval(() => {
      const hint = document.querySelector("#stand-hint"), words = document.createRange(), box = (r) => [r.left, r.top, r.right, r.bottom].map(Math.round);
      words.selectNodeContents(hint);
      return { text: hint.textContent, words: box(words.getBoundingClientRect()), sheets: box(document.querySelector("#stand-sheets").getBoundingClientRect()),
        buttons: ["#stand-close", "#stand-play"].map((id) => box(document.querySelector(id).getBoundingClientRect())) };
    });
    assert.equal(said.text, "Tap to turn the page, on the left to go back.");
    assert.deepEqual(Object.keys(await strip()), ["stand-close", "stand-hint", "stand-play"]);
    const [left, top, right, bottom] = said.words;
    assert.ok(left >= 0 && top >= 0 && right <= size.width && bottom <= size.height, `${size.width} × ${size.height}: all of it can be read: ${said.words}`);
    for (const [l, t, r, b] of [said.sheets, ...said.buttons]) {
      assert.ok(right <= l || left >= r || bottom <= t || top >= b, `${size.width} × ${size.height}: the words ${said.words} lie over ${[l, t, r, b]}`);
    }
  }
  await page.tap("#stand-on");
  await turned(2);
  assert.deepEqual(Object.keys(await strip()).filter((id) => id === "stand-hint"), [], "done once, it need not be said any more");
  assert.equal(Object.keys(await strip()).length, 6, "the tools are there instead");

  await page.waitFor(() => !document.querySelector("#stand-screen").classList.contains("stand-active"));
  const rest = await strip();
  assert.deepEqual(Object.keys(rest), ["stand-close", "stand-number", "stand-play"]);
  assert.ok(rest["stand-close"] <= 0.6 && rest["stand-play"] <= 0.6, "quieter than the notes");
  const named = () => page.eval(() => ["aria-label", "title"].map((name) => document.querySelector("#stand-play").getAttribute(name)));
  await page.tap("#stand-play");
  await page.waitFor(() => window.video2notes.player.playing);
  assert.deepEqual(await named(), ["Pause", "Pause (P)"]);
  await page.tap("#stand-play");
  await page.waitFor(() => !window.video2notes.player.playing);
  assert.deepEqual(await named(), ["Play", "Play (P)"]);
  assert.equal((await number()).from, 2, "neither of them turns the page");
  await page.tap("#stand-close");
  await page.waitFor(() => !document.querySelector("#stand").open && !history.state?.stand);

  await open();
  assert.ok(!("stand-hint" in await strip()), "said again");
  await close();
  await page.eval(() => window.video2notes.player.seek(0));
  await page.size({ width: 1280, height: 800 });
});

test("tools that are out of sight are there for a screen reader, but not for a finger", async () => {
  await page.size(PHONE);
  await open();
  await page.eval(() => document.querySelector("#stand-screen").classList.remove("stand-active"));       // as after some seconds
  const { nodes } = await page.cdp("Accessibility.getFullAXTree");
  assert.deepEqual(nodes.filter((n) => !n.ignored && n.role.value === "button").map((n) => n.name.value),
    ["Previous page", "Next page", "Close the music stand", "Smaller notes", "Larger notes", "Dark paper", "Play"]);
  const dark = () => page.eval(() => document.querySelector("#stand-dark").getAttribute("aria-pressed"));
  await page.tap("#stand-dark");
  await page.waitFor(() => document.querySelector("#stand-screen").classList.contains("stand-active"));
  await page.sleep(150);
  assert.equal(await dark(), "false", "the first tap only shows them");
  for (const now of ["true", "false"]) {
    await page.tap("#stand-dark");
    await page.waitFor((now) => document.querySelector("#stand-dark").getAttribute("aria-pressed") === now, { args: [now] });
  }
  await close();
  await page.size({ width: 1280, height: 800 });
});

test("no line of the score is cut, on a phone, a tablet and a laptop", async () => {
  await open();
  for (const size of [PHONE, { width: 1024, height: 768 }, { width: 1440, height: 900 }, LYING]) {
    const name = `${size.width} × ${size.height}`;
    await resize(size);
    await page.key("Home");
    const numbers = [];
    for (let done = false; !done;) {
      const seen = await page.eval(() => {
        const area = document.querySelector("#stand-sheets").getBoundingClientRect(), cut = [], numbers = [];
        for (const pane of document.querySelectorAll(".stand-pane")) {
          const { left, right } = pane.getBoundingClientRect();
          const sheet = [...pane.children].find((leaf) => leaf.style.zIndex === "1");
          let free = area.top - 1;
          for (const line of sheet.querySelectorAll(".stand-face > svg")) {
            const ink = [...line.children].map((el) => el.getBoundingClientRect()).filter((r) => r.width || r.height);
            const box = [Math.min(...ink.map((r) => r.left)), Math.min(...ink.map((r) => r.top)), Math.max(...ink.map((r) => r.right)), Math.max(...ink.map((r) => r.bottom))];
            if (box[0] < left - 1 || box[1] < free || box[2] > right + 1 || box[3] > area.bottom + 1) cut.push(box.map(Math.round));
            free = box[3] - 1;
            const texts = [...line.querySelectorAll(":scope > .vf-text")];          // those of the fingers belong to the staves
            numbers.push(...texts.map((el) => el.textContent.trim()).filter((text) => /^\d+$/.test(text)).map(Number));
          }
        }
        return { cut, numbers, last: document.querySelector("#stand-on").getAttribute("aria-disabled") === "true" };
      });
      assert.deepEqual(seen.cut, [], `${name}: lines that are cut or run into each other`);
      numbers.push(...seen.numbers);
      done = seen.last;
      if (!done) { const { to } = await number(); await page.key("ArrowRight"); await turned(to + 1); }
    }
    assert.ok(numbers.length > 2 && numbers.every((n, i) => !i || n > numbers[i - 1]), `${name}: bars in order, none twice: ${numbers}`);
  }
  await close();
  await page.media();
});

test("a page is turned by key and pedal, by a tap and by a swipe", async () => {
  await page.size(PHONE);
  await open();
  await turned(1);
  const { of } = await number();
  assert.ok(of >= 3, "enough pages for this test");
  let at = 1;
  const goes = async (by, act, to) => { await act(); await turned(to).catch(() => assert.fail(`${by} should lead to page ${to}`)); at = to; };
  for (const key of ["ArrowRight", "ArrowLeft", "PageDown", "PageUp", " ", "ArrowUp", "ArrowDown", "Home"]) {
    const on = ["ArrowRight", "PageDown", " ", "ArrowDown"].includes(key);
    await goes(key, () => page.key(key), key === "Home" ? 1 : at + (on ? 1 : -1));
  }
  await goes("End", () => page.key("End"), of);
  await goes("Home", () => page.key("Home"), 1);
  await goes("a tap on the right", () => page.tap({ x: 300, y: 400 }), 2);
  await goes("a tap on the left", () => page.tap({ x: 40, y: 400 }), 1);
  await goes("a swipe to the left", () => page.swipe({ x: 300, y: 400 }, { x: 80, y: 410 }), 2);
  await goes("a swipe to the right", () => page.swipe({ x: 80, y: 400 }, { x: 300, y: 390 }), 1);
  await page.key("ArrowLeft");
  assert.equal((await number()).from, 1, "there is nothing before the first page");
  await close();
});

test("two fingers change the size of the notes, and it stays", async () => {
  await open();
  const { of } = await number();
  const pinch = (type, apart) => page.cdp("Input.dispatchTouchEvent", { type,
    touchPoints: apart ? [{ x: 187 - apart / 2, y: 300, id: 0 }, { x: 187 + apart / 2, y: 300, id: 1 }] : [] });
  await pinch("touchStart", 240);
  for (let apart = 230; apart >= 120; apart -= 10) await pinch("touchMove", apart);
  await pinch("touchEnd");
  await page.waitFor((of) => +document.querySelector("#stand-number").textContent.split("/")[1] < of, { args: [of] });
  const kept = await page.eval(() => JSON.parse(localStorage.getItem("video2notes.stand.size")));
  assert.ok(kept < 8);
  for (let i = kept; i < 8; i++) await page.key("+");
  await page.waitFor((of) => +document.querySelector("#stand-number").textContent.split("/")[1] === of, { args: [of] });
  await close();
});

test("another size in the middle of a turn leaves no empty page behind", async () => {
  await page.size(PHONE);
  await open();
  for (const [turn, resize] of [["ArrowRight", "-"], ["ArrowRight", "+"]]) {
    // At once: over a line to the browser the turn could be finished before the other key arrives.
    await page.eval((keys) => {
      for (const key of keys) document.querySelector("#stand-sheets").dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    }, [turn, resize]);
    await laidOut();
    await page.sleep(400);                                       // the turn would be over by now
    assert.ok(await page.eval(() => document.querySelector(".stand-pane .stand-face svg")), `there is music on the page after ${turn} and ${resize}`);
  }
  await close();
});

test("while the song plays, the pages turn by themselves", async () => {
  await page.size({ width: 1024, height: 768 });
  await open();
  await page.key("Home");
  const { of } = await number();
  assert.ok(of >= 2);
  // From just before the second page.
  const first = await page.eval(() => {
    const line = document.querySelectorAll(".stand-pane .stand-leaf")[1].querySelector(".stand-face > svg");
    return Math.min(...[...line.children].map((el) => +el.textContent.trim()).filter(Boolean)) - 1;
  });
  await page.eval((bar) => { const { player, sheet } = window.video2notes; player.seek(sheet.measureTimes[bar] - 0.5); }, first);
  await page.key("p");
  await turned(2);
  assert.ok(await page.eval(() => !document.querySelector("#stand .playhead").hidden), "the playhead shows");
  await page.waitFor(() => document.querySelector("#stand [data-lit]"));
  // Turned round while it plays: from one page to two next to each other, and back.
  for (const [size, columns] of [[{ width: 1440, height: 900 }, 2], [{ width: 768, height: 1024 }, 1]]) {
    await resize(size);
    assert.equal(await page.eval(() => document.querySelectorAll(".stand-pane").length), columns);
    await page.eval(() => { window.video2notes.state.dirty = true; });
    await drawn();
    assert.deepEqual(await page.eval(() => [window.video2notes.player.playing, window.video2notes.state.dirty]), [true, false], "it plays, and is drawn");
    await page.waitFor(() => document.querySelector("#stand .playhead:not([hidden])")?.closest(".stand-pane"));
  }
  await page.key("p");
  assert.equal(await page.eval(() => window.video2notes.player.playing), false);
  await close();
});

test("bars that are repeated are marked, with the lines they are on, and only as long as they are repeated", async () => {
  const transport = await page.module("transport.js");
  /** Go to the middle of a bar, counted from 1: does its shading lie within a mark? */
  const marked = async (bar) => {
    await page.eval((bar) => {
      const { player, sheet: { measureTimes } } = window.video2notes;
      player.seek((measureTimes[bar - 1] + measureTimes[bar]) / 2);
    }, bar);
    await drawn();
    return page.eval(() => {
      const shading = document.querySelector("#stand .bar-cursor"), bar = shading.getBoundingClientRect();
      return [...shading.parentNode.querySelectorAll(".loop-mark")].some((mark) => {
        const box = mark.getBoundingClientRect(), middle = (bar.left + bar.right) / 2;
        return !mark.hidden && box.left < middle && box.right > middle && box.top < bar.bottom && box.bottom > bar.top;
      });
    });
  };
  await page.size(PHONE);
  await page.eval(async (url) => (await import(url)).loopBars(3, 6), transport);
  await open();
  for (const [bar, repeated] of [[2, false], [3, true], [6, true], [7, false]]) {
    assert.equal(await marked(bar), repeated, `bar ${bar} while 3 to 6 are repeated`);
  }

  // All of them: then every line has a mark. One that is under the next page, half turned, takes its mark along.
  await page.eval(async (url) => {
    const { player, sheet } = window.video2notes;
    (await import(url)).loopBars(1, sheet.measureTimes.length - 1);
    player.seek(player.start);
  }, transport);
  await page.key("Home");
  await page.waitFor(() => ![...document.querySelectorAll(".stand-leaf")].some((leaf) => leaf.style.zIndex === "2"));    // that turn is over
  const last = await page.eval(() => {
    const sheet = [...document.querySelectorAll(".stand-leaf")].find((leaf) => leaf.style.zIndex === "1"), lines = sheet.querySelectorAll(".stand-face > svg");
    return Math.min(...[...lines[lines.length - 1].querySelectorAll(":scope > .vf-text")].map((el) => +el.textContent.trim()).filter(Boolean));
  });
  await page.eval((bar) => { const { player, sheet } = window.video2notes; player.seek(sheet.measureTimes[bar - 1] + 0.1); }, last);
  await page.key("p");
  const seen = await page.eval(async () => {
    const sheets = () => [...document.querySelectorAll(".stand-leaf")].filter((leaf) => leaf.querySelector("svg"));
    const end = performance.now() + 10000;
    while (!sheets().some((leaf) => leaf.style.zIndex === "2") && performance.now() < end) await new Promise(requestAnimationFrame);
    window.video2notes.player.pause();                           // at once, or the rest of the page follows
    return sheets().map((leaf) => ({
      lines: [...leaf.querySelectorAll(".stand-face > svg")].filter((el) => el.style.visibility !== "hidden").length,
      marks: leaf.querySelectorAll(".loop-mark:not([hidden])").length, hidden: leaf.querySelectorAll(".loop-mark[hidden]").length }));
  });
  assert.ok(seen.some(({ hidden }) => hidden), "half a page is turned, the rest of the next one can't be seen yet");
  for (const { lines, marks } of seen) assert.equal(marks, lines, JSON.stringify(seen));

  await page.eval(async (url) => (await import(url)).endLoop(), transport);
  assert.equal(await page.eval(() => document.querySelectorAll("#stand .loop-mark").length), 0);
  await close();
  await page.size({ width: 1280, height: 800 });
});

test("notes that are awaited while practising are lit, corrected ones aren't", async () => {
  const lit = () => page.eval(() => document.querySelectorAll("#stand [data-lit]").length);
  const mark = async (count, what) => {
    await page.eval((count, what) => {
      const { player, sheet, state } = window.video2notes;
      sheet.setMarks(new Map(player.notes.slice(0, count).map(({ id }) => [id, "R"])), what);
      state.dirty = true;
    }, count, what);
    await drawn();
  };
  await page.eval(() => { const { player } = window.video2notes; player.seek(player.start); });
  await open();
  await mark(3, "awaited");
  assert.ok(await lit() >= 3, "before anything is played");
  await mark(0, "awaited");
  await mark(3, "corrected");
  assert.equal(await lit(), 0);
  await mark(0, "corrected");
  await close();
});

test("opened again in the very moment it is closed, it stays; and the screen may go dark in the end", async () => {
  await open();
  assert.equal(await page.eval(() => window.awake), 1);
  await page.eval(() => { document.querySelector("#stand").close(); document.querySelector("#stand-open").click(); });
  await laidOut();
  await drawn();
  assert.deepEqual(await page.eval(() => [document.querySelector("#stand").open, window.awake]), [true, 1]);
  await close();
  assert.equal(await page.eval(() => window.awake), 0);
  // Closed before the window has filled the screen: without the stand it doesn't go on doing so.
  await page.eval(() => { document.querySelector("#stand-open").click(); document.querySelector("#stand").close(); });
  await page.sleep(300);
  assert.equal(await page.eval(() => Boolean(document.fullscreenElement)), false);
});

test("afterwards the studio is as it was", async () => {
  await page.size({ width: 1280, height: 800 });
  await drawn();                                                 // the tabs find their places
  await page.click("#tab-sheet");
  await page.waitFor(() => {
    const spare = document.querySelector("#osmd").clientWidth - window.video2notes.sheet.drawing.width;
    return spare >= 0 && spare < 12 && document.querySelector("#paper-status").hidden;
  });
  const state = () => page.eval(() => ({ view: document.querySelector("#benches").dataset.view, focus: document.activeElement.id,
    scrolled: document.querySelector("#paper-wrap").scrollTop, width: document.querySelector("#osmd svg").getBoundingClientRect().width,
    lines: document.querySelectorAll("#osmd svg .staffline").length, color: document.querySelector('meta[name="theme-color"]')?.content }));
  await page.eval(() => { document.querySelector("#paper-wrap").scrollTop = 120; document.querySelector("#stand-open").focus(); });
  await drawn();
  const before = await state();
  await page.eval(() => { window.drawing = window.video2notes.sheet.drawing; });
  for (const leave of [() => page.key("Escape"), () => page.click("#stand-close"), () => page.eval(() => history.back())]) {
    await open();
    await page.key("ArrowRight");
    await page.key("d");
    await page.size({ width: 1440, height: 900 });               // as when it goes full screen
    await page.move({ x: 600, y: 400 });
    await page.sleep(400);                                       // it would have begun by then
    assert.ok(await page.eval(() => window.video2notes.sheet.drawing === window.drawing), "the studio engraves nothing meanwhile");
    await laidOut();
    await page.size({ width: 1280, height: 800 });
    await leave();
    await page.waitFor(() => !document.querySelector("#stand").open && !document.fullscreenElement && document.activeElement !== document.body);
    await drawn();
    assert.deepEqual(await state(), before);
  }
});

test("the printer gets the studio's score, not the stand", async () => {
  await open();
  await page.media({ print: true });
  const shows = (selector) => page.eval((s) => document.querySelector(s).getClientRects().length > 0, selector);
  assert.deepEqual([await shows("#stand"), await shows("#osmd svg")], [false, true]);
  await page.media();
  assert.ok(await shows("#stand"));
  await close();
});

test("without a score there is no stand, and a song may be left before its score has come", async () => {
  const other = await browser.page({ width: 1280, height: 800 });
  await other.cdp("Fetch.enable", { patterns: [{ urlPattern: "*/sheet.musicxml*" }] });
  const asked = other.next("Fetch.requestPaused");
  await other.goto(`${BASE_URL}/#${SONG_ID}`);
  const { requestId } = await asked;
  await other.eval(() => document.querySelector(".home").click());
  const came = other.next("Network.loadingFinished");
  await other.cdp("Fetch.continueRequest", { requestId });
  await came;
  await other.sleep(300);
  assert.deepEqual(other.problems, [], "left before it had come");

  other._hooks.push((method, p) => { if (method === "Fetch.requestPaused") other.cdp("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 404 }); });
  const refused = other.next("Network.responseReceived", ({ response }) => response.status === 404);
  await other.goto("about:blank");
  await other.goto(`${BASE_URL}/#${SONG_ID}`);
  await refused;
  await other.waitFor(() => document.querySelector("#stand-open").hidden);
  await other.key("s");
  await other.sleep(150);
  assert.equal(await other.eval(() => document.querySelector("#stand").open), false);
  await other.close();
});

test("nothing went wrong on the way", () => assert.deepEqual(page.problems, []));
