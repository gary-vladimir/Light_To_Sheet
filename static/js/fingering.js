// Which finger plays which note, printed on the blocks of the piano roll.
//
// The numbers come with the notes when "Fingering" is switched on (they are
// worked out in src/fingering.py), so the roll and the score always agree. The
// score prints only the ones a reader needs; a block has room for its own.

import { player, roll } from "./studio.js";

const INK = "#050508";                       // readable on both hands' colours
const LARGEST = 17, SMALLEST = 8;            // pixels; anything smaller is a speck, not a number

roll.addLayer({
  draw(ctx, { laneH, time, yOf, timeAt, blockX }) {
    // Over the video the blocks are outlines, there to check the notes against
    // the picture. Numbers would lie on top of what is being compared.
    if (roll.xray) return;
    ctx.fillStyle = INK;
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    const last = timeAt(0);
    for (const note of roll.notes) {
      if (!note.finger || note.end < time || note.start > last) continue;
      const [left, width] = blockX(note.midi);
      const top = yOf(note.end), bottom = Math.min(yOf(note.start), laneH);   // it stays in sight while the key is down
      const size = Math.min(LARGEST, width * 1.25, (bottom - top) * 1.2);
      if (size < SMALLEST) continue;
      ctx.globalAlpha = player.hands[note.hand] || player.mine[note.hand] ? 1 : 0.4;
      ctx.font = `600 ${size.toFixed(1)}px 'Instrument Sans', system-ui, sans-serif`;
      ctx.fillText(note.finger, left + width / 2, bottom - Math.max(2.5, size * 0.22));
    }
  },
});
