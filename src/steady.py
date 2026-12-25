"""
Keep the bars where they are while notes are put right.

Freely played music can often be counted in more than one way, and which way
wins may hang by a thread: a note more in bar 10, and from bar 134 on every
bar begins a beat later. Nobody who corrects a note asks for that. So a
corrected song is counted twice, by its notes as they were detected and by
its notes as they are now. Between two bar lines that both ways have in
common, the new one is followed only where enough of the notes have been
corrected, as after somebody filled in what was lost in a cloud of smoke. For
another metre or tempo altogether it takes a good part of the whole song.

This depends on nothing but the notes and their corrections. In whatever
order those were made the bars are the same, and without them they are the
old ones.
"""

from __future__ import annotations

from dataclasses import replace

import numpy as np

from .rhythm import Meter

IN_A_STRETCH = 0.05     # the share of corrected notes from which a stretch is counted anew
IN_THE_SONG = 0.2       # ... and the whole song. (Until then metre and tempo can be set by hand.)
SAME_LINE = 0.15        # beats that two bar lines may be apart and still be the same one
SAME_TEMPO = 1.15       # by what factor two tempos may differ and still be one way to count


def keep_bars(before: Meter, after: Meter, starts: np.ndarray, corrected: np.ndarray,
              first: float, end: float) -> Meter:
    """The bars to go by, given how the notes are counted ``before`` and ``after`` their correction.

    ``starts`` says when each note begins, the removed and the added ones
    included, and ``corrected`` whether it was one of those put right. The
    song as it is now sounds from ``first`` to ``end``.
    """
    def follow(a: float, b: float, share: float = IN_A_STRETCH) -> bool:
        there = (starts >= a) & (starts < b)
        return bool(there.any()) and corrected[there].mean() >= share

    # The bar lines in common, as indices into the beats of either.
    bars, slack = before.beats_per_bar, SAME_LINE * 60.0 / before.bpm
    common: list[tuple[int, int]] = []
    if ((bars, before.compound) == (after.beats_per_bar, after.compound)
            and 1 / SAME_TEMPO < after.bpm / before.bpm < SAME_TEMPO):
        old, new = (np.arange(m.downbeat, len(m.beats), bars) for m in (before, after))
        was, now = before.beats[old], after.beats[new]
        # Looked up, not each compared with every other: a long song has thousands of bars.
        following = np.searchsorted(now, was - slack, side="right")
        common = [(i, new[k]) for i, t, k in zip(old, was, following) if k < len(new) and now[k] < t + slack]
    if not common:
        return after if follow(-np.inf, np.inf, IN_THE_SONG) else before.covering(first, end)

    borders = [(0, 0), *common, (len(before.beats), len(after.beats))]
    times = [-np.inf, *(before.beats[i] - slack for i, _ in common), np.inf]
    pieces: list[np.ndarray] = []
    holds: list[int] = []
    for (i, j), (next_i, next_j), a, b in zip(borders, borders[1:], times, times[1:]):
        meter, here, there = (after, j, next_j) if follow(a, b) else (before, i, next_i)
        holds += [h - here + sum(map(len, pieces)) for h in meter.holds if here <= h < there]
        pieces.append(meter.beats[here:there])
    beats = np.concatenate(pieces)
    return replace(before, beats=beats, downbeat=len(pieces[0]) % bars, holds=holds,
                   bpm=round(60.0 / float(np.median(np.diff(beats))), 1)).covering(first, end)
