// What practising adds to the pictures: on the piano roll the keys that are
// waited for, where their notes land, and the rest of the music in the dark
// while the song stands still; under the overview how every bar went.

import { HAND_COLOR, HAND_DARK } from "./roll.js";
import { clamp, isBlack } from "./util.js";

// Keys that weren't asked for: seen, but in no hand's colour.
const NEUTRAL = { white: "#8f8d88", black: "#5b5b66" };

/** The colour of a key that is held down; hand is null for one that wasn't asked for. */
export function keyColor(midi, hand) {
  if (!hand) return isBlack(midi) ? NEUTRAL.black : NEUTRAL.white;
  return (isBlack(midi) ? HAND_DARK : HAND_COLOR)[hand];
}

/**
 * In the lanes, when the song has to wait: everything steps back but the next
 * notes. These are left as they are, with whatever else is drawn on them.
 * @param next  what is waited for (see Steps.next), or null when the song goes on
 * @param dark  how far the rest has stepped back: 0 to 1
 */
export function drawNext(ctx, { w, laneH, yOf, blockX }, next, dark) {
  const waitedFor = next ? next.moment.notes.filter((note) => !next.found.has(note.midi)) : [];
  const blocks = waitedFor.map((note) => {
    const [x, width] = blockX(note.midi), top = yOf(note.end), height = Math.max(yOf(note.start) - top - 1, 2);
    const block = new Path2D();
    block.roundRect(x, top, width, height, Math.min(4, width / 3, height / 2));
    return block;
  });
  for (const block of blocks) {
    const around = new Path2D(block);
    around.rect(0, 0, w, laneH);
    ctx.clip(around, "evenodd");
  }
  ctx.fillStyle = `rgba(5,5,8,${0.62 * dark})`;
  ctx.fillRect(0, 0, w, laneH);
  ctx.shadowBlur = 16 * dark;
  blocks.forEach((block, i) => {
    ctx.fillStyle = ctx.shadowColor = HAND_COLOR[waitedFor[i].hand];
    ctx.fill(block);                   // only its glow falls outside of it
  });
}

/**
 * On the keys: a dot on each one that is to be pressed, and a bar in the same
 * colour where its note lands. What has been found keeps a ring until the rest
 * of the chord is there. A key that lies outside the picture shows as an arrow
 * at that side.
 * @param strength  0 to 1: how close the moment is
 * @param roll      the piano roll: which keys it shows, and which of them are held down
 */
export function drawKeysToPress(ctx, geometry, next, strength, { low, high, keyColors: pressed }) {
  const { w, h, laneH, keysH, keyX } = geometry;
  const sides = new Map();
  const finger = new Map(next.moment.notes.map((note) => [note.midi, note.finger]));
  /** The part of a white key that shows: all of it below the black keys, only what is between them above. */
  const shape = (midi, x, width) => {
    const under = laneH + 1 + keysH * 0.62;
    const left = isBlack(midi - 1) && midi > low ? Math.max(x, sum(keyX(midi - 1))) : x;
    const right = isBlack(midi + 1) && midi < high ? Math.min(x + width, keyX(midi + 1)[0]) : x + width;
    ctx.fillRect(x + 0.5, under, width - 1, h - under);
    ctx.fillRect(left + 0.5, laneH + 1, right - left - 1, under - laneH - 1);
  };
  for (const [midi, hand] of next.moment.keys) {
    const [x, width] = keyX(midi), black = isBlack(midi), found = next.found.has(midi);
    const middle = x + width / 2;
    if (middle < 0 || middle > w) { if (!found) sides.set(middle < 0 ? -1 : 1, hand); continue; }
    const height = black ? keysH * 0.62 : keysH - 1;
    const r = Math.min(clamp(width * (black ? 0.42 : 0.3), 5, 14), width * 0.42), y = laneH + height - r - Math.max(5, height * 0.09) - (black ? 0 : labelRoom(width, r));
    ctx.globalAlpha = found ? 0.55 : strength;
    if (!found) {
      ctx.fillStyle = HAND_COLOR[hand];
      ctx.fillRect(x + 0.5, laneH - 3, width - 1, 4);
      if (!pressed.has(midi)) {
        ctx.globalAlpha = strength * 0.33;
        if (black) ctx.fillRect(x, laneH + 1, width, height); else shape(midi, x, width);
        ctx.globalAlpha = strength;
      }
    }
    ctx.beginPath();
    ctx.arc(middle, y, r, 0, 2 * Math.PI);
    // On a key that is held down already the dot is dark: it has to be struck again.
    ctx.fillStyle = ctx.strokeStyle = pressed.has(midi) ? "#101014" : black ? HAND_COLOR[hand] : HAND_DARK[hand];
    ctx.lineWidth = Math.max(1.5, r * 0.22);
    if (found) ctx.stroke(); else ctx.fill();
    if (!found && finger.get(midi) && r >= 8) {
      ctx.fillStyle = "#fff";
      ctx.font = `600 ${Math.round(r * 1.35)}px 'Instrument Sans', system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(finger.get(midi)), middle, y + r * 0.06);
    }
  }
  ctx.globalAlpha = strength;
  for (const [side, hand] of sides) {
    const x = side < 0 ? 5 : w - 5, y = laneH + keysH * 0.5, size = clamp(keysH * 0.09, 6, 12);
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x - side * size, y - size);
    ctx.lineTo(x - side * size, y + size);
    ctx.closePath();
    ctx.fillStyle = HAND_COLOR[hand];
    ctx.strokeStyle = "#101014";
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fill();
  }
}

const sum = ([a, b]) => a + b;

// The names of the C's stand at the foot of the keys.
const labelRoom = (width, r) => (width >= 13 ? clamp(r, 8, 14) : 0);

/**
 * Under the overview: a column for every bar that has been played, the taller
 * the more it held somebody up, bright when it was played this time. Bars still
 * to come have a line to stand on.
 */
export function drawBars(ctx, { y, h, xOf }, starts, bars, isNew) {
  const floor = y + h - 1.5;
  for (let i = 0; i < bars.length; i++) {
    const x = xOf(starts[i]), width = xOf(starts[i + 1] ?? Infinity) - x;
    if (width <= 0) continue;
    const gap = width > 3 ? 1 : 0;
    const height = bars[i] ? 1.5 + (h - 4) * (1 - Math.exp(-bars[i].trouble / 2.5)) : 0;
    ctx.fillStyle = "rgba(255,255,255,0.16)";
    ctx.fillRect(x, floor, width - gap, 1.5);
    if (!bars[i]) continue;
    ctx.fillStyle = isNew(i) ? "rgba(244,244,248,0.9)" : "rgba(244,244,248,0.4)";
    ctx.fillRect(x, floor + 1.5 - height, width - gap, height);
  }
}
