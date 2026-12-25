// The studio: one open song, and everything that shows it.
//
// What can be done in the studio lives in modules of its own (transport,
// notation, corrections, layout, …). They take the shared pieces from here —
// the open job, the player, the piano roll, the score — and sign up for what
// they want to hear about:
//
//   on("open", (job) => …)     a song was opened (one from an early version has no transcription)
//   on("song", (doc) => …)     its notes are loaded: just opened, or changed
//   on("engraved", () => …)    its score has been drawn (again)
//   on("drawn", () => …)       the score is laid out differently: engraved, or another width or size
//   on("frame", (time) => …)   the picture is redrawn: it plays, or something moved
//   on("renamed", () => …)     it has a new title
//   on("leave", () => …)       the studio is not showing any more

import * as api from "./api.js";
import { $, factsOf } from "./util.js";
import { explain, onScene, scene, setScene, showMessage } from "./scenes.js";
import { Player } from "./player.js";
import { Overview, RollView } from "./roll.js";
import { SheetView } from "./sheet.js";
import { loadEngraver } from "./engraver.js";

export const state = {
  job: null,         // the open job, as the server sent it
  dirty: true,       // something moved: draw the next frame even when not playing
  covered: false,    // the music stand is in front: the studio needn't draw itself
};

export const player = new Player();
export const roll = new RollView($("roll"), player);
export const overview = new Overview($("overview"), player);
export const sheet = new SheetView({
  host: $("osmd"), paper: $("paper"), wrap: $("paper-wrap"), status: $("paper-status"),
  playhead: $("playhead"), barCursor: $("bar-cursor"), ring: $("note-ring"), back: $("to-playhead"),
}, { seek: (time) => player.seek(time), drawn: () => { state.dirty = true; emit("drawn"); }, standstill: (seconds) => player.bridge(seconds) });

const listeners = new Map();
export function on(type, fn) { listeners.set(type, [...(listeners.get(type) || []), fn]); }
function emit(type, detail) { for (const fn of listeners.get(type) || []) fn(detail); }

/** Whether this is still the open song (perhaps as a newer version of itself). */
const isOpen = (job) => Boolean(state.job) && state.job.job_id === job.job_id;

/** The transcription of the open song, or null. */
export const currentDoc = () => (state.job && state.job.transcription) || null;

onScene((name) => {
  if (name !== "opening") onItsWay?.abort();
  if (name === "studio") {
    roll.resize();
    overview.resize();
  } else {
    player.pause();
    emit("leave");
  }
});

// ============================================================
// Opening a song
// ============================================================
let onItsWay = null;                     // calls off the song that is being fetched

/** Fetch a song and show it, unless something else is opened or begun meanwhile. */
export async function openJobById(id) {
  onItsWay?.abort();
  const { signal } = onItsWay = new AbortController();
  loadEngraver().catch(() => {});                  // the score will need it: fetched along with the song, not after it
  try {
    const job = await api.getJob(id, signal);
    onItsWay = null;
    openJob(job);
  } catch (err) {
    if (signal.aborted) return;
    if (err.type === "not_found") history.replaceState(null, "", location.pathname);      // otherwise it's worth reloading
    setScene("idle");
    showMessage(...explain(err));
  }
}

export function openJob(job) {
  state.job = job;
  const doc = job.transcription;
  history.replaceState(null, "", `#${job.job_id}`);
  showTitle(job);
  emit("open", job);

  const exportsEl = $("downloads");
  exportsEl.textContent = "";
  const base = safeName(job.title);
  // Made before the engine wrote scores: offer what exists, explain the rest.
  $("scene-studio").classList.toggle("no-score", !doc);
  $("old-song").hidden = Boolean(doc);
  if (!doc) {
    $("old-files").replaceChildren(...job.files.map((name) =>
      fileButton(`Download ${name}`, () => download(name, `${base} - ${name}`))));
    player.load([], 0, 0);
    sheet.clear();
    setScene("studio");
    return;
  }

  exportsEl.append(
    fileButton("Print or save PDF", taking(() => sheet.print(), { paper: true })),
    fileButton("Download MusicXML", taking(() => download("sheet.musicxml", `${base}.musicxml`)), "For MuseScore and other notation apps"),
    fileButton("Download MIDI", taking(() => download("song.mid", `${base}.mid`)), "For music software and keyboards"),
  );

  coming(showSong(doc, { keepPosition: false }));
  setScene("studio");

  // The strip stitched from the video, for "Video behind the notes".
  roll.setImage(null);
  $("xray").checked = false;
  roll.setXray(false);
  $("xray").disabled = !job.files.includes("roll.jpg");
  if (job.files.includes("roll.jpg")) {
    api.getFile(job.job_id, "roll.jpg").then((blob) => createImageBitmap(blob))
      .then((image) => { if (isOpen(job)) roll.setImage(image); })
      .catch(() => { if (isOpen(job)) $("xray").disabled = true; });
  }
}

function showTitle(job) {
  writeTitle(job.title || "Untitled");
  document.title = `${titleEl.textContent} — video2notes`;
}

/** Leave the song (the start screen follows). */
export function closeJob() {
  state.job = null;
  history.replaceState(null, "", location.pathname);
  document.title = "video2notes — piano videos to sheet music";
}

/** (Re)load everything that depends on the transcription document. */
export function showSong(doc, { keepPosition, tries }) {
  const music = doc.music;

  if (keepPosition) player.setNotes(doc.notes, ...spanOf(doc.notes, music));
  else player.load(doc.notes, ...spanOf(doc.notes, music));
  $("song-facts").textContent = factsOf(doc, player.duration);
  player.setBeats(music.beats || [], music.beats_per_bar);
  roll.setSong(doc);
  overview.setSong();
  if (!keepPosition) sheet.expect();
  emit("song", doc);
  state.dirty = true;
  return showScore(keepPosition, tries);
}

/**
 * Fetch the score and show it. When both have been changed since the song was
 * fetched, on another device for example, the song is fetched anew as well.
 * After so many tries the score is shown as it is.
 */
async function showScore(keepPlace, tries = 3) {
  const job = state.job;
  // A newer version of the song may come while the score waits for its turn.
  while (keepPlace && !awaited && holds.some((hold) => hold())) {
    await new Promise((r) => setTimeout(r, 100));
    if (state.job !== job) return;
  }
  try {
    const { score_version: own, music } = job.transcription, { xml, version } = await api.getScore(job.job_id, own);
    if (state.job !== job) return;
    if (own && version && version !== own && tries > 1) {            // (songs from earlier releases don't say which is theirs)
      const newer = await api.getJob(job.job_id);
      if (state.job === job) await showAgain(newer, tries - 1);
      return;
    }
    await sheet.show(xml, music, { keepPlace });
  } catch {
    if (state.job === job) sheet.missing(() => coming(showScore(false)));
  }
  if (state.job !== job) return;
  emit("engraved");
  state.dirty = true;
}

/** When a song with these notes begins and ends, in seconds of the video: [start, end]. (_summary_for_card in app.py says the same.) */
export function spanOf(notes, music) {
  let first = Infinity, last = 0;
  for (const n of notes) { first = Math.min(first, n.start); last = Math.max(last, n.end); }
  const firstBar = (music.measure_times || [])[0] ?? first;
  return [Math.max(0, Math.min(firstBar, first) - 0.4), last + 0.8];
}

// While one of these says so, a changed song's score is not engraved yet: the
// page stands still for a moment then, which nobody wants in mid-gesture.
const holds = [];
export function holdScore(hold) { holds.push(hold); }

// Something that was changed may still be on its way to the server. Whoever has
// such things says how to send them at once: save() resolves to whether it worked.
const savers = [];
export function saveFirst(save) { savers.push(save); }

let showing = Promise.resolve();         // the newest version of the song, on its way into the score
function coming(promise) {
  showing = promise.catch(() => {});     // whoever asked for it hears what went wrong
  return promise;
}

let awaited = 0;                         // how many are waiting for the score: it doesn't wait for a quiet moment then
/**
 * For whoever prints the song or saves a file of it. Resolves when all that was
 * changed has been saved and the score on the page is the new one, to whether
 * that is so. Without a connection nobody is kept waiting.
 */
async function settled() {
  awaited++;
  try {
    let all, last;
    do {
      last = showing;
      all = (await Promise.all(savers.map((save) => save()))).every(Boolean);
      await showing;
    } while (last !== showing);
    return all;
  } finally {
    awaited--;
  }
}

/**
 * Show the open song as the server has it by now, whatever was changed, here or
 * on another device. If another song was opened in the meantime, nothing happens.
 */
export const renew = (job) => coming(showAgain(job));
async function showAgain(job, tries) {
  if (!isOpen(job)) return;
  const renamed = job.title !== state.job.title;
  state.job = job;
  if (renamed) {
    if (document.activeElement !== titleEl) showTitle(job);
    emit("renamed");
  }
  if (job.transcription) await showSong(job.transcription, { keepPosition: true, tries });
}

/** Change the open song on the server and show what comes back; a refusal is thrown. Corrections have a way of their own. */
export const update = (patch) => coming(api.updateJob(state.job.job_id, patch).then(renew));

// ============================================================
// Files
// ============================================================
/**
 * For a button: the printer or a file gets the song as it is on the screen,
 * also with the corrections of the last few seconds.
 */
function taking(what, { paper = false } = {}) {
  return async (e) => {
    const job = state.job, button = e.currentTarget;
    if (button.hasAttribute("aria-busy")) return;                // pressed already
    button.setAttribute("aria-busy", "true");
    const all = await settled();
    button.removeAttribute("aria-busy");
    if (!isOpen(job)) return;
    if (!all && !confirm("Your last changes couldn't be saved yet, so they would be missing. Go on without them?")) return;
    if (paper && !sheet.xml) alert("The score couldn't be loaded. Check your connection and try again.");
    else what();
  };
}

function fileButton(label, handler, hint = "") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "quiet-btn";
  button.textContent = label;
  if (hint) button.append(Object.assign(document.createElement("small"), { textContent: hint }));
  button.addEventListener("click", handler);
  return button;
}

async function download(name, saveAs) {
  try {
    const blob = await api.getFile(state.job.job_id, name);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = saveAs;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (err) {
    alert(explain(err)[0]);
  }
}

function safeName(title) {
  return (title || "song").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "").trim().slice(0, 120) || "song";
}

// ============================================================
// Title
// ============================================================
const titleEl = $("song-title");
if (titleEl.contentEditable !== "plaintext-only") titleEl.contentEditable = "true";

function writeTitle(title) {
  titleEl.textContent = title;
  titleEl.setAttribute("aria-label", title);         // what can be written into isn't read out as a heading's name by itself
}

let titleBefore = "";
titleEl.addEventListener("focus", () => { titleBefore = titleEl.textContent; });
titleEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); titleEl.blur(); }
  if (e.key === "Escape") { e.preventDefault(); titleEl.textContent = titleBefore; titleEl.blur(); }     // and ends nothing else
});
titleEl.addEventListener("paste", (e) => {
  e.preventDefault();
  const text = (e.clipboardData || window.clipboardData).getData("text").replace(/\s+/g, " ").trim();
  document.execCommand("insertText", false, text);
});
titleEl.addEventListener("blur", () => { coming(rename()); });

async function rename() {
  const next = titleEl.textContent.replace(/\s+/g, " ").trim().slice(0, 200);
  writeTitle(next || titleBefore);
  titleEl.scrollLeft = 0;
  if (!next || next === titleBefore || !state.job) return;
  const job = state.job;
  try {
    const updated = await api.updateJob(job.job_id, { title: next });
    if (!isOpen(job)) return;
    titleEl.classList.add("saved");
    setTimeout(() => titleEl.classList.remove("saved"), 900);
    await renew(updated);                          // the title is printed on the score too
  } catch (err) {
    writeTitle(titleBefore);
    alert(explain(err)[0]);
  }
}

// From the menu, for those who don't try the title itself.
$("rename").addEventListener("click", () => {
  titleEl.focus();
  getSelection().selectAllChildren(titleEl);
});

// ============================================================
// The video behind the notes, and how it was read
// ============================================================
$("xray").addEventListener("change", () => roll.setXray($("xray").checked));

$("how-read").addEventListener("click", async () => {
  const job = state.job, doc = currentDoc();
  if (!doc) return;
  const kb = doc.keyboard || {}, things = (doc.engine || {}).not_scrolling;
  const ignored = !things ? ""
    : things === 1 ? " One thing on screen that looked like a note but didn't scroll, such as a title or a logo, was left out."
    : ` ${things} things on screen that looked like notes but didn't scroll — titles, logos, sparkles — were left out.`;
  $("keyboard-text").textContent =
    `Found ${kb.n_keys} keys, ${kb.range}. Notes are read as they cross the lower green line and `
    + `confirmed on the upper one; anything that doesn't travel between the two isn't a note.${ignored}`;
  const picture = await api.getFile(job.job_id, "keyboard.jpg").catch(() => null), img = $("keyboard-img");
  if (!isOpen(job)) return;
  URL.revokeObjectURL(img.src);
  if (picture) img.src = URL.createObjectURL(picture); else img.removeAttribute("src");
  $("keyboard-dialog").showModal();
});

// ============================================================
// Drawing
// ============================================================
for (const type of ["state", "seek", "ended", "hands", "loop"]) {
  player.addEventListener(type, () => { state.dirty = true; });
}

function frame() {
  requestAnimationFrame(frame);                    // first: if something goes wrong below, the page doesn't stand still for good
  if (scene() === "studio" && (player.playing || state.dirty)) {
    state.dirty = false;
    if (!state.covered) {
      roll.draw();
      overview.draw();
      sheet.setTime(player.time, player.playing);
    }
    emit("frame", player.time);
  }
}
requestAnimationFrame(frame);

// Handy in the browser console when something looks off (the browser tests use it too).
window.video2notes = { state, player, roll, overview, sheet };
