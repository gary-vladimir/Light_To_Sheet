// Practising: the song waits at every chord until its keys have been found, on
// a MIDI keyboard or on the keys drawn under the piano roll. What there is to
// play and how it goes is worked out in practice-steps.js; here that meets the
// player, the keys, the score and the page.
//
// The song starts when its next notes are played, or with the play button. It
// is one "go" from there until the loop or the part changes, or until something
// that has been summed up is played once more; then the two are compared.

import { $, clamp, midiName, recall, reducedMotion, remember } from "./util.js";
import { barAt, barStarts } from "./bars.js";
import { shortcut } from "./keys.js";
import { keysToShow, slideTo } from "./key-window.js";
import { currentView, showView, small } from "./layout.js";
import { canListen, listen } from "./midi.js";
import { barsOf, describeBar, momentsOf, nameBars, pack, recapOf, Steps, summaryOf, unpack } from "./practice-steps.js";
import { drawBars, drawKeysToPress, drawNext, keyColor } from "./practice-view.js";
import { currentDoc, on, overview, player, roll, sheet, state } from "./studio.js";
import { endLoop, loopBars, setSpeed } from "./transport.js";

const opener = $("practice-open"), bar = $("practice-bar"), says = $("practice-say");
const touch = window.matchMedia("(pointer: coarse)");

const FINGER = 36, MOUSE = 18;         // how wide a white key has to be, in pixels, to be hit with these
const LOST = 0.8;                      // seconds of waiting after which the notes are named as well
const SETTLED = 350;                   // ms after which a pause is one, and not the beginning of a drag
const SONGS = 20;                      // so many songs are remembered

let steps = null;                      // somebody on their way through the notes; null while practising is off
let song = "";                         // the id of the song
let part = recall("practice.part", "R"), wait = recall("practice.wait", true);
let moments = [], starts = [];         // what there is to play, and where the bars begin
let known = new Map();                 // how each moment went when it was last played, on whatever day …
let before = new Map();                // … as it was when this go began
let today = new Map();                 // … and only since practising was switched on
let bars = [], newBars = [];           // the same, bar by bar
let ready = false;                     // stopped, and playing the next notes starts the song
let waited = 0;                        // how long the song has been standing still, as of the last picture
let summary = null, summed = false;    // what is said about a go (at first the last one), and whether this one has been summed up
let intro = "";                        // what to say before the song starts
let detour = null;                     // the passage repeated from here, and the speed to go back to afterwards
let timer = 0;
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
  if ($(`part-${part}`).disabled) part = $("part-R").disabled ? "L" : "R";
  marked = "";
  wanted = null;
  choose(part, wait);

  // One thing at a time: the video would play the part as well, and a small screen has no room for corrections.
  if (videoOpen()) $("original-open").click();
  if (small.matches && isCorrecting()) $("fix-done").click();
  const { window: seconds } = roll, view = currentView();
  if (!small.matches && view === "sheet") showView("both");
  sheet.jump();                        // wherever the score has been scrolled to
  sizes.observe($("roll"));
  overview.lane = lane;
  overview.canvas.addEventListener("pointermove", tellBar);
  undo = [roll.addLayer(layer), roll.addTool(tool), () => {
    sizes.disconnect();
    overview.lane = null;
    overview.canvas.removeEventListener("pointermove", tellBar);
    overview.canvas.title = "";
    if (!small.matches && view === "sheet" && currentView() === "both") showView(view);
    roll.window = seconds;
    roll.keysHeight = 0;
    roll.showKeys(null);
  }];
  meetKeyboards();
}

function close() {
  if (!steps) return;
  clearTimeout(timer);
  steps.stop(waited);
  save();
  if (detour) backToWhole();
  steps = null;
  letGo();
  keyboards.stop();
  for (const back of undo) back();
  player.mine = { L: false, R: false };
  player.setHold(null);
  if (!isCorrecting()) sheet.setMarks(new Map());
  $("scene-studio").classList.remove("practising");
  bar.hidden = true;
  opener.setAttribute("aria-pressed", "false");
  state.dirty = true;
}

opener.addEventListener("click", () => (steps ? close() : open()));
// After a click the space bar should play and pause, not press the same button again.
bar.addEventListener("click", (e) => { if (e.detail) document.activeElement.blur(); });
$("practice-done").addEventListener("click", () => {
  close();
  (opener.offsetParent ? opener : $("song-more")).focus({ preventScroll: true });
});
shortcut("p", "Practise: the song waits for your notes", () => opener.click(), { when: () => !opener.hidden });

const videoOpen = () => $("original-open").getAttribute("aria-pressed") === "true";
new MutationObserver(() => { if (videoOpen()) close(); }).observe($("original-open"), { attributeFilter: ["aria-pressed"] });

on("open", close);
on("leave", close);
on("song", (doc) => {
  opener.hidden = !doc.notes.length;
  if (steps) follow();                 // a correction: go on with the notes as they are now
});
on("engraved", () => { marked = ""; state.dirty = true; });

// ============================================================
// The part, and a go at it
// ============================================================
/** Take on a part ("L", "R" or "LR"), with a song that waits or one that doesn't. */
function choose(newPart, newWait) {
  if (steps) { steps.stop(waited); save(); }
  part = newPart;
  wait = newWait;
  remember("practice.part", part);
  remember("practice.wait", wait);
  for (const button of bar.querySelectorAll("[data-part]")) button.setAttribute("aria-pressed", String(button.dataset.part === part));
  $("practice-wait").setAttribute("aria-pressed", String(wait));
  known = unpack(stored()[chosen()]);
  today = new Map();
  intro = "";
  follow();
  startGo();
  ready = !player.playing;
  summary = ready ? recapOf(barsOf(moments, known), { wait }) : null;
  if (summary && !wait) summary.text = `The song won't wait. ${summary.text}`;
  refresh();
}
for (const button of bar.querySelectorAll("[data-part]")) {
  button.addEventListener("click", () => { if (button.dataset.part !== part) choose(button.dataset.part, wait); });
}
$("practice-wait").addEventListener("click", () => choose(part, !wait));

/** Follow the song's notes from where it is. */
function follow() {
  const doc = currentDoc();
  moments = momentsOf(doc, part);
  starts = barStarts(doc);
  steps = new Steps(moments, {
    wait, rest: doc.notes.filter((note) => !part.includes(note.hand)), results: steps ? steps.results : new Map(), noted,
  });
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
  const stopped = !player.playing;
  const act = $("practice-act");
  act.hidden = !(stopped && summary && summary.from !== null);
  if (!act.hidden) {
    const slower = player.rate > 0.75 ? " at ¾ speed" : player.rate > 0.5 ? " at half speed" : "";
    act.textContent = `Repeat ${summary.from === summary.to ? "it" : "them"}${slower}`;
  }
  $("practice-whole").hidden = !(stopped && detour);
  $("practice-midi").hidden = !(ready && keyboards.offered);
  state.dirty = true;
}

player.addEventListener("state", () => {
  if (!steps) return;
  clearTimeout(timer);
  if (player.playing) {
    startGoIfRepeated();
    ready = false;
    summary = null;
    intro = "";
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
  const changed = String(player.loop) !== String(steps.loop);
  steps.setLoop(player.loop, player.time);
  if (changed) startGo();
  if (detour && String(player.loop) !== detour.loop) detour = null;       // somebody has other plans
  refresh();
});

on("frame", () => {
  if (!steps) return;
  if (state.covered && !keyboards.names.length) { close(); return; }      // by the music stand, and with it the keys
  if (player.playing) {
    steps.pass(player.time, player.rate);
    waited = player.waited;
  }
  moveKeys();
  markScore();
  const text = words();
  if (says.textContent !== text) says.textContent = text;
});

// ============================================================
// What was hard, and doing it again
// ============================================================
function sumUp() {
  summary = summaryOf(barsOf(moments, steps.results, before), { wait, least: steps.size });
  summed ||= Boolean(summary);
  save();
  refresh();
}

/** Repeat the passage that was hard, slower than before. */
$("practice-act").addEventListener("click", () => {
  const { from, to } = summary, speed = detour ? detour.speed : player.rate;
  setSpeed(player.rate > 0.75 ? 0.75 : 0.5);
  loopBars(from + 1, to + 1);
  detour = { loop: String(player.loop), speed };
  const named = nameBars(from, to);
  intro = `${named[0].toUpperCase()}${named.slice(1)}, over and over at ${player.rate === 0.75 ? "¾" : "half"} speed. Play the first notes to begin.`;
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
  intro = "The whole song again. Play the marked keys to go on from here.";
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
// Keys: on a MIDI keyboard, or drawn ones under a finger
// ============================================================
const held = new Map();                // who holds it (a pointer, a key of a keyboard) -> { midi, hand, release }
const ringing = [];                    // let go while the pedal is down
let pedal = false;

/** aloud: whether it is up to this page to make it sound. */
function press(who, midi, strength, aloud = true) {
  letGo(who);
  const running = player.playing;
  if (!running && ready) startGoIfRepeated();
  // While the song is paused somebody may play what they like.
  const { hand = null, note = null, done = null, leap = false } = running || ready
    ? steps.press(midi, player.time, { rate: player.rate, waited: player.waited, running }) : {};
  const stop = aloud ? player.strike(midi, strength) : () => {};
  // A finger on a screen has no pedal and rarely stays: its notes sound for as long as they are written.
  const until = who.startsWith("pointer") && note ? performance.now() + 1000 * (note.end - note.start + (note.ring || 0)) / player.rate : 0;
  held.set(who, { midi, hand, release: until ? () => setTimeout(stop, until - performance.now()) : stop });
  if (leap) player.leap(done.t);
  if (done) refresh();
  if (done && !running) player.play();
  light();
}

/** Let go of one key, or of all. */
function letGo(who) {
  for (const [name, key] of who === undefined ? [...held] : held.has(who) ? [[who, held.get(who)]] : []) {
    held.delete(name);
    if (pedal && who !== undefined) ringing.push(key.release); else key.release();
  }
  if (who === undefined) pressPedal(false);
  light();
}

function pressPedal(down) {
  pedal = down;
  if (!down) for (const release of ringing.splice(0)) release();
}

function light() {
  roll.keyColors.clear();
  for (const { midi, hand } of held.values()) roll.keyColors.set(midi, keyColor(midi, hand));
  state.dirty = true;
}

// The drawn keys. In the lanes above them the roll does what it always does.
const tool = {
  severalFingers: true,
  down(point, e) {
    const { laneH, keysH, midiAt } = roll.geometry();
    if (point.y < laneH || e.button) return null;
    const who = `pointer ${e.pointerId}`, midi = midiAt(point.x, point.y);
    // As on a real key: the closer to its edge, the less force it takes.
    if (midi !== null) press(who, midi, 0.7 + 0.45 * (point.y - laneH) / keysH);
    return { up: () => letGo(who), cancel: () => letGo(who) };
  },
  hover: (point) => (point.y < roll.geometry().laneH ? "" : "pointer"),
};

// ---- MIDI keyboards ------------------------------------------------------
const keyboards = {
  names: [],
  news: "",                            // what there is to say about them
  offered: false,                      // whether it is left to the person to ask for them
  end: null,
  asked: 0,
  stop() {
    this.asked++;
    this.names = [];
    if (this.end) this.end();
    this.end = null;
  },
};

async function meetKeyboards() {
  keyboards.news = "Play the marked keys to begin.";
  if (!canListen()) {
    keyboards.news = "This browser can't hear a MIDI keyboard. Play the marked keys on the screen to begin.";
    return;
  }
  // The browser asks first. On a phone, where the keys on the screen are what
  // most will play, only when somebody wants it.
  const allowed = await navigator.permissions.query({ name: "midi" }).then((p) => p.state === "granted", () => false);
  if (!steps) return;
  keyboards.offered = touch.matches && !allowed;
  if (keyboards.offered) refresh(); else connect(allowed);
}

async function connect(allowed = false) {
  keyboards.offered = false;
  const asked = ++keyboards.asked;
  if (!allowed) keyboards.news = "If the browser asks, let this page hear your MIDI keyboard. Then play the marked keys to begin.";
  refresh();
  try {
    const end = await listen(hear, (names) => { if (asked === keyboards.asked) heardOf(names); });
    if (asked === keyboards.asked) keyboards.end = end; else end();
  } catch {
    if (asked !== keyboards.asked) return;
    keyboards.news = "The browser won't let this page hear a MIDI keyboard; its settings for this page can change that. "
      + "Play the marked keys on the screen to begin.";
    state.dirty = true;
  }
}
$("practice-midi").addEventListener("click", () => connect());

function heardOf(names) {
  keyboards.names = names;
  keyboards.news = names.length ? `Listening to ${list(names)}. Play the marked keys to begin.`
    : "Connect a MIDI keyboard, or play the marked keys on the screen to begin.";
  $("practice-own").hidden = !names.length;
  measure();
}

function hear(message, from) {
  if (message.quiet) letGo();
  else if ("pedal" in message) pressPedal(message.pedal);
  else if ("up" in message) letGo(`${from} ${message.up}`);
  else press(`${from} ${message.down}`, message.down, message.strength, !$("practice-silent").checked);
}

// A digital piano makes its own sound; a second one a moment later would only blur it.
$("practice-silent").checked = recall("practice.silent", false);
$("practice-silent").addEventListener("change", () => remember("practice.silent", $("practice-silent").checked));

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
let room = Infinity, wanted = null;

function measure() {
  const { clientWidth: w, clientHeight: h } = $("roll");
  if (!steps || !w || !h) return;
  const onScreen = !keyboards.names.length;           // these are the keys that are played
  room = onScreen ? Math.floor(w / (touch.matches ? FINGER : MOUSE)) : Infinity;
  roll.keysHeight = onScreen && touch.matches ? Math.round(clamp(h * 0.52, Math.min(h - 16, 96), 176)) : 0;
  roll.window = clamp((h - roll.geometry().keysH) / 52, 1.2, 3.4);
  state.dirty = true;
}
const sizes = new ResizeObserver(measure);

function moveKeys() {
  const { whole } = roll;
  wanted = room === Infinity ? whole : keysToShow(steps.ahead(24), room, whole, wanted);
  const now = roll.shown || whole;
  if (String(now) === String(wanted)) return;
  roll.showKeys(roll.shown && !reducedMotion() ? slideTo(now, wanted) : wanted);
  state.dirty = true;
}

// ---- in the score: the next notes in the colour of their hand ----
let marked = "";
const isCorrecting = () => $("fix-mode").getAttribute("aria-pressed") === "true";      // which has marks of its own

function markScore() {
  const next = wait ? steps.next : null;
  const now = next ? `${next.moment.ms} ${next.found.size}` : "";
  if (now === marked || isCorrecting()) return;
  marked = now;
  sheet.setMarks(new Map(next ? next.moment.notes.filter((n) => !next.found.has(n.midi)).map((n) => [n.id, n.hand]) : []));
}

// ---- in words ----
const list = (words) => (words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}` : words[0]);

function words() {
  if (summary) return summary.text;
  const { next } = steps;
  if (!next) return player.loop ? "There is nothing for you to play in these bars." : "";
  const comesLater = (next.due - player.time) / player.rate > 4 ? `You come in at bar ${next.moment.bar + 1}.` : "";
  if (player.playing) {
    if (player.waited < LOST) return comesLater;
    return `Waiting for ${list(next.moment.notes.filter((n) => !next.found.has(n.midi)).map((n) => n.name || midiName(n.midi)))}`;
  }
  if (!ready) return "Press play to go on.";
  return [intro || keyboards.news, wait ? "" : "The song won't wait.", comesLater].filter(Boolean).join(" ");
}
