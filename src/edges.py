"""
Tell falling blocks from smoke, glow and pictures by how their light arrives.

Whatever falls crosses the upper scan line and then the lower one. In the roll
both lines show the same moment on the same row, so the edge of a block is a
step from dark to bright on both at once. Smoke that rises from the keys, the
shine around it, a title over the lanes and the sparks of landing notes are
bright as well, but they swell, drift and fade: they never make that step on
both lines together. In real videos the edge of a block changes the light by
85 and more (of 255), smoke by 20 at most.

So the light is followed column by column. It counts from the step it came
with to the step it leaves with, less what was there before it came: the smoke
the block falls through. A block whose front or outline is brighter than the
rest of it leaves in two steps, and counts until the second. Light that never
came down the lane is no block.
"""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass, replace

import cv2
import numpy as np

from .roll import Roll

STEP = 30               # how much the light has to change at the edge of a block (0..255)
HAZE = 40               # light below this is just the background: nothing to subtract
_SOFT = 3               # rows an edge may take: they are left out of the comparison
_STEADY = 3             # rows that have to be bright (or dark) on either side of them
_AGREE = 2              # rows by which the two scan lines may disagree about an edge
_REACH = _SOFT + _STEADY + _AGREE       # rows on either side that have a say in whether there is an edge
_CHUNK = 8192           # rows looked at in one go: the roll of a long video is large enough as it is


def chunks(rows: int, reach: int = 0) -> Iterator[tuple[slice, slice, slice]]:
    """Go through many rows in pieces that take little memory.

    Yields the rows to look at, up to ``reach`` more than wanted on either side,
    which of those are wanted, and where they are among all rows.
    """
    for first in range(0, rows, _CHUNK):
        start, last = max(first - reach, 0), min(first + _CHUNK, rows)
        yield slice(start, last + reach), slice(first - start, last - start), slice(first, last)


@dataclass
class Steps:
    """How much brighter both scan lines get around a row, or how much darker: ``steps[first:last, columns]``.

    It is worked out where it is asked for. All of it would take as much memory
    as the picture itself, and only the ends of blocks are ever looked at.
    """
    roll: Roll
    darker: bool = False
    backwards: bool = False     # the last row first

    def __getitem__(self, place: tuple[slice, np.ndarray]) -> np.ndarray:
        rows, columns = place
        first, last, _ = rows.indices(self.roll.rows)
        if self.backwards:
            first, last = self.roll.rows - last, self.roll.rows - first
        found = _agreed_steps(self.roll, first, max(first, last), columns)[self.darker]
        return found[::-1] if self.backwards else found


@dataclass
class Edges:
    """What moves down the lanes."""
    light: np.ndarray       # as large as the roll (rows, cols), uint8: the light of falling blocks only, 0 where
                            # there is none, at least 1 where something came and hasn't left yet
    arrive: Steps           # how much brighter both lines get around a row
    leave: Steps            # ... and how much darker
    sharp: float = 1.0      # share of a block's light that comes at its edge, as a rule; less if edges are soft


def _shifted(image: np.ndarray, by: int) -> np.ndarray:
    """Row ``r + by`` in place of every row ``r``; the first and last rows go on for ever."""
    out = np.empty_like(image)
    if by > 0:
        out[:-by], out[-by:] = image[by:], image[-1]
    else:
        out[-by:], out[:-by] = image[:by], image[0]
    return out


def _steps(look: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """How much brighter, and how much darker, every column of one scan line gets around each row."""
    rows = np.ones((_STEADY, 1), np.uint8)
    darkest = cv2.erode(look, rows, borderType=cv2.BORDER_REPLICATE)
    brightest = cv2.dilate(look, rows, borderType=cv2.BORDER_REPLICATE)
    away = (_SOFT + _STEADY) // 2                       # from the edge to the middle of the rows beside it
    up = cv2.subtract(_shifted(darkest, away), _shifted(brightest, -away))
    was, now = _shifted(darkest, -away), _shifted(brightest, away)
    down = cv2.subtract(was, now)
    down[now > 0.7 * was.astype(np.float32)] = 0        # a block that only gets a little dimmer is still there
    return up, down


def _agreed_steps(roll: Roll, first: int, last: int, columns=slice(None)) -> tuple[np.ndarray, np.ndarray]:
    """How much brighter, and how much darker, both scan lines get around the rows from ``first`` up to ``last``."""
    around = np.ones((2 * _AGREE + 1, 1), np.uint8)
    start = max(first - _REACH, 0)
    felt = []
    for look in (roll.activity, roll.confirm):
        if look is not None:
            sides = _steps(np.ascontiguousarray(look[start:last + _REACH][:, columns]))
            felt.append([cv2.dilate(side, around, borderType=cv2.BORDER_REPLICATE)[first - start:last - start]
                         for side in sides])
    arrive, leave = (np.minimum.reduce(sides) for sides in zip(*felt))
    return arrive, leave


def _edges_felt(roll: Roll) -> tuple[np.ndarray, ...]:
    """Rows, column by column, from which an edge is felt to come, or where one has just gone.

    Returns their rows and columns, whether something comes there, whether
    something goes, and how much brighter it gets in the eight rows from there.
    """
    found = []
    for wide, _, here in chunks(roll.rows, reach=8):
        arrive, leave = _agreed_steps(roll, wide.start, min(wide.stop, roll.rows))
        arriving, leaving = arrive >= STEP, leave >= STEP
        row = np.arange(here.start, here.stop) - wide.start
        before = np.maximum(row - 1, 0)
        came, gone = arriving[row] & ~arriving[before], leaving[before] & ~leaving[row]
        if here.start == 0:
            came[0] = arriving[0]                       # it is there from the start
        at, cols = np.nonzero(came | gone)
        near = np.minimum(row[at][:, None] + np.arange(8), len(arrive) - 1)
        found.append((at + here.start, cols, ~gone[at, cols] | arriving[row[at], cols], gone[at, cols],
                      arrive[near, cols[:, None]].max(axis=1)))
    rows, cols, comes, goes, step = (np.concatenate(each) for each in zip(*found))
    order = np.lexsort((rows, cols))
    return rows[order], cols[order], comes[order], goes[order], step[order]


def follow(roll: Roll, evidence: np.ndarray) -> Edges:
    """Keep the part of ``evidence`` (the light both scan lines saw) that came down the lanes."""
    arrive, leave = Steps(roll), Steps(roll, darker=True)
    light = np.zeros(evidence.shape, np.uint8)
    rows, cols, comes, goes, step = _edges_felt(roll)
    if not len(rows):
        return Edges(light, arrive, leave)
    at, end = cols[:, None], len(evidence)
    after = np.minimum(rows[:, None] + np.arange(8), end - 1)

    # How bright blocks are, as a rule, and how much of that comes with their edge.
    lit = evidence[np.minimum(rows + 10, end - 1), cols]
    whole = comes & (step >= 2 * STEP) & (lit >= 2 * STEP)
    level = float(np.median(lit[whole])) if whole.any() else 255.0
    sharp = float(np.median(step[whole] / lit[whole])) if whole.any() else 1.0

    # The light that was there before a block: smoke that it falls through.
    haze = evidence[np.maximum(rows[:, None] - np.arange(8), 0), at].min(axis=1)

    # When light goes, what stays may be the rest of the block, if its front or
    # outline is brighter, or a dimmer block right behind it. Either is just as
    # bright on both lines, clearly brighter than it was before, and stays until
    # the next edge (which is felt a few rows before and after it is there).
    looks = [np.median(look[after, at], axis=1) for look in (roll.activity, roll.confirm) if look is not None]
    rest = np.minimum.reduce(looks)
    rest[(rest < HAZE) | (np.maximum.reduce(looks) > 1.1 * rest + 3)] = 0
    enough = 0.25 * np.maximum(evidence[np.maximum(rows[:, None] - np.arange(5, 10), 0), at].max(axis=1), level)
    until = np.full(len(rows), end)
    until[:-1] = np.where(cols[1:] == cols[:-1], np.maximum(rows[1:] - 8 * goes[1:], rows[:-1]), end)

    # A block is taken to be there from the first row that feels it come until
    # the last one that feels it go.
    blocks = []                                         # column, first row, row after the last, haze
    column = first = -1
    behind = 0
    for row, col, coming, going, dim, stays, least, following in zip(
            *(each.tolist() for each in (rows, cols, comes, goes, haze, rest, enough, until))):
        if col != column:
            if first >= 0:
                blocks.append((column, first, end, behind))
            column, first = col, -1
        if first < 0:
            if coming:
                first, behind = row, dim
        elif going and not coming and stays - behind >= least:
            dark = np.flatnonzero(evidence[row:following, col] < 0.5 * stays)
            if dark.size:                               # it fades out
                blocks.append((column, first, row + int(dark[0]), behind))
                first = -1
        elif going:
            # Where the next block is felt already, there is just a gap of a few rows between the two.
            blocks.append((column, first, row - 2 if coming else row, behind))
            first = row + 1 if coming else -1
    if first >= 0:
        blocks.append((column, first, end, behind))

    for column, first, last, behind in blocks:
        part = evidence[first:last, column]
        if behind >= HAZE:
            # A block hides the smoke behind it. Where it only half covers a
            # column, half of the smoke still shines through: without it, the
            # block's own share is spread out over the full range again.
            own = (part.astype(np.float32) - behind) * (level / max(level - behind, 0.25 * level))
            part = np.minimum(np.maximum(own, 0), part)
        light[first:last, column] = np.maximum(part, 1)
    return Edges(light, arrive, leave, sharp)


def follow_back(roll: Roll, evidence: np.ndarray) -> Edges:
    """The same backwards in time: the light that leaves with a step, whether it was seen to come or not."""
    turned = replace(roll, activity=roll.activity[::-1],
                     confirm=None if roll.confirm is None else roll.confirm[::-1])
    back = follow(turned, evidence[::-1])
    # What goes, seen backwards, is what comes.
    return Edges(back.light[::-1], arrive=replace(back.leave, backwards=True), leave=replace(back.arrive, backwards=True))


def measure_look_offset(roll: Roll) -> tuple[float, float]:
    """How many rows the second scan line is out of step with the first.

    Returns ``(offset, strength)``: ``activity[r]`` matches
    ``confirm[r + offset]`` (sub-row precision); ``strength`` is the normalised
    correlation there (0 when there is nothing to compare). A non-zero offset
    means the scroll speed used to build the roll was slightly off.

    Only the fronts of blocks are compared. Smoke lights both lines at the same
    moment, and by its light alone everything would seem to fall endlessly fast.
    """
    if roll.confirm is None or roll.confirm_shift <= 0:
        return 0.0, 0.0

    def fronts(look: np.ndarray) -> np.ndarray:
        """How many columns of each white key's width light up around a row."""
        sudden = (_steps(look[wide])[0][wanted] >= 2 * STEP for wide, wanted, _ in chunks(len(look), _REACH))
        return np.concatenate([part.reshape(len(part), -1, roll.cols_per_white).sum(axis=2, dtype=np.float32)
                               for part in sudden])

    first, second = fronts(roll.activity), fronts(roll.confirm)
    norm = float(np.sqrt((first * first).sum() * (second * second).sum()))
    if norm <= 0:
        return 0.0, 0.0
    rows = first.shape[0]
    reach = roll.confirm_shift
    offsets = np.arange(-reach, reach - 1)
    values = np.empty(len(offsets), dtype=np.float64)
    for i, d in enumerate(offsets):
        if d >= 0:
            values[i] = float((first[:rows - d] * second[d:]).sum())
        else:
            values[i] = float((first[-d:] * second[:rows + d]).sum())
    i = int(np.argmax(values))
    offset = float(offsets[i])
    if 0 < i < len(values) - 1:
        a, b, c = values[i - 1], values[i], values[i + 1]
        curvature = a - 2 * b + c
        if curvature < 0:
            offset += 0.5 * (a - c) / curvature
    return offset, float(values[i] / norm)
