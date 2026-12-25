// video2notes — the page's conductor: the start screen, the work in progress,
// the library and signing in. The scenes are in scenes.js; a finished song is
// opened in the studio (studio.js), whose features are modules of their own.

import * as api from "./api.js";
import { $, ago, bytes, duration } from "./util.js";
import { explain, hideMessage, scene, setScene, showMessage, stage } from "./scenes.js";
import { AlignView } from "./align.js";
import { closeJob, on, openJob, openJobById, state as studio } from "./studio.js";
import "./transport.js";
import "./notation.js";
import "./corrections.js";
import "./layout.js";
import "./editor.js";
import "./fingering.js";
import "./stand.js";
import { keepVideo } from "./original.js";
import "./practice.js";
import "./shell.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const state = {
  config: { auth: false, max_upload_bytes: 500 * 1024 * 1024, max_minutes: 30, library_persistent: false },
  auth: null,        // { signIn, signOut, getToken } when sign-in is required
  user: null,
  file: null,        // File chosen on the start screen
  abort: null,       // AbortController of the running transcription
  upload: null,      // id of the video on the server while it is being aligned
};

const align = new AlignView();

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
  if (scene() !== "idle" || !e.dataTransfer || !Array.from(e.dataTransfer.types).includes("Files")) return;
  dragDepth++;
  form.classList.add("dragging");
});
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) form.classList.remove("dragging");
});
window.addEventListener("dragover", (e) => { if (scene() === "idle") e.preventDefault(); });
window.addEventListener("drop", (e) => {
  if (scene() !== "idle") return;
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
        if (file) keepVideo(job.job_id, file);          // to watch it along with the score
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

on("renamed", refreshLibrary);

$("new-video").addEventListener("click", () => {
  closeJob();
  setScene("idle");
  refreshLibrary();
});

// ============================================================
// Boot
// ============================================================
function route() {
  const hash = location.hash.slice(1);
  if (UUID.test(hash) && !(studio.job && studio.job.job_id === hash)) openJobById(hash);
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
        if (scene() === "studio") setScene("idle");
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
