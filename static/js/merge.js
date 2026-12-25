// The same song, corrected here and on another device (or in another tab): what
// was done there is laid into what was done here, note by note. A plain function
// without the page (tested in tests/js/merge.test.mjs); corrections.js puts it
// to work when the server has other corrections than both sides had before.

import { FIRST_ADDED, putTogether, takenApart } from "./edits.js";

const [CONFIRMED, GONE] = [{ kept: [0] }, { deleted: [0] }].map((edits) => takenApart(edits).get(0));

/**
 * theirs is the set the server has by now, agreed the last one that both sides
 * had. Returns a function that fits a set made here to that: it gets everything
 * that was changed there since. Where both have changed the same note, it stays
 * as it is here. Only in a set from before they agreed (older: one to go back to
 * by undoing) the other side counts, so undoing never takes back what was done there.
 *
 * sent are sets that went out from here since then without an answer: what
 * theirs has from them is nobody else's. another gives a note another number,
 * in case both sides have given theirs the same.
 */
export function fitting(theirs, agreed, { sent = [], another = (id) => id + 1 } = {}) {
  const there = takenApart(theirs), before = takenApart(agreed), known = [before, ...sent.map(takenApart)];
  const news = [...new Set([...there.keys(), ...before.keys()])]
    .filter((about) => known.every((set) => set.get(about) !== there.get(about)));

  return (edits, older = false) => {
    if (!news.length) return edits;
    const said = takenApart(edits), isNew = (id) => said.get(id) !== before.get(id);
    for (const about of news) {
      const is = there.get(about), here = said.get(about);
      if (is === here) continue;
      if (about >= FIRST_ADDED && is && !before.has(about)) {
        if (here) said.set(another(about), here);
        // The same missed note, written in on both sides, is one note.
        const written = theirs.added.find((n) => n.id === about);
        const twin = (edits.added || []).find((n) => isNew(n.id) && !there.has(n.id) && areOne(n, written));
        if (twin && !older) continue;
        if (twin) said.delete(twin.id);
      } else if (isNew(about) && !older) {
        // Changed on both sides. (Who corrects a note there has confirmed it as well.)
        if (here !== CONFIRMED || !is || is === GONE) continue;
      }
      if (is) said.set(about, is); else said.delete(about);
    }
    return putTogether(said);
  };
}

/** On one key nothing can sound twice at once: two notes that lie on each other for the better part are the same. */
function areOne(a, b) {
  const together = Math.min(a.end, b.end) - Math.max(a.start, b.start);
  return a.midi === b.midi && together > Math.min(a.end - a.start, b.end - b.start) / 2;
}
