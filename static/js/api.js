// Everything that talks to the server. It may be asleep (see server.js):
// requests that only read are repeated until it answers, the others wait for it
// and are then sent once.

import { notOurs, server } from "./server.js";

let tokenProvider = async () => null;

/** Give the API a way to fetch the signed-in user's ID token. */
export function setTokenProvider(fn) {
  tokenProvider = fn;
}

export class ApiError extends Error {
  constructor(status, body) {
    super((body && body.error) || `The server answered with an error (${status}).`);
    this.status = status;
    this.type = (body && body.error_type) || "unknown";
    this.detail = (body && body.detail) || "";
    this.wait = (body && body.wait) || 0;            // it was too soon: after so many seconds it works
    this.job = (body && body.job) || null;                   // the song as it is, when it was changed elsewhere
  }
}

const noAnswer = () => new ApiError(0, { error: "Couldn't reach the server. Check your connection and try again.", error_type: "network" });

/** Resolves after a while; rejects as soon as the signal calls it off. */
const pause = (ms, signal) => new Promise((resolve, reject) => {
  signal?.throwIfAborted();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

/**
 * For something that should keep moving: calls fn once it hasn't for so long. A
 * connection can die without a word, in a tunnel for example. This goes by the
 * clock, because timers stand still while a phone is locked.
 */
function watch(patience, fn) {
  let last = Date.now();
  const timer = setInterval(() => {
    if (Date.now() - last < patience) return;
    clearInterval(timer);
    fn();
  }, Math.min(1000, patience / 4));
  return { moves() { last = Date.now(); }, over() { clearInterval(timer); } };
}

async function authHeaders(extra = {}) {
  const headers = { ...extra };
  const token = await tokenProvider();
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function request(path, options = {}) {
  const { method = "GET", signal } = options;
  const send = async () => fetch(path, { ...options, headers: await authHeaders(options.headers) });
  try {
    if (method === "GET") return await server.patiently(send, signal);
    await server.ready(signal);
    const response = await send();
    if (!notOurs(response)) server.answered();
    return response;
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;              // called off, or no sign-in
    throw noAnswer();
  }
}

async function json(path, options) {
  const response = await request(path, options);
  let body = null;
  try {
    body = await response.json();
  } catch {
    options?.signal?.throwIfAborted();
    // An error may come from somebody else, in their own words. Any other answer is ours, and it broke off on the way.
    if (response.ok) throw noAnswer();
  }
  if (!response.ok) throw new ApiError(response.status, body);
  return body;
}

// What concerns one song goes out in turn: a change is worked into what the one
// before has left, and whoever opens the song in the meantime sees them all.
const turns = new Map();
function inTurn(id, ask) {
  const turn = (turns.get(id) || Promise.resolve()).then(ask);
  const over = turn.then(() => {}, () => {});
  turns.set(id, over);
  over.then(() => { if (turns.get(id) === over) turns.delete(id); });
  return turn;
}

export const listJobs = () => json("/api/jobs");
export const getJob = (id, signal) => inTurn(id, () => json(`/api/jobs/${id}`, { signal }));
export const deleteJob = (id) => json(`/api/jobs/${id}`, { method: "DELETE" });

/**
 * Change a song: its title, settings or corrections. Unless it is too large for
 * that, a change gets through even if the page is closed meanwhile; atOnce, for
 * that very moment, doesn't wait for its turn.
 */
export function updateJob(id, body, { atOnce = false } = {}) {
  const text = JSON.stringify(body);
  const ask = () => json(`/api/jobs/${id}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: text, keepalive: text.length < 60000,
  });
  return atOnce ? ask() : inTurn(id, ask);
}

async function file(jobId, name, query = "") {
  const response = await request(`/api/jobs/${jobId}/files/${encodeURIComponent(name)}${query}`,
    { cache: name.endsWith(".jpg") ? "default" : "no-store" });
  if (!response.ok) throw new ApiError(response.status, null);
  return response;
}

/** A job file as a Blob (the server needs the auth header, so no plain links). */
export const getFile = async (jobId, name) => (await file(jobId, name)).blob();

/**
 * The score as it is now: { xml, version }. A song says which version is its own (score_version).
 * With that, the server can tell whether the score is only newer, or got lost in saving.
 */
export async function getScore(jobId, own) {
  const response = await file(jobId, "sheet.musicxml", own ? `?version=${encodeURIComponent(own)}` : "");
  return { xml: await response.text(), version: response.headers.get("Score-Version") };
}

/** Send a piece of a file. Resolves to how much of the file the server has now. */
function putChunk(url, blob, headers, onProgress, signal, patience) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();                          // it may have been called off between two pieces
    const xhr = new XMLHttpRequest();
    const interrupted = () => reject(new ApiError(0, { error: "The upload was interrupted.", error_type: "network" }));
    const silence = watch(patience, () => { interrupted(); xhr.abort(); });
    xhr.open("PUT", url);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => { silence.moves(); if (e.lengthComputable) onProgress(e.loaded); };
    xhr.onload = () => {
      let body = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* not our server's words */ }
      if (!body || xhr.status === 503) interrupted();                         // it may work in a moment
      else if (typeof body.received === "number") resolve(body.received);     // not always what we thought: go on from there
      else reject(new ApiError(xhr.status, body));
    };
    xhr.onerror = interrupted;
    xhr.onabort = () => reject(new DOMException("Aborted", "AbortError"));
    xhr.onloadend = silence.over;
    if (signal) signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(blob);
  });
}

/** Whether a file is still where it was when somebody chose it, and unchanged. */
const readable = (file) => file.slice(0, 1).arrayBuffer().then(() => true, () => false);

/**
 * Upload a file in pieces. Calls onProgress(fraction). Returns the upload id.
 * When the connection breaks it waits for the next one, however long that
 * takes, and goes on from what has arrived. If that is gone, because the server
 * has started anew in the meantime, it starts again. What has arrived of a file
 * that isn't sent to the end is deleted there.
 */
export async function uploadFile(file, onProgress, signal, { patience = 30000 } = {}) {
  let upload = null, received = 0, broken = false;
  let failures = 0, losses = 0;                      // in a row with nothing gained; how often it was gone
  try {
    while (!upload || received < file.size) {
      try {
        if (!upload) {
          upload = await json("/api/uploads", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ filename: file.name, size: file.size }),
            signal,
          });
          received = 0;
        } else if (broken) {
          await server.ready(signal);
          const last = received;
          ({ received } = await json(`/api/uploads/${upload.upload_id}`, { signal }));
          if (received > last) failures = 0;
        }
        broken = false;
        // Asked before every piece: of a file that is gone Safari sends nothing, and it never says so.
        if (!await readable(file)) {
          throw new ApiError(0, { error: "This file can't be read any more.",
            detail: "It may have been moved or changed since you chose it. Choose it once more." });
        }
        const begin = received;
        received = await putChunk(`/api/uploads/${upload.upload_id}?offset=${begin}`, file.slice(begin, begin + upload.chunk_bytes),
          await authHeaders({ "Content-Type": "application/octet-stream" }),
          (sent) => onProgress((begin + sent) / file.size), signal, patience);
        failures = 0;
        server.answered();
        onProgress(received / file.size);
      } catch (err) {
        if (err.type === "upload_gone" && ++losses < 3) {
          upload = null;
        } else if (err.type === "network" && ++failures < 8) {
          broken = true;
          server.disconnected();
          await pause(500 * (failures - 1), signal); // from the second time on it isn't the connection, it seems
        } else {
          throw err;
        }
      }
    }
  } catch (err) {
    if (upload) dropUpload(upload.upload_id);
    throw err;
  }
  return upload.upload_id;
}

/**
 * Forget a video on the server, and stop what is being done with it. Resolves to
 * the id of its song if that was finished a moment before: then it is in the
 * library. Best effort: the server tidies up by itself in the end. It gets through
 * even if the page is closed right away.
 */
export const dropUpload = (id) => json(`/api/uploads/${id}`, { method: "DELETE", keepalive: true })
  .then((answer) => answer?.job_id, () => {});

/** A picture from an uploaded video: query is "t=<seconds>" or "plate=1". */
export async function getFrame(uploadId, query) {
  const response = await request(`/api/uploads/${uploadId}/frame?${query}`);
  if (!response.ok) throw new ApiError(response.status, await response.json().catch(() => null));
  return response.blob();
}

/** Look for the keyboard again with the picture turned. Resolves to {found}. */
export const detectKeyboard = (uploadId, tilt) => json(`/api/uploads/${uploadId}/detect`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ tilt }),
});

/**
 * A name for long work, under which it can be asked for again. (Browsers have it
 * on https and localhost only. Elsewhere the server finds a name, and what breaks
 * off begins anew.)
 */
export const newWork = () => crypto.randomUUID?.();

/** Fetch the video if it is a link, and find its keyboard. Resolves to the inspection. */
export const inspect = (body, onEvent, signal) =>
  follow("/api/inspect", { work_id: newWork(), ...body }, onEvent, signal).then((event) => event.inspection);

/**
 * Transcribe a video. Resolves to the finished job, whose id is that of the work.
 * again: this work was asked for before, and may be going on or done by now.
 */
export const transcribe = (body, onEvent, signal, options) =>
  follow("/api/process", body, onEvent, signal, options).then((event) => event.job);

/**
 * Have long work done and follow its progress. onEvent is called with every
 * event object; resolves with the one that says it is done. The work goes on
 * when the connection breaks. We ask for it again, as often as it takes, and
 * hear what we have missed (app.py, "Long work, reported as it goes").
 */
async function follow(path, body, onEvent, signal, { again = false, patience = 30000 } = {}) {
  let heard = again ? 0 : undefined;                 // events; undefined: it was never asked for
  let crowded;                                       // others are listening, and there is no room for us
  for (let begun = 0, vain = 0; ;) {
    let trouble = new ApiError(0, { error: "The connection dropped before the video was finished. Try again.", error_type: "network" });
    try {
      const response = await request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, after: heard, crowded }),
        signal,
      });
      if (notOurs(response)) throw trouble;
      if (!response.ok) throw new ApiError(response.status, await response.json().catch(() => null));
      for await (const event of eventsOf(response, patience)) {
        vain = 0;
        if (event.event === "ping") { crowded = event.crowded; continue; }
        if (event.event === "started") { heard = 0; begun++; }
        heard++;
        if (event.event === "error") throw new ApiError(200, event);
        onEvent(event);
        if (event.event === "done") return event;
      }
      if (crowded) { await pause(10000, signal); continue; }         // now and then is enough to know how it is going
    } catch (err) {
      if (err.wait) { await pause(err.wait * 1000, signal); continue; }
      if (err.type !== "network" && err.status !== 503) throw err;
      trouble = err;
    }
    // Not for ever: the server may answer everything but this, or break down over this very video.
    if (++vain > 8 || begun > 2) throw trouble;
    heard ??= 0;
    server.disconnected();
    await pause(500 * (vain - 1), signal);
  }
}

/**
 * The events of a stream of JSON lines. It ends with the stream, also when the
 * connection breaks. The server says something every ten seconds at least, so
 * one in which nothing moves for much longer is dead as well.
 */
async function* eventsOf(response, patience) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", silence;
  const dead = new Promise((r) => { silence = watch(patience, () => r({ done: true })); });
  try {
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), dead]);
      if (done) return;
      silence.moves();
      const lines = (buffer + decoder.decode(value, { stream: true })).split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }       // not our server's words
        yield event;
      }
    }
  } catch (err) {
    if (err.name === "AbortError") throw err;        // called off
  } finally {
    silence.over();
    reader.cancel().catch(() => {});
  }
}
