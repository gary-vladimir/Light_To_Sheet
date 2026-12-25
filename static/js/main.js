// video2notes — the page's conductor: the start screen, the work in progress
// and signing in. The scenes are in scenes.js, the list of songs in library.js;
// a finished song is opened in the studio (studio.js), whose features are
// modules of their own.
//
// Nothing here waits for the server before it is needed: the page is often
// there some seconds earlier (see shell.js).

import * as api from "./api.js";
import { $, bytes } from "./util.js";
import { explain, hideMessage, scene, setScene, showMessage, stage } from "./scenes.js";
import { AlignView } from "./align.js";
import { startAuth } from "./auth.js";
import * as library from "./library.js";
import { server } from "./server.js";
import { settings, takeShared } from "./shell.js";
import { closeJob, openJob, openJobById, state as studio } from "./studio.js";
import { loadEngraver } from "./engraver.js";
import "./transport.js";
import "./notation.js";
import "./corrections.js";
import "./layout.js";
import "./editor.js";
import "./doubts.js";
import "./fingering.js";
import "./stand.js";
import { keepVideo } from "./original.js";
import "./practice.js";
import "./help.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const state = {
  auth: null,        // when sign-in is required: a promise of { signIn, signOut, getToken }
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
  if (file.size > settings.max_upload_bytes) {
    showMessage("That file is too big.",
      `The limit is ${bytes(settings.max_upload_bytes)}. A 720p copy of the video is plenty.`);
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
    const { signIn } = await state.auth;
    return Boolean(state.user || await signIn());
  } catch (err) {
    showMessage("Sign-in didn't work.", err.message);
    return false;
  }
}

$("try-sample").addEventListener("click", async () => {
  hideMessage();
  if (await ensureSignedIn()) run("", { sample: true });
});

/** A short video that ships with the app, for seeing what it does (and for checking a fresh deployment end to end). */
async function fetchSample(signal) {
  const response = await server.patiently(() => fetch("/static/sample/ode-to-joy.mp4", { signal }), signal);
  if (!response.ok) throw new api.ApiError(response.status, { error: "The sample couldn't be loaded." });
  return new File([await response.blob()], "Ode to Joy (sample).mp4", { type: "video/mp4" });
}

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
 * check it, transcribe. The sample's keyboard is only shown when it wasn't
 * recognised.
 */
async function run(url, { sample = false } = {}) {
  let file = sample ? null : state.file;
  state.abort = new AbortController();
  const { signal } = state.abort;

  const send = async () => {
    if (sample) file ||= await fetchSample(signal);
    if (!file) return { youtube_url: url };
    const upload_id = await api.uploadFile(file, (f) => {
      setStep("fetch", f, `${bytes(f * file.size)} of ${bytes(file.size)}`);
    }, signal);
    state.upload = upload_id;
    return { upload_id };
  };

  try {
    startSteps(sample ? "Opening the sample" : file ? "Opening your video" : "Opening the video",
      file || sample ? "Upload the video" : "Fetch the video from YouTube");
    setStep("fetch", 0, "");
    let video = await api.inspect(await send(), onStep, signal);
    state.upload = video.upload_id;

    let problem = video.found ? null
      : "The keyboard wasn't recognised by itself. Drag the edges to the ends of the keys, and the line to where the notes land.";
    let plan = { alignment: null, trim_start: "", trim_end: "" };
    for (let ask = !sample || Boolean(problem); ; ask = true) {
      if (ask) {
        setScene("align");
        plan = await align.open(video, problem);
        if (!plan) { leaveVideo(); return; }
      }
      startSteps("Reading your video");
      setStep("survey", 0);
      loadEngraver().catch(() => {});              // there is time for it now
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
        library.refresh();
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
// Coming and going
// ============================================================
$("new-video").addEventListener("click", () => {
  closeJob();
  setScene("idle");
  library.refresh();
});

/** Open the song that the address names. */
async function route() {
  const id = location.hash.slice(1);
  if (!UUID.test(id) || (studio.job && studio.job.job_id === id)) return;
  const title = library.titleOf(id);
  $("opening-title").textContent = title ? `Opening “${title}”` : "Opening your song";
  setScene("opening");
  if (state.auth) {
    await state.auth.catch(() => {});
    if (scene() !== "opening") return;
    if (!state.user) {
      setScene("idle");
      showMessage("Sign in to open this song.");
      return;
    }
  }
  openJobById(id);
}
window.addEventListener("hashchange", route);

$("opening-back").addEventListener("click", () => {
  closeJob();
  setScene("idle");
});

/** Somebody has signed in or out, or it has turned out who is signed in (null: nobody). */
function changeUser(user) {
  state.user = user;
  $("account").classList.add("known");
  $("sign-in").hidden = Boolean(user);
  $("user").hidden = !user;
  library.belongsTo(user ? user.uid : null);
  if (user) {
    $("user-name").textContent = user.displayName || user.email || "";
    $("user-photo").hidden = !user.photoURL;
    if (user.photoURL) $("user-photo").src = user.photoURL;
    hideMessage();
    if (scene() === "idle") route();
  } else if (scene() === "studio") {
    closeJob();
    setScene("idle");
  }
}

function boot() {
  stage.start();
  const returning = library.showRemembered();
  const shared = takeShared();
  if (shared) urlInput.value = shared;

  if (settings.auth) {
    $("account").hidden = false;
    // Without a connection it can't be loaded: once more when there is one.
    state.auth = startAuth(changeUser).catch(async () => { await server.ready(); return startAuth(changeUser); });
    state.auth.catch(() => showMessage("Sign-in couldn't be loaded.", "Check your connection and reload the page."));
    api.setTokenProvider(async () => (await state.auth).getToken());
    $("sign-in").addEventListener("click", ensureSignedIn);
    $("sign-out").addEventListener("click", async () => (await state.auth).signOut());
    if (returning) server.wake();
  } else {
    library.refresh();
  }
  route();
}
boot();
