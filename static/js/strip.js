// Reading one block out of the strip that was stitched from the video, where
// somebody points at it: from when to when it lasts. The engine reads the whole
// strip by itself and leaves out what it doubts; here a person has already seen
// that there is something. The arithmetic doesn't touch the page (tested in
// tests/js/strip.test.mjs).

const CONTRAST = 50;                   // how far a block's colour is from the empty lane's, at least (of 441)

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1];
};
export const typical = (colours) => [0, 1, 2].map((i) => median(colours.map((c) => c[i])));
const apart = (a, b) => Math.hypot(...a.map((c, i) => c - b[i]));
/** Too close to be told apart: neither can be a block in front of the other. */
export const alike = (a, b) => apart(a, b) < CONTRAST;

/**
 * The block around a row of a lane. columns are the colours in the middle of the
 * lane, each a list of [r, g, b], row by row; known(row) says whether a note that
 * is known lies there; usual() gives the colour the lane has for most of the song,
 * for when there is little to go by nearby. Returns { first, end, colour, uneven }, with the ends in
 * rows and fractions of them, and how much the columns differ (0: not at all); or
 * null when what is there isn't a block of this key: nothing at all, something
 * that fades in and out like smoke, or a block next door that reaches in.
 */
export function blockAround(columns, at, known = () => false, usual = null) {
  const here = Math.round(at), rows = columns[0].length;
  if (here < 1 || here > rows - 2) return null;
  // One colour of each row is enough to know the empty lane.
  const empty = columns[0].map((_, row) => columns[row % columns.length][row]).filter((_, row) => !known(row));
  const spots = columns.map((column) => typical(column.slice(here - 1, here + 2)));
  const block = typical(spots);
  let ground = empty.length ? typical(empty) : block;
  // In a busy lane most of what isn't a known note may be this very block.
  if (usual && alike(block, ground)) ground = usual();
  const far = apart(block, ground), uneven = Math.max(...spots.map((spot) => apart(spot, block))) / far;
  if (alike(block, ground) || uneven > 0.35) return null;
  // How much of the block's colour a row has, where it has least: 1 inside, 0 in the empty lane.
  const way = block.map((c, i) => (c - ground[i]) / (far * far));
  const share = (row) => Math.min(...columns.map((column) => way.reduce((sum, w, i) => sum + w * (column[row][i] - ground[i]), 0)));
  if (share(here) < 0.5) return null;

  const edge = (step) => {
    let row = here;
    while (row + step >= 0 && row + step < rows && share(row + step) > 0.5) row += step;
    const next = row + step;
    if (next < 0 || next >= rows) return null;
    // A block ends all at once.
    const beyond = Math.min(...[1, 2, 3, 4].map((k) => row + k * step).filter((r) => r >= 0 && r < rows).map(share));
    if (beyond > 0.3) return null;
    return row + step * (share(row) - 0.5) / Math.max(share(row) - share(next), 0.01);
  };
  const first = edge(-1), last = edge(1);
  return first === null || last === null ? null : { first: first + 0.5, end: last + 0.5, colour: block, uneven };
}

/** Which of the colours a hand's notes have is the nearest to this one: "L", "R", or null when it is a close call. */
export function handOfColour(colour, samples) {
  const away = {};
  for (const hand of ["L", "R"]) {
    if (!samples[hand] || !samples[hand].length) return null;
    away[hand] = apart(typical(samples[hand]), colour);
  }
  const [near, far] = away.L < away.R ? ["L", "R"] : ["R", "L"];
  return away[near] < away[far] * 0.6 ? near : null;
}
