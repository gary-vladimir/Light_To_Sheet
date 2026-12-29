// Where the video of a song lies on this device, so that the next time one click
// is enough to watch it. Only a pointer to the file is kept, in this browser and
// nowhere else, and the browser asks before the page may follow it. Chrome and
// Edge on a computer can do this. Elsewhere nothing is kept, and the person
// chooses the video again.

const MOST = 100;              // songs whose video is remembered; the oldest are forgotten first
const KINDS = { "video/*": [".mp4", ".m4v", ".mov", ".webm", ".mkv", ".avi"] };

/** Whether this browser can hand out a pointer to a file. */
export const canKeep = "showOpenFilePicker" in window && "indexedDB" in window;

let database = null;
function store(mode) {
  database ||= new Promise((resolve, reject) => {
    const request = indexedDB.open("video2notes.places", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("places", { keyPath: "id" }).createIndex("at", "at");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return database.then((db) => db.transaction("places", mode).objectStore("places"));
}
const answer = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

/** Let the person choose a video: { file, place }, or null when they choose none. */
export async function chooseVideo() {
  try {
    const [place] = await window.showOpenFilePicker({ id: "original-video", types: [{ description: "Videos", accept: KINDS }] });
    return { file: await place.getFile(), place };
  } catch (err) {
    if (err.name === "AbortError") return null;
    throw err;
  }
}

/** Remember where the video of a song is. Failing to is no harm: it will be asked for again. */
export async function keepPlace(id, place) {
  try {
    const places = await store("readwrite");
    places.put({ id, place, at: Date.now() });
    const old = await answer(places.index("at").getAllKeys());
    for (const id of old.slice(0, -MOST)) places.delete(id);
  } catch { /* storage is full or switched off */ }
}

/**
 * The video of a song, if it is known where it is, it is still there, and the
 * browser may look: a File, or null. To be called within a click, which the
 * browser wants to see before it asks the person.
 */
export async function videoFrom(id) {
  if (!canKeep) return null;
  try {
    const known = await answer((await store("readonly")).get(id));
    if (!known) return null;
    const { place } = known, mode = { mode: "read" };
    if (await place.queryPermission(mode) !== "granted" && await place.requestPermission(mode) !== "granted") return null;
    return await place.getFile();
  } catch (err) {
    if (err.name === "NotFoundError") (await store("readwrite")).delete(id);     // it was moved or deleted
    return null;
  }
}
