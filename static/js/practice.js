// Practising: the song waits at every chord until its keys have been found, on
// a digital piano or on the keys drawn under the piano roll. What there is to
// play and how it goes is worked out in practice-steps.js; here that meets the
// player, the keys, the score and the page.
//
// The song starts when its next notes are played, or with the play button. It
// is one "go" from there until the loop or the part changes, or until something
// that has been summed up is played once more; then the two are compared.

import { $, clamp, midiName, recall, reducedMotion, remember } from "./util.js";
import { keepAwake } from "./awake.js";
import { barAt, barStarts } from "./bars.js";
import { doneCorrecting } from "./doubts.js";
import { shortcut } from "./keys.js";
import { keysToShow, slideTo } from "./key-window.js";
import { currentView, showView, small } from "./layout.js";
import { Keys } from "./practice-keys.js";
import { barsOf, describeBar, momentsOf, nameBars, pack, recapOf, Steps, summaryOf, unpack } from "./practice-steps.js";
import { drawBars, drawKeysToPress, drawNext } from "./practice-view.js";
import { howToBegin, howToGoOn, howToStart, listOf } from "./practice-words.js";
import { currentDoc, on, overview, player, roll, sheet, state } from "./studio.js";
import { endLoop, loopBars, loopedBars, loopedPassage, setSpeed } from "./transport.js";

const opener = $("practice-open"), bar = $("practice-bar"), says = $("practice-say");
const touch = window.matchMedia("(pointer: coarse)");

const FINGER = 36, MOUSE = 18;         // how wide a white key has to be, in pixels, to be hit with these
const LOST = 0.8;                      // seconds of waiting after which the notes are named as well …
const STUCK = 8;                       // … and after which somebody may not know that the page can't hear their piano
const SETTLED = 350;                   // ms after which a pause is one, and not the beginning of a drag
const SONGS = 20;                      // so many songs are remembered

let steps = null;                      // somebody on their way through the notes; null while practising is off
let song = "";                         // the id of the song
let part = "R", wait = true;           // which hand somebody plays, and whether the song waits for it
let moments = [], starts = [];         // what there is to play, and where the bars begin
let known = new Map();                 // how each moment went when it was last played, on whatever day …
let before = new Map();                // … as it was when this go began
let today = new Map();                 // … and only since practising was switched on
let bars = [], newBars = [];           // the same, bar by bar
let ready = false;                     // stopped, and playing the next notes starts the song
let waited = 0;                        // how long the song has been standing still, as of the last picture
let summary = null, summed = false;    // what is said about a go (at first the last one), and whether this one has been summed up
let intro = null;                      // says what to do before the song starts
let passage = null;                    // the one that is repeated, as it was chosen
let detour = null;                     // while that was chosen in here: the speed to go back to afterwards
let timer = 0;
let lively = 0, alarm = 0;             // when something happened last, and a timer for when nothing does
let stuck = false;                     // the song waits, and nothing comes
let undo = [];                         // what has to be put back when practising ends

// ============================================================
// On and off
// ============================================================
function open() {
  const doc = currentDoc();
  if (steps || !doc) return;
  song = state.job.job_id;
  player.wake();                       // for the browser a MIDI key isn't a click: the sound has to be awake by then
  $("scene-studio").classList.add("practising");
  bar.hidden = false;
  opener.setAttribute("aria-pressed", "true");
  for (const button of bar.querySelectorAll("[data-part]")) button.disabled = !momentsOf(doc, button.dataset.part).length;
  const usual = recall("practice.part", "R");
  marked = wanted = null;
  choose($(`part-${usual}`).disabled ? ($("part-R").disabled ? "L" : "R") : usual, recall("practice.wait", true));

  // One thing at a time: the video would play the part as well, and a small screen has no room for corrections.
  if (videoOpen()) $("original-open").click();
  if (small.matches && isCorrecting()) $("fix-done").click();
  doneCorrecting();
  roll.showKeys(null);                 // however close somebody has been looking
  const { window: seconds } = roll, view = currentView();
  if (!small.matches && view === "sheet") showView("both");
  // Whoever chooses a hand here chooses the one to play; the app plays the other.
  const muted = [$("hand-L"), $("hand-R")].filter((button) => button.getAttribute("aria-pressed") === "false");
  for (const button of muted) button.click();
  sheet.jump();                        // wherever the score has been scrolled to
  sizes.observe($("roll"));
  overview.lane = lane;
  overview.canvas.addEventListener("pointermove", tellBar);
  undo = [keepAwake(), roll.addLayer(layer), () => {
    sizes.disconnect();
    overview.lane = null;
    overview.canvas.removeEventListener("pointermove", tellBar);
    overview.canvas.title = "";
    for (const button of muted) button.click();
    if (!small.matches && view === "sheet" && currentView() === "both") showView(view);
    roll.keysHeight = 0;
    roll.showKeys(null);
    roll.window = seconds;
  }];
  keys.open();
}

function close() {
  if (!steps) return;
  if (player.waiting) player.pause();  // the silence lasts, instead of the song running off
  clearTimeout(timer);
  clearTimeout(alarm);
  stuck = false;
  steps.stop(waited);
  save();
  if (detour) backToWhole();
  steps = null;
  keys.close();
  for (const back of undo) back();
  player.mine = { L: false, R: false };
  player.setHold(null);
  if (!isCorrecting()) sheet.setMarks(new Map());
  $("scene-studio").classList.remove("practising");
  const within = bar.contains(document.activeElement);
  bar.hidden = true;
  opener.setAttribute("aria-pressed", "false");
  if (within) (opener.offsetParent ? opener : $("song-more")).focus({ preventScroll: true });
  state.dirty = true;
}

opener.addEventListener("click", () => (steps ? close() : open()));
// After a click the space bar should play and pause, not press the same button again.
bar.addEventListener("click", (e) => { if (e.detail) document.activeElement.blur(); });
$("practice-done").addEventListener("click", close);
shortcut("p", "Practice", () => opener.click(), { when: () => !opener.hidden });

const videoOpen = () => $("original-open").getAttribute("aria-pressed") === "true";
new MutationObserver(() => { if (videoOpen()) close(); }).observe($("original-open"), { attributeFilter: ["aria-pressed"] });

on("open", close);
on("leave", close);
on("song", (doc) => {
  opener.hidden = !doc.notes.length;
  if (!steps) return;
  follow();                            // go on with the notes and the bars as they are now
  if (summary) { summary = summed ? review() : recap(); refresh(); }
});
on("engraved", () => { marked = null; state.dirty = true; });

// ============================================================
// The part, and a go at it
// ============================================================
/** Take on a part ("L", "R" or "LR"), with a song that waits or one that doesn't. */
function choose(newPart, newWait) {
  if (steps) { steps.stop(waited); save(); }
  part = newPart;
  wait = newWait;
  for (const button of bar.querySelectorAll("[data-part]")) button.setAttribute("aria-pressed", String(button.dataset.part === part));
  $("practice-wait").setAttribute("aria-pressed", String(wait));
  known = unpack(stored()[chosen()]);
  today = new Map();
  intro = null;
  follow();
  startGo();
  ready = !player.playing;
  summary = ready ? recap() : null;
  refresh();
}
for (const button of bar.querySelectorAll("[data-part]")) {
  button.addEventListener("click", () => {
    remember("practice.part", button.dataset.part);
    if (button.dataset.part !== part) choose(button.dataset.part, wait);
  });
}
$("practice-wait").addEventListener("click", () => {
  remember("practice.wait", !wait);
  choose(part, !wait);
});

/** Follow the song's notes from where it is. */
function follow() {
  const doc = currentDoc();
  moments = momentsOf(doc, part);
  starts = barStarts(doc);
  steps = new Steps(moments, {
    wait, rest: doc.notes.filter((note) => !part.includes(note.hand)), results: steps ? steps.results : new Map(), noted,
  });
  passage = loopedPassage();
  steps.setLoop(player.loop, player.time);
  steps.seek(player.time);
  player.mine = { L: part.includes("L"), R: part.includes("R") };
  noted();
  refresh();
}

function startGo() {
  steps.results = new Map();
  before = new Map(known);
  summed = false;
}

// What is played once more after it has been summed up is another go.
function startGoIfRepeated() {
  if (summed && steps.next && steps.results.has(steps.next.moment.ms)) startGo();
}

// Something has been played: keep it, and work out anew how the bars went.
function noted(ms) {
  if (ms !== undefined) {
    known.set(ms, steps.results.get(ms));
    today.set(ms, steps.results.get(ms));
  }
  bars = null;
}

// ============================================================
// The player
// ============================================================
/** After whatever has changed: how far the song may go now, and what the page shows. */
function refresh() {
  player.setHold(steps.hold);
  lively = performance.now();
  clearTimeout(alarm);
  if (ready) alarm = setTimeout(() => { state.dirty = true; }, STUCK * 1000 + 50);
  offer();
  state.dirty = true;
}

/** The notes that are to be played next and haven't been found yet. */
function awaited() {
  const { next } = steps;
  return next ? next.moment.notes.filter((note) => !next.found.has(note.midi)) : [];
}

/** Nothing comes for a while, though the song waits: does somebody play a piano that can't be heard? */
function isStuck() {
  const waits = player.playing ? player.waited > STUCK : ready && !summary && !intro;
  return wait && waits && keys.untried && performance.now() - lively > STUCK * 1000;
}

/** The buttons beside the words. */
function offer() {
  const stopped = !player.playing;
  const act = $("practice-act");
  act.hidden = !(stopped && summary && summary.from !== null);
  if (!act.hidden) {
    const slower = player.rate > 0.75 ? " at ¾ speed" : player.rate > 0.5 ? " at half speed" : "";
    act.textContent = `Repeat ${summary.from === summary.to ? "it" : "them"}${slower}`;
  }
  $("practice-whole").hidden = !(stopped && detour);
  $("practice-midi").hidden = !(keys.askable && (stuck || (ready && !detour)));
}

player.addEventListener("state", () => {
  if (!steps) return;
  clearTimeout(timer);
  if (player.playing) {
    startGoIfRepeated();
    ready = false;
    summary = null;
    intro = null;
  } else {
    steps.stop(waited);
    timer = setTimeout(sumUp, SETTLED);
  }
  waited = 0;
  refresh();
});
player.addEventListener("seek", (e) => {
  if (!steps) return;
  if (e.round) steps.goRound(); else steps.seek(player.time);
  if (!player.playing) {
    clearTimeout(timer);
    ready = true;
  }
  refresh();
});
player.addEventListener("ended", () => {
  if (!steps) return;
  steps.seek(player.start);
  ready = true;
  refresh();
});
player.addEventListener("loop", () => {
  if (!steps) return;
  steps.setLoop(player.loop, player.time);
  // In another tempo or metre the bars lie a little elsewhere: that is no other passage.
  if (loopedPassage() !== passage) {
    passage = loopedPassage();
    detour = null;
    startGo();
  }
  refresh();
});

on("frame", () => {
  if (!steps) return;
  if (state.covered && !keys.names.length) { close(); return; }      // by the music stand, and with it the keys
  if (player.playing) {
    steps.pass(player.time, player.rate);
    waited = player.waited;
  }
  moveKeys();
  markScore();
  if (stuck !== isStuck()) { stuck = !stuck; offer(); }
  const text = words();
  if (says.textContent !== text) says.textContent = text;
});

// ============================================================
// What was hard, and doing it again
// ============================================================
/** What is said about this go, and what about the last one before another is begun. */
const review = () => summaryOf(barsOf(moments, steps.results, before), { wait, least: steps.size });
function recap() {
  const told = recapOf(barsOf(moments, known), { wait });
  if (told && !wait) told.text = `The song won't wait. ${told.text}`;
  return told;
}

function sumUp() {
  summary = review();
  summed ||= Boolean(summary);
  save();
  refresh();
}

/** Repeat the passage that was hard, slower than before. */
$("practice-act").addEventListener("click", () => {
  const { from, to } = summary, speed = detour ? detour.speed : player.rate;
  setSpeed(player.rate > 0.75 ? 0.75 : 0.5);
  loopBars(from + 1, to + 1);
  detour = { speed };
  intro = () => {
    const named = nameBars(...loopedBars());
    return `${named[0].toUpperCase()}${named.slice(1)} at ${player.rate === 0.75 ? "¾" : "half"} speed, over and over.`;
  };
  summary = null;
  player.seek(player.loop[0]);
});

/** The whole song again, as fast as before. */
function backToWhole() {
  const { speed } = detour, [from] = player.loop;
  detour = null;
  setSpeed(speed);
  endLoop();
  player.seek(from);
}
$("practice-whole").addEventListener("click", () => {
  summary = null;
  intro = () => `The whole song again. ${howToStart(keys, wait)} to go on from here.`;
  backToWhole();
});

// ---- on this device ----------------------------------------------------
const chosen = () => (wait ? part : `${part} in time`);

/** What is remembered of this song: { what was chosen: how it went }. */
const stored = () => (recall("practice", []).find(([id]) => id === song) || [])[1] || {};

function save() {
  if (!today.size) return;
  const parts = { ...stored(), [chosen()]: pack(known) };
  remember("practice", [[song, parts], ...recall("practice", []).filter(([id]) => id !== song)].slice(0, SONGS));
}
window.addEventListener("pagehide", () => { if (steps) save(); });

// ============================================================
// Playing
// ============================================================
const keys = new Keys({
  /** A key goes down: whose note that is, and what comes of it. */
  press(midi) {
    const running = player.playing;
    lively = performance.now();
    if (!running && !ready) return {};           // while the song is paused somebody may play what they like
    if (!running) startGoIfRepeated();
    const { hand, note, done, leap } = steps.press(midi, player.time, { rate: player.rate, waited: player.waited, running });
    if (leap) player.leap(done.t);
    if (done) refresh();
    if (done && !running) player.play();
    return { hand, note };
  },
  next: () => (steps.next ? steps.next.moment.notes : []),
  changed() {
    $("practice-own").hidden = !keys.names.length;
    measure();
    refresh();
  },
});
$("practice-midi").addEventListener("click", () => keys.connect());

$("practice-silent").checked = keys.silent = recall("practice.silent", false);
$("practice-silent").addEventListener("change", (e) => remember("practice.silent", keys.silent = e.target.checked));

// ============================================================
// What there is to see
// ============================================================
let dark = 0;                          // how far the music has stepped back to let the next notes be seen, 0 to 1

const layer = {
  draw(ctx, geometry) {
    dark = player.waiting ? clamp((player.waited - 0.3) / 0.4, 0, 1) : player.playing ? Math.max(0, dark - 0.12) : 0;
    if (dark) drawNext(ctx, geometry, player.waiting ? steps.next : null, dark);
  },
  drawKeys(ctx, geometry, roll) {
    const { next } = steps;
    if (!next) return;
    const ahead = (next.due - geometry.time) / player.rate;
    const strength = player.playing ? clamp(1.1 - ahead / 2, 0.4, 1) : ready ? 1 : 0.4;
    drawKeysToPress(ctx, geometry, next, strength, roll);
  },
};

const lane = {
  height: 14,
  draw(ctx, room) {
    if (!bars) {
      bars = barsOf(moments, known);
      newBars = barsOf(moments, today);
    }
    drawBars(ctx, room, starts, bars, (i) => Boolean(newBars[i]));
  },
};

/** A mouse resting on the overview is told how the bar there went. */
function tellBar(e) {
  const { left, width } = overview.canvas.getBoundingClientRect();
  const i = barAt(starts, player.start + ((e.clientX - left) / width) * player.duration);
  overview.canvas.title = bars && bars[i] ? `Bar ${i + 1}: ${describeBar(bars[i])}` : "";
}

// ---- the drawn keys: wide enough to be hit, and showing those that are needed ----
let room = Infinity, wanted = null;    // for how many white keys there is room, and which keys to show
let lanes = 0;                         // how many seconds of the song to show above them

function measure() {
  const { clientWidth: w, clientHeight: h } = $("roll");
  if (!steps || !w || !h) return;
  const onScreen = !keys.names.length;           // these are the keys that are played
  room = onScreen ? Math.floor(w / (touch.matches ? FINGER : MOUSE)) : Infinity;
  roll.keysHeight = onScreen && touch.matches ? Math.round(clamp(h * 0.52, Math.min(h - 16, 96), 176)) : 0;
  roll.window = lanes = clamp((h - roll.geometry().keysH) / 52, 1.2, 3.4);
  state.dirty = true;
}
const sizes = new ResizeObserver(measure);

function moveKeys() {
  const { whole } = roll;
  wanted = room === Infinity ? whole : keysToShow(steps.ahead(24), room, whole, wanted);
  const now = roll.shown || whole;
  if (String(now) === String(wanted)) return;
  roll.showKeys(roll.shown && !reducedMotion() ? slideTo(now, wanted) : wanted);
  roll.window = lanes;
  state.dirty = true;
}

// ---- in the score: the next notes in the colour of their hand ----
let marked = null;                     // which ones are marked; null after somebody else has seen to the marks
const isCorrecting = () => $("fix-mode").getAttribute("aria-pressed") === "true";

function markScore() {
  if (isCorrecting()) { marked = null; return; }           // that has marks of its own
  const next = wait ? steps.next : null;
  const now = next ? `${next.moment.ms} ${next.found.size}` : "";
  if (now === marked) return;
  marked = now;
  sheet.setMarks(new Map(next ? awaited().map((n) => [n.id, n.hand]) : []));
}

// ---- in words ----
function words() {
  if (summary) return summary.text;
  const { next } = steps;
  if (!next) return player.loop ? "There is nothing for you to play in these bars." : "";
  if (wait && !keys.names.length && !small.matches && currentView() === "sheet") {
    return "The keys are out of sight. Choose Both to see them, or switch off Wait for me and play along.";
  }
  if (stuck) return howToGoOn(keys);
  const comesLater = (next.due - player.time) / player.rate > 4 ? `You come in at bar ${next.moment.bar + 1}.` : "";
  if (player.playing) {
    if (player.waited < LOST) return comesLater;
    if (keys.lost.length) return howToGoOn(keys);
    return `Waiting for ${listOf(awaited().map((n) => n.name || midiName(n.midi)))}`;
  }
  if (!ready) return "Press play to go on.";
  if (!intro) return [howToBegin(keys, wait), comesLater].filter(Boolean).join(" ");
  return [intro(), wait ? "" : "The song won't wait.", comesLater].filter(Boolean).join(" ");
}
