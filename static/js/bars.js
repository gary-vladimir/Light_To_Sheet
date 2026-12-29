// Bars and seconds. The score says when every bar line passes; the notes that
// stand on it are struck when the hand gets there, mostly a few hundredths of a
// second before. Whoever starts or stops at a bar has to mind the difference:
// by the bar lines alone, the first notes would belong to the bar before.

/** How many bars the score has. (measure_times also says when the last one ends.) */
export const countBars = (doc) => Math.max(0, ((doc && doc.music.measure_times) || []).length - 1);

/** When each bar is struck up, in seconds: at its line, or when the first note standing on it was played. */
export function barStarts(doc) {
  const { measure_times, noteheads } = doc.music;
  const starts = [...(measure_times || [])], struck = new Map(doc.notes.map((note) => [note.id, note.start]));
  for (const [id, bar, , tick, , tied] of noteheads || []) {
    if (tick === 0 && !tied && struck.get(id) < starts[bar]) starts[bar] = struck.get(id);
  }
  return starts;
}

/** From when to when to play for just the bars from … to (counted from 1); end is when the song is over. */
export function barSpan(doc, from, to, end) {
  const starts = barStarts(doc);
  return [starts[from - 1], to < countBars(doc) ? starts[to] : end];
}

/** The bar (counted from 0) being played at a time, given what barStarts says. */
export function barAt(starts, time) {
  let bar = 0;
  while (bar + 2 < starts.length && starts[bar + 1] <= time + 0.01) bar++;
  return bar;
}

/**
 * The bars [first, last], counted from 0, of a passage [from, to] in seconds that was
 * chosen when the bar lines may have been elsewhere: those that lie in it by half, or
 * nearly so, or else the one that it lies in. starts is what barStarts says.
 */
export function barsIn(starts, [from, to]) {
  const inside = starts.slice(1).map((end, bar) => (Math.min(end, to) - Math.max(starts[bar], from)) / (end - starts[bar]) > 0.45);
  const only = barAt(starts, (from + to) / 2);
  return inside.includes(true) ? [inside.indexOf(true), inside.lastIndexOf(true)] : [only, only];
}

/**
 * Where bars that are repeated lie on the paper: one piece for each line of the
 * score, { line, x, y, w, h, begins, ends }. first and last are counted from 0;
 * bars are those of a SheetView, and the pieces are in the same units.
 */
export function loopPieces(bars, [first, last]) {
  const pieces = [];
  for (const bar of bars.slice(first, last + 1)) {
    if (!bar) continue;
    const { line, x, y, w, h } = bar, piece = pieces.at(-1);
    if (piece && piece.line === line) piece.w = x + w - piece.x;
    else pieces.push({ line, x, y, w, h, begins: !piece, ends: false });
  }
  if (pieces.length) pieces.at(-1).ends = true;
  return pieces;
}
