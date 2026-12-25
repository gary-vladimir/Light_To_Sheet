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

import { $, clamp, reducedMotion } from "./util.js";
import { shortcut } from "./keys.js";
import { currentDoc, on, player, sheet, state } from "./studio.js";
import { SheetView } from "./sheet.js";
import { foldOf, layoutFor, pageOf, pagesOf, SIZES, spreadOf, systemsOf, viewAt } from "./pages.js";

const dialog = $("stand"), screen = $("stand-screen"), sheets = $("stand-sheets"), tools = $("stand-tools");

const BY_HAND = 220, BY_ITSELF = 480;      // how long a turn takes, in ms
const LINGER = 3000;                       // how long the tools stay when nothing moves
const SWIPE = 44;                          // how far a finger has to travel to turn a page, in pixels
const PARKED = -24;                        // where a sheet waits: above the page, its shadow too

const make = (className, tag = "div") => Object.assign(document.createElement(tag), { className });
const playhead = make("playhead"), barCursor = make("bar-cursor");

let plan = { columns: 1, width: 0, zoom: 1 };       // how the score is set, see layoutFor
let room = { side: 0, top: 0, height: 0 };          // the margins, and how high the music may be
let pieces = [];                                    // the systems, cut out: { first, last, height, scale, y, svg }
let pages = [], leaves = [];                        // see pagesOf; the sheets they are on
let panes = [];                                     // one or two piles of sheets
let shown = [];                                     // what is on the screen: [{ page, over }], see viewAt
let engraved = "";                                  // the width and size the pieces were made at
let anchor = 0;                                     // the bar to stay at when everything is laid out again

const score = new SheetView({
  host: $("stand-osmd"), paper: $("stand-strip"), wrap: $("stand-strip"), status: $("stand-status"), playhead, barCursor,
}, {}, { zoom: () => plan.zoom, title: false, alone: true });

// ============================================================
// What is remembered on this device
// ============================================================
const kept = { size: SIZES.indexOf(1), dark: false };
try {
  const { size, dark } = JSON.parse(localStorage.getItem("stand")) || {};
  if (SIZES[size]) kept.size = size;
  kept.dark = Boolean(dark);
} catch { /* nothing kept, or not allowed to: as it comes */ }

function keep() {
  try { localStorage.setItem("stand", JSON.stringify(kept)); } catch { /* then only for now */ }
}

// ============================================================
// Laying out the pages
// ============================================================
let asked = 0, busy = false;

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
  const side = Math.round(clamp(width * 0.03, 8, 36));
  room = { side, top: Math.round(clamp(height * 0.022, 8, 22)), height: 0 };
  room.height = height - room.top - 6;
  plan = layoutFor(width - 2 * side, room.height, SIZES[kept.size], { gutter: 2 * side, dots: window.devicePixelRatio || 1 });

  if (!sheet.xml || score.xml !== sheet.xml || engraved !== `${plan.width} ${plan.zoom}`) {
    showBlank(width, height);
    if (!sheet.xml) return;                         // it is on its way: "engraved" comes back here
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));      // let the empty paper be seen
    // Engraving takes the whole machine for a moment; music that plays meanwhile would stumble.
    const playing = player.playing;
    if (playing) player.pause();
    $("stand-osmd").style.width = `${plan.width}px`;
    if (score.xml === sheet.xml && score.osmd) score.engrave();
    else await score.show(sheet.xml, currentDoc().music);
    cut();
    engraved = `${plan.width} ${plan.zoom}`;
    if (playing) player.play();
  }
  setPages(width, height);
}

/** Cut the strip into its systems, each with everything that is drawn around its staves. */
function cut() {
  const svg = $("stand-osmd").querySelector("svg"), zoom = plan.zoom;
  pieces = systemsOf(score.bars).map((system) => ({ ...system, parts: [], top: Infinity, bottom: -Infinity }));
  if (!svg || !pieces.length) { pieces = []; return; }
  const parts = [...svg.children].map((el) => [el, el.getBBox()]).filter(([, box]) => box.width || box.height);
  for (const [el, box] of parts) {
    // Chord names, bar numbers and pedal marks belong to the staves they are nearest to.
    const top = box.y * zoom, bottom = (box.y + box.height) * zoom;
    let nearest = null, least = Infinity;
    for (const piece of pieces) {
      const away = Math.max(piece.y - bottom, top - (piece.y + piece.h), 0);
      if (away < least) { least = away; nearest = piece; }
    }
    nearest.parts.push(el);
    nearest.top = Math.min(nearest.top, top);
    nearest.bottom = Math.max(nearest.bottom, bottom);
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

/** Put the pieces on sheets, and show the one with the bar we were at. */
function setPages(width, height) {
  const zoom = plan.zoom;
  leaves = [];
  shown = [];
  followed = "";
  for (const piece of pieces) piece.scale = Math.min(1, room.height / piece.height);
  const title = height > 480 ? titleOf(width / plan.columns) : null;
  pages = pagesOf(pieces.map(({ first, last, height: h, scale }) => ({ first, last, height: Math.floor(h * scale) })), {
    height: room.height, gap: Math.round(12 * zoom), spread: Math.round(70 * zoom), head: title ? title.height : 0,
  });
  for (const pane of panes) pane.el.remove();
  panes = Array.from({ length: plan.columns }, () => new Pane(height));
  sheets.prepend(...panes.map((pane) => pane.el));
  sheets.classList.toggle("two", plan.columns > 1);
  pages.forEach((page, i) => { leaves[i] = new Leaf(page, i ? null : title); });
  if (!pages.length) { showNumber(); return; }
  screen.classList.remove("waiting");
  show(player.playing ? viewNow() : spreadOf(pageOf(pages, anchor), plan.columns), 0);
  state.dirty = true;                               // puts the playhead in its place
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

/** Empty music paper, to look at while the notes are being engraved. */
function showBlank(width, height) {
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
  $("stand-status").textContent = "Engraving…";
  $("stand-status").hidden = false;
  screen.classList.add("waiting");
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
    this.systems = page ? page.systems.map(({ index, top }) => {
      const { svg, height, scale } = pieces[index];
      svg.setAttribute("width", plan.width * scale);
      svg.setAttribute("height", height * scale);
      svg.style.left = `${room.side + plan.width * (1 - scale) / 2}px`;
      svg.style.top = `${room.top + top}px`;
      this.face.append(svg);
      return svg;
    }) : [];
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
  reveal(count) { this.systems.forEach((svg, i) => { svg.style.visibility = i < count ? "" : "hidden"; }); }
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
      this.settle = null;
      for (const slide of slides) slide.cancel();
      this._tidy();
    };
    slides[0].onfinish = this.settle;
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
  $("stand-number").textContent = numbers.length ? `${numbers.join("–")} / ${pages.length}` : "";
  $("stand-back").disabled = !numbers.length || (numbers[0] === 1 && !halfway());
  $("stand-on").disabled = !numbers.length || (numbers[numbers.length - 1] === pages.length && !halfway());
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
  anchor = pages[page].first;
  show(spreadOf(page, plan.columns), BY_HAND);
}

// ============================================================
// Playing along
// ============================================================
let followed = "";                                  // the last view that playing asked for
let headsOf = new Map();                            // note id -> the heads it is written with
const lit = new Map();                              // the same, of the notes that sound

function viewNow() {
  const place = score.place(player.time);
  const until = player.loop ? score.place(player.loop[1] - 0.01) : null;
  return viewAt(pages, { bar: place ? place.index : 0, part: place ? place.part : 0 },
    { columns: plan.columns, until: until ? until.index : Infinity });
}

on("frame", (time) => {
  if (!dialog.open || !pages.length) return;
  const place = score.place(time);
  point(place);
  light(player.playing || time > player.start ? time : -1);
  if (!player.playing) return;
  anchor = place ? place.index : 0;
  const view = viewNow(), key = JSON.stringify(view);
  if (key === followed) return;
  followed = key;
  // Whoever was quicker and has turned the page already keeps it.
  const ahead = spreadOf(Math.max(...view.map((v) => v.over ?? v.page)), plan.columns);
  if (JSON.stringify(shown) !== JSON.stringify(ahead)) show(view, BY_ITSELF);
});

/** Put the playhead and the shading of the bar where they belong. */
function point(place) {
  // Before anything has been played there is only the score to read.
  const visible = Boolean(place) && (player.playing || player.time > player.start);
  playhead.hidden = barCursor.hidden = !visible;
  if (!visible) return;
  const bar = score.bars[place.index], page = pageOf(pages, place.index);
  const system = pages[page].systems.find((s) => place.index <= s.last), { y, scale } = pieces[system.index];
  const left = room.side + plan.width * (1 - scale) / 2, top = room.top + system.top + (bar.y - y) * scale - 8;
  const { face } = leaves[page];
  if (playhead.parentNode !== face) face.append(barCursor, playhead);
  playhead.style.transform = `translate(${left + place.x * scale}px, ${top}px)`;
  barCursor.style.transform = `translate(${left + bar.x * scale}px, ${top}px)`;
  barCursor.style.width = `${bar.w * scale}px`;
  playhead.style.height = barCursor.style.height = `${bar.h * scale + 16}px`;
}

/** The notes that sound take the colour of their hand. */
function light(time) {
  const sounding = new Map();
  for (const note of player.notes) {
    if (note.start > time) break;
    if (note.end > time) sounding.set(note.id, note.hand);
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
  const place = score.place(player.time), page = pageOf(pages, place ? place.index : 0);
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
let lock = null, themeBefore = "", goneFull = false;
const theme = document.querySelector('meta[name="theme-color"]');

async function open() {
  if (dialog.open || !currentDoc()) return;
  const place = sheet.place(player.time);
  anchor = place ? place.index : 0;
  themeBefore = theme ? theme.content : "";
  dialog.showModal();
  sheets.focus({ preventScroll: true });
  state.covered = true;
  dress();
  showTools();
  stayAwake();
  // The whole screen where that exists (not on an iPhone); the window otherwise.
  const full = screen.requestFullscreen && document.fullscreenEnabled
    ? screen.requestFullscreen({ navigationUI: "hide" }).then(() => { goneFull = true; }, () => {}) : null;
  await Promise.race([full, new Promise((r) => setTimeout(r, 900))]);
  if (dialog.open) sizes.observe(sheets);           // lays the pages out, now and whenever there is another size
}

dialog.addEventListener("close", () => {
  sizes.disconnect();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  goneFull = false;
  if (lock) lock.release().catch(() => {});
  lock = null;
  if (theme) theme.content = themeBefore;
  state.covered = false;
  state.dirty = true;                               // the studio catches up
});
document.addEventListener("fullscreenchange", () => {
  if (goneFull && !document.fullscreenElement) dialog.close();
});

let waiting = 0;
const sizes = new ResizeObserver(() => {
  clearTimeout(waiting);
  waiting = setTimeout(layOut, shown.length ? 160 : 0);
});

/** Keep the screen from going dark while there is music on it. */
async function stayAwake() {
  if (!navigator.wakeLock || !dialog.open || document.visibilityState !== "visible") return;
  try {
    const mine = await navigator.wakeLock.request("screen");
    if (dialog.open) lock = mine; else mine.release();
  } catch { /* a nearly empty battery, for one: then it goes dark as usual */ }
}
document.addEventListener("visibilitychange", stayAwake);         // the system takes it back when we are out of sight

on("song", () => { $("stand-open").hidden = !dialog.showModal; });
on("engraved", () => {
  $("stand-open").hidden = !dialog.showModal || !sheet.xml;
  if (dialog.open) layOut();
});
on("leave", () => dialog.close());
$("stand-open").addEventListener("click", open);
shortcut("s", "Put the score on the music stand", open);

// ============================================================
// The tools at the foot of the page
// ============================================================
let idle = 0, overTools = false;

function showTools() {
  screen.classList.add("active");
  clearTimeout(idle);
  idle = setTimeout(() => {
    if (overTools || tools.querySelector(":focus-visible")) showTools();
    else screen.classList.remove("active");
  }, LINGER);
}
screen.addEventListener("pointerdown", showTools);
screen.addEventListener("pointermove", (e) => { if (e.movementX || e.movementY) showTools(); });
tools.addEventListener("pointerover", (e) => { overTools = e.pointerType === "mouse"; });
tools.addEventListener("pointerout", () => { overTools = false; });
// Keys go to the page again after a click: a pedal that sends the space bar must turn, not press the button once more.
screen.addEventListener("click", (e) => { if (e.detail) sheets.focus({ preventScroll: true }); });

function dress() {
  dialog.dataset.paper = kept.dark ? "dark" : "light";
  $("stand-dark").setAttribute("aria-pressed", String(kept.dark));
  $("stand-smaller").disabled = kept.size === 0;
  $("stand-larger").disabled = kept.size === SIZES.length - 1;
  if (theme) theme.content = getComputedStyle(dialog).backgroundColor;
}

function setSize(step) {
  const size = clamp(kept.size + step, 0, SIZES.length - 1);
  if (size === kept.size) return;
  kept.size = size;
  keep();
  dress();
  layOut();
}

function setDark() {
  kept.dark = !kept.dark;
  keep();
  dress();
}

$("stand-close").addEventListener("click", () => dialog.close());
$("stand-smaller").addEventListener("click", () => setSize(-1));
$("stand-larger").addEventListener("click", () => setSize(1));
$("stand-dark").addEventListener("click", setDark);
$("stand-play").addEventListener("click", togglePlay);

// ============================================================
// Turning: keys and pedals, taps, swipes, the wheel
// ============================================================
// A page-turning pedal is a small keyboard. Which keys it sends depends on its
// make and mode: the arrows (up and down for most), Page Up and Down, or Space.
const KEYS = {
  ArrowRight: () => turn(1), ArrowDown: () => turn(1), PageDown: () => turn(1), Enter: () => turn(1),
  ArrowLeft: () => turn(-1), ArrowUp: () => turn(-1), PageUp: () => turn(-1), Backspace: () => turn(-1),
  " ": (e) => turn(e.shiftKey ? -1 : 1),
  Home: () => goTo(0), End: () => goTo(pages.length - 1 - ((pages.length - 1) % plan.columns)),
  p: togglePlay, d: setDark, "+": () => setSize(1), "=": () => setSize(1), "-": () => setSize(-1),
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

let finger = null;                                  // the touch under way: { id, x, y, done }
sheets.addEventListener("pointerdown", (e) => {
  if (e.isPrimary) finger = { id: e.pointerId, x: e.clientX, y: e.clientY, done: e.pointerType === "mouse" };
  else if (finger) finger.done = true;              // a second finger: not a swipe
});
sheets.addEventListener("pointermove", (e) => {
  if (!finger || finger.done || e.pointerId !== finger.id) return;
  const dx = e.clientX - finger.x, dy = e.clientY - finger.y, across = Math.abs(dx) > Math.abs(dy);
  if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE) return;
  finger.done = finger.swiped = true;
  turn(-Math.sign(across ? dx : dy));               // to the left or up: on
});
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
  turn(Math.sign(wheel.way));
}, { passive: false });
