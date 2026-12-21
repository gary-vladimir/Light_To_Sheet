// video2notes — the page's conductor. Three scenes: start (idle), working,
// and the studio where a finished transcription is played and read.

import * as api from "./api.js";
import { $, ago, bytes, clamp, clock, duration, midiName } from "./util.js";
import { startStage } from "./stage.js";
import { Player } from "./player.js";
import { Overview, RollView } from "./roll.js";
import { SheetView } from "./sheet.js";
import { AlignView } from "./align.js";

const app = $("app");
const scenes = { idle: $("scene-idle"), align: $("scene-align"), working: $("scene-working"), studio: $("scene-studio") };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const state = {
  config: { auth: false, max_upload_bytes: 500 * 1024 * 1024, max_minutes: 30, library_persistent: false },
  auth: null,        // { signIn, signOut, getToken } when sign-in is required
  user: null,
  file: null,        // File chosen on the start screen
  job: null,         // the job open in the studio
  abort: null,       // AbortController of the running transcription
  upload: null,      // id of the video on the server while it is being aligned
  dirty: true,
  history: [],       // corrections as they were before each change, for Undo
  loop: { on: false, from: 1, to: 4 },     // bars to repeat, counted from 1
};

const stage = startStage($("beams"), $("kb"));
const player = new Player();
const align = new AlignView();
const roll = new RollView($("roll"), player,
  (note, point) => pickNote(note, point),
  (note, event) => hoverInRoll(note, event));
const overview = new Overview($("overview"), player);
const sheet = new SheetView({
  host: $("osmd"), paper: $("paper"), wrap: $("paper-wrap"), status: $("paper-status"),
  playhead: $("playhead"), barCursor: $("bar-cursor"), ring: $("note-ring"),
}, {
  seek: (time) => player.seek(time),
  pick: (head) => pickInScore(head),
  hover: (head) => hoverInScore(head),
});

// ============================================================
// Scenes
// ============================================================
function setScene(name) {
  app.dataset.scene = name;
  for (const [key, el] of Object.entries(scenes)) el.hidden = key !== name;
  if (name === "studio") {
    stage.stop();
    roll.resize();
    overview.resize();
  } else {
    player.pause();
    closeNoteMenu();
    setFixing(false);
    hideTip();
    if (name === "align") stage.stop(); else stage.start();
  }
  if (name !== "idle") hideMessage();
  window.scrollTo(0, 0);
}

function showMessage(title, body = "") {
  $("start-error-title").textContent = title;
  $("start-error-body").textContent = body;
  $("start-error-body").hidden = !body;
  $("start-error").hidden = false;
}
function hideMessage() { $("start-error").hidden = true; }

function explain(err) {
  // An error from the API, in words that say what to do next.
  const advice = {
    no_keyboard: "It needs to show a piano keyboard with notes falling onto it. ",
    no_notes: "Notes should fall onto the keys from above. Check that the line sits where they land.",
    not_piano: "This is built for Synthesia-style piano videos. If this is one, download it and upload the file instead.",
    download_failed: "YouTube sometimes blocks downloads. Download the video yourself, then choose the file here.",
    too_long: "",
    bad_video: "Try another copy of the video, or convert it to MP4 first.",
    rate_limited: "",
    network: "",
  };
  return [err.message || "Something went wrong.", err.detail || advice[err.type] || ""];
}

// ============================================================
// Start screen
// ============================================================
const urlInput = $("url-input");
const fileInput = $("file-input");

function chooseFile(file) {
  if (!file) return;
  if (file.size > state.config.max_upload_bytes) {
    showMessage("That file is too big.",
      `The limit is ${bytes(state.config.max_upload_bytes)}. A 720p copy of the video is plenty.`);
    return;
  }
  state.file = file;
  urlInput.value = "";
  urlInput.disabled = true;
  urlInput.placeholder = "Using the chosen file";
  $("chosen-name").textContent = file.name;
  $("chosen-size").textContent = bytes(file.size);
  $("chosen").hidden = false;
  hideMessage();
}

function clearFile() {
  state.file = null;
  fileInput.value = "";
  urlInput.disabled = false;
  urlInput.placeholder = "Paste a YouTube link";
  $("chosen").hidden = true;
}

$("pick-file").addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => chooseFile(fileInput.files[0]));
$("clear-file").addEventListener("click", clearFile);

// Drop a video anywhere on the start screen.
const form = $("start-form");
let dragDepth = 0;
window.addEventListener("dragenter", (e) => {
  if (app.dataset.scene !== "idle" || !e.dataTransfer || !Array.from(e.dataTransfer.types).includes("Files")) return;
  dragDepth++;
  form.classList.add("dragging");
});
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) form.classList.remove("dragging");
});
window.addEventListener("dragover", (e) => { if (app.dataset.scene === "idle") e.preventDefault(); });
window.addEventListener("drop", (e) => {
  if (app.dataset.scene !== "idle") return;
  e.preventDefault();
  dragDepth = 0;
  form.classList.remove("dragging");
  chooseFile(e.dataTransfer.files[0]);
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  hideMessage();
  const url = urlInput.value.trim();
  if (!state.file && !url) {
    showMessage("Paste a YouTube link or choose a video first.");
    urlInput.focus();
    return;
  }
  if (!state.file && !/^https?:\/\/(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(url)) {
    showMessage("That doesn't look like a YouTube link.",
      "For videos from anywhere else, download the file and choose it here.");
    return;
  }
  if (!(await ensureSignedIn())) return;
  run(url);
});

/** Ask for a sign-in if one is needed. Resolves to whether we may go on. */
async function ensureSignedIn() {
  if (!state.auth || state.user) return true;
  try {
    return Boolean(await state.auth.signIn());
  } catch (err) {
    showMessage("Sign-in didn't work.", err.message);
    return false;
  }
}

// A short video that ships with the app, for seeing what it does (and for
// checking a fresh deployment end to end).
$("try-sample").addEventListener("click", async () => {
  hideMessage();
  if (!(await ensureSignedIn())) return;
  const button = $("try-sample");
  button.disabled = true;
  try {
    const response = await fetch("/static/sample/ode-to-joy.mp4");
    if (!response.ok) throw new Error(String(response.status));
    chooseFile(new File([await response.blob()], "Ode to Joy (sample).mp4", { type: "video/mp4" }));
    run("", { check: false });
  } catch {
    showMessage("The sample couldn't be loaded.", "Check your connection and try again.");
  } finally {
    button.disabled = false;
  }
});

// ============================================================
// Working
// ============================================================
const STEP_ORDER = ["fetch", "survey", "roll", "notes", "music", "save"];
const STEP_OF = { upload: "fetch", download: "fetch", probe: "survey", survey: "survey", roll: "roll",
                  notes: "notes", music: "music", render: "save", save: "save" };
const STEP_SPAN = { fetch: [0, 0.3], survey: [0.3, 0.4], roll: [0.4, 0.86], notes: [0.86, 0.9],
                    music: [0.9, 0.94], save: [0.94, 1] };

function setStep(step, fraction, note) {
  const index = STEP_ORDER.indexOf(step);
  for (const li of $("steps").children) {
    const i = STEP_ORDER.indexOf(li.dataset.step);
    li.dataset.state = i < index ? "done" : i === index ? "active" : "pending";
    if (i === index && note !== undefined) li.querySelector(".step-note").textContent = note;
  }
  const [a, b] = STEP_SPAN[step];
  const total = a + (b - a) * Math.min(Math.max(fraction, 0), 1);
  $("meter-fill").style.width = `${(total * 100).toFixed(1)}%`;
  $("meter").setAttribute("aria-valuenow", String(Math.round(total * 100)));
}

function startSteps(title, fetchLabel) {
  for (const li of $("steps").children) {
    li.dataset.state = "pending";
    li.querySelector(".step-note").textContent = "";
  }
  if (fetchLabel) $("fetch-label").textContent = fetchLabel;
  $("work-title").textContent = title;
  setScene("working");
}

const onStep = (event) => {
  if (event.event !== "progress") return;
  const step = STEP_OF[event.stage];
  if (!step) return;
  // Keep the facts worth reading ("Found 88 keys") under their step.
  const note = event.fraction >= 1 || step === "fetch" ? event.message : undefined;
  setStep(step, event.fraction, note);
};

/**
 * From a video to a song: send it, look for the keyboard, let the person
 * check it, transcribe. With check = false the keyboard is only shown when
 * it wasn't recognised.
 */
async function run(url, { check = true } = {}) {
  const file = state.file;
  state.abort = new AbortController();
  const { signal } = state.abort;

  const send = async () => {
    if (!file) return { youtube_url: url };
    const upload_id = await api.uploadFile(file, (f) => {
      setStep("fetch", f, `${bytes(f * file.size)} of ${bytes(file.size)}`);
    }, signal);
    state.upload = upload_id;
    return { upload_id };
  };

  try {
    startSteps(file ? "Opening your video" : "Opening the video",
      file ? "Upload the video" : "Fetch the video from YouTube");
    setStep("fetch", 0, "");
    let video = await api.inspect(await send(), onStep, signal);
    state.upload = video.upload_id;

    let problem = video.found ? null
      : "The keyboard wasn't recognised by itself. Drag the edges to the ends of the keys, and the line to where the notes land.";
    let plan = { alignment: null, trim_start: "", trim_end: "" };
    for (let ask = check || Boolean(problem); ; ask = true) {
      if (ask) {
        setScene("align");
        plan = await align.open(video, problem);
        if (!plan) { leaveVideo(); return; }
      }
      startSteps("Reading your video");
      setStep("survey", 0);
      const transcribe = () => api.transcribe({ upload_id: video.upload_id, ...plan }, onStep, signal);
      try {
        let job;
        try {
          job = await transcribe();
        } catch (err) {
          if (err.type !== "upload_gone") throw err;
          // The server has tidied the video away in the meantime: send it again.
          setStep("fetch", 0, "");
          const again = await api.inspect(await send(), onStep, signal);
          state.upload = again.upload_id;
          video = { ...video, upload_id: again.upload_id };
          job = await transcribe();
        }
        state.upload = null;
        align.close();
        clearFile();
        urlInput.value = "";
        openJob(job);
        refreshLibrary();
        return;
      } catch (err) {
        // These can be put right by aligning differently, or using another part.
        if (!["no_keyboard", "no_notes", "too_long", "validation"].includes(err.type)) throw err;
        problem = explain(err).filter(Boolean).join(" ");
      }
    }
  } catch (err) {
    if (err.name === "AbortError") { leaveVideo(); return; }
    leaveVideo();
    showMessage(...explain(err));
  } finally {
    state.abort = null;
  }
}

/** Back to the start; the video on the server is not needed any more. */
function leaveVideo() {
  if (state.upload) api.dropUpload(state.upload);
  state.upload = null;
  align.close();
  setScene("idle");
}

$("cancel").addEventListener("click", () => {
  if (state.abort) state.abort.abort();
  setScene("idle");
});

// ============================================================
// Library
// ============================================================
async function refreshLibrary() {
  if (state.auth && !state.user) { $("library").hidden = true; return; }
  let data;
  try { data = await api.listJobs(); } catch { return; }
  const list = $("library-list");
  list.textContent = "";
  $("library").hidden = !data.jobs.length;
  // Without cloud storage the songs live on the server's own disk: this
  // computer when running locally, a short-lived instance when deployed.
  $("library-note").textContent = data.persistent ? ""
    : state.config.auth ? "Kept for a short while only. Download what you want to keep."
    : "Kept on this computer only";
  for (const job of data.jobs) {
    const li = document.createElement("li");
    const open = document.createElement("button");
    open.type = "button";
    open.className = "song-open";
    const name = document.createElement("span");
    name.className = "song-name";
    name.textContent = job.title || "Untitled";
    const when = document.createElement("span");
    when.className = "song-when";
    when.textContent = ago(job.created_at);
    const meta = document.createElement("span");
    meta.className = "song-meta";
    const s = job.summary || {};
    meta.textContent = job.legacy
      ? "Made with the earlier version — transcribe it again for sheet music"
      : [s.key, s.time_signature, s.bpm ? `${Math.round(s.bpm)} BPM` : "", s.notes ? `${s.notes} notes` : "",
         duration(s.seconds)].filter(Boolean).join(", ");
    open.append(name, when, meta);
    open.addEventListener("click", () => openJobById(job.job_id));

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "link-btn song-delete";
    remove.textContent = "Delete";
    remove.setAttribute("aria-label", `Delete ${job.title || "this song"}`);
    remove.addEventListener("click", async () => {
      if (!confirm(`Delete “${job.title || "this song"}”? This can't be undone.`)) return;
      try { await api.deleteJob(job.job_id); } catch (err) { showMessage(...explain(err)); }
      refreshLibrary();
    });
    li.append(open, remove);
    list.appendChild(li);
  }
}

async function openJobById(id) {
  try {
    openJob(await api.getJob(id));
  } catch (err) {
    history.replaceState(null, "", location.pathname);
    setScene("idle");
    showMessage(...explain(err));
  }
}

// ============================================================
// Studio
// ============================================================
const titleEl = $("song-title");
if (titleEl.contentEditable !== "plaintext-only") titleEl.contentEditable = "true";

const KEY_NAMES = [
  [-7, "C♭ major / A♭ minor"], [-6, "G♭ major / E♭ minor"], [-5, "D♭ major / B♭ minor"],
  [-4, "A♭ major / F minor"], [-3, "E♭ major / C minor"], [-2, "B♭ major / G minor"],
  [-1, "F major / D minor"], [0, "C major / A minor"], [1, "G major / E minor"],
  [2, "D major / B minor"], [3, "A major / F♯ minor"], [4, "E major / C♯ minor"],
  [5, "B major / G♯ minor"], [6, "F♯ major / D♯ minor"], [7, "C♯ major / A♯ minor"],
];
for (const [fifths, label] of KEY_NAMES) $("set-key").add(new Option(label, String(fifths)));

function fillHands(method) {
  const select = $("set-split");
  select.textContent = "";
  select.add(new Option(method === "colour" ? "As coloured in the video" : "Split by reach", ""));
  for (const midi of [48, 52, 55, 57, 60, 62, 64, 67, 72]) {
    select.add(new Option(`Left hand below ${midiName(midi)}`, String(midi)));
  }
}

function fileButton(label, handler) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "quiet-btn";
  button.textContent = label;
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

function openJob(job) {
  state.job = job;
  state.history = [];
  state.loop.on = false;
  fixing.pending.clear();
  clearTimeout(fixing.timer);
  const doc = job.transcription;
  history.replaceState(null, "", `#${job.job_id}`);
  titleEl.textContent = job.title || "Untitled";
  document.title = `${job.title || "Untitled"} — video2notes`;

  const exportsEl = $("downloads");
  exportsEl.textContent = "";
  const base = safeName(job.title);

  if (!doc) {
    // Made before the engine wrote scores: offer what exists, explain the rest.
    $("song-facts").textContent = "";
    $("benches").hidden = true;
    document.querySelector(".transport").hidden = true;
    document.querySelector(".view-switch").hidden = true;
    const list = $("heads-up");
    list.textContent = "";
    const li = document.createElement("li");
    li.textContent = "This song was made with the earlier version, which didn't write sheet music. "
      + "Transcribe the video again to get a score, MIDI and playback. Its original files are still here.";
    list.appendChild(li);
    list.hidden = false;
    for (const name of job.files) exportsEl.appendChild(fileButton(`Download ${name}`, () => download(name, `${base} - ${name}`)));
    player.load([], 0, 0);
    sheet.clear();
    setScene("studio");
    return;
  }

  $("benches").hidden = false;
  document.querySelector(".transport").hidden = false;
  document.querySelector(".view-switch").hidden = false;
  exportsEl.append(
    fileButton("Download MIDI", () => download("song.mid", `${base}.mid`)),
    fileButton("Download MusicXML", () => download("sheet.musicxml", `${base}.musicxml`)),
    fileButton("Print or save PDF", () => sheet.print()),
  );

  showSong(doc, { keepPosition: false });
  setScene("studio");

  // The strip stitched from the video, for "show the video underneath".
  roll.setImage(null);
  $("xray").checked = false;
  roll.setXray(false);
  $("xray").disabled = !job.files.includes("roll.jpg");
  if (job.files.includes("roll.jpg")) {
    const id = job.job_id;
    api.getFile(id, "roll.jpg").then((blob) => createImageBitmap(blob)).then((image) => {
      if (state.job && state.job.job_id === id) roll.setImage(image);
    }).catch(() => { $("xray").disabled = true; });
  }
}

/** (Re)load everything that depends on the transcription document. */
async function showSong(doc, { keepPosition }) {
  const job = state.job;
  const music = doc.music, summary = doc.summary, kb = doc.keyboard || {};
  const position = player.time;

  const length = (summary.last_note ?? 0) - (summary.first_note ?? 0);
  const keys = music.keys || [];
  $("song-facts").textContent =
    `${summary.notes} notes, ${duration(length)}, `
    + (keys.length > 1 ? keys.map((k, i) => (i ? `${k.name} from bar ${k.bar + 1}` : k.name)).join(", then ")
      : `read from a keyboard of ${kb.n_keys || 88} keys`);

  const list = $("heads-up");
  list.textContent = "";
  for (const warning of doc.warnings || []) {
    const li = document.createElement("li");
    li.textContent = warning;
    list.appendChild(li);
  }
  list.hidden = !list.children.length;

  // Notation controls show what is in force, detected or chosen.
  const settings = doc.settings || {};
  $("set-bpm").value = Math.round(music.bpm);
  $("set-time").value = music.time_signature_name;
  $("set-key").value = String(music.key.fifths);
  $("octave-out").textContent = (settings.transpose > 0 ? "+" : "") + String((settings.transpose || 0) / 12);
  fillHands(music.hands_method === "fixed" ? "colour" : music.hands_method);
  $("set-split").value = settings.split_point ? String(settings.split_point) : "";
  $("set-chords").checked = settings.chord_names !== false;
  const changed = settings.bpm || settings.time_signature || settings.downbeat_shift || settings.key_fifths != null
    || settings.transpose || settings.split_point;
  $("reset-notation").hidden = !changed;
  showAlternatives(doc);
  showFixes(doc);
  closeNoteMenu();
  hideTip();
  notesById = new Map((doc.notes || []).filter((n) => n.id != null).map((n) => [n.id, n]));

  const firstBar = music.measure_times && music.measure_times.length ? music.measure_times[0] : summary.first_note;
  const start = Math.max(0, Math.min(firstBar, summary.first_note) - 0.4);
  player.load(doc.notes, start, summary.last_note + 0.8);
  player.setBeats(music.beats || [], music.beats_per_bar);
  if (keepPosition) player.seek(position);
  applyLoop();
  $("t-end").textContent = clock(player.duration);
  roll.setSong(doc);
  overview.setSong();
  state.dirty = true;

  try {
    const xml = await (await api.getFile(job.job_id, "sheet.musicxml")).text();
    if (state.job === job) await sheet.show(xml, music, { keepPlace: keepPosition });
  } catch {
    sheet.clear();
  }
  markScore();
  state.dirty = true;
}

// ---- close calls ----------------------------------------------------
// When two readings of the bars fit almost equally well (a freely played
// piece), the runner-up is one click away instead of a guessing game.
function showAlternatives(doc) {
  const settings = doc.settings || {}, music = doc.music;
  const options = $("maybe-options");
  options.textContent = "";
  const open = !settings.bpm && !settings.time_signature;
  const alternatives = (open && music.alternatives) || [];
  for (const alt of alternatives) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "link-btn";
    const sameTempo = Math.abs(alt.bpm / music.bpm - 1) < 0.06;
    button.textContent = sameTempo ? alt.time_signature : `${alt.time_signature} at ${Math.round(alt.bpm)} BPM`;
    button.addEventListener("click", () => applySettings({ time_signature: alt.time_signature, bpm: alt.bpm }));
    options.appendChild(button);
  }
  $("maybe").hidden = !alternatives.length;
}

// ---- corrections ----------------------------------------------------
// Select a note in the roll to move it to the other hand or take it out.
// Corrections are kept with the song and applied before the music is worked
// out, so the score, the MIDI file and playback all follow.
const noteMenu = $("note-menu");
let picked = null;

function currentEdits() {
  const edits = (state.job && state.job.transcription && state.job.transcription.edits) || {};
  return { deleted: [...(edits.deleted || [])], hands: { ...(edits.hands || {}) } };
}

function showFixes(doc) {
  const edits = doc.edits || {};
  const count = (edits.deleted || []).length + Object.keys(edits.hands || {}).length;
  const touch = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
  const counted = `${count} correction${count === 1 ? "" : "s"}`;
  $("fixes-text").textContent = count ? counted : `${touch ? "Tap" : "Click"} a note to correct it`;
  $("fixes").classList.toggle("active", count > 0);
  $("fix-count").textContent = count ? counted : "";
  for (const id of ["fixes-undo", "fix-undo"]) $(id).hidden = !state.history.length;
  for (const id of ["fixes-clear", "fix-clear"]) $(id).hidden = !count;
}

/** Put a note in a hand, in a set of corrections (dropping the entry if the engine agrees). */
function setHand(edits, note, hand) {
  const engine = note.auto_hand || note.hand;        // what the engine chose by itself
  if (hand === engine) delete edits.hands[note.id];
  else edits.hands[note.id] = hand;
}

// ---- the name of the note under the pointer ---------------------------
let notesById = new Map();
const tip = $("note-tip");

function hideTip() { tip.hidden = true; }

function showTip(note, clientX, clientY, hint = "") {
  if (!note) { hideTip(); return; }
  // "F♯4" as the score spells it; the letter is what a reader is looking for.
  const spelled = /^([A-G][♯♭𝄪𝄫]?)(-?\d+)$/u.exec(note.name || midiName(note.midi));
  $("note-tip-name").textContent = spelled ? spelled[1] : note.name;
  const octave = spelled ? `octave ${spelled[2]}` : "";
  const where = note.removed ? "removed" : `${note.hand === "L" ? "left" : "right"} hand`;
  $("note-tip-more").textContent = [octave, where].filter(Boolean).join(", ");
  $("note-tip-hint").textContent = hint;
  $("note-tip-hint").hidden = !hint;
  tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  const top = clientY - h - 12;
  tip.style.left = `${clamp(clientX - w / 2, 6, Math.max(6, window.innerWidth - w - 6))}px`;
  tip.style.top = `${top < 6 ? clientY + 20 : top}px`;
}

function hoverInRoll(note, event) {
  if (!note || !noteMenu.hidden) { hideTip(); return; }
  showTip(note, event.clientX, event.clientY);
}

function hoverInScore(head) {
  const note = head && notesById.get(head.id);
  if (!note) { hideTip(); return; }
  const box = $("paper").getBoundingClientRect();
  let shown = note, hint = "";
  if (fixing.on) {
    const pending = fixing.pending.get(head.id);
    if (pending) {
      shown = pending === "removed" ? { ...note, removed: true } : { ...note, hand: pending };
      hint = "Click again to leave it as it was";
    } else if (fixing.tool === "remove") {
      hint = "Click to remove it";
    } else {
      hint = `Click to move it to the ${note.hand === "L" ? "right" : "left"} hand`;
    }
  }
  showTip(shown, box.left + head.x + head.w / 2, box.top + head.y, hint);
}
$("paper-wrap").addEventListener("scroll", hideTip, { passive: true });

// ---- correcting notes in the score ------------------------------------
// With "Correct notes" on, a click on a notehead moves that note to the other
// staff (or removes it). The head changes colour at once; the score itself
// is engraved again a moment later, so several notes can be fixed in a row
// and the page is redrawn once for all of them.
const fixing = { on: false, tool: "hand", pending: new Map(), timer: 0, busy: false };
const SETTLE_MS = 900;

function markScore() {
  const marks = new Map();
  if (fixing.on) {
    // Notes already moved by hand keep their colour while correcting.
    for (const [id, hand] of Object.entries(currentEdits().hands)) marks.set(Number(id), hand);
  }
  for (const [id, to] of fixing.pending) marks.set(id, to);
  sheet.setMarks(marks);
}

function setFixing(on) {
  if (fixing.on === on) return;
  fixing.on = on;
  $("fix-mode").setAttribute("aria-pressed", String(on));
  $("fix-bar").hidden = !on;
  $("paper").classList.toggle("fixing", on);
  if (!on) settleFixes();
  markScore();
  hideTip();
}

function setFixTool(tool) {
  fixing.tool = tool;
  $("fix-hand").setAttribute("aria-pressed", String(tool === "hand"));
  $("fix-remove").setAttribute("aria-pressed", String(tool === "remove"));
}

function pickInScore(head) {
  if (!fixing.on) return false;                    // not correcting: the click jumps there
  const note = notesById.get(head.id);
  if (!note || fixing.busy) return true;
  if (fixing.pending.has(head.id)) fixing.pending.delete(head.id);
  else fixing.pending.set(head.id, fixing.tool === "remove" ? "removed" : note.hand === "L" ? "R" : "L");
  markScore();
  hoverInScore(head);
  clearTimeout(fixing.timer);
  fixing.timer = setTimeout(settleFixes, SETTLE_MS);
  return true;
}

/** Send the clicks made so far and engrave the score again. */
async function settleFixes() {
  clearTimeout(fixing.timer);
  if (!fixing.pending.size || fixing.busy) return;
  const edits = currentEdits();
  for (const [id, to] of fixing.pending) {
    const note = notesById.get(id);
    if (!note) continue;
    if (to === "removed") {
      if (!edits.deleted.includes(id)) edits.deleted.push(id);
      delete edits.hands[id];
    } else {
      setHand(edits, note, to);
    }
  }
  fixing.busy = true;
  try {
    await applyEdits(edits);
  } finally {
    fixing.pending.clear();
    fixing.busy = false;
    markScore();
  }
}

$("fix-mode").addEventListener("click", () => setFixing(!fixing.on));
$("fix-done").addEventListener("click", () => setFixing(false));
$("fix-hand").addEventListener("click", () => setFixTool("hand"));
$("fix-remove").addEventListener("click", () => setFixTool("remove"));

function pickNote(note, point) {
  if (!note || note.id == null || !point) { closeNoteMenu(); return; }
  hideTip();
  picked = note;
  roll.select(note.id);
  $("note-menu-title").textContent = note.removed
    ? `${midiName(note.midi)}, removed`
    : `${midiName(note.midi)}, ${note.hand === "L" ? "left" : "right"} hand`;
  $("note-hand").hidden = Boolean(note.removed);
  $("note-hand").textContent = note.hand === "L" ? "Move to the right hand" : "Move to the left hand";
  $("note-remove").textContent = note.removed ? "Put this note back" : "Remove this note";
  noteMenu.hidden = false;

  // Under the pointer if there is room, above it otherwise.
  const pane = $("roll-pane");
  const w = noteMenu.offsetWidth, h = noteMenu.offsetHeight;
  let top = point.y + 14;
  if (top + h > pane.clientHeight - 8) top = Math.max(8, point.y - h - 14);
  noteMenu.style.left = `${clamp(point.x - w / 2, 8, Math.max(8, pane.clientWidth - w - 8))}px`;
  noteMenu.style.top = `${top}px`;
  (note.removed ? $("note-remove") : $("note-hand")).focus({ preventScroll: true });
}

function closeNoteMenu() {
  if (noteMenu.hidden) return;
  noteMenu.hidden = true;
  picked = null;
  roll.select(null);
}

async function applyEdits(edits, remember = true) {
  const job = state.job;
  if (!job || !job.transcription) return;
  const before = currentEdits();
  noteMenu.classList.add("busy");
  try {
    const updated = await api.updateJob(job.job_id, { edits });
    if (state.job !== job) return;
    if (remember) state.history.push(before);
    state.job = updated;
    await showSong(updated.transcription, { keepPosition: true });
  } catch (err) {
    alert(explain(err)[0]);
  } finally {
    noteMenu.classList.remove("busy");
    closeNoteMenu();
  }
}

$("note-hand").addEventListener("click", () => {
  if (!picked) return;
  const edits = currentEdits();
  setHand(edits, picked, picked.hand === "L" ? "R" : "L");
  applyEdits(edits);
});
$("note-remove").addEventListener("click", () => {
  if (!picked) return;
  const edits = currentEdits();
  if (picked.removed) {
    edits.deleted = edits.deleted.filter((id) => id !== picked.id);
  } else {
    edits.deleted.push(picked.id);
    delete edits.hands[picked.id];
  }
  applyEdits(edits);
});
function undoFix() {
  if (state.history.length) applyEdits(state.history.pop(), false);
}
for (const id of ["fixes-undo", "fix-undo"]) $(id).addEventListener("click", undoFix);
for (const id of ["fixes-clear", "fix-clear"]) {
  $(id).addEventListener("click", () => applyEdits({ deleted: [], hands: {} }));
}
document.addEventListener("pointerdown", (e) => {
  if (!noteMenu.hidden && !noteMenu.contains(e.target) && e.target !== $("roll")) closeNoteMenu();
});

// ---- loop and metronome ---------------------------------------------
function barTimes() {
  const doc = state.job && state.job.transcription;
  return (doc && doc.music.measure_times) || [];
}

/** Make the player repeat the chosen bars (or stop repeating). */
function applyLoop() {
  const times = barTimes();
  const { loop } = state;
  const on = loop.on && times.length > 0;
  $("loop").setAttribute("aria-pressed", String(on));
  $("loop-range").hidden = !on;
  if (!on) { player.setLoop(null); return; }
  loop.from = clamp(Math.round(loop.from) || 1, 1, times.length);
  loop.to = clamp(Math.round(loop.to) || loop.from, loop.from, times.length);
  for (const [id, value] of [["loop-from", loop.from], ["loop-to", loop.to]]) {
    $(id).max = String(times.length);
    $(id).value = String(value);
  }
  const start = Math.max(times[loop.from - 1], player.start);
  const end = loop.to < times.length ? times[loop.to] : player.end;
  player.setLoop([start, end]);
}

function toggleLoop() {
  const { loop } = state;
  loop.on = !loop.on;
  if (loop.on) {
    // Four bars, starting with the one being played.
    const times = barTimes();
    let bar = 1;
    for (let i = 0; i < times.length; i++) if (times[i] <= player.time + 0.01) bar = i + 1;
    loop.from = bar;
    loop.to = bar + 3;
  }
  applyLoop();
}
$("loop").addEventListener("click", toggleLoop);
$("loop-from").addEventListener("change", () => {
  state.loop.from = Number($("loop-from").value);
  state.loop.to = Math.max(state.loop.to, state.loop.from);
  applyLoop();
});
$("loop-to").addEventListener("change", () => {
  state.loop.to = Number($("loop-to").value);
  state.loop.from = Math.min(state.loop.from, state.loop.to) || 1;
  applyLoop();
});

function toggleMetronome() {
  const on = !player.metronome;
  player.setMetronome(on);
  $("metronome").setAttribute("aria-pressed", String(on));
}
$("metronome").addEventListener("click", toggleMetronome);

// ---- notation settings ----------------------------------------------
async function applySettings(patch, reset = false) {
  const job = state.job;
  if (!job || !job.transcription) return;
  const settings = reset ? {} : { ...job.transcription.settings, ...patch };
  const formEl = $("notation");
  formEl.classList.add("busy");
  try {
    const updated = await api.updateJob(job.job_id, { settings });
    if (state.job !== job) return;
    state.job = updated;
    await showSong(updated.transcription, { keepPosition: true });
  } catch (err) {
    alert(explain(err)[0]);
    showSong(job.transcription, { keepPosition: true });
  } finally {
    formEl.classList.remove("busy");
  }
}

$("notation").addEventListener("submit", (e) => e.preventDefault());
$("notation-more").addEventListener("click", () => {
  const open = $("notation").classList.toggle("open");
  $("notation-more").setAttribute("aria-expanded", String(open));
});
$("set-bpm").addEventListener("change", () => {
  const bpm = Number($("set-bpm").value);
  if (bpm >= 20 && bpm <= 400) applySettings({ bpm });
});
$("set-time").addEventListener("change", () => applySettings({ time_signature: $("set-time").value }));
$("set-key").addEventListener("change", () => applySettings({ key_fifths: Number($("set-key").value) }));
$("set-split").addEventListener("change", () => {
  applySettings({ split_point: $("set-split").value ? Number($("set-split").value) : null });
});
$("set-chords").addEventListener("change", () => applySettings({ chord_names: $("set-chords").checked }));
$("reset-notation").addEventListener("click", () => applySettings({}, true));
$("notation").addEventListener("click", (e) => {
  const button = e.target.closest("button");
  if (!button || !state.job) return;
  const settings = state.job.transcription.settings || {};
  const music = state.job.transcription.music;
  if (button.dataset.tempo) {
    const bpm = Math.round(music.bpm * Number(button.dataset.tempo) * 10) / 10;
    if (bpm >= 20 && bpm <= 400) applySettings({ bpm });
  } else if (button.dataset.shift) {
    applySettings({ downbeat_shift: (settings.downbeat_shift || 0) + Number(button.dataset.shift) });
  } else if (button.dataset.octave) {
    const transpose = (settings.transpose || 0) + 12 * Number(button.dataset.octave);
    if (Math.abs(transpose) <= 48) applySettings({ transpose });
  }
});

// ---- title ----------------------------------------------------------
let titleBefore = "";
titleEl.addEventListener("focus", () => { titleBefore = titleEl.textContent; });
titleEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); titleEl.blur(); }
  if (e.key === "Escape") { titleEl.textContent = titleBefore; titleEl.blur(); }
});
titleEl.addEventListener("paste", (e) => {
  e.preventDefault();
  const text = (e.clipboardData || window.clipboardData).getData("text").replace(/\s+/g, " ").trim();
  document.execCommand("insertText", false, text);
});
titleEl.addEventListener("blur", async () => {
  const next = titleEl.textContent.replace(/\s+/g, " ").trim().slice(0, 200);
  titleEl.textContent = next || titleBefore;
  titleEl.scrollLeft = 0;
  if (!next || next === titleBefore || !state.job) return;
  const job = state.job;
  try {
    const updated = await api.updateJob(job.job_id, { title: next });
    if (state.job !== job) return;
    state.job = updated;
    document.title = `${next} — video2notes`;
    titleEl.classList.add("saved");
    setTimeout(() => titleEl.classList.remove("saved"), 900);
    // The title is printed on the score too.
    if (updated.transcription) {
      const xml = await (await api.getFile(updated.job_id, "sheet.musicxml")).text();
      if (state.job === updated) sheet.show(xml, updated.transcription.music);
    }
    refreshLibrary();
  } catch (err) {
    titleEl.textContent = titleBefore;
    alert(explain(err)[0]);
  }
});

// ---- transport ------------------------------------------------------
const playIcon = $("play-icon");
function syncPlayButton() {
  playIcon.setAttribute("d", player.playing ? "M6 4h4v16H6zM14 4h4v16h-4z" : "M7 4l14 8-14 8z");
  $("play").setAttribute("aria-label", player.playing ? "Pause" : "Play");
}
$("play").addEventListener("click", () => player.toggle());
for (const type of ["state", "seek", "ended", "hands", "loop"]) {
  player.addEventListener(type, () => { state.dirty = true; syncPlayButton(); });
}
player.addEventListener("state", hideTip);            // the notes move on under the pointer
$("speed").addEventListener("change", () => player.setRate(Number($("speed").value)));
$("volume").addEventListener("input", () => player.setVolume(Number($("volume").value)));
for (const hand of ["L", "R"]) {
  $(`hand-${hand}`).addEventListener("click", (e) => {
    const on = e.currentTarget.getAttribute("aria-pressed") !== "true";
    e.currentTarget.setAttribute("aria-pressed", String(on));
    player.setHand(hand, on);
  });
}
$("xray").addEventListener("change", () => roll.setXray($("xray").checked));

document.addEventListener("keydown", (e) => {
  if (app.dataset.scene !== "studio") return;
  if (e.key === "Escape" && !noteMenu.hidden) { closeNoteMenu(); $("roll").focus(); return; }
  if (e.key === "Escape" && fixing.on) { setFixing(false); return; }
  const el = e.target;
  if (el.isContentEditable || ["INPUT", "SELECT", "TEXTAREA", "BUTTON"].includes(el.tagName)) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") { e.preventDefault(); undoFix(); return; }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === " ") { e.preventDefault(); player.toggle(); }
  else if (e.key.toLowerCase() === "l") toggleLoop();
  else if (e.key.toLowerCase() === "m") toggleMetronome();
  else if (e.key === "ArrowLeft") { e.preventDefault(); player.seek(player.time - 2); }
  else if (e.key === "ArrowRight") { e.preventDefault(); player.seek(player.time + 2); }
  else if (e.key === "Home") { e.preventDefault(); player.seek(player.start); }
});

function frame() {
  if (app.dataset.scene === "studio" && (player.playing || state.dirty)) {
    state.dirty = false;
    roll.draw();
    overview.draw();
    sheet.setTime(player.time, player.playing);
    $("t-now").textContent = clock(player.time - player.start);
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// Handy in the browser console when something looks off.
window.video2notes = { state, player, roll, sheet };

// ---- small-screen view switch ---------------------------------------
for (const tab of document.querySelectorAll(".view-switch button")) {
  tab.addEventListener("click", () => {
    $("benches").dataset.view = tab.dataset.view;
    for (const other of document.querySelectorAll(".view-switch button")) {
      other.setAttribute("aria-selected", String(other === tab));
    }
    roll.resize();
    state.dirty = true;
  });
}

// ---- how it was read ------------------------------------------------
$("how-read").addEventListener("click", async () => {
  const job = state.job;
  if (!job || !job.transcription) return;
  const doc = job.transcription, kb = doc.keyboard || {}, engine = doc.engine || {};
  const ignored = engine.not_scrolling
    ? ` ${engine.not_scrolling} things on screen that looked like notes but didn't scroll — titles, logos, sparkles — were left out.`
    : "";
  $("keyboard-text").textContent =
    `Found ${kb.n_keys} keys, ${kb.range}. Notes are read as they cross the lower green line and `
    + `confirmed on the upper one; anything that doesn't travel between the two isn't a note.${ignored}`;
  try {
    const blob = await api.getFile(job.job_id, "keyboard.jpg");
    $("keyboard-img").src = URL.createObjectURL(blob);
  } catch { $("keyboard-img").removeAttribute("src"); }
  $("keyboard-dialog").showModal();
});

$("new-video").addEventListener("click", () => {
  state.job = null;
  history.replaceState(null, "", location.pathname);
  document.title = "video2notes — piano videos to sheet music";
  setScene("idle");
  refreshLibrary();
});

// ============================================================
// Boot
// ============================================================
function route() {
  const hash = location.hash.slice(1);
  if (UUID.test(hash) && !(state.job && state.job.job_id === hash)) openJobById(hash);
}
window.addEventListener("hashchange", route);

async function boot() {
  stage.start();
  try { state.config = await api.getConfig(); } catch { /* defaults */ }
  $("fineprint").textContent =
    `Works with any video that shows notes falling onto a piano keyboard, up to ${state.config.max_minutes} minutes `
    + `and ${bytes(state.config.max_upload_bytes)}.`;

  if (!state.config.auth) {
    refreshLibrary();
    route();
    return;
  }
  $("account").hidden = false;
  try {
    const { startAuth } = await import("./auth.js");
    state.auth = await startAuth((user) => {
      state.user = user;
      $("sign-in").hidden = !!user;
      $("user").hidden = !user;
      if (user) {
        $("user-name").textContent = user.displayName || user.email || "";
        if (user.photoURL) $("user-photo").src = user.photoURL; else $("user-photo").hidden = true;
        refreshLibrary();
        route();
      } else {
        $("library").hidden = true;
        if (app.dataset.scene === "studio") setScene("idle");
      }
    });
    api.setTokenProvider(state.auth.getToken);
    $("sign-in").addEventListener("click", () => state.auth.signIn().catch((err) => showMessage("Sign-in didn't work.", err.message)));
    $("sign-out").addEventListener("click", () => state.auth.signOut());
  } catch (err) {
    showMessage("Sign-in couldn't be loaded.", "Check your connection and reload the page.");
  }
}
boot();
