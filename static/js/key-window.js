// Which keys to show where there is only room for some of them: those of the
// notes to come, and moving as seldom as possible, since the keys move away
// under the fingers.

import { whiteIndex } from "./roll.js";
import { clamp, isBlack } from "./util.js";

const whiteKey = (index) => Math.floor(index / 7) * 12 + [0, 2, 4, 5, 7, 9, 11][index % 7];

/** The first and last white key that some keys need: a black key wants both its neighbours. */
function extent(keys) {
  return [Math.min(...keys.map((midi) => whiteIndex(midi) - (isBlack(midi) ? 1 : 0))), Math.max(...keys.map(whiteIndex))];
}

/**
 * The keys to show, [low, high] (both white).
 * @param chords   the keys of the next notes, one after the other: [[midi, …], …]
 * @param room     for how many white keys there is room
 * @param whole    [low, high] of the whole keyboard, both white
 * @param current  what is shown now ([low, high]), if anything is
 */
export function keysToShow(chords, room, whole, current = null) {
  const [first, last] = whole.map(whiteIndex);
  if (last - first < room) return whole;
  const width = ([lo, hi]) => hi - lo + 1;
  const now = current && width(current.map(whiteIndex)) === room ? whiteIndex(current[0]) : null;
  const inView = (keys) => { const [lo, hi] = extent(keys); return now !== null && lo >= now && hi < now + room; };
  if (!chords.length) return now === null ? keysToShow([[60]], room, whole) : current;

  const [next, ...later] = chords;
  let span = extent(next);
  if (width(span) > room) {
    // More than fits, both hands perhaps: one part after the other, beginning with what is in view.
    if (next.some((midi) => inView([midi]))) return current;
    span = extent(largestPart(next, room));
  } else {
    if (inView(next)) return current;
    for (const keys of later) {
      const [lo, hi] = extent(keys), both = [Math.min(lo, span[0]), Math.max(hi, span[1])];
      if (width(both) > room) break;
      span = both;
    }
  }
  const from = clamp(Math.round((span[0] + span[1] + 1 - room) / 2), first, last + 1 - room);
  return [whiteKey(from), whiteKey(from + room - 1)];
}

/** The next picture on the way from the keys that are shown to those that should be, so that the eye can follow. */
export function slideTo(shown, wanted) {
  const [from, to] = [shown, wanted].map(([low, high]) => [whiteIndex(low), whiteIndex(high)]);
  const gap = to[0] - from[0];
  if (!gap || to[1] - from[1] !== gap) return wanted;
  const step = Math.sign(gap) * Math.ceil(Math.abs(gap) / 4);
  return from.map((index) => whiteKey(index + step));
}

/** As many of these keys as can be shown together. */
function largestPart(keys, room) {
  const sorted = [...keys].sort((a, b) => a - b);
  let best = [];
  for (const low of sorted) {
    const part = sorted.filter((midi) => midi >= low && extent([low, midi])[1] - extent([low, midi])[0] < room);
    if (part.length > best.length) best = part;
  }
  return best;
}
