// The house style: how the engraver (OSMD 1.9.0) sets our scores.
//
// Its habits are changed here where a publisher's differ, on screen and on
// paper. Printed pages get what the pages of a book have: staves of the usual
// size, air between them, and systems that share the page from top to foot.

/** Mend the library itself, once, as soon as it is there. */
export function mend(library) {
  mendText(library);
  mendRests(library);
  mendColumns(library);
  mendWidths(library);
  mendPedal(library);
}

/**
 * Times has no flat sign, and what a browser borrows for it can be as wide as
 * it is high ("B ♭ m"). So the text of a score names more than one font. The
 * library writes with such a list, but measures as if it were one name.
 */
function mendText({ VexFlowConverter }) {
  const { font } = VexFlowConverter;
  VexFlowConverter.font = (...asked) => font.apply(VexFlowConverter, asked).replace(`'${FONTS}'`, FONTS);
}

function mendRests({ AccidentalCalculator, ClefEnum, VexFlowConverter }) {
  // Rests stand where the score says. The library would push them on, taking the first voice for the upper one.
  const staveNote = VexFlowConverter.StaveNote;
  VexFlowConverter.StaveNote = (entry) => {
    const note = staveNote.call(VexFlowConverter, entry);
    note.shiftRestVerticalDisabled = true;
    return note;
  };
  // ... and are no notes: their place says nothing about sharps and flats to come.
  const checkAccidental = AccidentalCalculator.prototype.checkAccidental;
  AccidentalCalculator.prototype.checkAccidental = function (note, pitch) {
    if (!note.sourceNote.isRest()) checkAccidental.call(this, note, pitch);
  };
  // In the bass clef a rest with a place of its own (display-step) comes out one line too high.
  const pitch = VexFlowConverter.pitch, steps = "cdefgab";
  VexFlowConverter.pitch = (at, isRest, clef, head, octaves) => {
    const found = pitch.call(VexFlowConverter, at, isRest, clef, head, octaves);
    if (isRest && octaves === undefined && clef.ClefType === ClefEnum.F) {
      const [, step, octave] = /^([a-g])n\/(-?\d+)/.exec(found[0]);
      const line = steps.indexOf(step) + 7 * Number(octave) - 2;
      found[0] = `${steps[line % 7]}n/${Math.floor(line / 7)}`;
    }
    return found;
  };
}

/**
 * What begins together stands in one column. The library loses two things on
 * the way: a chord name over a note that began earlier, and a rest that fills
 * the bar. That rest is drawn in the middle of the bar, but begins with it, and
 * so does what is written under and over it.
 */
function mendColumns({ VexFlowMusicSheetCalculator: { prototype: calculator }, VexFlowStaffEntry: { prototype: column } }) {
  const inPlace = (entry) => entry.graphicalVoiceEntries.some(({ vfStaveNote: note }) => note && !note.isCenterAligned());
  const { calculateXPosition } = column, { calculateChordSymbols } = calculator;
  column.calculateXPosition = function () {
    calculateXPosition.call(this);
    if (inPlace(this)) return;
    const other = this.parentVerticalContainer.StaffEntries.find((entry) => entry && inPlace(entry));
    if (!other) return;
    calculateXPosition.call(other);
    this.PositionAndShape.RelativePosition.x = other.PositionAndShape.RelativePosition.x;
  };
  // Such names belong to the bar for the library, and at a second drawing it may leave them where they were at the first.
  const toColumn = (entry) => {
    for (const { PositionAndShape: name } of entry.graphicalChordContainers) {
      if (name.Parent !== entry.PositionAndShape) name.RelativePosition.x = entry.PositionAndShape.RelativePosition.x;
    }
  };
  calculator.calculateChordSymbols = function () {
    const entries = this.graphicalMusicSheet.MeasureList.flat().flatMap((measure) => measure?.staffEntries ?? []);
    entries.forEach(toColumn);
    calculateChordSymbols.call(this);
    entries.forEach(toColumn);
  };
}

/**
 * A bar is widened until its chord names have room. The library takes its notes
 * to move apart evenly: one bar comes out twice as wide as it needs to be, and
 * in another two names run into each other. In truth every note moves on by its
 * share of the bar, the one in the middle half as far as the bar line.
 */
function mendWidths({ VexFlowMusicSheetCalculator: { prototype: calculator } }) {
  calculator.calculateMeasureWidthFromStaffEntries = function (measures, least) {
    const bars = measures.filter(Boolean), columns = bars.flatMap((bar) => bar.staffEntries);
    const whole = bars[0].parentSourceMeasure.Duration.RealValue;
    const names = columns.flatMap((column) => column.graphicalChordContainers.map(({ PositionAndShape: { BorderLeft, Size } }) => {
      const left = column.PositionAndShape.RelativePosition.x + BorderLeft;
      return { at: column.relInMeasureTimestamp.RealValue / whole, left, right: left + Size.width };
    }));
    // Here the notes stand as close as they can, and this is where the bar would end.
    const ends = columns.flatMap((column) => column.graphicalVoiceEntries).map(({ vfStaveNote }) => vfStaveNote?.getTickContext())
      .map((context) => (context ? (context.getX() + context.getWidth() - context.getMetrics().extraLeftPx) / 10 : 0));
    const end = Math.max(...ends) + AFTER_NOTES;
    names.push({ at: 1, left: end + BEFORE_NOTES + BETWEEN_NAMES });
    const more = names.slice(1).map(({ at, left }, i) => (names[i].right + BETWEEN_NAMES - left) / (at - names[i].at));
    return Math.max(least, ...more.map((extra) => end + extra));
  };
}

/**
 * Pedal lines keep a little away from the notes above them. They run on to the
 * bar line where a system ends, not just to its last note. Under a rest that
 * fills the bar they change where the bar begins, with the notes of the other
 * hand. And they stay level: where an 8vb line begins, the library would let
 * them bend out of its way, though they have been given a place below it already.
 */
function mendPedal({ VexFlowMusicSheetCalculator: { prototype: calculator } }) {
  const place = calculator.calculatePedalSkyBottomLine, seen = new WeakSet();
  const level = (stave) => Object.create(stave, { options: { value: { ...stave.options, bottom_text_position: stave.options.num_lines } } });
  const inPlace = (note, entry) => Object.create(note, {
    getStave: { value: () => level(note.getStave()) },
    getAbsoluteX: { value: () => (note.isCenterAligned() ? 10 * (entry.parentStaffEntry.PositionAndShape.AbsolutePosition.x - HALF_A_HEAD) : note.getAbsoluteX()) },
  });
  calculator.calculatePedalSkyBottomLine = function (start, end, pedal, staffLine) {
    const { getPedalMarking } = pedal, { BottomLine: bottom } = staffLine;
    pedal.getPedalMarking = () => {
      const marking = getPedalMarking.call(pedal), { BRACKET_OPEN_END, BRACKET_OPEN_BOTH } = marking.constructor.Styles;
      if ([BRACKET_OPEN_END, BRACKET_OPEN_BOTH].includes(marking.style)) Object.assign(marking, { EndsStave: true, endStaveAddedWidth: 0 });
      const entries = [pedal.startVfVoiceEntry, pedal.endVfVoiceEntry];
      marking.notes = marking.notes.map((note, i) => inPlace(note, entries[i]));
      return marking;
    };
    if (!seen.has(staffLine)) bottom.forEach((y, i) => { bottom[i] = y + ABOVE_PEDAL; });
    seen.add(staffLine);
    place.call(this, start, end, pedal, staffLine);
  };
}

const FONTS = "Times New Roman, STIXGeneral, Arial Unicode MS, Apple Symbols, Segoe UI Symbol, serif";
// Distances are in staff spaces, the unit of an engraver and of the library.
const ABOVE_PEDAL = 0.6, HALF_A_HEAD = 0.6;
const BETWEEN_NAMES = 1;
const BEFORE_NOTES = 0.5, AFTER_NOTES = 1;   // what the library leaves free in a bar
const ON_SCREEN = {
  TitleTopDistance: 2,                       // on a screen the room is for the music
  VoiceSpacingMultiplierVexflow: 0.65,       // how far apart notes stand
  VoiceSpacingAddendVexflow: 2,
  MinimumStaffLineDistance: 4,               // between the two staves
  MinSkyBottomDistBetweenStaves: 1,          // ... and between what sticks out of them
  MinSkyBottomDistBetweenSystems: 3,         // enough to see which line a chord name or a pedal belongs to
  PageBottomMargin: 0,
};
const ON_PAPER = {
  TitleTopDistance: 5,
  VoiceSpacingMultiplierVexflow: 0.85,
  VoiceSpacingAddendVexflow: 3,
  MinimumStaffLineDistance: 6,
  MinSkyBottomDistBetweenStaves: 1.5,
  PageBottomMargin: 60,                      // makes more pages than it takes: fillPages drops the rest
};
/** Printed 186 mm wide, this gives staves 7 mm high. */
const PAPER_ZOOM = 0.76;
// On paper two systems keep this distance from staff to staff, and at least as
// much air between whatever sticks out of them. A little more is better, a lot
// more pulls a page apart. Only that far is the last page stretched to be full.
const BETWEEN_SYSTEMS = 8, CLEAR = 2, BETTER = 4, LOOSEST = 10;
const PAGE_FOOT = 0.5;                       // the last line of a page is not cut in half

/** Settings for a new drawing, whatever score it will show. */
export function settle(osmd) {
  const rules = osmd.EngravingRules;
  rules.DefaultFontFamily = FONTS;
  rules.RenderMeasureNumbersOnlyAtSystemStart = true;
  rules.AutoGenerateMultipleRestMeasuresFromRestMeasures = false;     // every bar has its own time in the video
  rules.TupletNumberAlwaysDisableAfterFirstMax = false;               // after other rhythms a triplet says so again
  rules.resetChordAccidentalTexts(rules.ChordAccidentalTexts, true);  // F♯m, not F#m
}

/** The next drawing is for A4 pages. */
export function toPaper(osmd) {
  Object.assign(osmd.EngravingRules, ON_PAPER);
  osmd.setPageFormat("A4_P");
  osmd.zoom = PAPER_ZOOM;
  // The library leaves this step empty. It comes when all systems have their
  // places and nothing has been drawn from them yet.
  const { GraphicSheet: sheet } = osmd;
  sheet.GetCalculator.calculateComments = () => fillPages(sheet, osmd.EngravingRules);
}

/** The next drawing is for the screen: one endless page, written this large. */
export function toScreen(osmd, zoom) {
  Object.assign(osmd.EngravingRules, ON_SCREEN);
  osmd.setPageFormat("Endless");
  osmd.zoom = zoom;
  delete osmd.GraphicSheet.GetCalculator.calculateComments;
}

/**
 * Share the systems out over the pages. The library fills page after page as
 * far as they go, cuts off what it misjudged, and leaves the foot of the pages
 * empty. Here every page is full, and only the last one may end earlier.
 */
function fillPages(sheet, rules) {
  const pages = sheet.MusicPages, systems = pages.flatMap((page) => page.MusicSystems);
  const near = Math.round(2 * rules.SamplingUnit);
  const widen = (line, pick) => line.map((_, i) => pick(...line.slice(Math.max(0, i - near), i + near + 1)));
  const shapes = systems.map(({ StaffLines: staves }) => {
    const last = staves[staves.length - 1], { y } = last.PositionAndShape.RelativePosition;
    return { top: widen(staves[0].SkyLine, Math.min), bottom: widen(last.BottomLine, Math.max).map((low) => y + low), foot: y + rules.StaffHeight };
  });
  /** From the first staff of a system to that of the next, when the two are as close as they may be. */
  const steps = shapes.slice(1).map(({ top }, i) => {
    const { bottom, foot } = shapes[i];
    return Math.max(foot + BETWEEN_SYSTEMS, ...bottom.map((low, x) => low - (top[x] ?? 0) + CLEAR));
  });
  const title = rules.TitleTopDistance + rules.SheetTitleHeight + rules.TitleBottomDistance;
  /** What systems from..to leave free on a page; negative when they do not fit. */
  const free = (from, to) => {
    const { foot, bottom } = shapes[to - 1];
    const above = (from ? 0 : title) - Math.min(0, ...shapes[from].top), below = Math.max(foot, ...bottom);
    return rules.PageHeight - PAGE_FOOT - above - steps.slice(from, to - 1).reduce((sum, step) => sum + step, 0) - below;
  };

  /** ... and how much of it goes between any two of them. */
  const share = (from, to) => free(from, to) / Math.max(1, to - from - 1);

  // best[n]: the best way to end a page after system n, as [pages, how far they are from good ones, where the page began].
  // The last page may stay as empty as it likes, but no system stands there alone.
  const best = [[0, 0, 0]];
  for (let to = 1; to <= systems.length; to++) {
    for (let from = to - 1; from >= 0; from--) {
      const room = share(from, to), last = to === systems.length;
      if (room < 0 && from < to - 1) break;
      const off = last && from === to - 1 ? rules.PageHeight : last ? Math.min(0, room - BETTER) : room - BETTER;
      const [count, sum] = best[from];
      const way = [count + 1, sum + off * off, from];
      if (!best[to] || way[0] < best[to][0] || (way[0] === best[to][0] && way[1] < best[to][1])) best[to] = way;
    }
  }
  const starts = [];
  for (let to = systems.length; to > 0; to = best[to][2]) starts.unshift(best[to][2]);

  let more = BETTER;
  starts.forEach((from, n) => {
    const to = starts[n + 1] ?? systems.length, room = Math.max(0, share(from, to));
    if (to < systems.length || room <= LOOSEST) more = room;
    // Afterwards the library moves the whole page down by what sticks out above its first staff.
    let y = n ? 0 : title;
    for (let i = from; i < to; i++) {
      systems[i].Parent = pages[n];
      pages[n].MusicSystems.push(systems[i]);
      systems[i].PositionAndShape.RelativePosition.y = y;
      y += steps[i] + more;
    }
  });
  pages.length = starts.length;
}
