// The music stand: the score alone on the whole screen, in pages that are
// turned, not scrolled. For a tablet, a phone or a laptop put on the piano.
//
// The score is engraved a second time here, as large as the screen and the
// distance it is read from ask for, in one long strip like the studio's. The
// strip is cut between its systems, and the systems are laid out on sheets.
// Turning pulls the next sheet down over the one before it. What is written on
// them stands still, only the edge moves, so the top of the new page can be
// read from the first moment. While the song plays the pages turn by
// themselves (pages.js says when and how). The studio behind the stand stays
// exactly as it was left.

import { $, clamp, press, recall, reducedMotion, remember } from "./util.js";
import { keepAwake } from "./awake.js";
import { shortcut } from "./keys.js";
import { currentDoc, on, player, sheet, state } from "./studio.js";
import { SheetView } from "./sheet.js";
import { barsIn, loopPieces } from "./bars.js";
import { countOnsets, nextStep } from "./notesize.js";
import { fitPages, foldOf, layoutFor, pageOf, sharpen, SIZES, spreadOf, systemsOf, viewAt } from "./pages.js";

const dialog = $("stand"), surface = $("stand-screen"), sheets = $("stand-sheets"), tools = $("stand-tools");

const BY_HAND = 220, BY_ITSELF = 480;      // how long a turn takes, in ms
const LINGER = 3000;                       // how long the tools stay when nothing moves
const TELLING = 15000;                     // how long it says how to turn, if nobody does
const SWIPE = 44;                          // how far a finger has to travel to turn a page, in pixels
const BEYOND = 8;                          // how far the shading of bars reaches beyond their staves, above and below
const PARKED = -24;                        // where a sheet waits: above the page, its shadow too

const make = (className, tag = "div") => Object.assign(document.createElement(tag), { className });
const playhead = make("playhead"), barCursor = make("bar-cursor");

let plan = { columns: 1, width: 0, zoom: 1 };       // how the score is set, see layoutFor
let room = { side: 0, gutter: 0, top: 0, width: 0, height: 0 };       // the margins, and how much there is between them
let pieces = [];                                    // the systems, cut out: { first, last, y, height, svg, staves: [{ el, y }] }
let pages = [], leaves = [];                        // see pagesOf; the sheets they are on
let panes = [];                                     // one or two piles of sheets
let shown = [];                                     // what is on the screen: [{ page, over }], see viewAt
let ready = false;                                  // whether the score of the open song has arrived
let onsets;                                         // how much happens in its bars
let engraved = "";                                  // the width and size the pieces were made at
let anchor = 0;                                     // the bar to stay at when everything is laid out again

// Chosen here and remembered on this device: how large, and on which paper.
let size = clamp(Math.round(recall("stand.size", SIZES.indexOf(1))) || 0, 0, SIZES.length - 1);
let dark = recall("stand.dark", false) === true;

const score = new SheetView({
  host: $("stand-osmd"), paper: $("stand-strip"), wrap: $("stand-strip"), status: $("stand-status"), playhead, barCursor,
}, { standstill: (seconds) => player.bridge(seconds) }, { zoom: () => plan.zoom, title: false, alone: true });

// ============================================================
// Laying out the pages
// ============================================================
let asked = 0, busy = false;

const dots = () => window.devicePixelRatio || 1;    // of the screen, per pixel of the page

/** How the score is set at one of the sizes. */
const planAt = (i) => layoutFor(room.width, room.height, SIZES[i], { gutter: room.gutter, dots: dots(), onsets });

/** Lay out the pages for the screen as it is now, staying at the same bar. */
async function layOut() {
  asked++;
  if (busy) return;                                 // whoever is at it looks again when done
  busy = true;
  try {
    for (let done = 0; dialog.open && done !== asked;) {
      done = asked;
      await layOutOnce();
    }
  } finally {
    busy = false;
  }
}

async function layOutOnce() {
  const width = sheets.clientWidth, height = sheets.clientHeight;
  if (!width || !height) return;
  const side = Math.round(clamp(width * 0.03, 8, 36)), top = Math.round(clamp(height * 0.022, 8, 22));
  room = { side, gutter: 2 * side, top, width: width - 2 * side, height: height - top - 6 };
  plan = planAt(size);
  for (const [id, by] of Object.entries(STEPPERS)) $(id).setAttribute("aria-disabled", String(nextSize(by) === null));

  if (!ready || score.xml !== sheet.xml || engraved !== `${plan.width} ${plan.zoom}`) {
    showBlank(width, height);
    if (!ready) return;                             // it is on its way: "engraved" comes back here
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));      // let the empty paper be seen
    if (!dialog.open || !ready) return;
    $("stand-osmd").style.width = `${plan.width}px`;
    engraved = "";
    if (score.xml === sheet.xml && score.osmd) score.engrave();
    else await score.show(sheet.xml, currentDoc().music);
    if (!dialog.open) return;                       // closed meanwhile: what isn't on the screen can't be measured
    cut();
    engraved = `${plan.width} ${plan.zoom}`;
  }
  setPages(width, height);
}

/** Cut the strip into its systems, each with everything that is drawn around its staves. */
function cut() {
  const svg = $("stand-osmd").querySelector("svg"), zoom = plan.zoom;
  pieces = svg ? systemsOf(score.bars).map((system) => ({ ...system, parts: [], staves: [], top: Infinity, bottom: -Infinity })) : [];
  if (!pieces.length) return;
  // The strip is drawn line by line: first the staves with their notes and chord names, then the brace and
  // the numbers of the bars. Such a number can be nearer to the line above than to its own.
  let line = -1, staves = false;
  for (const el of svg.children) {
    const staff = el.classList.contains("staffline");
    if (staff && !staves) line++;
    staves = staff;
    const piece = pieces[clamp(line, 0, pieces.length - 1)], box = el.getBBox();
    piece.parts.push(el);
    if (staff) piece.staves.push({ el, y: el.querySelector("path").getBBox().y * zoom });       // the first of its five lines
    if (!box.width && !box.height) continue;
    piece.top = Math.min(piece.top, box.y * zoom);
    piece.bottom = Math.max(piece.bottom, (box.y + box.height) * zoom);
  }
  for (const piece of pieces) {
    piece.y = Math.floor(piece.top - 1);
    piece.height = Math.ceil(piece.bottom + 1) - piece.y;
    piece.svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    piece.svg.setAttribute("viewBox", `0 ${piece.y / zoom} ${plan.width / zoom} ${piece.height / zoom}`);
    piece.svg.append(...piece.parts);
  }
  lit.clear();
  headsOf = new Map();
  for (const head of score.bars.flatMap((bar) => (bar ? bar.heads : []))) {
    headsOf.set(head.id, [...(headsOf.get(head.id) || []), head.el]);
  }
}

/** Clear the stand. */
function putAway() {
  for (const pane of panes) pane.remove();
  pages = [];
  leaves = [];
  panes = [];
  shown = [];
  followed = "";
  byHand = false;
  showNumber();
}

/** Put the pieces on sheets, and show the one with the bar we were at. */
function setPages(width, height) {
  const zoom = plan.zoom;
  putAway();
  let title = height > 480 && pieces.length ? titleOf(width / plan.columns) : null;
  if (title && title.height + pieces[0].height > room.height) title = null;
  pages = fitPages(pieces, { height: room.height, gap: 12 * zoom, spread: 110 * zoom, head: title ? title.height : 0 },
    Math.round(10 * zoom * dots()));
  if (!pages.length) return;                        // it couldn't be engraved, and the paper says so
  if (pages.length === 1) {                         // nothing to put next to it: then it goes in the middle
    plan = { ...plan, columns: 1 };
    room.side = Math.round((width - plan.width) / 2);
    if (title) title.el.style.width = `${width}px`;
  }
  panes = Array.from({ length: plan.columns }, () => new Pane(height));
  sheets.prepend(...panes.map((pane) => pane.el));
  sheets.classList.toggle("stand-two", plan.columns > 1);
  pages.forEach((page, i) => { leaves[i] = new Leaf(page, i ? null : title); });
  markLoop();
  surface.classList.remove("stand-waiting");
  $("stand-status").hidden = true;
  show(player.playing ? viewNow() : spreadOf(pageOf(pages, anchor), plan.columns), 0);
  state.dirty = true;                               // puts the playhead in its place
  tell();
}

/** The title above the first system: { el, height }. */
function titleOf(width) {
  const el = make("stand-title", "h2");
  el.textContent = (state.job && state.job.title) || "";
  el.style.width = `${width}px`;
  $("stand-strip").append(el);                      // to see how high it gets
  const height = el.offsetHeight;
  el.remove();
  return { el, height };
}

/** Empty music paper in place of the pages, to look at while the notes are being engraved. */
function showBlank(width, height) {
  putAway();                                        // the song may play on meanwhile, and they don't fit the plan any more
  const { columns, zoom } = plan, page = width / columns, space = 10 * zoom;
  const rows = Math.max(1, Math.floor(room.height / (27 * space))), pitch = room.height / rows;
  let lines = "";
  for (let column = 0; column < columns; column++) {
    const x = column * page + room.side + 2 * space;
    for (let row = 0; row < rows; row++) {
      const y = Math.round(room.top + pitch * (row + 0.5) - 7 * space);
      for (const staff of [0, 10]) for (let i = 0; i < 5; i++) lines += `M${x} ${y + (staff + i) * space + 0.5}h${plan.width - 4 * space}`;
      lines += `M${x} ${y}v${14 * space}`;
    }
  }
  for (const old of sheets.querySelectorAll(".stand-blank")) old.remove();
  const blank = make("stand-blank");
  blank.innerHTML = `<svg width="${width}" height="${height}"><path d="${lines}"/></svg>`;
  sheets.prepend(blank);
  say("Engraving…");
  surface.classList.add("stand-waiting");
}

function say(text, isError = false) {
  const line = $("stand-status");
  line.textContent = text;
  line.hidden = false;
  line.classList.toggle("error", isError);
}

// ============================================================
// Sheets, and how they are turned
// ============================================================
/** One sheet: a page of the score that can be pulled down over another. */
class Leaf {
  constructor(page, title) {
    this.el = make("stand-leaf");
    this.face = make("stand-face");
    this.el.append(this.face);
    if (title) {
      title.el.style.top = `${room.top}px`;
      this.face.append(title.el);
    }
    this.systems = page ? page.systems.map((system) => {
      const { svg, height, y, staves } = pieces[system.index], { left, top, scale } = placeOf(system);
      svg.setAttribute("width", plan.width * scale);
      svg.setAttribute("height", height * scale);
      svg.style.left = `${left}px`;
      // Each staff is moved by less than a dot to where its lines are sharp: the upper one with all the rest, then the lower one.
      const size = plan.zoom * scale;
      let above = top + y * scale;
      staves.forEach((staff, i) => {
        const at = above + (staff.y - y) * scale, off = sharpen(at, size, dots()) - at;
        if (i) staff.el.setAttribute("transform", `translate(0 ${off / size})`); else above += off;
      });
      svg.style.top = `${above}px`;
      this.face.append(svg);
      return { system, svg, mark: null };
    }) : [];
    this.seen = Infinity;                           // how many of them can be seen
  }

  /** Mark the bars that are being repeated: a piece for each of their lines, or none. */
  mark(marks) {
    for (const line of this.systems) {
      if (line.mark) line.mark.remove();
      line.mark = null;
      const piece = marks.find((mark) => mark.line === line.system.index);
      if (!piece) continue;
      const place = placeOf(line.system);
      line.mark = make(`loop-mark${piece.begins ? " begins" : ""}${piece.ends ? " ends" : ""}`);
      layOver(line.mark, piece, place);
      line.mark.style.width = `${piece.w * place.scale}px`;
      this.face.prepend(line.mark);                 // under the notes
    }
    this.reveal(this.seen);
  }

  /** Pull it down as far as this. The sheet moves, what is written on it doesn't. */
  lay(down, full) {
    this.el.style.transform = `translateY(${down - full}px)`;
    this.face.style.transform = `translateY(${full - down}px)`;
  }

  /** Move it from one height to another; resolves the animations, or null when it is there at once. */
  slide(from, to, full, duration) {
    this.lay(to, full);
    if (!duration || reducedMotion() || !this.el.animate) return null;
    const y = (value) => ({ transform: `translateY(${value}px)` });
    const timing = { duration, easing: "cubic-bezier(0.3, 0, 0.2, 1)" };
    return [this.el.animate([y(from - full), y(to - full)], timing), this.face.animate([y(full - from), y(full - to)], timing)];
  }

  /** Only the first systems are shown while the sheet lies over half of another. */
  reveal(count) {
    this.seen = count;
    this.systems.forEach(({ svg, mark }, i) => {
      svg.style.visibility = i < count ? "" : "hidden";
      if (mark) mark.hidden = i >= count;
    });
  }
}

/** Where the strip would lie for one of its systems to come where it is on its sheet, and how large. */
function placeOf({ index, top, bottom }) {
  const { y, height } = pieces[index], scale = (bottom - top) / height;
  return { left: room.side + plan.width * (1 - scale) / 2, top: room.top + top - y * scale, scale };
}

/** Lay something over the staves of a system: it stands at x in the strip, and a little beyond them above and below. */
function layOver(el, { x, y, h }, { left, top, scale }) {
  el.style.transform = `translate(${left + x * scale}px, ${top + y * scale - BEYOND}px)`;
  el.style.height = `${h * scale + 2 * BEYOND}px`;
}

/** A pile of sheets: the whole screen, or the left or right half of it. */
class Pane {
  constructor(height) {
    this.el = make("stand-pane");
    this.height = height;
    this.page = this.over = null;
    this.line = 0;                                  // how far down the sheet on top is
    this.settle = null;                             // brings a turn that is under way to its end
  }

  /** Show a page, with another laid over it down to the fold ({ line, shown }), or without. */
  show(page, over, fold, duration) {
    if (page === this.page && over === this.over) return;
    if (this.settle) this.settle();
    const { page: before, over: lying, line, height: full } = this;
    Object.assign(this, { page, over, line: over === null ? 0 : fold.line });

    let below = page, moving = null, from = 0, to = 0;
    if (over !== null) [moving, from, to] = [over, PARKED, fold.line];                    // half a turn
    else if (page === lying) [below, moving, from, to] = [before, page, line, full];      // the other half
    else if (page === before) [moving, from, to] = [lying, line, PARKED];                 // half a turn back
    else if (before !== null && page > before) [below, moving, from, to] = [before, page, PARKED, full];
    else if (before !== null) [moving, from, to] = [before, full, PARKED];                // back: the upper sheet goes

    this._place(below, 1, full);
    if (moving === null) { this._tidy(); return; }
    const leaf = this._place(moving, 2, to);
    leaf.reveal(over === null ? Infinity : fold.shown);
    const slides = leaf.slide(from, to, full, duration);
    if (!slides) { this._tidy(); return; }
    this.settle = () => {
      this.settle = slides[0].onfinish = null;
      for (const slide of slides) slide.cancel();
      this._tidy();
    };
    slides[0].onfinish = this.settle;
  }

  /** Put the pile away. A turn has to end before that: afterwards it would reach for the sheets of the next pile. */
  remove() {
    if (this.settle) this.settle();
    this.el.remove();
  }

  _place(page, z, down) {
    const leaf = leafOf(page);
    if (leaf.el.parentNode !== this.el) this.el.append(leaf.el);
    leaf.el.style.zIndex = z;
    leaf.lay(down, this.height);
    return leaf;
  }

  /** The turn is over: put the sheets before and after this one at hand, and the others away. */
  _tidy() {
    const { page, over, height } = this, step = plan.columns;
    const wanted = new Map([[page - step, [0, height]], [page, [1, height]], [page + step, [3, PARKED]]]);
    if (over !== null) wanted.set(over, [2, this.line]);
    leaves.forEach((leaf, i) => { if (!wanted.has(i) && leaf.el.parentNode === this.el) leaf.el.remove(); });
    for (const [i, [z, down]] of wanted) {
      if (i < 0 || i >= pages.length + step - 1) continue;
      const leaf = this._place(i, z, down);
      if (i !== over) leaf.reveal(Infinity);
    }
  }
}

/** The sheet with this page; next to the last page of an odd number lies an empty one. */
function leafOf(page) { return leaves[page] || (leaves[page] = new Leaf(null)); }

function show(view, duration) {
  shown = view;
  view.forEach(({ page, over }, i) => panes[i].show(page, over, over === null ? null : foldOf(pages[page], pages[over]), duration));
  showNumber();
}

function showNumber() {
  const numbers = shown.map((v) => v.page + 1).filter((n) => n <= pages.length).sort((a, b) => a - b);
  $("stand-number").textContent = numbers.length ? `${numbers.join("–")} /\u00a0${pages.length}` : "";
  // Not "disabled": a swipe may still begin there.
  $("stand-back").setAttribute("aria-disabled", String(!numbers.length || (numbers[0] === 1 && !halfway())));
  $("stand-on").setAttribute("aria-disabled", String(!numbers.length || (numbers[numbers.length - 1] === pages.length && !halfway())));
}

/** Whether the next page is showing already, but not all of it. */
const halfway = () => shown.some((v) => v.over !== null) || (shown.length > 1 && shown[0].page > shown[1].page);

/** Turn by hand: one page (or two, side by side) on or back. */
function turn(step) {
  if (!shown.length) return;
  const here = Math.min(...shown.map((v) => v.page)), { columns } = plan;
  // Half a turn is completed by going on, and undone by going back.
  goTo(here - (here % columns) + (step > 0 ? columns : halfway() ? 0 : -columns));
}

function goTo(page) {
  if (page < 0 || page >= pages.length || !shown.length) return;
  told();
  anchor = pages[page].first;
  byHand = true;
  show(spreadOf(page, plan.columns), BY_HAND);
}

// ============================================================
// Playing along
// ============================================================
let followed = "";                                  // the last view that playing asked for
let byHand = false;                                 // whether what is shown was turned to by hand
let jumped = false;                                 // whether the playhead has gone somewhere else
let headsOf = new Map();                            // note id -> the heads it is written with
const lit = new Map();                              // the same, of the notes that sound

const barAt = (time) => { const place = score.place(time); return place ? place.index : 0; };
/** The bars that are being repeated, or null: by the lines of the score that lies here, a change may still be on its way. */
const repeated = () => player.loop && barsIn(score.measureTimes, player.loop);

function viewNow() {
  const place = score.place(player.time) || { index: 0, part: 0 };
  return viewAt(pages, { bar: place.index, part: place.part }, { columns: plan.columns, loop: repeated() });
}

/** They are marked as in the studio's score. */
function markLoop() {
  const bars = repeated(), marks = bars ? loopPieces(score.bars, bars) : [];
  for (const leaf of leaves) leaf.mark(marks);
}
player.addEventListener("loop", markLoop);

// A jump, or a repeat going back: whatever was turned by hand before no longer matters.
player.addEventListener("seek", () => { jumped = true; followed = ""; byHand = false; });

on("frame", (time) => {
  if (!dialog.open || !pages.length) return;
  const place = score.place(time);
  point(place);
  light(player.playing || time > player.start ? time : -1);
  if (!player.playing && !jumped) return;
  jumped = false;
  anchor = place ? place.index : 0;
  const view = player.playing ? viewNow() : spreadOf(pageOf(pages, anchor), plan.columns), key = JSON.stringify(view);
  if (key === followed) return;
  followed = key;
  // Whoever was quicker and has turned the page already keeps it.
  const ahead = spreadOf(Math.max(...view.map((v) => v.over ?? v.page)), plan.columns);
  if (byHand && JSON.stringify(shown) === JSON.stringify(ahead)) return;
  byHand = false;
  show(view, BY_ITSELF);
});

/** Put the playhead and the shading of the bar where they belong. */
function point(place) {
  // Before anything has been played there is only the score to read.
  const visible = Boolean(place) && (player.playing || player.time > player.start);
  playhead.hidden = barCursor.hidden = !visible;
  if (!visible) return;
  const bar = score.bars[place.index], page = pageOf(pages, place.index), { face } = leaves[page];
  const at = placeOf(pages[page].systems.find((s) => place.index <= s.last));
  if (playhead.parentNode !== face) face.append(barCursor, playhead);
  layOver(playhead, { ...bar, x: place.x }, at);
  layOver(barCursor, bar, at);
  barCursor.style.width = `${bar.w * at.scale}px`;
}

/** The notes that sound take the colour of their hand, and so do those to be played next when somebody practises. */
function light(time) {
  const sounding = new Map();
  for (const note of player.notes) {
    if (note.start > time) break;
    if (note.end > time) sounding.set(note.id, note.hand);
  }
  // Practising marks them in the studio's score. While notes are corrected, the marks there mean something else.
  if ($("fix-mode").getAttribute("aria-pressed") !== "true") {
    for (const [id, hand] of sheet.marks) if (hand !== "removed") sounding.set(id, hand);
  }
  for (const [id, heads] of lit) {
    if (sounding.has(id)) continue;
    for (const el of heads) delete el.dataset.lit;
    lit.delete(id);
  }
  for (const [id, hand] of sounding) {
    if (lit.has(id)) continue;
    const heads = headsOf.get(id) || [];
    for (const el of heads) el.dataset.lit = hand;
    lit.set(id, heads);
  }
}

function togglePlay() {
  // It plays what is being looked at: if the playhead is on another page, it comes here.
  const page = pageOf(pages, barAt(player.time));
  if (!player.playing && shown.length && !shown.some((v) => v.page === page)) {
    const { first } = pages[Math.min(...shown.map((v) => v.page))];
    player.seek(first ? score.measureTimes[first] : player.start);
  }
  followed = "";
  player.toggle();
}

function syncPlay() {
  $("stand-play-icon").setAttribute("d", player.playing ? "M6 4h4v16H6zM14 4h4v16h-4z" : "M7 4l14 8-14 8z");
  $("stand-play").setAttribute("aria-label", player.playing ? "Pause" : "Play");
}
for (const type of ["state", "seek", "ended"]) player.addEventListener(type, syncPlay);
player.addEventListener("ended", () => { if (dialog.open) showTools(); });

// ============================================================
// Opening and closing
// ============================================================
let letSleep = null, themeBefore = "", goneFull = false, opener = null;
let goingBack = false;                              // on the way to the page's entry in the history from before the stand
const theme = document.querySelector('meta[name="theme-color"]');

async function open() {
  if (dialog.open || !currentDoc()) return;
  tidyUp();
  const place = sheet.place(player.time);
  anchor = place ? place.index : 0;
  themeBefore = theme ? theme.content : "";
  opener = document.activeElement;
  putAway();                                        // what is left from last time may be another song, or another place
  dialog.showModal();
  if (!goingBack) history.pushState({ stand: true }, "");       // a phone's "back" closes the stand, not the app
  sheets.focus({ preventScroll: true });
  cover(true);
  dress();
  showTools();
  letSleep = keepAwake();
  // The whole screen where that exists (not on an iPhone); the window otherwise.
  const full = surface.requestFullscreen && document.fullscreenEnabled
    ? surface.requestFullscreen({ navigationUI: "hide" }).then(() => {
      if (dialog.open) goneFull = true; else leaveFull();          // on a Mac it takes half a second, and one can be faster
    }, () => {}) : null;
  await Promise.race([full, new Promise((r) => setTimeout(r, 900))]);
  if (dialog.open) sizes.observe(sheets);           // lays the pages out, now and whenever there is another size
}

/**
 * The studio rests while the stand is in front of it: it neither draws itself
 * nor engraves its score for a screen that isn't its own, which would hold up
 * the pages here.
 */
function cover(covered) {
  state.covered = covered;
  state.dirty = true;                               // afterwards it has to catch up
  $("benches").classList.toggle("covered", covered);
}

/** Leave the full screen first: the studio comes back when it has its own room again. */
async function close() {
  sizes.disconnect();
  await leaveFull();
  dialog.close();
}
const leaveFull = async () => { if (document.fullscreenElement) await document.exitFullscreen().catch(() => {}); };

/** Undo what open() has done to the page around the stand. */
function tidyUp() {
  if (!letSleep) return;                            // it has been done
  sizes.disconnect();
  goneFull = false;
  letSleep();
  letSleep = null;
  hush();
  if (theme) theme.content = themeBefore;
  if (history.state && history.state.stand && !goingBack) { goingBack = true; history.back(); }
}

dialog.addEventListener("close", async () => {
  if (dialog.open) return;                          // this comes a moment later: it has been opened again, and open() has tidied up
  tidyUp();
  await leaveFull();                                // Escape may have closed the dialog alone
  if (dialog.open) return;
  cover(false);
  // The browser gives the focus back by itself, but not to something that is hidden or while something fills the screen.
  opener.focus({ preventScroll: true });
  if (opener !== document.body && document.activeElement !== opener) $("song-more").focus({ preventScroll: true });      // it was in the menu
});
window.addEventListener("popstate", (e) => {
  if (goingBack) {                                  // that was the stand itself, a moment after it was closed
    goingBack = false;
    if (dialog.open) history.pushState({ stand: true }, "");    // and opened again already
  } else if (dialog.open && !(e.state && e.state.stand)) close();
});
document.addEventListener("fullscreenchange", () => {
  if (goneFull && !document.fullscreenElement) dialog.close();
});

let waiting = 0;
const sizes = new ResizeObserver(() => {
  clearTimeout(waiting);
  waiting = setTimeout(layOut, shown.length ? 160 : 0);
});

on("song", () => { ready = false; $("stand-open").hidden = !dialog.showModal; });
on("engraved", () => {
  if (!currentDoc()) return;                        // the song has been left meanwhile
  ready = Boolean(sheet.xml);
  onsets = countOnsets(currentDoc().music.noteheads);
  $("stand-open").hidden = !dialog.showModal || !ready;
  if (!dialog.open) return;
  if (ready) layOut(); else say("The score couldn't be loaded. Close the music stand to try again.", true);
});
on("leave", () => {
  dialog.close();
  putAway();
  score.clear();
  pieces = [];
  engraved = "";
  ready = false;
});
$("stand-open").addEventListener("click", open);
shortcut("s", "Music stand", open, { when: () => !$("stand-open").hidden });

// ============================================================
// The tools at the foot of the page
// ============================================================
// Out of sight they are only transparent, so that a screen reader still finds
// them. For a finger they aren't there then: where it comes down it brings them
// back, and lifting it doesn't press the tool that has appeared under it.
let idle = 0;
let under;                                          // the button a finger or the mouse came down on, or null, until the click
const moved = (e) => e.movementX || e.movementY;    // a mouse at rest reports a move, too, when something changes under it

function showTools() {
  surface.classList.add("stand-active");
  clearTimeout(idle);
  idle = setTimeout(() => {
    if (tools.querySelector(":focus-visible")) showTools();             // somebody is on the way through them by keyboard
    else surface.classList.remove("stand-active");
  }, LINGER);
}
surface.addEventListener("pointerdown", (e) => { under = e.target.closest("button"); showTools(); });
surface.addEventListener("pointermove", (e) => { if (moved(e)) showTools(); });
tools.addEventListener("focusin", (e) => { if (e.target.matches(":focus-visible")) { told(); showTools(); } });
surface.addEventListener("click", (e) => {
  if (under !== undefined && e.target.closest("button") !== under) e.stopPropagation();
  under = undefined;
  // Keys go to the page again: a pedal that sends the space bar must turn, not press the button once more.
  if (e.detail) sheets.focus({ preventScroll: true });
}, true);

// The first time on a device it says how to turn, at the foot of the page in the
// place of the tools. It goes when that has been done or has been said for a
// while, or when somebody goes for the tools. Closed before that, it comes again.
let telling = 0;

function tell() {
  if (telling || pages.length <= plan.columns || recall("stand.told", false)) return;
  $("stand-hint").textContent = `${press()} to turn the page, on the left to go back.`;
  surface.classList.add("stand-telling");
  telling = setTimeout(told, TELLING);
}

function told() {
  if (!telling) return;
  remember("stand.told", true);
  hush();
  showTools();
}

function hush() {
  clearTimeout(telling);
  telling = 0;
  surface.classList.remove("stand-telling");
}
for (const type of ["pointerdown", "pointermove"]) {
  tools.addEventListener(type, (e) => { if (!e.target.closest("button") && (type === "pointerdown" || moved(e))) told(); });
}

function dress() {
  dialog.dataset.paper = dark ? "dark" : "light";
  $("stand-dark").setAttribute("aria-pressed", String(dark));
  if (theme) theme.content = getComputedStyle(dialog).backgroundColor;
}

function setSize(next) {
  if (!SIZES[next] || !room.width || next === size) return;
  size = next;
  remember("stand.size", size);
  layOut();
}

const STEPPERS = { "stand-smaller": -1, "stand-larger": 1 };
/** The next size up (1) or down (-1), or null. On a coarse screen two can come to the same, and in a busy song the largest do. */
const nextSize = (by) => nextStep(size, by, (i) => planAt(i).zoom, { least: 0, most: SIZES.length - 1 });

function stepSize(by) {
  const next = room.width ? nextSize(by) : null;
  if (next !== null) setSize(next);
}

function setDark() {
  dark = !dark;
  remember("stand.dark", dark);
  dress();
}

$("stand-close").addEventListener("click", close);
for (const [id, by] of Object.entries(STEPPERS)) $(id).addEventListener("click", () => stepSize(by));
$("stand-dark").addEventListener("click", setDark);
$("stand-play").addEventListener("click", togglePlay);

// ============================================================
// Turning: keys and pedals, taps, swipes, the wheel (and two fingers for the size)
// ============================================================
// A page-turning pedal is a small keyboard. Which keys it sends depends on its
// make and mode: the arrows (up and down for most), Page Up and Down, or Space.
const KEYS = {
  ArrowRight: () => turn(1), ArrowDown: () => turn(1), PageDown: () => turn(1), Enter: () => turn(1),
  ArrowLeft: () => turn(-1), ArrowUp: () => turn(-1), PageUp: () => turn(-1), Backspace: () => turn(-1),
  " ": (e) => turn(e.shiftKey ? -1 : 1),
  Home: () => goTo(0), End: () => goTo(pages.length - 1 - ((pages.length - 1) % plan.columns)),
  p: togglePlay, d: setDark, "+": () => stepSize(1), "=": () => stepSize(1), "-": () => stepSize(-1),
};

document.addEventListener("keydown", (e) => {
  if (!dialog.open || e.metaKey || e.ctrlKey || e.altKey) return;
  showTools();
  const run = KEYS[e.key.length === 1 ? e.key.toLowerCase() : e.key];
  if (!run) return;
  if ((e.key === " " || e.key === "Enter") && document.activeElement.closest(".stand button")) return;      // presses it
  e.preventDefault();
  if (!e.repeat) run(e);                            // a foot that rests on the pedal turns one page
});

$("stand-back").addEventListener("click", () => turn(-1));
$("stand-on").addEventListener("click", () => turn(1));

let finger = null;                                  // the first one on the page: { id, x, y, done, swiped }
const pinch = { fingers: new Map(), apart: 0, factor: 1 };
const distance = () => { const [a, b] = [...pinch.fingers.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };

sheets.addEventListener("pointerdown", (e) => {
  if (e.isPrimary) {
    finger = { id: e.pointerId, x: e.clientX, y: e.clientY, done: e.pointerType === "mouse" };
    pinch.fingers.clear();
  }
  pinch.fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch.fingers.size !== 2) return;
  finger.done = finger.swiped = true;               // two fingers don't turn, they stretch
  pinch.apart = distance();
});
sheets.addEventListener("pointermove", (e) => {
  if (!pinch.fingers.has(e.pointerId)) return;
  pinch.fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch.apart) { stretch(distance() / pinch.apart); return; }
  if (!finger || finger.done || e.pointerId !== finger.id) return;
  const dx = e.clientX - finger.x, dy = e.clientY - finger.y, across = Math.abs(dx) > Math.abs(dy);
  if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE) return;
  finger.done = finger.swiped = true;
  turn(-Math.sign(across ? dx : dy));               // to the left or up: on
});
for (const type of ["pointerup", "pointercancel"]) {
  sheets.addEventListener(type, (e) => {
    pinch.fingers.delete(e.pointerId);
    if (!pinch.apart) return;
    // The notes have grown or shrunk with the fingers; now they are engraved at the size nearest to that.
    const wanted = Math.log(plan.zoom * pinch.factor), off = (i) => Math.abs(Math.log(planAt(i).zoom) - wanted);
    pinch.apart = 0;
    stretch(1);
    setSize([...SIZES.keys()].reduce((best, i) => (off(i) < off(best) ? i : best), size));
  });
}
function stretch(factor) {
  pinch.factor = clamp(factor, planAt(0).zoom / plan.zoom, planAt(SIZES.length - 1).zoom / plan.zoom);
  sheets.style.setProperty("--stretch", pinch.factor);
}
sheets.addEventListener("click", (e) => {           // the end of a swipe is not a tap
  if (e.detail && finger && finger.swiped) e.stopPropagation();
}, true);

const wheel = { way: 0, last: 0, used: false };
sheets.addEventListener("wheel", (e) => {
  e.preventDefault();
  if (e.timeStamp - wheel.last > 180) Object.assign(wheel, { way: 0, used: false });
  wheel.last = e.timeStamp;
  wheel.way += Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
  if (wheel.used || Math.abs(wheel.way) < 30) return;
  wheel.used = true;                                // one page for one push, however long it rolls on
  if (e.ctrlKey) stepSize(-Math.sign(wheel.way)); else turn(Math.sign(wheel.way));       // Ctrl: two fingers on a trackpad
}, { passive: false });
