// video2notes — the page's conductor: the start screen, the work in progress
// and signing in. The scenes are in scenes.js, the list of songs in library.js;
// a finished song is opened in the studio (studio.js), whose features are
// modules of their own.
//
// Nothing here waits for the server before it is needed: the page is often
// there some seconds earlier (see shell.js).

import * as api from "./api.js";
import { $, bytes, carriesFile, clock } from "./util.js";
import { explain, hideMessage, onScene, scene, setScene, showMessage, stage } from "./scenes.js";
import { AlignView } from "./align.js";
import { startAuth } from "./auth.js";
import { keepAwake } from "./awake.js";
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
import "./scorefix.js";
import "./fingering.js";
import "./stand.js";
import { SAMPLE, keepVideo } from "./original.js";
import "./practice.js";
import "./help.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const state = {
  auth: null,        // when sign-in is required: a promise of { signIn, signOut, getToken }
  user: null,
  file: null,        // File chosen on the start screen
  abort: null,       // AbortController of what is being done with a video
  upload: null,      // id of the video on the server, until it is a song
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

$("pick-file").addEventListener("click", () => {
  fileInput.value = "";                            // so that the same file counts when it is chosen once more
  fileInput.click();
});
fileInput.addEventListener("change", () => chooseFile(fileInput.files[0]));
$("clear-file").addEventListener("click", clearFile);

// Drop a video anywhere on the start screen.
const form = $("start-form");
let dragDepth = 0;
window.addEventListener("dragenter", (e) => {
  if (scene() !== "idle" || !carriesFile(e)) return;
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
  if (await ensureSignedIn($("go"))) run(url);
});

$("try-sample").addEventListener("click", async () => {
  hideMessage();
  if (await ensureSignedIn($("try-sample"))) run("", { sample: true });
});

let pressed = false;                 // a press is waiting until it is known who is signed in

/**
 * Ask for a sign-in if one is needed. Resolves to whether we may go on. The
 * button that was pressed says so while Google has to be waited for.
 */
async function ensureSignedIn(button) {
  if (!state.auth || state.user) return true;
  if (pressed) return false;                        // once is enough
  pressed = true;
  const label = button.textContent, since = Date.now();
  button.textContent = "One moment";
  button.setAttribute("aria-busy", "true");
  const late = new Promise((r) => setTimeout(() => r({ advice: "Check your connection and try again." }), 10000));
  const google = await Promise.race([state.auth, late]).catch(() => ({ advice: "Check your connection and reload the page." }));
  const waited = Date.now() - since;
  pressed = false;
  button.textContent = label;
  button.removeAttribute("aria-busy");
  if (state.user) return true;
  if (google.advice) {
    showMessage("Google isn't answering, so you can't sign in just now.", google.advice);
    return false;
  }
  try {
    return await google.signIn();
  } catch (err) {
    // A window may only open right after a press: Safari forgets one within a second, and Google can take
    // longer than that to get ready. From now on it is.
    if (err.code === "auth/popup-blocked" && waited > 500) showMessage("Google is ready now.", `Press “${label}” once more to sign in.`);
    else showMessage("Sign-in didn't work.", err.message);
    return false;
  }
}

/** A short video that ships with the app, for seeing what it does (and for checking a fresh deployment end to end). */
async function fetchSample(signal) {
  const response = await server.patiently(() => fetch(SAMPLE.address, { signal }), signal);
  if (!response.ok) throw new api.ApiError(response.status, { error: "The sample couldn't be loaded." });
  return new File([await response.blob()], SAMPLE.name, { type: "video/mp4" });
}

// ============================================================
// Working
// ============================================================
const STEP_ORDER = ["fetch", "survey", "roll", "notes", "music", "save"];
const STEP_OF = { upload: "fetch", download: "fetch", probe: "survey", survey: "survey", roll: "roll",
                  notes: "notes", music: "music", render: "save", save: "save" };
const STEP_SPAN = { fetch: [0, 0.3], survey: [0.3, 0.4], roll: [0.4, 0.86], notes: [0.86, 0.9],
                    music: [0.9, 0.94], save: [0.94, 1] };
// What the video is called while people wait for it, and how it gets to the server.
const FETCHING = { "your video": "Upload the video", "the video": "Fetch the video from YouTube", "the sample": "Fetch the sample" };

// The part of the video that is being read: its seconds (0: not known), how much
// of it has been read, and whether it had to be begun again.
let part = { length: 0, read: 0, again: false };

function setStep(step, fraction, note) {
  const index = STEP_ORDER.indexOf(step);
  for (const li of $("steps").children) {
    const i = STEP_ORDER.indexOf(li.dataset.step), before = li.dataset.state;
    li.dataset.state = i < index ? "done" : i === index ? "active" : "pending";
    const words = li.querySelector(".step-note");
    if (i > index) words.textContent = "";              // from before a new beginning
    if (i !== index) continue;
    if (before !== "active") say(li.querySelector(".step-name").textContent);
    if (note !== undefined) words.textContent = note;
  }
  const [a, b] = STEP_SPAN[step];
  const total = a + (b - a) * Math.min(Math.max(fraction, 0), 1);
  $("meter-fill").style.width = `${(total * 100).toFixed(1)}%`;
  $("meter").setAttribute("aria-valuenow", String(Math.round(total * 100)));
}

/** Begin with the first step: "Reading" "the sample", of which this many seconds are wanted. */
function startSteps(doing, what, length = 0) {
  part = { length, read: 0, again: false };
  for (const li of $("steps").children) {
    li.dataset.state = "pending";
    li.querySelector(".step-note").textContent = "";
  }
  $("fetch-label").textContent = FETCHING[what];
  $("work-title").textContent = `${doing} ${what}`;
  $("steps-said").replaceChildren();
  if (scene() === "working") say($("work-title").textContent);      // it has the focus already, which is why it isn't read out
  setScene("working");
}

/** Tell those who listen to the page instead of looking at it; the same thing only once. */
function say(words) {
  if ($("steps-said").lastElementChild?.textContent === words) return;
  $("steps-said").append(Object.assign(document.createElement("p"), { textContent: words }));
}

const onStep = (event) => {
  if (event.upload_id) state.upload = event.upload_id;         // the server fetches it, and can be told to stop
  if (event.event === "waiting") { waitInLine(event.ahead); return; }
  if (event.event !== "progress") return;
  const step = STEP_OF[event.stage];
  if (!step) return;
  if (step === "fetch") { setStep(step, event.fraction, event.message); return; }
  if (step === "roll") { setStep(step, event.fraction, soFar(event.fraction)); return; }
  // What was found out is worth reading: "Found 88 keys". So is why saving takes longer than usual.
  const fact = event.stage === "save" || (event.fraction >= 1 && step !== "save") ? event.message : undefined;
  setStep(step, event.fraction, fact);
  if (fact) say(fact);
};

/** The server reads two videos at a time, in the order in which they came. This many have to be done before ours. */
function waitInLine(ahead) {
  const words = ahead > 1 ? `Waiting for ${ahead} other videos` : ahead ? "Waiting for another video" : "";
  setStep("survey", 0, words);
  if (words) say(words);
}

/** How far into the video the reading is, for that takes longest: "0:12 of 0:36". */
function soFar(read) {
  part.again ||= read < part.read;
  part.read = read;
  return part.length ? `${part.again ? "Once more, " : ""}${clock(read * part.length)} of ${clock(part.length)}` : undefined;
}

/** The seconds that are wanted of a video, by what was chosen in the alignment. */
const secondsOf = ({ trim_start, trim_end }, length) => Math.max(0, (Number(trim_end) || length || 0) - Number(trim_start));

// These can be put right by aligning differently, by using another part, or by
// trying once more. Nothing of what the person has set is lost.
const TRY_AGAIN = ["no_keyboard", "no_notes", "too_long", "validation", "processing_failed",
                   "busy", "network", "rate_limited", "unavailable"];

/**
 * From a video to a song: send it, look for the keyboard, let the person
 * check it, transcribe. The sample's keyboard is only shown when it wasn't
 * recognised.
 */
async function run(url, { sample = false } = {}) {
  let file = sample ? null : state.file;
  const what = sample ? "the sample" : file ? "your video" : "the video";
  const { signal } = state.abort = new AbortController();

  /** Have the video on the server, and look at it there. */
  const bring = async (once = true) => {
    setStep("fetch", 0, "");
    if (sample) file ||= await fetchSample(signal);
    if (file) state.upload = await api.uploadFile(file, (f) => setStep("fetch", f, `${bytes(f * file.size)} of ${bytes(file.size)}`), signal);
    try {
      return await api.inspect(file ? { upload_id: state.upload } : { youtube_url: url }, onStep, signal);
    } catch (err) {
      if (err.type !== "upload_gone" || !once) throw err;
      return bring(false);
    }
  };

  try {
    startSteps("Opening", what);
    const video = await bring();

    let problem = video.found ? null
      : "The keyboard wasn't recognised by itself. Drag the edges to the ends of the keys, and the line to where the notes land.";
    let plan = { alignment: null, trim_start: "", trim_end: "" };
    for (let ask = !sample || Boolean(problem); ; ask = true) {
      if (ask) {
        setScene("align");
        plan = await align.open(video, problem);
        if (!plan) { leaveVideo(); return; }
      }
      startSteps("Reading", what, secondsOf(plan, video.duration));
      setStep("survey", 0);
      loadEngraver().catch(() => {});              // there is time for it now
      const transcribe = () => {
        const order = { work_id: api.newWork(), upload_id: video.upload_id, ...plan };
        rememberWork(order, video.duration, what);
        return api.transcribe(order, onStep, signal);
      };
      try {
        let job;
        try {
          job = await transcribe();
        } catch (err) {
          if (err.type !== "upload_gone") throw err;
          // The server has tidied the video away in the meantime: send it again.
          // It is still the same one for the person who aligned it.
          video.upload_id = (await bring()).upload_id;
          job = await transcribe();
        }
        if (file) keepVideo(job.job_id, file);          // to watch it along with the score
        finish(job);
        return;
      } catch (err) {
        if (!TRY_AGAIN.includes(err.type)) throw err;
        rememberWork(null);
        problem = explain(err).filter(Boolean).join(" ");
      }
    }
  } catch (err) {
    if (!signal.aborted) giveUp(err);              // else somebody has left it, and may be busy with the next one
  }
}

function finish(job) {
  state.upload = null;
  rememberWork(null);
  align.close();
  clearFile();
  urlInput.value = "";
  openJob(job);
  library.refresh();
}

function giveUp(err) {
  leaveVideo();
  showMessage(...explain(err));
}

/** Back to the start. What is being done with the video is called off, here and on the server. */
function leaveVideo() {
  state.abort?.abort();
  if (state.upload) api.dropUpload(state.upload).then((song) => { if (song) tooLate(); });
  state.upload = null;
  rememberWork(null);
  align.close();
  setScene("idle");
}

/** What was called off had been finished a moment before. */
function tooLate() {
  library.refresh();
  if (scene() === "idle") showMessage("The song was finished already.", "You'll find it in your songs.");
}

$("cancel").addEventListener("click", leaveVideo);

// A phone that goes dark loses its connection.
let sleepAgain = null;
onScene((name) => {
  if (name === "working") sleepAgain ||= keepAwake();
  else { sleepAgain?.(); sleepAgain = null; }
});

// ---------- a page that was put away in the middle of it ----------
// A phone does that to make room, and somebody may reload the page. The server
// goes on with the transcription, so this tab remembers what it has asked for.
const WORK = "video2notes.work";

function rememberWork(order, length, what) {
  try {
    if (order) sessionStorage.setItem(WORK, JSON.stringify({ owner: state.user?.uid, order, length, what }));
    else sessionStorage.removeItem(WORK);
  } catch { /* nothing can be kept here: then the song is in the list when it is done */ }
}

function rememberedWork() {
  try { return JSON.parse(sessionStorage.getItem(WORK)); } catch { return null; }
}

async function resume({ owner, order, length, what = "your video" }) {
  const { signal } = state.abort = new AbortController();
  state.upload = order.upload_id;
  startSteps("Reading", what, secondsOf(order, length));
  setStep("survey", 0);
  const known = await Promise.resolve(state.auth).then(() => true, () => false);
  if (signal.aborted) return;
  if (!known) { setScene("idle"); return; }                    // boot() says why; it can be resumed another time
  if (state.user?.uid !== owner) { state.upload = null; leaveVideo(); return; }
  try {
    finish(await api.transcribe(order, onStep, signal, { again: true }));
  } catch (err) {
    if (!signal.aborted) giveUp(err);
  }
}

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
  if (state.user && state.user.uid !== user?.uid) { clearAway(user); return; }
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
  }
}

/** Somebody else may be sitting here now: nothing of the last person stays, on the screen or behind it. */
function clearAway(user) {
  // From here on nothing gets out of this page, least of all in the next person's name. (Corrections
  // that aren't saved yet stay on this device until their owner is back.)
  api.setTokenProvider(() => new Promise(() => {}));
  state.upload = null;                              // what the server is doing for them goes on
  library.belongsTo(user ? user.uid : null);
  closeJob();
  leaveVideo();
  clearFile();
  location.replace("/");
}

/** The button that somebody has pressed before all of this was there (index.html), if any. */
function pressedEarly() {
  const { early } = window;
  $("scene-idle").removeEventListener("click", early);
  if (!early.pressed) return null;
  early.pressed.textContent = early.label;
  early.pressed.removeAttribute("aria-busy");
  return early.pressed;
}

/** Google's part of the page. Without a connection it can't be loaded: then again when there is one, and a little later. */
async function loadAuth() {
  for (const wait of [0, 1500]) {
    try { return await startAuth(changeUser); } catch { /* perhaps in a moment */ }
    await server.ready();
    await new Promise((r) => setTimeout(r, wait));
  }
  return startAuth(changeUser);
}

function boot() {
  const press = pressedEarly();
  chooseFile(fileInput.files[0]);
  stage.start();
  const returning = library.showRemembered();
  const shared = takeShared();
  if (shared) urlInput.value = shared;

  const work = rememberedWork();
  if (settings.auth) {
    $("account").hidden = false;
    state.auth = loadAuth();
    state.auth.catch(() => showMessage("Sign-in couldn't be loaded.", "Check your connection and reload the page."));
    api.setTokenProvider(async () => (await state.auth).getToken());
    $("sign-in").addEventListener("click", () => ensureSignedIn($("sign-in")));
    $("sign-out").addEventListener("click", async () => (await state.auth).signOut());
    if (returning) server.wake();
  } else {
    library.refresh();
  }
  route();
  if (work && scene() === "idle") resume(work);
  if (scene() === "idle") press?.click();
}
boot();
