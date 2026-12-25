// Finger numbers: switched on they stand in the score and on the blocks of the roll, switched off they are gone.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launch, openSong } from "./chrome.mjs";

const { BASE_URL, SONG_ID } = process.env;
let browser, page;
before(async () => {
  browser = await launch();
  page = await browser.page({ width: 1280, height: 800 });
  await openSong(page, BASE_URL, SONG_ID);
  if (await page.eval(() => document.querySelector("#set-fingering").checked)) await switchFingering(false);     // the song remembers
});
after(() => browser.close());

async function switchFingering(on) {
  if (await page.box("#set-fingering").catch(() => null) === null) await page.click("[aria-controls=notation]");
  assert.equal(await page.eval(() => document.querySelector("#set-fingering").checked), !on);
  await page.click("#set-fingering");
  await page.waitFor((on) => window.video2notes.roll.notes.some((n) => n.finger) === on, { args: [on], timeout: 60000 });
  await page.waitFor(() => document.querySelector("#paper-status").hidden && !document.querySelector(".busy"));
}

/** What is on the page: the numbers in the score, how each stands to its staff, and what the roll writes on its blocks. */
const look = () => page.eval(() => {
  const { sheet, roll } = window.video2notes;
  const numbers = [], chords = [];
  for (const staves of sheet.osmd.GraphicSheet.MeasureList) {
    staves.forEach((measure, staff) => {
      const top = measure.ParentStaffLine.PositionAndShape.AbsolutePosition.y;
      for (const entry of measure.staffEntries) {
        const height = (label) => label.PositionAndShape.AbsolutePosition.y - top, labels = entry.FingeringEntries;
        const tips = entry.graphicalVoiceEntries.map((voice) => voice.vfStaveNote)
          .filter((note) => note.stem && !note.isRest() && note.getStemDirection() === (staff ? -1 : 1))
          .map((note) => (note.getStemExtents().topY - measure.getVFStave().getYForLine(0)) / 10);
        for (const label of labels) numbers.push([staff, label.Label.text, height(label), tips]);
        if (labels.length < 2) continue;
        const wanted = entry.graphicalVoiceEntries.flatMap((voice) => voice.parentVoiceEntry.TechnicalInstructions)
          .sort((a, b) => b.sourceNote.halfTone - a.sourceNote.halfTone).map((finger) => finger.value).join("");
        chords.push([wanted, [...labels].sort((a, b) => height(a) - height(b)).map((label) => label.Label.text).join("")]);
      }
    });
  }
  const written = [], ctx = roll.ctx, write = ctx.fillText;
  ctx.fillText = (text, x, ...rest) => { if (x > 20) written.push(String(text)); write.call(ctx, text, x, ...rest); };
  roll.draw();
  delete ctx.fillText;
  return {
    numbers, chords, onBlocks: written.filter((t) => /^[1-5]$/.test(t)).length,
    drawn: [...document.querySelectorAll("#osmd svg text")].filter((t) => /^[1-5]$/.test(t.textContent)).length,
    heads: sheet.bars.flatMap((bar) => (bar ? bar.heads : [])).length,
    notes: roll.notes.length, fingered: roll.notes.filter((n) => n.finger >= 1 && n.finger <= 5).length,
  };
});

let plain;
test("without fingering there are no numbers", async () => {
  plain = await look();
  assert.equal(plain.numbers.length, 0);
  assert.equal(plain.onBlocks, 0);
  assert.equal(plain.fingered, 0);
});

test("switched on, they stand above the right hand, below the left, and on the blocks", async () => {
  await switchFingering(true);
  await page.eval(() => { const { player, roll } = window.video2notes; player.seek(roll.notes[0].start - 0.2); });
  const seen = await look();
  assert.ok(seen.numbers.length > 8 && seen.drawn >= seen.numbers.length, "numbers in the score");
  assert.ok(seen.numbers.length < seen.notes, "not on every note");
  for (const [staff, text, y, tips] of seen.numbers) {
    assert.match(text, /^[1-5]$/);
    assert.ok(staff === 0 ? y <= 0.5 : y >= 3.5, `${text} on staff ${staff + 1} stands at ${y}`);
    for (const tip of tips) assert.ok(staff === 0 ? y <= tip : y >= tip, `${text} on staff ${staff + 1} stands at ${y}, beside a stem that goes to ${tip}`);
  }
  for (const [wanted, found] of seen.chords) assert.equal(found, wanted, "in a chord, the upper number is for the upper key");
  assert.ok(seen.fingered > seen.notes * 0.95, "nearly every note has its finger");
  assert.ok(seen.onBlocks > 2, "numbers on the blocks");
  assert.equal(seen.heads, plain.heads, "every head is still tied to its note");
});

test("the finger is told with the name of a note", async () => {
  const spot = await page.eval(() => {
    const roll = window.video2notes.roll, box = roll.canvas.getBoundingClientRect(), g = roll.geometry();
    for (const n of roll.notes) {
      const y = (g.yOf(n.start) + Math.max(g.yOf(n.end), 0)) / 2, [left, width] = g.blockX(n.midi), x = left + width / 2;
      if (n.finger && y > 20 && y < g.laneH - 10 && roll.noteAt(x, y)?.id === n.id) return { x: box.left + x, y: box.top + y, finger: n.finger };
    }
    return null;
  });
  await page.move(spot);
  const said = await page.waitFor(() => !document.querySelector("#note-tip").hidden && document.querySelector("#note-tip-more").textContent);
  assert.ok(said.endsWith(`hand, finger ${spot.finger}`), said);
});

test("over the video the blocks stay empty", async () => {
  await page.eval(() => window.video2notes.roll.setXray(true));
  assert.equal((await look()).onBlocks, 0);
  await page.eval(() => window.video2notes.roll.setXray(false));
});

test("switched off, they are gone", async () => {
  await switchFingering(false);
  assert.deepEqual(await look(), plain);
});

test("nothing went wrong on the way", () => assert.deepEqual(page.problems, []));
