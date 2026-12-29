// The house style: how the engraver (OSMD 1.9.0) sets our scores.
//
// Its habits are changed here where a publisher's differ, on screen and on
// paper. Printed pages get what the pages of a book have: staves of the usual
// size, air between them, and systems that share the page from top to foot.

/** Mend the library itself, once, as soon as it is there. */
export function mend(library) {
  mendText(library);
  mendTitle(library);
  mendRests(library);
  mendColumns(library);
  mendWidths(library);
  mendTies(library);
  mendFingers(library);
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

/**
 * Titles from the web are long. The library writes any title in one line, and
 * lets both ends of it run off the paper. Here it is broken between words into
 * two lines; if these are too long its letters get smaller, and then there is a
 * third. This happens at every drawing, so it suits the width of each.
 */
function mendTitle({ VexFlowMusicSheetCalculator, GraphicalLabel, Label }) {
  const { prototype: calculator } = VexFlowMusicSheetCalculator, { calculateSheetLabelBoundingBoxes } = calculator;
  calculator.calculateSheetLabelBoundingBoxes = function () {
    calculateSheetLabelBoundingBoxes.call(this);
    const { rules, graphicalMusicSheet: sheet } = this;
    if (!sheet.Title) return;
    const { Label: whole } = sheet.Title, room = sheet.ParentMusicSheet.pageWidth - 2 * BESIDE_TITLE;
    // Emoji are the wider the smaller they are. Measured in small print, they have room at any size.
    const widthOf = (text) => VexFlowMusicSheetCalculator.TextMeasurer.computeTextWidthToHeightRatio(text, whole.font, whole.fontStyle, whole.fontFamily, 10);
    const { lines, height } = breakTitle(whole.text, room, widthOf);
    const broken = Object.assign(new Label(), whole, { text: lines.join("\n") });     // the next drawing needs it whole again
    sheet.Title = new GraphicalLabel(broken, height, whole.textAlignment, rules);
    sheet.Title.setLabelPositionAndShapeBorders();
    rules.SheetTitleHeight = height * lines.length;       // the room that is kept for it
  };
}

/** Where to break a title that has this much room, and how high its letters are. widthOf tells how wide a text is when they are 1 high. */
function breakTitle(title, room, widthOf) {
  const words = title.trim().split(/\s+(?![-–—|]\s)/);        // a dash stays with the word before it
  /** How many letters fit, with something behind them. */
  const fit = (letters, most, end = "") => {
    let fits = 1, tooMany = letters.length + 1;
    while (tooMany - fits > 1) {
      const middle = (fits + tooMany) >> 1;
      if (widthOf(letters.slice(0, middle).join("") + end) <= most) fits = middle; else tooMany = middle;
    }
    return fits;
  };
  /** Line after line, each as full as it gets. A word that is wider than a line is cut. */
  const fill = (most) => {
    const lines = [];
    for (const word of words) {
      const longer = lines.length ? `${lines[lines.length - 1]} ${word}` : word;
      if (widthOf(longer) <= most) lines.splice(-1, 1, longer);
      else for (const rest = [...word]; rest.length;) lines.push(rest.splice(0, fit(rest, most)).join(""));
    }
    return lines;
  };
  for (const [height, count] of TITLES) {
    const most = room / height, needed = fill(most).length;
    if (needed > count) continue;
    // Lines of about the same length look better than a full one and a single word. So they get as narrow as they can.
    let narrow = Math.min(most, Math.max(...words.map(widthOf))), wide = most;
    for (let i = 0; i < 8; i++) {
      const middle = (narrow + wide) / 2;
      if (fill(middle).length > needed) narrow = middle; else wide = middle;
    }
    return { lines: fill(wide), height };
  }
  const [height, count] = TITLES[TITLES.length - 1], most = room / height, lines = fill(most);
  const last = [...lines.slice(count - 1).join(" ")];
  return { lines: [...lines.slice(0, count - 1), `${last.slice(0, fit(last, most, "…")).join("").trimEnd()}…`], height };
}

function mendRests({ AccidentalCalculator, ClefEnum, VexFlowConverter }) {
  const staveNote = VexFlowConverter.StaveNote;
  VexFlowConverter.StaveNote = (entry) => {
    // For a rest the library looks at what is beside it, and breaks off at a column that has nothing but a chord name.
    const { parentMeasure: bar } = entry.parentStaffEntry, { staffEntries: columns } = bar;
    bar.staffEntries = columns.filter((column) => column.graphicalVoiceEntries.length);
    const note = staveNote.call(VexFlowConverter, entry);
    bar.staffEntries = columns;
    // Rests stand where the score says. The library would push them on, taking the first voice for the upper one.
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
  // Such names belong to the bar for the library. It guesses where in the bar they are, may leave them at a second
  // drawing where they were at the first, and looks at the beginning of the bar for how high they must stand.
  const toColumn = (entry) => {
    for (const { PositionAndShape: name } of entry.graphicalChordContainers) {
      if (name.Parent !== entry.PositionAndShape) name.RelativePosition.x = entry.PositionAndShape.RelativePosition.x;
    }
  };
  const reach = ({ Parent: { AbsolutePosition: { x } }, RelativePosition, BorderMarginLeft, BorderMarginRight }) =>
    [x + RelativePosition.x + BorderMarginLeft, x + RelativePosition.x + BorderMarginRight];
  calculator.calculateAlignedChordSymbolsOffset = (entries, edge) => {
    const names = entries.flatMap((entry) => entry.graphicalChordContainers);
    return Math.min(Number.MAX_SAFE_INTEGER, ...names.map((name) => edge.getSkyLineMinInRange(...reach(name.PositionAndShape))));
  };
  calculator.calculateChordSymbols = function () {
    const entries = this.graphicalMusicSheet.MeasureList.flat().flatMap((measure) => measure?.staffEntries ?? []);
    entries.forEach(toColumn);
    calculateChordSymbols.call(this);
    entries.forEach(toColumn);
    for (const { parentMeasure: bar, graphicalChordContainers: names } of entries) {
      for (const { PositionAndShape: name, GraphicalLabel: { PositionAndShape: text } } of names) {
        bar.ParentStaffLine.SkyBottomLineCalculator.updateSkyLineInRange(...reach(name), text.RelativePosition.y + text.BorderMarginTop);
      }
    }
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
 * To see how far the notes reach up and down, the library draws every bar
 * alone. There a tie from the bar before goes right across the whole bar, and
 * keeps names and numbers away from all of its notes. So these ties are left
 * out of it, and count where they really are.
 */
function mendTies({ VexFlowMusicSheetCalculator: { prototype: calculator } }) {
  const { calculateSkyBottomLines } = calculator;
  calculator.calculateSkyBottomLines = function () {
    const ties = [];
    for (const bar of this.musicSystems.flatMap((system) => system.StaffLines).flatMap((staff) => staff.Measures)) {
      for (const { vfTie: tie, EndNote: end } of bar.staffEntries.flatMap((entry) => entry.GraphicalTies)) {
        const next = end.parentVoiceEntry.parentStaffEntry.parentMeasure;
        if (next === bar || !tie?.first_note || !tie.last_note) continue;    // without one of them it ends with the line
        next.vfTies.splice(next.vfTies.indexOf(tie), 1);
        ties.push({ tie, bar, next });
      }
    }
    calculateSkyBottomLines.call(this);
    for (const { tie, bar, next } of ties) {
      next.vfTies.push(tie);
      const edge = next.ParentStaffLine.SkyBottomLineCalculator, down = tie.direction || tie.last_note.getStemDirection();
      const from = bar.PositionAndShape.RelativePosition.x + tie.first_note.getTieRightX() / 10;
      const to = next.PositionAndShape.RelativePosition.x + tie.last_note.getTieLeftX() / 10;
      const y = (tie.last_note.getYs()[tie.last_indices[0]] - next.getVFStave().getYForLine(0)) / 10 + 1.3 * down;
      if (down > 0) edge.updateBottomLineInRange(from, to, y);
      else if (y < 0) edge.updateSkyLineInRange(from, to, y);
    }
  };
}

/**
 * Finger numbers stand above the right hand and below the left one, in the
 * order of the keys, whichever voices these belong to. They go beyond the
 * stem: beside it, a 1 would look like two.
 */
function mendFingers(library) {
  library.VexFlowMusicSheetCalculator.prototype.calculateFingerings = function () {
    for (const staff of this.musicSystems.flatMap((system) => system.StaffLines)) placeFingers(staff, this.rules, library);
  };
}

function placeFingers(staff, rules, { GraphicalLabel, Label, TextAlignmentEnum }) {
  const edge = staff.SkyBottomLineCalculator, above = staff.Measures[0].isUpperStaffOfInstrument();
  const side = above ? TextAlignmentEnum.CenterBottom : TextAlignmentEnum.CenterTop, away = above ? -1 : 1;
  // Where the notes leave room is looked up before there is any number, or these would push each other out and out.
  const chords = staff.Measures.flatMap((bar) => bar.staffEntries.map((entry) => {
    const fingers = entry.graphicalVoiceEntries.flatMap((voice) => voice.parentVoiceEntry.TechnicalInstructions);
    fingers.sort((a, b) => (b.sourceNote.Pitch.getHalfTone() - a.sourceNote.Pitch.getHalfTone()) * away);
    const stems = entry.graphicalVoiceEntries.map((voice) => voice.vfStaveNote).filter((note) => note?.stem && !note.isRest() && note.getStemDirection() === -away);
    const tips = stems.map((note) => (note.getStemExtents().topY - bar.getVFStave().getYForLine(0)) / 10);
    const x = bar.PositionAndShape.RelativePosition.x + entry.PositionAndShape.RelativePosition.x;
    const from = x - 0.5, to = x + 0.5 - 1 / edge.SamplingUnit;                         // it looks one step further by itself
    const y = above ? Math.min(edge.getSkyLineMinInRange(from, to), ...tips) : Math.max(edge.getBottomLineMaxInRange(from, to), ...tips);
    return { entry, fingers, x, y: y + 0.1 * away };
  })).filter((chord) => chord.fingers.length);
  let last = { right: -Infinity };
  for (const { entry, fingers, x, y: nearest } of chords) {
    let y = nearest;
    entry.FingeringEntries = fingers.map(({ value }, i) => {
      const label = new GraphicalLabel(new Label(value, side), rules.FingeringTextSize, side, rules, staff.PositionAndShape);
      label.setLabelPositionAndShapeBorders();
      const place = label.PositionAndShape, left = x + place.BorderLeft, right = x + place.BorderRight;
      if (!i && left < last.right && y * away < last.y * away) y = last.y;               // two chords nearly on top of each other
      place.RelativePosition.x = x;
      place.RelativePosition.y = y;
      place.calculateBoundingBox();
      y += above ? place.BorderTop : place.BorderBottom;
      if (above) edge.updateSkyLineInRange(left, right, y);
      else edge.updateBottomLineInRange(left, right, y);
      last = { right, y };
      y += rules.FingeringPaddingY * away;
      return label;
    });
  }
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
const TITLES = [[4, 2], [3.4, 2], [2.8, 3]];  // how high the letters are, and how many lines there may be of them
const BESIDE_TITLE = 2;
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
/** Printed 186 mm wide, this gives staves 7 mm high. A song may be a little smaller where that fills its pages. */
const PAPER_ZOOM = 0.76, SIZES = [1, 0.97, 0.94, 0.91, 0.88];
/** Finger numbers are this large, on a small page larger, so that they can still be read from the piano. */
const fingerSize = (zoom) => Math.max(1.6, 1.15 / zoom);
// On paper two systems keep this distance from staff to staff, and at least as
// much air between whatever sticks out of them. A little more is better, a lot
// more pulls a page apart: with TORN more than that it is as bad as a page too
// many. No page is stretched beyond LOOSEST to be full.
const BETWEEN_SYSTEMS = 8, CLEAR = 2, BETTER = 4, LOOSEST = 10, TORN = 16;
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

/**
 * The next drawing is for A4 pages. Its notes are as large as they usually are,
 * or a little smaller where that saves more of the pages than it takes off the
 * notes, or keeps pages with few systems from being pulled apart.
 */
export function toPaper(osmd) {
  const { GraphicSheet: sheet, EngravingRules: rules } = osmd, calculator = sheet.GetCalculator;
  Object.assign(rules, ON_PAPER);
  osmd.setPageFormat("A4_P");
  osmd.zoom = PAPER_ZOOM;
  // The library leaves this step empty. It comes when all systems have their
  // places and nothing has been drawn from them yet.
  let filled;
  calculator.calculateComments = () => { filled = fillPages(sheet, rules); };
  // And this one comes when the paper has been measured, just before all that.
  sheet.reCalculate = () => {
    const { pageWidth } = osmd.Sheet, { PageHeight } = rules;
    const layOut = (size) => {
      osmd.zoom = PAPER_ZOOM * size;
      osmd.Sheet.pageWidth = pageWidth / size;
      Object.assign(rules, { PageHeight: PageHeight / size, FingeringTextSize: fingerSize(osmd.zoom) });
      calculator.calculate();
      return { size, cost: filled.cost * (2 - size), needed: filled.needed };
    };
    const usual = layOut(SIZES[0]);
    let best = usual, last = usual;
    for (const size of SIZES.slice(1)) {
      // Smaller notes make fewer systems, and more of them fit on a page. If even full pages were no gain, this need not be tried.
      if (Math.ceil(usual.needed * size * size) * (2 - size) >= best.cost) continue;
      last = layOut(size);
      if (last.cost < best.cost) best = last;
    }
    if (last !== best) layOut(best.size);
  };
}

/** The next drawing is for the screen: one endless page, written this large. */
export function toScreen(osmd, zoom) {
  Object.assign(osmd.EngravingRules, ON_SCREEN, { FingeringTextSize: fingerSize(zoom) });
  osmd.setPageFormat("Endless");
  osmd.zoom = zoom;
  delete osmd.GraphicSheet.GetCalculator.calculateComments;
  delete osmd.GraphicSheet.reCalculate;
}

/**
 * Share the systems out over the pages. The library fills page after page as
 * far as they go, cuts off what it misjudged, and leaves the foot of the pages
 * empty. Here every page is full, unless that would pull its systems apart, and
 * only the last one may end earlier.
 *
 * Returns { cost, needed }, both in pages: how many there are, a bad one counting
 * for more than one, and how many it would take if systems could be cut in two.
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

  // best[n]: the best way to end a page after system n, as [cost of the pages so far, where the last of them began].
  // The last page of all may stay as empty as it likes, but a system should not stand there alone.
  const best = [[0, 0]];
  for (let to = 1; to <= systems.length; to++) {
    for (let from = to - 1; from >= 0; from--) {
      const room = share(from, to), last = to === systems.length;
      if (room < 0 && from < to - 1) break;
      const off = !last ? room - BETTER : from && from === to - 1 ? TORN : Math.min(0, room - BETTER);
      const cost = best[from][0] + 1 + (off / TORN) ** 2;
      if (!best[to] || cost < best[to][0]) best[to] = [cost, from];
    }
  }
  const starts = [];
  for (let to = systems.length; to > 0; to = best[to][1]) starts.unshift(best[to][1]);

  let more = BETTER;
  starts.forEach((from, n) => {
    const to = starts[n + 1] ?? systems.length, room = Math.max(0, share(from, to));
    if (to < systems.length || room <= LOOSEST) more = Math.min(room, LOOSEST);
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
  return { cost: best[systems.length][0], needed: steps.reduce((sum, step) => sum + step, title) / rules.PageHeight };
}
