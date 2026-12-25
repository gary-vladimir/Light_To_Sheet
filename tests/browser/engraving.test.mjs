// The house style: what the engraver makes of a score, on the screen and on
// paper. The piece is made up, so that it holds what the sample doesn't: chord
// names that need room, loudness, pedal, and rests that have their own place.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { engraved, launch, openSong } from "./chrome.mjs";

const { BASE_URL, SONG_ID } = process.env;
const BARS = 72;
let browser, page;
before(async () => {
  browser = await launch();
  page = await browser.page({ width: 1280, height: 800 });
  await openSong(page, BASE_URL, SONG_ID);
  await page.eval(() => {
    /** The lines of the title on this page, and how many pixels of paper are left beside each. (Bar numbers are written like it.) */
    window.titleOn = (svg) => [...svg.querySelectorAll(":scope > .vf-text text")].filter((text) => /\D/.test(text.textContent)).map((line) => {
      const box = line.getBoundingClientRect(), paper = svg.getBoundingClientRect();
      return { text: line.textContent, beside: Math.min(box.left - paper.left, paper.right - box.right) };
    });
  });
});
after(() => browser.close());

/**
 * A piece in 4/4 whose bars take turns: two long chord names, a short one in
 * the middle, the same notes without a name, and a name over a bar's rest. The
 * left hand is pedalled throughout; now and then it has an 8vb line, or rests.
 * With fingers there are some for whole chords, which takes room; and beside the
 * highest of them a name stands where the right hand strikes nothing. With rests
 * such a name is followed by one.
 */
function piece(bars, { fingers = false, rests = false, title = "Made up" } = {}) {
  const long = ["B", -1, "major-seventh", "maj7", "F"], longToo = ["F", 1, "minor-seventh", "m7", "C"], short = ["G", 0, "diminished", "dim"];
  const name = ([root, alter, kind, text, bass]) => `<harmony><root><root-step>${root}</root-step><root-alter>${alter}</root-alter></root>
    <kind text="${text}">${kind}</kind>${bass ? `<bass><bass-step>${bass}</bass-step></bass>` : ""}<staff>1</staff></harmony>`;
  const mark = (staff, what) => `<direction placement="below"><direction-type>${what}</direction-type><staff>${staff}</staff></direction>`;
  const pedal = (type) => mark(2, `<pedal type="${type}" line="yes" sign="no"/>`);
  const octave = (type) => mark(2, `<octave-shift type="${type}" size="8" number="1"/>`);
  const sound = (staff, what, ticks, more = "") => `<note>${what}<duration>${ticks}</duration><voice>${staff === 1 ? 1 : 5}</voice>
    <type>${{ 1: "quarter", 2: "half", 4: "whole" }[ticks]}</type><staff>${staff}</staff>${more}</note>`;
  const note = (staff, [step, octave], ticks, more) => sound(staff, `<pitch><step>${step}</step><octave>${octave}</octave></pitch>`, ticks, more);
  const hand = fingers ? `<notations><technical>${[1, 2, 3, 4, 5].map((n) => `<fingering>${n}</fingering>`).join("")}</technical></notations>` : "";
  const quarters = (between) => note(1, "A4", 1) + note(1, "C5", 1) + between + note(1, "E5", 1) + note(1, "G5", 1);
  const held = `${note(1, "D5", 2)}<backup><duration>1</duration></backup>${name(long)}<forward><duration>1</duration></forward>`;
  const above = [
    name(long) + note(1, "D5", 2, hand) + name(longToo) + note(1, "C5", 2),
    quarters(name(short)),
    fingers ? held + note(1, "C5", 1) + note(1, "A5", 1, hand) : rests ? held + sound(1, "<rest/>", 2) : quarters(""),
    name(long) + mark(1, "<dynamics><mf/></dynamics>") + sound(1, '<rest measure="yes"/>', 4),
  ];
  const middle = "<rest><display-step>D</display-step><display-octave>3</display-octave></rest>";
  const below = (bass) => note(2, bass, 2, bass === "F1" ? hand : "") + sound(2, middle, 1) + note(2, "A2", 1);
  const steady = ["C3", "E3", "G3", "E3"].map((pitch) => note(2, pitch, 1)).join("");
  const left = { 0: below("F1"), 5: octave("up") + below("C1") + octave("stop"), 6: sound(2, '<rest measure="yes"/>', 4), ...(fingers && { 2: steady, 6: steady }) };
  const start = `<attributes><divisions>1</divisions><key><fifths>-1</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves>
    <clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>`;
  const all = Array.from({ length: bars }, (_, i) => `<measure number="${i + 1}">${i ? "" : start}${above[i % 4]}<backup><duration>4</duration></backup>
    ${pedal(i ? "change" : "start")}${left[i % 8] ?? below("C3")}${i === bars - 1 ? pedal("stop") : ""}</measure>`);
  return `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="3.1"><work><work-title>${title}</work-title></work>
    <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">${all.join("")}</part></score-partwise>`;
}

const show = (bars, kind) => page.eval((xml, n) => {
  const times = Array.from({ length: n + 1 }, (_, i) => 2 * i);
  return window.video2notes.sheet.show(xml, { measure_times: times });
}, piece(bars, kind), bars);

test("loudness and pedal are offered only where there was sound", async () => {
  const [offered, heard] = await page.eval(() => [
    !document.querySelector("#set-dynamics").parentElement.hidden,
    window.video2notes.state.job.transcription.notes.some((note) => note.velocity || note.ring),
  ]);
  assert.equal(offered, heard);
});

/**
 * All bars, in pixels: { line, from, to } and their chord names, as drawn. A bar's
 * from is behind clef and key; a name also says for how wide it was taken.
 */
const bars = () => page.eval(() => {
  const { osmd } = window.video2notes.sheet, scale = 10 * osmd.zoom, { left } = document.querySelector("#osmd svg").getBoundingClientRect();
  const drawn = [...document.querySelectorAll("#osmd .staffline > .vf-text text")].filter((text) => /^[A-G]./.test(text.textContent));
  return osmd.GraphicSheet.MeasureList.map(([bar]) => {
    const { AbsolutePosition: { x }, Size: { width } } = bar.PositionAndShape;
    const names = bar.staffEntries.flatMap((entry) => entry.graphicalChordContainers).map((name) => {
      const text = drawn.shift(), box = text.getBoundingClientRect();
      return { text: text.textContent, from: box.left, to: box.right, taken: name.PositionAndShape.Size.width * scale };
    });
    return { line: bar.ParentStaffLine.ParentMusicSystem.Id, from: left + (x + bar.beginInstructionsWidth) * scale, to: left + (x + width) * scale, names };
  });
});

for (const [width, when] of [[1280, "as first drawn"], [820, "drawn again on narrower paper"], [1440, "and on wider paper"]]) {
  test(`chord names have the room they need, and no more: ${when}`, async () => {
    await page.size({ width, height: 800 });
    if (width === 1280) await show(BARS);
    await engraved(page);
    const all = await bars(), names = all.flatMap((bar) => bar.names.map((name) => ({ ...name, bar })));
    assert.equal(names.length, BARS);
    names.forEach((name, i) => {
      const next = names[i + 1], wide = name.to - name.from;
      assert.ok(Math.abs(wide - name.taken) < 0.12 * wide, `${name.text} is ${wide} wide, but was taken for ${name.taken}`);
      if (next?.bar.line === name.bar.line) assert.ok(next.from - name.to > 3, `${name.text} runs into ${next.text}`);
    });
    all.forEach((bar, i) => {
      const next = all[i + 1], wide = ({ from, to }) => to - from;
      if (i % 4 === 1 && next.line === bar.line) assert.ok(wide(bar) < 1.35 * wide(next), `bar ${i + 1} is ${wide(bar)} wide, and ${wide(next)} without a name`);
      if (i % 4 === 3) assert.ok(bar.names[0].from - bar.from < 30, `the name of bar ${i + 1} doesn't stand at its beginning`);
    });
  });
}

test("rests stand where the score says, also in the bass clef", async () => {
  const off = await page.eval(() => {
    const { osmd } = window.video2notes.sheet, { top } = document.querySelector("#osmd svg").getBoundingClientRect();
    return osmd.GraphicSheet.MeasureList.flatMap(([, bar]) => {
      const notes = bar.staffEntries.flatMap((entry) => entry.graphicalVoiceEntries).map((voice) => voice.vfStaveNote);
      return notes.filter((note) => note.isRest() && !note.isCenterAligned()).map((rest) => {
        const box = rest.getAttribute("el").getBoundingClientRect(), middle = top + bar.getVFStave().getYForLine(2) * osmd.zoom;
        return Math.abs((box.top + box.bottom) / 2 - middle) / (10 * osmd.zoom);
      });
    });
  });
  assert.equal(off.length, BARS * 7 / 8);
  assert.ok(Math.max(...off) < 0.5, `${Math.max(...off)} spaces beside the middle line`);
});

test("a pedal line runs below everything else, level, to the end of the line", async () => {
  const lines = await page.eval(() => [...document.querySelectorAll("#osmd .staffline")].filter((_, i) => i % 2).map((staff) => {
    const boxes = (selector) => [...staff.querySelectorAll(selector)].map((el) => el.getBoundingClientRect()).filter((box) => box.width || box.height);
    const octave = "text + path, text + path + path";            // an 8vb line and its hook, behind "8vb"
    const pedal = boxes(`:scope > path:not(${octave})`), feet = pedal.map((box) => box.bottom);
    return {
      below: Math.min(...pedal.map((box) => box.top)) - Math.max(...boxes(`.vf-stavenote, ${octave}`).map((box) => box.bottom)),
      bent: Math.max(...feet) - Math.min(...feet),
      short: Math.max(...boxes(".vf-measure > path").map((box) => box.right)) - Math.max(...pedal.map((box) => box.right)),
    };
  }));
  lines.forEach(({ below, bent, short }, i) => {
    assert.ok(below > 0, `line ${i + 1}: the pedal line crosses something (${below})`);
    assert.ok(bent < 1, `line ${i + 1}: the pedal line is bent by ${bent}`);
    assert.ok(Math.abs(short) < 12, `line ${i + 1}: the pedal line ends ${short} too early`);
  });
});

test("the pedal changes under the notes that are struck then, also where the left hand rests", async () => {
  const off = await page.eval(() => {
    const { osmd } = window.video2notes.sheet, space = 10 * osmd.zoom, staves = document.querySelectorAll("#osmd .staffline");
    return osmd.GraphicSheet.MeasureList.slice(1).map((bar) => {
      const struck = bar.flatMap((staff) => staff.staffEntries[0].graphicalVoiceEntries).map((voice) => voice.vfStaveNote).find((note) => !note.isRest());
      const head = struck.getAttribute("el").querySelector(".vf-notehead").getBoundingClientRect(), line = bar[1].ParentStaffLine.ParentMusicSystem.Id;
      const strokes = [...staves[2 * line + 1].querySelectorAll(":scope > path")].map((stroke) => stroke.getBoundingClientRect());
      const down = strokes.filter(({ width }) => Math.abs(width / space - 0.5) < 0.1);            // from the peak of a change
      return Math.min(...down.map((stroke) => Math.abs(stroke.left - (head.left + head.right) / 2))) / space;
    });
  });
  assert.ok(Math.max(...off) < 0.3, `bar ${off.indexOf(Math.max(...off)) + 2}: ${Math.max(...off)} spaces beside`);
});

test("there is more air between two lines of music than within one", async () => {
  const air = await page.eval(() => {
    const space = 10 * window.video2notes.sheet.osmd.zoom, staves = [...document.querySelectorAll("#osmd .staffline")].map((staff) => staff.getBoundingClientRect());
    return staves.flatMap((box, i) => (i && i % 2 === 0 ? [(box.top - staves[i - 1].bottom) / space] : []));
  });
  assert.ok(air.length > 10);
  assert.ok(Math.min(...air) > 2, `${Math.min(...air)} spaces between two lines`);
});

test("a chord name may stand over a note that is held, with a rest after it", async () => {
  await show(8, { rests: true });
  assert.deepEqual(await page.eval(() => [document.querySelector("#paper-status").textContent, window.video2notes.sheet.bars.length]), ["", 8]);
});

/** Print a piece. For every page: its title, the height of a staff in mm, what is between its systems, and how many chord names touch a finger number. */
async function print(bars, kind) {
  await show(bars, kind);
  await page.eval(() => addEventListener("beforeprint", () => {
    window.pages = [...document.querySelectorAll("#osmd svg")].map((svg) => {
      const paper = svg.getBoundingClientRect(), staves = [...svg.querySelectorAll(":scope > .staffline")];
      const ink = staves.map((staff) => staff.getBoundingClientRect()), air = 4;             // a text is higher than its letters
      const lines = staves.map((staff) => [...staff.querySelectorAll(":scope > .vf-measure > path")].slice(0, 5).map((line) => line.getBoundingClientRect().top));
      const texts = (wanted) => [...svg.querySelectorAll(".vf-text text")].filter((el) => wanted.test(el.textContent)).map((el) => el.getBoundingClientRect());
      const fingers = texts(/^[1-5]$/), over = (a, b) => a.left < b.right && b.left < a.right && Math.abs(a.top + a.bottom - b.top - b.bottom) < (a.height + b.height) / 2;
      const high = (five) => five[4] - five[0], between = lines.map((_, i) => i).filter((i) => i && i % 2 === 0);
      return {
        title: window.titleOn(svg),
        staff: 186 * high(lines[0]) / paper.width,
        inside: ink.every((box) => box.top >= paper.top - air && box.bottom <= paper.bottom && box.left >= paper.left && box.right <= paper.right),
        foot: (Math.max(...ink.map((box) => box.bottom)) - paper.top) / paper.height,
        apart: between.map((i) => (lines[i][0] - lines[i - 1][4]) / high(lines[i])),
        white: between.map((i) => (ink[i].top - ink[i - 1].bottom) / (lines[i - 1][4] - lines[i - 2][0])),
        touching: texts(/^[A-G]./).filter((name) => fingers.some((finger) => over(name, finger))).length,
      };
    });
  }, { once: true }));
  await page.cdp("Page.printToPDF", { preferCSSPageSize: true });
  await page.waitFor(() => !document.documentElement.classList.contains("printing"));
  return page.eval(() => window.pages);
}

test("a printed score fills its pages, and nothing is cut off", async () => {
  const pages = await print(BARS);
  assert.ok(pages.length > 1);
  pages.forEach(({ staff, inside, foot, apart }, i) => {
    assert.ok(staff > 6.1 && staff < 7.2 && Math.abs(staff - pages[0].staff) < 0.01, `on page ${i + 1} a staff is ${staff} mm high`);
    assert.ok(inside, `page ${i + 1} is cut off`);
    assert.ok(apart.length, `a system stands alone on page ${i + 1}`);
    assert.ok(Math.min(...apart) >= 2, `systems are too close on page ${i + 1}: ${apart} staves`);
    if (i < pages.length - 1) assert.ok(foot > 0.95, `page ${i + 1} ends at ${foot}`);
  });
});

test("the notes are printed smaller to save a page, and none is pulled apart", async () => {
  for (const [bars, most] of [[12, 1], [21, 1], [48, 2], [72, 3]]) {
    const pages = await print(bars, { fingers: true }), sizes = pages.map(({ staff }) => staff);
    assert.ok(pages.length <= most, `${bars} bars take ${pages.length} pages`);
    assert.ok(Math.min(...sizes) > 6.1 && Math.max(...sizes) - Math.min(...sizes) < 0.01, `${bars} bars: staves of ${sizes} mm`);
    if (bars === 12) assert.ok(sizes[0] > 6.9, `12 bars fit as they are, but are ${sizes[0]} mm high`);
    pages.forEach(({ inside, white, touching }, i) => {
      assert.ok(inside, `${bars} bars: page ${i + 1} is cut off`);
      assert.equal(touching, 0, `${bars} bars: on page ${i + 1} ${touching} chord names touch a finger number`);
      assert.ok(Math.max(0, ...white) < 1.05, `${bars} bars: on page ${i + 1} there is ${white} times a system between two`);
    });
  }
});

test("a long title is broken into lines that fit on the paper, however wide it is", async () => {
  const usual = "River Flowing Home - Easy Piano Tutorial (Synthesia)", endless = "🎵Evening".repeat(22);
  const check = (lines, title, where) => {
    const text = lines.map((line) => line.text);
    assert.ok(lines.length >= 1 && lines.length <= 3, `${where}: ${lines.length} lines`);
    for (const { text: line, beside } of lines) assert.ok(beside > 5, `${where}: “${line}” has ${beside} pixels beside it`);
    if (title === usual) assert.equal(text.join(" "), usual, `${where}: ${text.join(" / ")}`);
    else assert.ok(text.join("") === title || text.at(-1).endsWith("…"), `${where}: something is missing, and nothing says so`);
  };
  await page.eval(() => document.querySelector("#tab-sheet").click());
  for (const title of [usual, endless]) {
    await show(BARS, { title });
    for (const width of [1280, 820, 375]) {
      await page.size({ width, height: 800 });
      await engraved(page);
      check(await page.eval(() => window.titleOn(document.querySelector("#osmd svg"))), title, `${width} pixels`);
    }
    check((await print(BARS, { title }))[0].title, title, "printed");
  }
});

test("nothing went wrong on the way", () => assert.deepEqual(page.problems, []));
