// Small shared helpers.

export const $ = (id) => document.getElementById(id);

const NOTE_NAMES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];
export const midiName = (m) => NOTE_NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
export const isBlack = (m) => [1, 3, 6, 8, 10].includes(((m % 12) + 12) % 12);

export function clock(seconds) {
  if (!isFinite(seconds) || seconds < 0) seconds = 0;
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** "2 min 21 s". Like a clock, it leaves out what there is of one more second. */
export function duration(seconds) {
  if (!isFinite(seconds) || seconds <= 0) return "";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  if (!m) return `${s} s`;
  return s ? `${m} min ${s} s` : `${m} min`;
}

export function bytes(n) {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export function ago(iso) {
  const then = new Date(iso).getTime();
  if (!isFinite(then)) return "";
  const minutes = Math.round((Date.now() - then) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return days === 1 ? "yesterday" : `${days} days ago`;
  return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** What one does with something on the screen, to begin a sentence with. */
export const press = () => (window.matchMedia("(pointer: coarse)").matches ? "Tap" : "Click");

/** Whether what is being dragged is a file, and not a link or a word. */
export const carriesFile = (e) => Boolean(e.dataTransfer) && Array.from(e.dataTransfer.types).includes("Files");

export const reducedMotion = () =>
  window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// Small choices, kept on this device. What can't be kept (a private window,
// storage switched off, a full disk) lasts as long as the page. Only that is held
// here: whatever else isn't in the storage has been thrown away by another tab.
const OURS = "video2notes.";
const unkept = new Map();
export function recall(name, usual) {
  if (unkept.has(name)) return unkept.get(name);
  try {
    const text = localStorage.getItem(OURS + name);
    if (text !== null) return JSON.parse(text);
  } catch { /* unreadable: as if nothing was kept */ }
  return usual;
}
export function remember(name, value) {
  unkept.delete(name);
  try { localStorage.setItem(OURS + name, JSON.stringify(value)); } catch { unkept.set(name, value); }
}
export function forget(name) {
  unkept.delete(name);
  try { localStorage.removeItem(OURS + name); } catch { /* it isn't there either */ }
}
/** The names of everything that is remembered and begins like this. */
export function remembered(beginning) {
  const names = new Set(unkept.keys());
  try {
    for (const name of Object.keys(localStorage)) if (name.startsWith(OURS)) names.add(name.slice(OURS.length));
  } catch { /* nothing but ours */ }
  return [...names].filter((name) => name.startsWith(beginning));
}

/** What a score is written in, in a few words: "3/4, 100 BPM, A major". */
export function inForce(music) {
  return [music.time_signature_name, `${Math.round(music.bpm)} BPM`, music.key && music.key.name].filter(Boolean).join(", ");
}

/** What there is to say about a song at a glance: "2 min 21 s, 850 notes". The keyboard is only worth a word when keys are missing. */
export function factsOf({ summary, music, keyboard }, seconds) {
  const keys = music.keys || [], size = (keyboard && keyboard.n_keys) || 88;
  return [
    duration(seconds),
    `${summary.notes} ${summary.notes === 1 ? "note" : "notes"}`,
    keys.length > 1 && keys.map((k, i) => (i ? `${k.name} from bar ${k.bar + 1}` : k.name)).join(", then "),
    size < 88 && `read from a keyboard of ${size} keys`,
  ].filter(Boolean).join(", ");
}
