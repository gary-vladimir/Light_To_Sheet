// Following the playhead through the score: where to scroll to, how to get
// there, and how to find the place again after the score was laid out anew.
// All of it is sums with pixels; the page itself is only touched in sheet.js.
//
//   line   { top, bottom } of one line of the score (a system), measured on the paper
//   view   { top, height, end }: how far it is scrolled, how much of it can be
//          seen, and how far it can be scrolled at most

import { clamp } from "./util.js";

const AIR = 12;                // left free above the line that is being read

/**
 * Where to scroll for line i to be read, or null when it can stay as it is.
 * With ahead (the song plays) the line after it has to be in view as well: a
 * player's eyes are always a little further than the music. If both don't fit,
 * the line goes to the top, with as much of the next one as there is room for.
 */
export function scrollFor(lines, i, view, ahead = false) {
  const line = lines[i];
  if (!line) return null;
  const needed = (ahead && lines[i + 1]) || line;
  if (line.top >= view.top && needed.bottom <= view.top + view.height) return null;
  // The first line comes with the title above it, if there is room.
  const top = i === 0 && line.bottom <= view.height ? 0 : line.top - AIR;
  const target = clamp(top, 0, Math.max(0, view.end));
  return Math.abs(target - view.top) < 2 ? null : target;
}

/** Whether to glide there. Farther than this one would only see notes rushing by. */
export function isNear(target, view) {
  return Math.abs(target - view.top) <= view.height * 1.5;
}

const BRISK = 14 / 1000;       // how quickly a glide gets there: about half a second in all

/**
 * The next stop on the way to a target, this many milliseconds later: sets off
 * and arrives gently, and can be sent elsewhere halfway without a jerk.
 * place and result are { at, speed }.
 */
export function glide({ at, speed }, target, ms) {
  const off = at - target, pull = speed + BRISK * off, fade = Math.exp(-BRISK * ms);
  const next = target + (off + pull * ms) * fade;
  if (Math.abs(next - target) < 0.5) return { at: target, speed: 0 };
  return { at: next, speed: (pull - BRISK * (off + pull * ms)) * fade };
}

/** On which side a line is out of sight, "above" or "below"; "" while a good part of it can be seen. */
export function outOfSight(line, view) {
  if (!line) return "";
  const part = Math.min(line.bottom - line.top, view.height) * 0.35;
  if (line.bottom - part < view.top) return "above";
  return line.top + part > view.top + view.height ? "below" : "";
}

/**
 * The line the eyes are on, to be found again after engraving: the playhead's,
 * if it can be seen, or else the first one that shows completely.
 */
export function lineInView(lines, current, view) {
  if (lines[current] && !outOfSight(lines[current], view)) return current;
  const whole = lines.findIndex((line) => line.top >= view.top - 2);
  return whole < 0 ? lines.length - 1 : whole;
}

/**
 * Whether the song has just gone round by itself: it repeats a passage and is
 * back at the start of it, having played to the end. Nobody has jumped then.
 */
export function wentRound(before, now, loop) {
  return Boolean(loop) && Math.abs(now - loop[0]) < 0.1 && before > loop[1] - 0.4 && before <= loop[1] + 0.2;
}
