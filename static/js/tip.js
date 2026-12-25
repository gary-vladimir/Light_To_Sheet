// The name of the note under the pointer, in the roll or the score.

import { $, clamp, midiName } from "./util.js";

const tip = $("note-tip");

export function hideTip() { tip.hidden = true; }

export function showTip(note, clientX, clientY, hint = "") {
  if (!note) { hideTip(); return; }
  // "F♯4" as the score spells it; the letter is what a reader is looking for.
  const spelled = /^([A-G][♯♭𝄪𝄫]?)(-?\d+)$/u.exec(note.name || midiName(note.midi));
  $("note-tip-name").textContent = spelled ? spelled[1] : note.name;
  const octave = spelled ? `octave ${spelled[2]}` : "";
  const where = note.removed ? "removed" : `${note.hand === "L" ? "left" : "right"} hand`;
  const finger = note.finger ? `finger ${note.finger}` : "";
  $("note-tip-more").textContent = [octave, where, finger].filter(Boolean).join(", ");
  $("note-tip-hint").textContent = hint;
  $("note-tip-hint").hidden = !hint;
  tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  const top = clientY - h - 12;
  tip.style.left = `${clamp(clientX - w / 2, 6, Math.max(6, window.innerWidth - w - 6))}px`;
  tip.style.top = `${top < 6 ? clientY + 20 : top}px`;
}
