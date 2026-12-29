// "Your songs" on the start screen. The list is remembered on this device, so
// that it is there the moment the page opens, whatever the server is doing.
// What the server says replaces it.

import * as api from "./api.js";
import { $, ago, duration, recall, remember } from "./util.js";
import { explain, onScene, showMessage } from "./scenes.js";
import { on, openJobById } from "./studio.js";
import { settings } from "./shell.js";

const NOBODY = null, EVERYBODY = "";     // without sign-in there is one library for all
let owner = settings.auth ? NOBODY : EVERYBODY;
let jobs = [];
let shown = "";                          // the list as it is on the page
let turn = 0;                            // only the last answer counts
let opening = null;                      // the song that is on its way
const dates = new Map();                 // a song's id -> where it says when it was made

/** Show the songs of the last visit. Returns whether there are any. */
export function showRemembered() {
  const last = recall("library", null);
  if (!last || !Array.isArray(last.jobs) || (last.owner === EVERYBODY) !== (owner === EVERYBODY)) return false;
  const { owner: whose, ...list } = last;
  owner = whose;
  show(list);
  return list.jobs.length > 0;
}

/** Whose songs to show: the id of whoever is signed in, null for nobody. */
export function belongsTo(id) {
  if (id !== owner) {
    owner = id;
    turn++;
    show({ jobs: [] });
    remember("library", null);
  }
  refresh();
}

/** Ask the server for the list. */
export async function refresh() {
  if (owner === NOBODY) return;
  const mine = ++turn;
  let answer;
  try {
    answer = await api.listJobs();
  } catch (err) {
    if (mine !== turn) return;
    // Without a word it would look as if there were no songs, or no new ones.
    [$("library-note").textContent] = explain(err);
    $("library").hidden = false;
    return;
  }
  if (mine !== turn) return;
  remember("library", { owner, ...answer });
  show(answer);
}

/** What a song is called, if it is in the list. */
export const titleOf = (id) => jobs.find((job) => job.job_id === id)?.title || "";

function show(answer) {
  const next = JSON.stringify(answer);
  if (next !== shown) {                  // what stays the same isn't taken away under somebody's finger
    shown = next;
    jobs = answer.jobs;
    dates.clear();
    $("library-list").replaceChildren(...jobs.map(row));
  }
  sayWhen();
  $("library").hidden = !jobs.length;
  // Without cloud storage the songs live on the server's own disk: this
  // computer when running locally, a short-lived instance when deployed.
  $("library-note").textContent = answer.persistent ? ""
    : settings.auth ? "Kept for a short while only. Download what you want to keep."
    : "Kept on this computer only";
}

function row(job) {
  const li = document.createElement("li");
  const open = document.createElement("button");
  open.type = "button";
  open.className = "song-open";
  const name = document.createElement("span");
  name.className = "song-name";
  name.textContent = job.title || "Untitled";
  const when = document.createElement("span");
  when.className = "song-when";
  dates.set(job.job_id, { when, made: job.created_at });
  const meta = document.createElement("span");
  meta.className = "song-meta";
  const s = job.summary || {};
  meta.textContent = job.legacy
    ? "Made with the earlier version — transcribe it again for sheet music"
    : [duration(s.seconds), s.key].filter(Boolean).join(", ");
  open.append(name, meta, when);
  open.addEventListener("click", async () => {
    opening = job.job_id;
    sayWhen();
    await openJobById(job.job_id);
    if (opening !== job.job_id) return;            // another one was chosen meanwhile
    opening = null;
    sayWhen();
  });

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "link-btn song-delete";
  remove.textContent = "Delete";
  remove.setAttribute("aria-label", `Delete ${job.title || "this song"}`);
  remove.addEventListener("click", async () => {
    if (!confirm(`Delete “${job.title || "this song"}”? This can't be undone.`)) return;
    li.inert = true;                               // on its way out
    try { await api.deleteJob(job.job_id); } catch (err) { showMessage(...explain(err)); }
    li.inert = false;
    refresh();
  });
  li.append(open, remove);
  return li;
}

/** Beside each song: when it was made, or that it is being opened. */
function sayWhen() {
  for (const [id, { when, made }] of dates) when.textContent = id === opening ? "Opening…" : ago(made);
}

// Whoever has songs knows what this page is for: on a phone they come in place of
// the introduction. That is only settled when the screen comes up (and in the page
// itself, for the first time), so that nothing moves under a finger.
onScene((name) => { if (name === "idle") $("scene-idle").classList.toggle("returning", jobs.length > 0); });

on("renamed", refresh);
