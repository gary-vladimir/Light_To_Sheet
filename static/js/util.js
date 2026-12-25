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

export function duration(seconds) {
  if (!isFinite(seconds) || seconds <= 0) return "";
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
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

export const reducedMotion = () =>
  window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// Small choices, kept on this device. Where nothing can be kept (a private
// window, storage switched off) they last as long as the page.
const kept = new Map();
export function recall(name, usual) {
  try {
    const text = localStorage.getItem(`video2notes.${name}`);
    if (text !== null) return JSON.parse(text);
  } catch { /* unreadable: as if nothing was kept */ }
  return kept.has(name) ? kept.get(name) : usual;
}
export function remember(name, value) {
  kept.set(name, value);
  try { localStorage.setItem(`video2notes.${name}`, JSON.stringify(value)); } catch { /* see above */ }
}
export function forget(name) {
  kept.delete(name);
  try { localStorage.removeItem(`video2notes.${name}`); } catch { /* see above */ }
}

/** What a score is written in, in a few words: "3/4, 100 BPM, A major". What was a close call gets a question mark. */
export function inForce(music, settings = {}) {
  const rivals = settings.bpm || settings.time_signature ? [] : music.alternatives || [];
  const time = rivals.some((r) => r.time_signature !== music.time_signature_name);
  const tempo = !time && rivals.some((r) => Math.abs(r.bpm / music.bpm - 1) >= 0.06);
  return [`${music.time_signature_name}${time ? "?" : ""}`, `${Math.round(music.bpm)} BPM${tempo ? "?" : ""}`,
    music.key && music.key.name].filter(Boolean).join(", ");
}
