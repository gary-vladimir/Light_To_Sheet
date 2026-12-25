// The arithmetic of the music stand: lines from bars, pages from lines, and when to turn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fitPages, foldOf, layoutFor, pageOf, pagesOf, sharpen, SIZES, spreadOf, systemsOf, viewAt } from "../../static/js/pages.js";

/** Systems of four bars each with these heights. */
const lines = (...heights) => heights.map((height, i) => ({ first: i * 4, last: i * 4 + 3, height }));
const counts = (pages) => pages.map((p) => p.systems.length);

test("a busy bar sets a limit to the size of the notes", () => {
  const zoom = (size, most, width = 353, height = 790) => layoutFor(width, height, size, { dots: 3, onsets: most && { mean: 5, most } }).zoom;
  assert.equal(zoom(1.8, 8), zoom(1.8), "eight onsets fit on a phone at any size");
  assert.ok(353 / zoom(1.8, 16) > 390, "sixteen need more room than the largest notes would leave them");
  assert.ok(zoom(1.8, 16) > zoom(1, 16) && zoom(1.8, 16) === zoom(1.6, 16));
  assert.equal(zoom(1, 60), zoom(1), "one bar beyond all measure doesn't make everything small");
  assert.equal(zoom(1.8, 16, 722, 950), zoom(1.8, 0, 722, 950), "a tablet has room for them all");
});

test("bars at the same height are one system", () => {
  const bar = (y) => ({ x: 0, y, w: 50, h: 90 });
  assert.deepEqual(systemsOf([bar(10), bar(10.2), null, bar(10), bar(200), bar(200), bar(390)]), [
    { first: 0, last: 3, y: 10, h: 90 }, { first: 4, last: 5, y: 200, h: 90 }, { first: 6, last: 6, y: 390, h: 90 }]);
  assert.deepEqual(systemsOf([]), []);
});

test("no page holds more than fits, and nothing overlaps", () => {
  const systems = lines(200, 240, 180, 310, 220, 205, 190, 260, 230, 210, 330, 180, 200);
  for (const height of [340, 500, 700, 960]) {
    const pages = pagesOf(systems, { height, gap: 12, spread: 60, head: 50 });
    assert.deepEqual(pages.flatMap((p) => p.systems.map((s) => s.index)), systems.map((_, i) => i), "every system once, in order");
    pages.forEach((page, p) => {
      let free = p ? 0 : 50;
      page.systems.forEach((s, i) => {
        assert.ok(s.top >= free - 1, `system ${s.index} starts below what is above it (at ${height})`);
        assert.equal(s.bottom - s.top, systems[s.index].height);
        free = s.bottom + (i < page.systems.length - 1 ? 12 : 0);
      });
      assert.ok(free <= height + 1, `page ${p} ends above its edge (at ${height})`);
      assert.equal(page.first, page.systems[0].first);
      assert.equal(page.last, page.systems.at(-1).last);
    });
  }
});

test("as few pages as possible, evenly filled", () => {
  const room = { height: 1000, gap: 10, spread: 80 };
  assert.deepEqual(counts(pagesOf(lines(...Array(16).fill(190)), room)), [4, 4, 4, 4], "not 5, 5, 5 and a lonely one");
  assert.deepEqual(counts(pagesOf(lines(...Array(10).fill(190)), room)), [5, 5]);
  assert.deepEqual(counts(pagesOf(lines(200), room)), [1]);
  assert.deepEqual(pagesOf([], room), []);
});

test("a system higher than the page still gets one of its own", () => {
  assert.deepEqual(counts(pagesOf(lines(300, 900, 300, 300), { height: 700, gap: 10 })), [1, 1, 2]);
});

test("a little smaller where that saves a page, and not for nothing", () => {
  const room = { height: 1000, gap: 10 };
  const size = (pages) => pages[0].systems[0].bottom - pages[0].systems[0].top;
  const saved = fitPages(lines(...Array(12).fill(255)), room, 30);             // four of them need 1050
  assert.deepEqual(counts(saved), [4, 4, 4]);
  assert.equal(size(saved), Math.floor(255 * 28 / 30), "smaller by whole dots between the lines");
  const kept = fitPages(lines(...Array(12).fill(280)), room, 30);              // four would need 1150
  assert.deepEqual(counts(kept), [3, 3, 3, 3]);
  assert.equal(size(kept), 280);
  assert.equal(size(fitPages(lines(...Array(12).fill(255)), room, 9)), 255, "on a coarse screen one dot is too much");
  const long = fitPages(lines(...Array(60).fill(190), 86), room, 30);          // 7 % smaller for one page of thirteen
  assert.equal(long.length, 13);
  assert.equal(size(long), 190);
  const [, high] = fitPages(lines(300, 1300), room, 30);
  assert.deepEqual([high.systems[0].top, high.systems[0].bottom], [0, 1000], "made to fit the page");
});

test("lines are put where they fill whole dots", () => {
  assert.equal(sharpen(10.3, 0.9, 1), 10.5, "one dot: its middle");
  assert.equal(sharpen(10.3, 0.9, 2), 10.5, "two dots: the edge between them");
  assert.equal(sharpen(10.1, 0.9, 2), 10);
  assert.equal(sharpen(10.3, 1, 3), 10 + 1 / 6, "three dots: the middle of the second");
  for (let y = 0; y < 3; y += 0.07) for (const dots of [1, 1.5, 2, 3]) assert.ok(Math.abs(sharpen(y, 0.8, dots) - y) <= 0.5 / dots + 1e-9);
});

test("the space left over goes between the systems, then around them", () => {
  const [full] = pagesOf(lines(200, 200, 200), { height: 700, gap: 10, spread: 90 });
  assert.deepEqual(full.systems.map((s) => s.top), [0, 250, 500]);
  const [short] = pagesOf(lines(200, 200), { height: 700, gap: 10, spread: 60 });
  assert.deepEqual(short.systems.map((s) => s.top), [120, 380], "centred, no further apart than allowed");
  const [titled] = pagesOf(lines(200, 200, 200), { height: 700, gap: 10, spread: 90, head: 60 });
  assert.deepEqual(titled.systems.map((s) => s.top), [60, 280, 500], "below the title");
});

test("every bar has its page", () => {
  const pages = pagesOf(lines(...Array(9).fill(200)), { height: 650, gap: 10 });
  assert.deepEqual([0, 11, 12, 23, 24, 35, 99].map((bar) => pageOf(pages, bar)), [0, 0, 1, 1, 2, 2, 2]);
});

test("the next page covers what has been played, never the last system", () => {
  const pages = pagesOf(lines(200, 200, 200, 200, 200, 200), { height: 700, gap: 10, spread: 90 });
  const fold = foldOf(pages[0], pages[1]), last = pages[0].systems.at(-1);
  assert.deepEqual(fold, { line: 475, shown: 2 });
  assert.ok(fold.line < last.top && fold.line > pages[1].systems[1].bottom);
  // Whatever of the next page would cross the edge waits until the turn is complete.
  const uneven = pagesOf(lines(200, 200, 200, 330, 330), { height: 700, gap: 10, spread: 90 });
  assert.equal(foldOf(uneven[0], uneven[1]).shown, 1);
  assert.equal(foldOf(pages[0], undefined), null, "no page follows");
  assert.equal(foldOf({ systems: [{ top: 0, bottom: 200 }] }, pages[1]), null, "a page of one system");
});

test("a page turns by half at its last system, and for good at the next one", () => {
  const pages = pagesOf(lines(...Array(9).fill(200)), { height: 650, gap: 10 });         // three systems of four bars a page
  const at = (bar, options) => viewAt(pages, { bar }, options)[0];
  assert.deepEqual(at(0), { page: 0, over: null });
  assert.deepEqual(at(7), { page: 0, over: null });
  assert.deepEqual(at(8), { page: 0, over: 1 }, "its last system begins");
  assert.deepEqual(at(11), { page: 0, over: 1 });
  assert.deepEqual(at(12), { page: 1, over: null });
  assert.deepEqual(at(35), { page: 2, over: null }, "nothing comes after the last page");
});

test("a page of one system turns within its last bar", () => {
  const pages = pagesOf(lines(200, 200, 200), { height: 300, gap: 10 });
  const at = (bar, part) => viewAt(pages, { bar, part })[0];
  assert.deepEqual(at(2, 0.9), { page: 0, over: null });
  assert.deepEqual(at(3, 0.5), { page: 0, over: null });
  assert.deepEqual(at(3, 0.8), { page: 1, over: null });
  assert.deepEqual(at(11, 0.99), { page: 2, over: null });
});

test("of two pages the left one turns while the right one is played", () => {
  const pages = pagesOf(lines(...Array(15).fill(200)), { height: 650, gap: 10 });        // five pages of twelve bars
  const at = (bar, options) => viewAt(pages, { bar }, { columns: 2, ...options }).map((v) => v.page);
  assert.deepEqual(at(0), [0, 1]);
  assert.deepEqual(at(11), [0, 1]);
  assert.deepEqual(at(12), [2, 1], "the third page is ready on the left");
  assert.deepEqual(at(24), [2, 3]);
  assert.deepEqual(at(36), [4, 3]);
  assert.deepEqual(at(50), [4, 5], "the last page has an empty one next to it");
  assert.deepEqual(at(20, { loop: [14, 21] }), [0, 1], "a repeat goes back, so both stay");
});

test("a passage that is repeated stands still if there is a view that has all of it", () => {
  const pages = pagesOf(lines(...Array(9).fill(200)), { height: 650, gap: 10 });         // three systems of four bars a page
  const during = (loop, options = {}) => {
    const views = [];
    for (let bar = loop[0]; bar <= loop[1]; bar++) views.push(JSON.stringify(viewAt(pages, { bar, part: 0.9 }, { loop, ...options })));
    return [...new Set(views)].map((view) => JSON.parse(view));
  };
  assert.deepEqual(during([1, 11]), [[{ page: 0, over: null }]], "all on one page, its last system too");
  assert.deepEqual(during([9, 14]), [[{ page: 0, over: 1 }]], "across a turn, the page stays turned by half");
  assert.deepEqual(during([2, 13]).length, 3, "too long for that: it is turned as usual");
  assert.deepEqual(during([2, 20], { columns: 2 }), [[{ page: 0, over: null }, { page: 1, over: null }]]);
  assert.deepEqual(during([14, 30], { columns: 2 }), [[{ page: 2, over: null }, { page: 1, over: null }]], "the third page on the left, the second on the right");
  // Before the passage has been reached, and after it, pages turn as always.
  assert.deepEqual(viewAt(pages, { bar: 9 }, { loop: [13, 15] }), [{ page: 0, over: 1 }]);
  assert.deepEqual(viewAt(pages, { bar: 21 }, { loop: [2, 5] }), [{ page: 1, over: 2 }]);
});

test("by hand, pages turn in pairs when there are two", () => {
  assert.deepEqual(spreadOf(3, 1), [{ page: 3, over: null }]);
  assert.deepEqual(spreadOf(3, 2).map((v) => v.page), [2, 3]);
  assert.deepEqual(spreadOf(4, 2).map((v) => v.page), [4, 5]);
});

test("the notes suit the screen", () => {
  const bars = ({ width, zoom }) => width / zoom / 10 / 17;          // a bar takes some 17 units
  const phone = layoutFor(359, 742), tablet = layoutFor(722, 948), wide = layoutFor(962, 697);
  const low = layoutFor(716, 361, 1, { gutter: 44 }), laptop = layoutFor(1368, 828, 1, { gutter: 72 });
  assert.equal(phone.columns, 1);
  assert.ok(bars(phone) > 2 && bars(phone) < 3.4, "two or three bars a line on a phone");
  assert.ok(tablet.columns === 1 && bars(tablet) > 3 && bars(tablet) < 5, "three to five on a tablet");
  assert.ok(tablet.zoom >= 0.9, "as large as in print");
  assert.ok(wide.columns === 1 && 697 / wide.zoom > 800, "about three systems on a tablet on its side");
  assert.deepEqual([low.columns, low.width], [2, 336], "a phone on its side: one page to play, one to look ahead to");
  assert.deepEqual([laptop.columns, laptop.width], [2, 648], "two pages where a line would get too long");
  assert.equal(layoutFor(722, 948, SIZES[0]).columns, 1, "but not on a screen that stands upright");
  assert.equal(layoutFor(486, 306, 1, { gutter: 30 }).columns, 1, "nor where not even two bars would fit into a line");
});

test("larger notes never bring a second page, they only take it away", () => {
  for (const [width, height, gutter] of [[716, 361, 44], [579, 361, 36], [962, 697, 72], [1208, 650, 72], [1368, 828, 72], [1848, 1010, 72]]) {
    const columns = SIZES.map((size) => layoutFor(width, height, size, { gutter }).columns);
    assert.deepEqual(columns, [...columns].sort((a, b) => b - a), `${width} × ${height}: ${columns}`);
  }
});

test("larger is larger, and staff lines are whole dots apart", () => {
  for (const dots of [1, 2, 3]) {
    const zooms = SIZES.map((size) => layoutFor(736, 960, size, { dots }).zoom);
    for (let i = 1; i < zooms.length; i++) assert.ok(zooms[i] > zooms[i - 1], `${zooms}`);
    for (const zoom of zooms) assert.ok(Math.abs(zoom * 10 * dots - Math.round(zoom * 10 * dots)) < 1e-9);
  }
});
