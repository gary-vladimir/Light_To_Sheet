// The house style: how the engraver (OSMD 1.9.0) sets our scores.
//
// Its habits are changed here where a publisher's differ, on screen and on
// paper. Printed pages get what the pages of a book have: staves of the usual
// size, air between them, and systems that share the page from top to foot.

/** Mend the library itself, once, as soon as it is there. */
export function mend(library) {
  const { AccidentalCalculator, ClefEnum, MusicSheetCalculator, VexFlowConverter } = library;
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
  MusicSheetCalculator.prototype.calculateFingerings = function () {
    for (const staff of this.musicSystems.flatMap((system) => system.StaffLines)) placeFingers(staff, this.rules, library);
  };
}

/**
 * Finger numbers stand above the right hand and below the left one, in the
 * order of the keys, whichever voices these belong to. They keep clear of the
 * stems: beside one, a 1 would look like two.
 */
function placeFingers(staff, rules, { GraphicalLabel, Label, TextAlignmentEnum }) {
  const edge = staff.SkyBottomLineCalculator, above = staff.Measures[0].isUpperStaffOfInstrument();
  const side = above ? TextAlignmentEnum.CenterBottom : TextAlignmentEnum.CenterTop, away = above ? -1 : 1;
  const chords = staff.Measures.flatMap((bar) => bar.staffEntries.map((entry) => {
    const x = bar.PositionAndShape.RelativePosition.x + entry.PositionAndShape.RelativePosition.x;
    const fingers = entry.graphicalVoiceEntries.flatMap((voice) => voice.parentVoiceEntry.TechnicalInstructions);
    fingers.sort((a, b) => (b.sourceNote.Pitch.getHalfTone() - a.sourceNote.Pitch.getHalfTone()) * away);
    // Looked up before there is any number, or the numbers would push each other further and further out.
    const from = above ? edge.getSkyLineMinInRange(x - 1, x + 1) : edge.getBottomLineMaxInRange(x - 1, x + 1);
    return { entry, fingers, x, from: from + 0.1 * away };
  }));
  let last = { right: -Infinity };
  for (const { entry, fingers, x, from } of chords.filter((chord) => chord.fingers.length)) {
    let y = from;
    entry.FingeringEntries = fingers.map(({ value }, i) => {
      const label = new GraphicalLabel(new Label(value, side), rules.FingeringTextSize, side, rules, staff.PositionAndShape);
      label.setLabelPositionAndShapeBorders();
      const place = label.PositionAndShape, left = x + place.BorderLeft, right = x + place.BorderRight;
      if (!i && left < last.right && y * away < last.y * away) y = last.y;
      place.RelativePosition.x = x;
      place.RelativePosition.y = y;
      place.calculateBoundingBox();
      y += (above ? place.BorderTop : place.BorderBottom);
      if (above) edge.updateSkyLineInRange(left, right, y);
      else edge.updateBottomLineInRange(left, right, y);
      if (i === fingers.length - 1) last = { right, y };
      y += rules.FingeringPaddingY * away;
      return label;
    });
  }
}

// Distances are in staff spaces, the unit of an engraver and of the library.
const ON_SCREEN = {
  TitleTopDistance: 2,                       // on a screen the room is for the music
  VoiceSpacingMultiplierVexflow: 0.65,       // how far apart notes stand
  VoiceSpacingAddendVexflow: 2,
  MinimumStaffLineDistance: 4,               // between the two staves
  MinSkyBottomDistBetweenStaves: 1,          // ... and between what sticks out of them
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
/** Finger numbers are this large, on a small page larger, so that they can still be read from the piano. */
const fingerSize = (zoom) => Math.max(1.6, 1.15 / zoom);
/** At least this much between two systems on paper, and no more than that for the sake of a full page. */
const BETWEEN_SYSTEMS = [3, 12];

/** Settings for a new drawing, whatever score it will show. */
export function settle(osmd) {
  const rules = osmd.EngravingRules;
  rules.RenderMeasureNumbersOnlyAtSystemStart = true;
  rules.AutoGenerateMultipleRestMeasuresFromRestMeasures = false;     // every bar has its own time in the video
  rules.TupletNumberAlwaysDisableAfterFirstMax = false;               // after other rhythms a triplet says so again
  rules.resetChordAccidentalTexts(rules.ChordAccidentalTexts, true);  // F♯m, not F#m
}

/** The next drawing is for A4 pages. */
export function toPaper(osmd) {
  Object.assign(osmd.EngravingRules, ON_PAPER, { FingeringTextSize: fingerSize(PAPER_ZOOM) });
  osmd.setPageFormat("A4_P");
  osmd.zoom = PAPER_ZOOM;
  // The library leaves this step empty. It comes when all systems have their
  // places and nothing has been drawn from them yet.
  const { GraphicSheet: sheet } = osmd;
  sheet.GetCalculator.calculateComments = () => fillPages(sheet, osmd.EngravingRules);
}

/** The next drawing is for the screen: one endless page, written this large. */
export function toScreen(osmd, zoom) {
  Object.assign(osmd.EngravingRules, ON_SCREEN, { FingeringTextSize: fingerSize(zoom) });
  osmd.setPageFormat("Endless");
  osmd.zoom = zoom;
  delete osmd.GraphicSheet.GetCalculator.calculateComments;
}

/**
 * Share the systems out over the pages. The library fills page after page as
 * far as they go, cuts off what it misjudged, and leaves the rest of the page
 * and most of the last one empty.
 */
function fillPages(sheet, rules) {
  const pages = sheet.MusicPages, systems = pages.flatMap((page) => page.MusicSystems);
  const sizes = systems.map(({ StaffLines: staves }) => {
    const last = staves[staves.length - 1];
    return {
      above: -Math.min(0, ...staves[0].SkyLine),
      below: last.PositionAndShape.RelativePosition.y + Math.max(rules.StaffHeight, ...last.BottomLine),
    };
  });
  const title = rules.TitleTopDistance + rules.SheetTitleHeight + rules.TitleBottomDistance;
  const [least, most] = BETWEEN_SYSTEMS;
  /** What systems from..to leave free on a page; negative when they do not fit. */
  const free = (from, to) => {
    let room = rules.PageHeight - (from ? 0 : title) + least;
    for (let i = from; i < to; i++) room -= sizes[i].above + sizes[i].below + least;
    return room;
  };

  // best[n]: the best way to end a page after system n, as [pages, sum of squares of what is free, where the page began].
  const best = [[0, 0, 0]];
  for (let to = 1; to <= systems.length; to++) {
    for (let from = to - 1; from >= 0; from--) {
      const room = free(from, to);
      if (room < 0 && from < to - 1) break;
      const [count, waste] = best[from];
      const way = [count + 1, waste + room * room, from];
      if (!best[to] || way[0] < best[to][0] || (way[0] === best[to][0] && way[1] < best[to][1])) best[to] = way;
    }
  }
  const starts = [];
  for (let to = systems.length; to > 0; to = best[to][2]) starts.unshift(best[to][2]);

  starts.forEach((from, n) => {
    const to = starts[n + 1] ?? systems.length;
    const gap = Math.min(least + Math.max(0, free(from, to)) / Math.max(1, to - from - 1), most);
    // Afterwards the library moves the whole page down by what sticks out above its first staff.
    let y = (n ? 0 : title) - sizes[from].above;
    for (let i = from; i < to; i++) {
      const place = systems[i].PositionAndShape;
      systems[i].Parent = pages[n];
      pages[n].MusicSystems.push(systems[i]);
      place.RelativePosition.y = y + sizes[i].above;
      y += sizes[i].above + sizes[i].below + gap;
    }
  });
  pages.length = starts.length;
}
