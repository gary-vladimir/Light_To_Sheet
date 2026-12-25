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
  }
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
    throw new ApiError(0, { error: "Couldn't reach the server. Check your connection and try again.", error_type: "network" });
  }
}

async function json(path, options) {
  const response = await request(path, options);
  let body = null;
  try { body = await response.json(); } catch { /* not JSON */ }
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

/** A job file as a Blob (the server needs the auth header, so no plain links). */
export async function getFile(jobId, name) {
  const response = await request(`/api/jobs/${jobId}/files/${encodeURIComponent(name)}`,
    { cache: name.endsWith(".jpg") ? "default" : "no-store" });
  if (!response.ok) throw new ApiError(response.status, null);
  return response.blob();
}

/**
 * Send a piece of a file. Resolves to how much of the file the server has now.
 * A connection can die without a word, in a tunnel for example: when nothing
 * moves for as long as our patience lasts, that counts as an interruption too.
 */
function putChunk(url, blob, headers, onProgress, signal, patience) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();                          // it may have been called off between two pieces
    const xhr = new XMLHttpRequest();
    let watch;
    const interrupted = () => reject(new ApiError(0, { error: "The upload was interrupted.", error_type: "network" }));
    const moves = () => {
      clearTimeout(watch);
      watch = setTimeout(() => { interrupted(); xhr.abort(); }, patience);
    };
    xhr.open("PUT", url);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => { moves(); if (e.lengthComputable) onProgress(e.loaded); };
    xhr.onload = () => {
      let body = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* not our server's words */ }
      if (!body || xhr.status === 503) interrupted();                         // it may work in a moment
      else if (typeof body.received === "number") resolve(body.received);     // not always what we thought: go on from there
      else reject(new ApiError(xhr.status, body));
    };
    xhr.onerror = interrupted;
    xhr.onabort = () => reject(new DOMException("Aborted", "AbortError"));
    xhr.onloadend = () => clearTimeout(watch);
    if (signal) signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(blob);
    moves();
  });
}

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
          await new Promise((r) => setTimeout(r, 500 * (failures - 1)));      // it isn't the connection, it seems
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
 * Forget a video on the server, and stop what is being done with it. Best effort:
 * the server tidies up by itself in the end. It gets through even if the page is
 * closed right away.
 */
export const dropUpload = (id) => request(`/api/uploads/${id}`, { method: "DELETE", keepalive: true }).catch(() => {});

/** A picture from an uploaded video: query is "t=<seconds>" or "plate=1". */
export async function getFrame(uploadId, query) {
  const response = await request(`/api/uploads/${uploadId}/frame?${query}`);
  if (!response.ok) throw new ApiError(response.status, null);
  return response.blob();
}

/** Look for the keyboard again with the picture turned. Resolves to {found}. */
export const detectKeyboard = (uploadId, tilt) => json(`/api/uploads/${uploadId}/detect`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ tilt }),
});

/** Fetch the video if it is a link, and find its keyboard. Resolves to the inspection. */
export const inspect = (body, onEvent, signal) =>
  follow("/api/inspect", body, onEvent, signal).then((event) => event.inspection);

/** Transcribe a video. Resolves to the finished job. */
export const transcribe = (body, onEvent, signal) =>
  follow("/api/process", body, onEvent, signal).then((event) => event.job);

/**
 * Start long work and follow its progress. onEvent is called with every
 * event object; resolves with the one that says it is done.
 */
async function follow(path, body, onEvent, signal) {
  const response = await request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    let err = null;
    try { err = await response.json(); } catch { /* ignore */ }
    throw new ApiError(response.status, err);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.event === "error") throw new ApiError(200, event);
      if (event.event === "done") finished = event;
      onEvent(event);
    }
    if (done) break;
  }
  if (!finished) {
    throw new ApiError(0, { error: "The connection dropped before the video was finished. Try again.", error_type: "network" });
  }
  return finished;
}
