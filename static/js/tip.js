// The name of the note under the pointer, in the roll or the score.

import { $, clamp, midiName } from "./util.js";

const tip = $("note-tip");

export function hideTip() { tip.hidden = true; }

/**
 * Say what note this is, above a point of the window; hint is one more line.
 * With beside ("left" or "right") it stands on that side of the point instead,
 * that many pixels (gap) away, or on the other side where there is no room.
 */
export function showTip(note, clientX, clientY, { hint = "", gap = 12, beside = "" } = {}) {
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
  let left = clientX - w / 2, top = clientY - h - gap;
  if (top < 6) top = clientY + gap + 8;
  if (beside) {
    const onLeft = clientX - gap - w, onRight = clientX + gap;
    left = beside === "left" ? (onLeft < 6 ? onRight : onLeft) : onRight + w > window.innerWidth - 6 ? onLeft : onRight;
    top = clamp(clientY - h / 2, 6, window.innerHeight - h - 6);
  }
  tip.style.left = `${clamp(left, 6, Math.max(6, window.innerWidth - w - 6))}px`;
  tip.style.top = `${top}px`;
}
