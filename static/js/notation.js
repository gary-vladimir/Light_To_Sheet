// How the score is written: tempo, time signature, key, bar lines, octave and
// the split between the hands. Every change goes to the server, which works
// the music out again, and the score comes back engraved anew.

import { $, inForce, midiName } from "./util.js";
import { explain } from "./scenes.js";
import { currentDoc, on, savesFirst, showSong, update } from "./studio.js";

const KEY_NAMES = [
  [-7, "C♭ major / A♭ minor"], [-6, "G♭ major / E♭ minor"], [-5, "D♭ major / B♭ minor"],
  [-4, "A♭ major / F minor"], [-3, "E♭ major / C minor"], [-2, "B♭ major / G minor"],
  [-1, "F major / D minor"], [0, "C major / A minor"], [1, "G major / E minor"],
  [2, "D major / B minor"], [3, "A major / F♯ minor"], [4, "E major / C♯ minor"],
  [5, "B major / G♯ minor"], [6, "F♯ major / D♯ minor"], [7, "C♯ major / A♯ minor"],
];
for (const [fifths, label] of KEY_NAMES) $("set-key").add(new Option(label, String(fifths)));

// What is written besides the notes: checkbox -> [setting, whether it is on by default].
const MARKS = { "set-chords": ["chord_names", true], "set-fingering": ["fingering", false], "set-dynamics": ["dynamics", false] };

function fillHands(method) {
  const select = $("set-split");
  select.textContent = "";
  select.add(new Option(method === "colour" ? "As coloured in the video" : "By what a hand can reach", ""));
  for (const midi of [48, 52, 55, 57, 60, 62, 64, 67, 72]) {
    select.add(new Option(`Left hand below ${midiName(midi)}`, String(midi)));
  }
}

/** The controls show what is in force, detected or chosen. */
on("song", (doc) => {
  const music = doc.music, settings = doc.settings || {}, focus = document.activeElement;
  $("set-bpm").value = Math.round(music.bpm);
  $("set-time").value = music.time_signature_name;
  $("set-key").value = String(music.key.fifths);
  $("octave-out").textContent = (settings.transpose > 0 ? "+" : "") + String((settings.transpose || 0) / 12);
  fillHands(music.hands_method === "fixed" ? "colour" : music.hands_method);
  $("set-split").value = settings.split_point ? String(settings.split_point) : "";
  for (const [id, [name, usual]] of Object.entries(MARKS)) $(id).checked = settings[name] ?? usual;
  // Only sound tells how loud a note is and how long it rings.
  $("set-dynamics").parentElement.hidden = !doc.notes.some((note) => note.velocity || note.ring);
  const changed = settings.bpm || settings.time_signature || settings.downbeat_shift || settings.key_fifths != null
    || settings.transpose || settings.split_point;
  $("reset-notation").hidden = !changed;
  $("in-force").textContent = inForce(music);
  showAlternatives(doc);
  // A button that went away because it was pressed hands the focus on to the one that says how it is written now.
  if (focus !== document.activeElement || focus.hidden) $("notation-more").focus({ preventScroll: true });
});

// When two readings of the bars fit almost equally well (a freely played
// piece), the runner-up is one click away instead of a guessing game.
function showAlternatives(doc) {
  const settings = doc.settings || {}, music = doc.music;
  const options = $("maybe-options");
  options.textContent = "";
  const open = !settings.bpm && !settings.time_signature;
  const alternatives = (open && music.alternatives) || [];
  const other = (differs) => alternatives.every(differs);
  $("maybe-what").textContent = other((alt) => alt.time_signature === music.time_signature_name) ? "The tempo"
    : other((alt) => Math.abs(alt.bpm / music.bpm - 1) < 0.06) ? "The time signature" : "How to read the bars";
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

// What has been asked of the server, but not answered yet. The next change
// builds on it, however quickly it follows: a set of settings is sent as a whole.
let pending = { settings: null, answers: 0, last: null };
for (const event of ["open", "leave"]) {
  on(event, () => {
    pending = { settings: null, answers: 0, last: null };
    $("notation").classList.remove("busy");
  });
}

/** Change some of the settings, or (reset) go back to what was detected. */
export function applySettings(patch, reset = false) {
  const mine = pending.last = change(patch, reset).finally(() => { if (pending.last === mine) pending.last = null; });
  return mine;
}
savesFirst(() => pending.last);

async function change(patch, reset) {
  const doc = currentDoc(), mine = pending;
  if (!doc) return;
  mine.settings = reset ? {} : { ...(mine.settings || doc.settings), ...patch };
  mine.answers++;
  $("notation").classList.add("busy");
  let failed = null;
  try {
    await update({ settings: mine.settings });
  } catch (err) {
    failed = err;
  }
  if (mine !== pending) return;                       // the song has been left
  if (!--mine.answers || failed) mine.settings = null;
  if (!mine.answers) $("notation").classList.remove("busy");
  if (failed) {
    alert(explain(failed)[0]);
    showSong(currentDoc(), { keepPosition: true });   // the controls go back to what is in force
  }
}

$("notation").addEventListener("submit", (e) => e.preventDefault());
$("set-bpm").addEventListener("change", () => {
  const bpm = Number($("set-bpm").value);
  if (bpm >= 20 && bpm <= 400) applySettings({ bpm });
});
$("set-time").addEventListener("change", () => applySettings({ time_signature: $("set-time").value }));
$("set-key").addEventListener("change", () => applySettings({ key_fifths: Number($("set-key").value) }));
$("set-split").addEventListener("change", () => {
  applySettings({ split_point: $("set-split").value ? Number($("set-split").value) : null });
});
for (const [id, [name]] of Object.entries(MARKS)) {
  $(id).addEventListener("change", () => applySettings({ [name]: $(id).checked }));
}
$("reset-notation").addEventListener("click", () => applySettings({}, true));
$("notation").addEventListener("click", (e) => {
  const button = e.target.closest("button"), doc = currentDoc();
  if (!button || !doc) return;
  const settings = pending.settings || doc.settings || {};
  if (button.dataset.tempo) {
    const now = (pending.settings && pending.settings.bpm) || doc.music.bpm;
    const bpm = Math.round(now * Number(button.dataset.tempo) * 10) / 10;
    if (bpm >= 20 && bpm <= 400) applySettings({ bpm });
  } else if (button.dataset.shift) {
    applySettings({ downbeat_shift: (settings.downbeat_shift || 0) + Number(button.dataset.shift) });
  } else if (button.dataset.octave) {
    const transpose = (settings.transpose || 0) + 12 * Number(button.dataset.octave);
    if (Math.abs(transpose) <= 48) applySettings({ transpose });
  }
});
