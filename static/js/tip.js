// The name of the note under the pointer, in the roll or the score.

import { $, clamp, midiName } from "./util.js";

const tip = $("note-tip");

export function hideTip() { tip.hidden = true; }

/** Say what note this is, above a point of the window: gap pixels above it, with one more line if hint has one. */
export function showTip(note, clientX, clientY, { hint = "", gap = 12 } = {}) {
  if (!note) { hideTip(); return; }
  // "F♯4" as the score spells it; the letter is what a reader is looking for.
  const spelled = /^([A-G][♯♭𝄪𝄫]?)(-?\d+)$/u.exec(note.name || midiName(note.midi));
  $("note-tip-name").textContent = spelled ? spelled[1] : note.name;
  const octave = spelled ? `octave ${spelled[2]}` : "";
  const where = note.removed ? "removed" : `${note.hand === "L" ? "left" : "right"} hand`;
  $("note-tip-more").textContent = [octave, where].filter(Boolean).join(", ");
  $("note-tip-hint").textContent = hint;
  $("note-tip-hint").hidden = !hint;
  tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  const top = clientY - h - gap;
  tip.style.left = `${clamp(clientX - w / 2, 6, Math.max(6, window.innerWidth - w - 6))}px`;
  tip.style.top = `${top < 6 ? clientY + gap + 8 : top}px`;
}
