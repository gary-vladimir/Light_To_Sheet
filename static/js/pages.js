// The arithmetic of the music stand: how large to write on a screen, which
// lines there are, how they share out over pages, and which page to show at a
// moment of the song. Nothing in here touches the page, so it can be tested on
// its own. Lengths are pixels, bars are counted from 0, and a "system" is one
// line of music: both staves and everything that belongs to them.

import { clamp } from "./util.js";
import { largestFor } from "./notesize.js";

/** The sizes to choose from, as a factor of what suits the screen. */
export const SIZES = [0.7, 0.8, 0.9, 1, 1.12, 1.25, 1.4, 1.6, 1.8];

/**
 * How to set the score on a screen with this much room: { columns, width, zoom },
 * the pages next to each other, how wide each is, and how large to write
 * (at 1 a staff is 40 pixels high).
 *
 * Printed piano music has staves of 7 mm, made to be read from as far away as a
 * music stand is. On a tablet or a laptop that is about 36 pixels. A phone can't
 * have that and two bars in a line, so it gets smaller notes. And there should
 * always be something to look ahead to: a low screen gets notes that let a
 * second line fit, or else two pages next to each other.
 *
 * @param size    one of SIZES
 * @param gutter  the space between two pages
 * @param dots    of the screen, per pixel
 * @param onsets  how much happens in the bars of the song, see countOnsets
 */
export function layoutFor(width, height, size = 1, { gutter = 0, dots = 1, onsets } = {}) {
  const tall = Math.max(Math.min(height / 540, 0.82), height / 830);
  const suits = (w) => clamp(Math.min(0.48 + w / 1650, tall), 0.6, 1.2);
  // The busiest bar sets a limit, but not below what suits the screen: one bar shouldn't make the whole song small.
  const limited = (zoom, w) => Math.min(zoom * size, onsets ? Math.max(zoom, largestFor(w, onsets)) : Infinity);
  // Rounded so that the five lines of a staff are whole dots of the screen apart: all equally sharp.
  const even = (zoom, w) => Math.round(limited(zoom, w) * 10 * dots) / (10 * dots);
  const one = suits(width), half = Math.floor((width - gutter) / 2), two = suits(half);
  // A printed line is some 27 times as long as its staff is high. On much longer ones the way
  // back is hard to find. A system is mostly 200 to 300 high at 1; two of them need some 600.
  // Larger notes don't change this choice, or a second page would come and go with every step:
  // there are two as long as two bars fit into a line.
  const apart = width / (one * Math.min(size, 1)) > 1180 || height / one < 600;
  return width > height && apart && half / (two * size) > 400
    ? { columns: 2, width: half, zoom: even(two, half) } : { columns: 1, width, zoom: even(one, width) };
}

/** The systems of an engraved score, from where its bars are: [{ first, last, y, h }], y and h being the staves'. */
export function systemsOf(bars) {
  const systems = [];
  bars.forEach((bar, i) => {
    if (!bar) return;
    const system = systems[systems.length - 1];
    if (system && Math.abs(bar.y - system.y) < 1) system.last = i;
    else systems.push({ first: i, last: i, y: bar.y, h: bar.h });
  });
  return systems;
}

/**
 * Share systems out over pages: as few as possible, and those filled evenly,
 * so that the last one isn't left with a single line. No system is cut.
 *
 * @param systems  [{ first, last, height }], the height with ledger lines, chord names and pedal marks
 * @param room     { height, gap, spread, head }: how high a page is, the least and the most space
 *                 between two systems, and what the title takes off the first page
 * @returns [{ first, last, systems: [{ index, first, last, top, bottom }] }], first and last being bars
 */
export function pagesOf(systems, { height, gap, spread = Infinity, head = 0 }) {
  const roomOn = (i) => (i ? height : height - head);
  // best[k]: the best way to put the first k systems on pages, the last page starting with system `from`.
  const best = [{ cost: 0, from: 0 }];
  for (let k = 1; k <= systems.length; k++) {
    best.push({ cost: Infinity, from: k - 1 });
    let needed = -gap;
    for (let i = k - 1; i >= 0; i--) {
      needed += systems[i].height + gap;
      const free = roomOn(i) - needed;
      if (free < 0 && i < k - 1) break;               // too much (one alone always gets a page)
      // Another page weighs more than all the unevenness there can be.
      const cost = best[i].cost + systems.length + 1 + (free / height) ** 2;
      if (cost < best[k].cost) best[k] = { cost, from: i };
    }
  }

  const pages = [];
  for (let end = systems.length; end > 0; end = best[end].from) {
    const from = best[end].from, own = systems.slice(from, end);
    const free = Math.max(0, roomOn(from) - own.reduce((sum, s) => sum + s.height + gap, -gap));
    const between = gap + Math.min(own.length > 1 ? free / (own.length - 1) : 0, spread - gap);
    // What the gaps can't take is left above and below in equal parts.
    let top = height - roomOn(from) + (free - (between - gap) * (own.length - 1)) / 2;
    pages.unshift({
      first: own[0].first, last: own[own.length - 1].last,
      systems: own.map(({ first, last, height: h }, i) => {
        const placed = { index: from + i, first, last, top: Math.round(top), bottom: Math.round(top) + h };
        top += h + between;
        return placed;
      }),
    });
  }
  return pages;
}

/**
 * The same, but a little smaller (by 8 % at most) where that saves more pages
 * than it takes off the size: a fourth line that nearly fits should fit. A
 * system that is higher than a page is made to fit it as well.
 *
 * @param dots  how many dots of the screen the lines of a staff are apart. They
 *              come closer by whole dots only, or some would look bolder than others.
 */
export function fitPages(systems, room, dots) {
  let best = null, size = 1;
  for (let apart = dots; apart / dots >= 0.92; apart--) {
    const scale = apart / dots;
    const smaller = systems.map((s) => ({ ...s, height: Math.floor(Math.min(s.height * scale, room.height)) }));
    const pages = pagesOf(smaller, { ...room, gap: room.gap * scale });
    if (best && pages.length >= best.length * (1 - (size - scale))) continue;
    best = pages;
    size = scale;
  }
  return best;
}

/** The nearest height at which a horizontal line is sharp, because it fills whole dots of the screen. */
export function sharpen(y, thickness, dots) {
  const middle = (Math.max(1, Math.round(thickness * dots)) % 2) / 2;      // of a line of 1, 3, … dots: in the middle of one
  return (Math.round(y * dots - middle) + middle) / dots;
}

/** The number of the page a bar is on. */
export function pageOf(pages, bar) {
  let page = 0;
  while (page < pages.length - 1 && pages[page + 1].first <= bar) page++;
  return page;
}

/**
 * How a page is turned by half: the next one is laid over everything but the
 * last system. { line, shown }: where its lower edge comes to lie, and how many
 * of its systems can be seen whole above that. null if there is no room for any.
 */
export function foldOf(page, next) {
  const [above, last] = page.systems.slice(-2);
  if (!last || !next) return null;
  const line = Math.round((above.bottom + last.top) / 2);
  const shown = next.systems.filter((s) => s.bottom < line).length;
  return shown ? { line, shown } : null;
}

/** The pages that show a page by hand, one for each column: [{ page, over: null }]. */
export function spreadOf(page, columns) {
  const left = page - (page % columns);
  return Array.from({ length: columns }, (_, i) => ({ page: left + i, over: null }));
}

/** Whether a bar can be seen in a view. */
function shows(pages, view, bar) {
  return view.some(({ page, over }) => {
    if (over === null) return pageOf(pages, bar) === page;
    const own = pages[page], next = pages[over].systems;
    return bar >= own.systems[own.systems.length - 1].first && bar <= next[foldOf(own, pages[over]).shown - 1].last;
  });
}

/** On a page of one system: the part of its last bar after which the page is turned. */
const LATE = 0.7;

/**
 * What to show while the song plays: [{ page, over }] for each column. `over`
 * is the next page when that is laid over the upper part of this one.
 *
 * Someone who plays looks ahead, by a beat or a bar. A page that is turned at
 * its last note comes too late, and one that is turned earlier takes away the
 * notes being played. So only what has been played makes room for what comes
 * next. When the last system of a page begins, the next page takes the place of
 * the systems above it: from there the eyes go to the top, where they would go
 * anyway, and find it ready. The rest of that page follows when its first bar
 * begins, below where the eyes are. Of two pages next to each other, the left
 * one is turned as soon as the right one is being played. Nothing that is being
 * read ever moves.
 *
 * Only a page with a single system (large notes on a low screen) has nothing to
 * give up before its end: it is turned within its last bar, when that has been
 * read but not quite played.
 *
 * A passage that is repeated is shown as a whole if that is possible, even
 * across a turn. Then nothing moves at all, however often it comes round.
 *
 * @param at       { bar, part }: the bar being played, and how much of it has been
 * @param columns  how many pages are next to each other
 * @param loop     [first, last]: the bars that are being repeated, or null
 */
export function viewAt(pages, { bar, part = 0 }, { columns = 1, loop = null } = {}) {
  const page = pageOf(pages, bar), own = pages[page];
  if (loop && bar >= loop[0] && bar <= loop[1]) {
    const still = [spreadOf(pageOf(pages, loop[0]), columns), viewAt(pages, { bar: loop[0] }, { columns })]
      .find((view) => loop.every((end) => shows(pages, view, end)));
    if (still) return still;
  }
  // There is nothing to look ahead to after the last page, nor where a repeat goes back.
  const next = page + 1 < pages.length && !(loop && bar <= loop[1] && loop[1] <= own.last) ? page + 1 : null;
  if (next === null) return spreadOf(page, columns);
  if (columns > 1) {
    const view = spreadOf(page, columns);
    if (page % columns === columns - 1) view[0].page = next;
    return view;
  }
  if (foldOf(own, pages[next])) {
    return [{ page, over: bar >= own.systems[own.systems.length - 1].first ? next : null }];
  }
  return [{ page: bar === own.last && part >= LATE ? next : page, over: null }];
}
