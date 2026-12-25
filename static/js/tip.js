// The name of the note under the pointer, in the roll or the score.

import { $, clamp, midiName } from "./util.js";

const tip = $("note-tip");

export function hideTip() { tip.hidden = true; }

/**
 * Say what note this is, above a point of the window; hint is one more line.
 * With beside ("left" or "right") it stands on that side of the point instead,
 * that many pixels (gap) away, or on the other side where there is no room.
 * within is the rectangle it stays in: the window, if nothing else is said.
 */
export function showTip(note, clientX, clientY, { hint = "", gap = 12, beside = "", within = null } = {}) {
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
  const w = tip.offsetWidth, h = tip.offsetHeight, room = within || { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  const least = room.left + 6, most = Math.max(least, room.right - w - 6);
  let left = clientX - w / 2, top = clientY - h - gap;
  if (top < room.top + 6) top = clientY + gap + 8;
  if (beside) {
    const onLeft = clientX - gap - w, onRight = clientX + gap;
    left = beside === "left" ? (onLeft < least ? onRight : onLeft) : onRight > most ? onLeft : onRight;
    top = clamp(clientY - h / 2, room.top + 6, Math.max(room.top + 6, room.bottom - h - 6));
  }
  tip.style.left = `${clamp(left, least, most)}px`;
  tip.style.top = `${top}px`;
}
