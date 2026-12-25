// How large the score is written. At 1 a staff is 40 pixels high.

import { clamp } from "./util.js";

/** How often the notes can be made smaller and larger than what fits by itself. */
export const STEPS = { least: -4, most: 5 };

/**
 * A size for this much width. The wider the paper, the larger the notes, though
 * not in step: more bars fit on a line, too. On a phone two bars should fit,
 * which takes smaller notes when a lot happens in each of them.
 *
 * @param onsets  how often something is struck in a bar, on average
 * @param lying   a phone on its side: two lines should fit one above the other
 * @param step    what the person has chosen, from STEPS.least to STEPS.most
 */
export function zoomFor(width, { onsets = 5, lying = false, step = 0 } = {}) {
  const usual = Math.max(lying ? 0.7 : 0.84, lying ? 0 : 0.42 + width * 0.00053);
  // A bar takes about 4 + 1.4 per onset, stretched by half; clef and key signature 13 (in tenths of the size).
  const twoBars = width / (250 + 42 * onsets);
  return clamp(clamp(twoBars, 0.66, usual) * 1.13 ** step, 0.4, 2);
}

/** How often something is struck in a bar, on average, from the engine's list of noteheads. */
export function onsetsPerBar(noteheads = []) {
  const bars = new Map();
  for (const [, bar, , tick] of noteheads) bars.set(bar, (bars.get(bar) || new Set()).add(tick));
  let sum = 0;
  for (const ticks of bars.values()) sum += ticks.size;
  return bars.size ? sum / bars.size : 0;
}
