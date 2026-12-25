// The original video, playing along with the score and the piano roll.
//
// The server throws a video away once it is transcribed. So it comes from
// YouTube if the song was made from a link, and otherwise from this device: the
// file that was transcribed a moment ago, or one the person picks (places.js
// remembers where that is). YouTube is not asked for anything before somebody
// opens the video, and a file is played from where it is, never uploaded.
//
// The Duet (duet.js) keeps the two in step, videos.js plays them, and here is
// the place on the page: above the piano roll, so that a note falls in the same
// column in both and the score keeps its height.

import { $, clock, recall, remember } from "./util.js";
import { currentView, lying, small } from "./layout.js";
import { shortcut } from "./keys.js";
import { currentDoc, on, player, roll, state } from "./studio.js";
import { setSpeed } from "./transport.js";
import { shareAfter, shareAt } from "./views.js";
import { Duet, sameLength, youtubeId } from "./duet.js";
import { Outlines } from "./outlines.js";
import { cutAt, heightOf, pictureOver } from "./picture.js";
import { canKeep, chooseVideo, keepPlace, videoFrom } from "./places.js";
import { FileVideo, YouTubeVideo } from "./videos.js";

const SAMPLE = { name: "Ode to Joy (sample).mp4", address: "/static/sample/ode-to-joy.mp4" };
const benches = $("benches"), opener = $("original-open");

const files = new Map();       // the videos of this visit: a song's id -> its File
let panel = null;              // the parts of the panel, once it has been opened
let video = null, duet = null; // what is playing in it; the duet comes when the video is ready
let outlines = null;           // the notes, drawn over the picture of a file
let sound = recall("original.sound", "original");       // what to hear: "original", "piano" or "both"
let volume = null;             // how loud the video has been told to be
let pulse = 0;                 // keeps the two in step while the page is in the background
let aside = false;             // the video has been put away for the music stand, see makeWay

/** Keep the file a song was made from, for as long as the page is open. */
export function keepVideo(id, file) { files.set(id, file); }

const isOpen = () => Boolean(panel) && !panel.section.hidden;

// ---- the panel ----------------------------------------------------------
const MARKUP = `
  <div class="pane-bar original-bar">
    <span class="original-title">Original video</span>
    <span class="original-hear" hidden>
      <span class="original-lead">Hear</span>
      <span class="choice" role="group" aria-label="What to hear">
        <button type="button" data-sound="original">Original</button>
        <button type="button" data-sound="piano">Piano</button>
        <button type="button" data-sound="both">Both</button>
      </span>
    </span>
    <label class="check original-outline" title="Draw what was read over the falling notes: one without an outline was missed" hidden>
      <input type="checkbox"> <span>Outline<i> the</i> notes</span></label>
    <button type="button" class="icon-btn original-close" aria-label="Close the video" title="Close the video (O)">
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
    </button>
  </div>
  <p class="original-note" role="status" hidden></p>
  <div class="original-stage">
    <p class="original-wait" role="status" hidden>Loading the video…</p>
  </div>
  <div class="original-edge" role="separator" tabindex="0" aria-orientation="horizontal"
       aria-label="Height of the video" aria-valuemin="20" aria-valuemax="75"></div>
  <input type="file" class="original-file" accept="video/*,.mkv" tabindex="-1" hidden>`;

function build() {
  const section = document.createElement("section");
  section.className = "original";
  section.id = "original";
  section.setAttribute("aria-label", "Original video");
  section.innerHTML = MARKUP;
  const find = (selector) => section.querySelector(selector);
  panel = {
    section, bar: find(".original-bar"), title: find(".original-title"), hear: find(".original-hear"), note: find(".original-note"),
    stage: find(".original-stage"), wait: find(".original-wait"), edge: find(".original-edge"),
    outline: find(".original-outline"), input: find(".original-file"),
  };
  benches.prepend(section);

  find(".original-close").addEventListener("click", closeByHand);
  for (const button of section.querySelectorAll("[data-sound]")) {
    button.addEventListener("click", () => {
      sound = button.dataset.sound;
      remember("original.sound", sound);
      hear();
    });
  }
  const box = find(".original-outline input");
  box.checked = recall("original.outlines", true);
  box.addEventListener("change", () => {
    remember("original.outlines", box.checked);
    if (outlines) outlines.setOn(box.checked);
  });
  bindPicture();
  panel.input.addEventListener("change", () => { if (panel.input.files[0]) choose(panel.input.files[0]); });

  // A file can also be dropped here.
  const carriesFile = (e) => e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");
  section.addEventListener("dragover", (e) => { if (carriesFile(e)) { e.preventDefault(); section.classList.add("dropping"); } });
  section.addEventListener("dragleave", () => section.classList.remove("dropping"));
  section.addEventListener("drop", (e) => {
    if (!carriesFile(e)) return;
    e.preventDefault();
    section.classList.remove("dropping");
    const [file] = e.dataTransfer.files, [item] = e.dataTransfer.items;
    if (file) choose(file, canKeep ? item.getAsFileSystemHandle().catch(() => null) : null);
  });

  bindEdge();
  new ResizeObserver(fit).observe(section);
  new ResizeObserver(fit).observe(benches);
  new MutationObserver(fit).observe(benches, { attributeFilter: ["data-view"] });
}

function open() {
  if (!panel) build();
  panel.section.hidden = false;
  benches.classList.add("with-original");
  opener.setAttribute("aria-pressed", "true");
  const job = state.job;
  if (files.has(job.job_id)) showFile(files.get(job.job_id));
  else if (job.source_filename === SAMPLE.name) bring(sample, "The sample couldn't be loaded.");
  else bring(() => videoFrom(job.job_id));
}

function close() {
  if (!isOpen()) return;
  aside = false;
  drop();
  panel.section.hidden = true;
  benches.classList.remove("with-original");
  opener.setAttribute("aria-pressed", "false");
}

/** Take the video away. The song goes on without it. */
function drop() {
  clearInterval(pulse);
  if (video) video.close();
  video = duet = outlines = volume = null;
  player.setStalled(false);
  player.setMuted(false);
  for (const el of [...panel.stage.children]) if (el !== panel.wait) el.remove();
  panel.wait.hidden = true;
  say("");
}

function closeByHand() {
  const inside = panel.section.contains(document.activeElement);
  close();
  if (inside) (opener.offsetParent ? opener : $("song-more")).focus({ preventScroll: true });
}

const toggle = () => (isOpen() ? closeByHand() : open());

// ---- where the video comes from -------------------------------------------
const showFile = (file) => start(new FileVideo(file));

/** For what takes a while: a way to ask afterwards whether the panel is still open, and for this song. */
function stay() {
  const { job_id: id } = state.job;
  return () => isOpen() && state.job?.job_id === id;
}

/** Show a file that takes a moment to get. If there is none, YouTube or the person may have the video. */
async function bring(get, problem = "") {
  drop();
  wait(true);
  const here = stay(), file = await get().catch(() => null);
  if (!here() || video) return;
  const { source_type: type, source_url: link } = state.job;
  if (file) choose(file);
  else if (type === "youtube" && youtubeId(link)) showYouTube(link);
  else ask(problem);
}

async function sample() {
  const response = await fetch(SAMPLE.address);
  return response.ok ? response.blob() : null;
}

async function pick() {
  const here = stay();
  try {
    const chosen = canKeep ? await chooseVideo() : undefined;
    if (chosen === null || !here()) return;
    if (chosen) { choose(chosen.file, chosen.place); return; }
  } catch { /* not allowed here; the ordinary way is */ }
  panel.input.value = "";
  panel.input.click();
}

/** Show a file, and remember it for this song if it can be the right one. */
function choose(file, place = null) {
  showFile(file);
  const mine = video, { job_id: id } = state.job;
  const keep = async () => {
    files.set(id, file);
    place = await place;
    if (place) keepPlace(id, place);
  };
  mine.addEventListener("ready", () => {
    const expected = currentDoc().video?.duration;
    if (sameLength(mine.duration, expected)) { keep(); return; }
    say(`This video is ${clock(mine.duration)} long, but the one these notes were read from is ${clock(expected)}.`,
      button("Use it anyway", () => { say(""); keep(); }), button("Choose another", pick));
  });
}

function showYouTube(link) {
  const id = youtubeId(link);
  start(new YouTubeVideo(id, player.time));
  const mine = video, there = `https://www.youtube.com/watch?v=${id}`;
  mine.addEventListener("refused", () => {
    if (video !== mine) return;
    const onYouTube = anchor("Open it on YouTube", there);
    const why = {
      elsewhere: ["This video can only be watched on YouTube.", onYouTube],
      gone: ["This video isn't on YouTube any more, or it is private."],
      unreachable: ["YouTube couldn't be reached.", button("Try again", () => showYouTube(link)), onYouTube],
    }[mine.why] || ["YouTube couldn't play this video here.", onYouTube];
    ask(...why);
  });
}

/** Ask for the file. What went wrong before, and what else can be done about it, comes first. */
function ask(problem = "", ...actions) {
  drop();
  const { source_type: type, source_filename: name } = state.job;
  const el = Object.assign(document.createElement("div"), { className: "original-ask" });
  const line = (...parts) => {
    const p = document.createElement("p");
    p.append(...parts.flatMap((part) => [part, " "]));
    el.append(p);
  };
  if (problem) line(problem, ...actions);
  if (type === "youtube") line("If you have it as a file, it can play here.");
  else if (name) line(`These notes were read from “${name}”. Choose that video to watch it in step with them.`);
  else line("Choose the video these notes were read from, to watch it in step with them.");
  const choice = button("Choose the video file", pick);
  choice.className = "quiet-btn";
  el.append(choice, Object.assign(document.createElement("small"), { textContent: "It plays from this device and isn't uploaded." }));
  panel.stage.append(el);
  dress();
}

function start(next) {
  drop();
  video = next;
  wait(true);
  panel.stage.prepend(next.el);
  if (next.exact) {
    // YouTube's player may not be covered, and what is in it can't be seen from here.
    outlines = new Outlines(next.el, roll);
    outlines.setOn(recall("original.outlines", true));
    next.el.after(outlines.canvas);
  }
  dress();
  const mine = (fn) => () => { if (video === next) fn(); };
  next.addEventListener("ready", mine(() => {
    wait(false);
    duet = new Duet(player, next, () => performance.now() / 1000);
    dress();
    hear();
    if (outlines) outlines.setSong(currentDoc());
    if (player.playing) duet.songChanged(); else duet.songJumped();
    // A page in the background draws no pictures, but its music goes on.
    pulse = setInterval(() => { if (document.hidden) duet.tick(); }, 100);
  }));
  next.addEventListener("change", mine(() => {
    if (!duet) return;
    duet.videoChanged();
    if (next.state === "playing" && panel.note.dataset.about === "blocked") say("");
    if (panel.silent !== next.silent) hear();            // some browsers only know once it plays
  }));
  next.addEventListener("blocked", mine(() => {
    say(next.exact ? "Press play once more to start the video." : "Press play in the video to start it.");
    panel.note.dataset.about = "blocked";
    if (next.exact) player.pause();
  }));
  if (next.exact) {
    next.addEventListener("refused", mine(() => {
      files.delete(state.job.job_id);
      ask("This browser can't play that file. An MP4 usually works.");
    }));
  }
}

// ---- what is heard ----------------------------------------------------------
function hear() {
  if (!duet) return;
  panel.silent = video.silent;
  const original = !video.silent && sound !== "piano", alone = original && sound === "original";
  duet.setLead(original);
  video.setMuted(!original);
  player.setMuted(alone);
  for (const el of panel.hear.querySelectorAll("[data-sound]")) el.setAttribute("aria-pressed", String(el.dataset.sound === sound));
  dress();
  hands();
}

/** The buttons for the hands only reach the piano. */
function hands() {
  const about = "hands", needed = duet && player.muted && !(player.hands.L && player.hands.R);
  if (needed && panel.note.hidden) {
    say("Left and Right only change the piano, not the original.");
    panel.note.dataset.about = about;
  } else if (!needed && panel?.note.dataset.about === about) say("");
}
player.addEventListener("hands", hands);

// ---- what is said and shown ---------------------------------------------------
/** What the bar offers depends on what there is: a video with sound, one without, or none. */
function dress() {
  const audible = Boolean(duet) && !video.silent;
  panel.hear.hidden = !audible;
  panel.title.hidden = audible;
  panel.title.textContent = duet && video.silent ? "This video has no sound" : "Original video";
  panel.outline.hidden = !(duet && outlines);
  panel.section.classList.toggle("asking", !video);
  fit();
}

function say(text, ...actions) {
  panel.note.replaceChildren(text, ...actions.flatMap((action) => [" ", action]));
  panel.note.hidden = !text;
  delete panel.note.dataset.about;
}

/** YouTube's own player shows by itself that it is loading. */
function wait(on) { panel.wait.hidden = !on || Boolean(video && !video.exact && duet); }

function button(text, act) {
  const el = Object.assign(document.createElement("button"), { type: "button", className: "link-btn", textContent: text });
  el.addEventListener("click", act);
  return el;
}
function anchor(text, address) {
  return Object.assign(document.createElement("a"), { textContent: text, href: address, target: "_blank", rel: "noopener" });
}

// ---- how large it is --------------------------------------------------------------
const shareName = () => (small.matches ? "original.share.small" : "original.share");
const share = () => recall(shareName(), null);

let fitted = "";
/** Give the picture its size: as wide as its pane, and as high as leaves enough for what stands below. */
function fit() {
  if (!isOpen()) return;
  const { bar, edge, note, section, stage } = panel;
  const width = stage.clientWidth, room = benches.clientHeight;
  if (!width || !room) return;
  // Beside the score alone, or on a phone on its side, nothing stands below it.
  const alone = lying.matches || (!small.matches && currentView() === "sheet");
  edge.hidden = !video || alone;
  section.classList.toggle("on-a-strip", !edge.hidden && !video.exact);        // nothing may lie over YouTube's player
  if (!video) { stage.style.height = fitted = ""; return; }

  const keyboard = currentDoc().keyboard, file = video.exact && video.el.videoWidth > 0;
  const ratio = file ? video.el.videoWidth / video.el.videoHeight : 16 / 9;
  // With the piano roll below, the keys of the video stand over those of the roll.
  let keys = [0, width];
  if (file && !alone && Math.abs(roll.canvas.clientWidth - width) < 2) {
    const g = roll.geometry(), first = g.keyX(keyboard.midi_low + roll.transpose), last = g.keyX(keyboard.midi_high + roll.transpose);
    keys = [first[0], last[0] + last[1]];
  }
  const picture = file ? pictureOver(keys, keyboard, ratio) : { height: width / ratio };
  const left = panel.room = room - bar.offsetHeight - note.offsetHeight - parseFloat(getComputedStyle(section).paddingBottom);
  const height = alone ? left : heightOf({ whole: picture.height, room: left, below: 200, share: share(),
    usual: small.matches && currentView() === "both" ? 30 : 42, least: file ? 120 : 200 });
  const now = [width, height, picture.width, picture.left].join();
  edge.setAttribute("aria-valuenow", String(Math.round((height / left) * 100)));
  if (now === fitted) return;
  fitted = now;
  stage.style.height = `${height}px`;
  if (file) {
    picture.top = -cutAt(picture.height, height, keyboard);
    for (const side of ["left", "top", "width", "height"]) video.el.style[side] = `${picture[side]}px`;
    outlines.place(width, height, picture);
  }
}

/** The lower edge can be moved, with the pointer or the arrow keys. */
function bindEdge() {
  const { edge, stage } = panel;
  const set = (value) => { remember(shareName(), value); fit(); };
  edge.addEventListener("pointerdown", (down) => {
    if (down.button || edge.classList.contains("dragging")) return;
    down.preventDefault();
    edge.focus({ preventScroll: true });
    edge.setPointerCapture(down.pointerId);
    edge.classList.add("dragging");
    const { top, bottom } = stage.getBoundingClientRect(), gesture = new AbortController();
    let pulled = false;
    const listen = (type, fn) => edge.addEventListener(type, (e) => { if (e.pointerId === down.pointerId) fn(e); }, { signal: gesture.signal });
    listen("pointermove", (e) => {
      const way = e.clientY - down.clientY;
      if (!pulled && Math.abs(way) < 5) return;
      pulled = true;
      set(shareAt(bottom + way - top, panel.room));
    });
    // For a finger the edge reaches over the picture: without a pull it is the picture that was meant.
    listen("pointerup", () => { if (!pulled && down.pointerType !== "mouse" && down.clientY < bottom) player.toggle(); });
    listen("lostpointercapture", () => { gesture.abort(); edge.classList.remove("dragging"); });
  });
  edge.addEventListener("keydown", (e) => {
    const next = e.key === "Enter" ? null : shareAfter(e.key, Number(edge.getAttribute("aria-valuenow")));
    if (next === null && e.key !== "Enter") return;
    e.preventDefault();                              // the page has other things to do with these keys
    set(next);
  });
  edge.addEventListener("dblclick", () => set(null));
}

/** A click on the picture plays or pauses; dragging moves the notes along, as in the piano roll. */
function bindPicture() {
  const { stage } = panel;
  let held = false;
  stage.addEventListener("pointerdown", (down) => {
    if (held || down.button || down.target !== video?.el) return;
    const { keyboard, engine } = currentDoc(), playing = player.playing, from = player.time;
    const speed = engine?.scroll_speed ? (engine.scroll_speed * video.el.clientWidth) / keyboard.frame_width : 0;     // pixels a second
    const gesture = new AbortController();
    let dragging = false;
    held = true;
    stage.setPointerCapture(down.pointerId);
    const listen = (type, fn) => stage.addEventListener(type, (e) => { if (e.pointerId === down.pointerId) fn(e); }, { signal: gesture.signal });
    listen("pointermove", (e) => {
      const way = e.clientY - down.clientY;
      if (!speed || (!dragging && Math.abs(way) < 5)) return;            // a wobble is still a click
      if (!dragging) { dragging = true; player.pause(); }
      player.seek(from + way / speed);
    });
    const done = (e) => {
      held = false;
      gesture.abort();
      if (dragging) { if (playing) player.play(); } else if (e.type === "pointerup") player.toggle();
    };
    listen("pointerup", done);
    listen("pointercancel", done);
  });
}

// ---- the song and its video ------------------------------------------------------
player.addEventListener("state", () => { if (duet) { loud(); duet.songChanged(); } });
player.addEventListener("seek", () => { if (duet) duet.songJumped(); });
player.addEventListener("leap", () => { if (duet) duet.songLeapt(); });

function loud() {
  if (volume === player.volume) return;
  volume = player.volume;
  video.setVolume(volume);
}

/**
 * The music stand covers the whole page. A file can be heard behind it, but
 * YouTube's player may not go on out of sight: the piano takes over until the
 * page is back.
 */
function makeWay() {
  if (state.covered && video && !video.exact) {
    drop();
    aside = true;
  } else if (aside && !state.covered) {
    aside = false;
    showYouTube(state.job.source_url);
  }
}

let keysShown = "";
on("frame", () => {
  makeWay();
  if (!duet) return;
  if (outlines && !player.playing) outlines.draw();      // something else has changed: a note, or which one is chosen
  if (video.state === "playing" && video.rates && !video.rates.includes(player.rate)) {
    // A few videos on YouTube know only one speed.
    setSpeed(1);
    say("This video can't be slowed down.");
  }
  duet.tick();
  loud();
  wait(duet.waited > 0.5);
  if (duet.waited > 10 && panel.note.hidden) {
    say("The video isn't getting any further.", button("Go on without it", closeByHand));
    panel.note.dataset.about = "waiting";
  } else if (!duet.waited && panel.note.dataset.about === "waiting") say("");
  const keys = [roll.low, ...roll.geometry().keyX(roll.low)].join();      // practising and adding notes can bring the keys closer
  if (keys !== keysShown) { keysShown = keys; fit(); }
});

on("open", () => { close(); opener.hidden = true; });
on("song", (doc) => {
  opener.hidden = false;
  if (outlines) outlines.setSong(doc);
});
on("leave", close);
opener.addEventListener("click", toggle);
shortcut("o", "Show or hide the original video", toggle, { when: () => !opener.hidden });
shortcut("Escape", null, closeByHand, { anywhere: true, when: () => isOpen() && panel.section.contains(document.activeElement) });
