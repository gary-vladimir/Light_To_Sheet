// How large the score is written. At 1 a staff is 40 pixels high.

import { clamp } from "./util.js";

/** How often the notes can be made smaller and larger than what fits by itself. */
export const STEPS = { least: -4, most: 5 };

/**
 * A size for a paper this wide. The wider it is, the larger the notes, though
 * not in step: more bars fit on a line, too. But three lines should fit one
 * below the other, for the eyes are always ahead of the music. On a phone the
 * notes are as large as leaves room for two bars on a line, which takes
 * smaller ones when a lot happens in each of them.
 *
 * @param height  of the window
 * @param lying   it is a phone on its side: two lines have to do
 * @param onsets  how often something is struck in a bar: { mean, most }
 * @param step    what the person has chosen, from STEPS.least to STEPS.most
 */
export function zoomFor(width, { height = 900, lying = false, onsets = { mean: 5, most: 12 }, step = 0 } = {}) {
  const usual = lying ? (height - 48) / 460 : Math.max(0.84, Math.min(0.42 + width * 0.00053, height / 900));
  // At size 1 a bar is about 40 pixels wide and 14 more per onset, stretched by half; clefs and key take 130.
  const twoBars = clamp(width / (250 + 42 * onsets.mean), 0.66, usual);
  // The busiest bar has a line of its own if need be. Any larger, and its notes would run into each other.
  const oneBar = width / (140 + 12 * onsets.most);
  return clamp(twoBars * 1.13 ** step, 0.4, clamp(oneBar, twoBars, 2));
}

/**
 * The next step up (by = 1) or down (-1) that makes a difference, or null when
 * there is none. sizeOf(step) is the size at a step.
 */
export function nextStep(step, by, sizeOf) {
  for (let next = step + by; next >= STEPS.least && next <= STEPS.most; next += by) {
    if (sizeOf(next) !== sizeOf(step)) return next;
  }
  return null;
}

/** How often something is struck in the bars, from the engine's list of noteheads: { mean, most }. */
export function countOnsets(noteheads = []) {
  const bars = new Map();
  for (const [, bar, , tick] of noteheads) bars.set(bar, (bars.get(bar) || new Set()).add(tick));
  const counts = [...bars.values()].map((ticks) => ticks.size);
  if (!counts.length) return undefined;
  return { mean: counts.reduce((sum, n) => sum + n) / counts.length, most: Math.max(...counts) };
}
