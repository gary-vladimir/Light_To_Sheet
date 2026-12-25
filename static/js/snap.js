// Where a note written by hand belongs: the moment it is drawn to, how much
// room its key has, how long it is when nobody says, and which hand plays it.
// And the same in words. Plain functions without the page (tested in
// tests/js/snap.test.mjs).

import { clamp } from "./util.js";

export const SHORTEST = 0.03;          // seconds; less than this is not a note any more

/**
 * The sixteenths of a song: at(t) says where a moment lies, counted in
 * sixteenths from the first beat (4.5 is halfway between the fifth and the
 * sixth), and time(k) is the moment of number k. They are spread evenly between
 * two beats, so they follow a player who hurries or lingers; before the first
 * beat and after the last one the pulse goes on as it was. Null without beats.
 */
export function gridOf(music) {
  const beats = (music && music.beats) || [];
  if (beats.length < 2) return null;
  const parts = music.compound ? 6 : 4, last = beats.length - 2;
  return {
    parts,
    perBar: parts * (music.beats_per_bar || 4),
    at(t) {
      let lo = 0, hi = last;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (beats[mid] <= t) lo = mid; else hi = mid - 1;
      }
      return (lo + (t - beats[lo]) / (beats[lo + 1] - beats[lo])) * parts;
    },
    time(k) {
      const i = clamp(Math.floor(k / parts), 0, last);
      return beats[i] + (k / parts - i) * (beats[i + 1] - beats[i]);
    },
  };
}

/** One sixteenth on (direction 1) or back (-1), counted from the one a moment is nearest to, which is the one it is named after. */
export const stepTime = (grid, t, direction) =>
  (grid ? grid.time(Math.round(grid.at(t)) + direction) : t + direction * 0.125);

/** Where a note ends when it is made a sixteenth longer or shorter; at last it is only a touch of the key. */
export function stepLength(grid, start, end, direction) {
  if (!grid) return Math.max(end + direction * 0.125, start + SHORTEST);
  const from = grid.at(start), now = Math.round(grid.at(end) - from), next = Math.max(now + direction, 0);
  return next === now ? end : Math.max(grid.time(from + (next || 0.4)), start + SHORTEST);
}

/**
 * The moment a time is drawn to: where another note starts or ends, or a
 * sixteenth, whichever is close enough. reach is how far that is, in seconds.
 * What other notes do counts for more than the ruler, and a start is rather
 * drawn to a start and an end to an end (side says which one it is).
 * Returns { time, to }: to is the note, "grid" or null.
 */
export function snap(t, { grid = null, notes = [], side = "start", reach }) {
  let best = { time: t, to: null }, distance = reach;
  if (grid) {
    const line = grid.time(Math.round(grid.at(t)));
    if (Math.abs(line - t) <= distance) { best = { time: line, to: "grid" }; distance = Math.abs(line - t); }
  }
  for (const n of notes) {
    for (const edge of ["start", "end"]) {
      const away = Math.abs(n[edge] - t);
      if (away > reach) continue;
      const felt = away * (edge === side ? 0.5 : 0.8);
      if (felt < distance) { best = { time: n[edge], to: n }; distance = felt; }
    }
  }
  return best;
}

/**
 * The free stretch of a key around a moment: [from, to], where the notes before
 * and after end and start. Null when a note sounds on that key just then.
 */
export function roomAt(notes, midi, t, except = null) {
  let from = -Infinity, to = Infinity;
  for (const n of notes) {
    if (n.midi !== midi || n.id === except) continue;
    if (n.start <= t && n.end > t) return null;
    if (n.end <= t) from = Math.max(from, n.end);
    else to = Math.min(to, n.start);
  }
  return [from, to];
}

// ---- in words -----------------------------------------------------------------
const FRACTIONS = { 4: ["", "¼", "½", "¾"], 6: ["", "⅙", "⅓", "½", "⅔", "⅚"] };

/** Sixteenths, counted in beats: "½", "1", "2¼". */
function inBeats(k, parts) {
  const whole = Math.floor(k / parts), rest = FRACTIONS[parts][k - whole * parts];
  return `${whole || !rest ? whole : ""}${rest}`;
}

/** How long a note is: "½ beat", "2 beats". */
export function lengthName(grid, start, end) {
  if (!grid) return `${(end - start).toFixed(2)} s`;
  const k = Math.round(grid.at(end) - grid.at(start));
  return k < 1 ? "short" : `${inBeats(k, grid.parts)} beat${k > grid.parts ? "s" : ""}`;
}

/** Where a moment is in the score: { bar, beat }, such as 11 and "2½"; null before the first bar. */
export function placeName(grid, bars, t) {
  if (!grid || !bars || bars.length < 2) return null;
  const at = Math.round(grid.at(t));
  let bar = -1;
  while (bar + 1 < bars.length && Math.round(grid.at(bars[bar + 1])) <= at) bar++;
  if (bar < 0) return null;
  return { bar: bar + 1, beat: inBeats(at - Math.round(grid.at(bars[bar])) + grid.parts, grid.parts) };
}

/** Where a note ends when nobody says: half a beat on, or where the key is struck again. */
export function usualEnd(grid, start, latest = Infinity) {
  let end = start + 0.25;
  if (grid) {
    const half = grid.parts / 2;
    end = grid.time(grid.at(start) + half);
  }
  return Math.max(Math.min(end, latest), start + SHORTEST);
}

/**
 * The hand that most likely plays a key at a moment, going by the notes around
 * it. Each hand is somewhere on the keyboard (what it plays close by in time
 * counts most); the nearer one takes the note, unless it would have to stretch
 * further than a hand can while it holds other keys.
 */
export function guessHand(notes, midi, start, end = start, except = null) {
  const near = { L: null, R: null };
  for (const hand of ["L", "R"]) {
    let weight = 0, sum = 0, low = Infinity, high = -Infinity;
    for (const n of notes) {
      if (n.hand !== hand || n.id === except) continue;
      const apart = Math.max(n.start - end, start - n.end, 0);
      if (apart > 6) continue;
      const w = Math.exp(-apart / 0.8);
      weight += w;
      sum += w * n.midi;
      if (apart === 0 && n.start < end && n.end > start) { low = Math.min(low, n.midi); high = Math.max(high, n.midi); }
    }
    if (weight > 0) near[hand] = { place: sum / weight, reach: Math.max(high, midi) - Math.min(low, midi) };
  }
  if (!near.L && !near.R) return midi < 60 ? "L" : "R";
  if (!near.L || !near.R) {
    // Only one hand is playing: a note far out on the other side is for the idle one.
    const hand = near.L ? "L" : "R", { place, reach } = near[hand];
    const outside = hand === "L" ? midi - place : place - midi;
    return outside > 12 || (outside > 0 && reach > 14) ? (hand === "L" ? "R" : "L") : hand;
  }
  const cost = (hand) => Math.abs(midi - near[hand].place) + (near[hand].reach > 14 ? 3 * (near[hand].reach - 14) : 0);
  return cost("L") <= cost("R") ? "L" : "R";
}
