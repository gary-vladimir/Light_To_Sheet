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
the block falls through. Light that never came down the lane is no block.
"""

from __future__ import annotations

from dataclasses import dataclass, replace

import cv2
import numpy as np

from .roll import Roll

STEP = 30               # how much the light has to change at the edge of a block (0..255)
HAZE = 40               # light below this is just the background: nothing to subtract
_SOFT = 3               # rows an edge may take: they are left out of the comparison
_STEADY = 3             # rows that have to be bright (or dark) on either side of them
_AGREE = 2              # rows by which the two scan lines may disagree about an edge
_CHUNK = 8192           # rows looked at in one go, to save memory


@dataclass
class Edges:
    """What moves down the lanes; every array is as large as the roll."""
    light: np.ndarray       # (rows, cols) uint8, the light of falling blocks only
    falling: np.ndarray     # (rows, cols) bool, where a block is: something came and hasn't left yet
    arrive: np.ndarray      # (rows, cols) uint8, how much brighter both lines get around a row
    leave: np.ndarray       # ... and how much darker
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


def _agreed_steps(roll: Roll) -> tuple[np.ndarray, np.ndarray]:
    """How much brighter, and how much darker, both scan lines get around every row."""
    looks = [look for look in (roll.activity, roll.confirm) if look is not None]
    arrive, leave = np.empty_like(roll.activity), np.empty_like(roll.activity)
    around = np.ones((2 * _AGREE + 1, 1), np.uint8)
    reach = _SOFT + _STEADY + _AGREE                    # rows on either side that have a say in it
    for first in range(0, roll.rows, _CHUNK):
        start = max(first - reach, 0)
        steps = [_steps(look[start:first + _CHUNK + reach]) for look in looks]
        for out, sides in zip((arrive, leave), zip(*steps)):
            felt = [cv2.dilate(side, around, borderType=cv2.BORDER_REPLICATE) for side in sides]
            out[first:first + _CHUNK] = np.minimum.reduce(felt)[first - start:][:_CHUNK]
    return arrive, leave


def follow(roll: Roll, evidence: np.ndarray) -> Edges:
    """Keep the part of ``evidence`` (the light both scan lines saw) that came down the lanes."""
    arrive, leave = _agreed_steps(roll)

    # An edge is felt for a few rows. A block is taken to be there from the
    # first row that feels it come until the last one that feels it go.
    arriving, leaving = arrive >= STEP, leave >= STEP
    begins, over = arriving.copy(), np.zeros_like(leaving)
    begins[1:] &= ~arriving[:-1]
    over[1:] = leaving[:-1] & ~leaving[1:]
    rows, cols = np.nonzero(begins | over)
    order = np.lexsort((rows, cols))                    # column by column
    rows, cols = rows[order], cols[order]
    goes = over[rows, cols]
    comes = ~goes | arriving[rows, cols]
    before = np.maximum(rows[:, None] - np.arange(8), 0)
    haze = evidence[before, cols[:, None]].min(axis=1)

    blocks = []                                         # column, first row, row after the last, haze
    column = first = -1
    behind = 0
    for row, col, coming, going, dim in zip(rows.tolist(), cols.tolist(), comes.tolist(), goes.tolist(), haze.tolist()):
        if col != column:
            if first >= 0:
                blocks.append((column, first, len(evidence), behind))
            column, first = col, -1
        if first < 0:
            if coming:
                first, behind = row, dim
        elif going:
            # Where the next block is felt already, there is just a gap of a few rows between the two.
            blocks.append((column, first, row - 2 if coming else row, behind))
            first = row + 1 if coming else -1
    if first >= 0:
        blocks.append((column, first, len(evidence), behind))

    # How bright blocks are, as a rule: a few rows after they came.
    fresh = evidence[3:][arrive[:-3] >= 2 * STEP]
    level = float(np.median(fresh)) if fresh.size else 255.0
    first_felt, at = np.nonzero(begins)
    step = arrive[np.minimum(first_felt[:, None] + np.arange(8), len(arrive) - 1), at[:, None]].max(axis=1)
    lit = evidence[np.minimum(first_felt + 10, len(evidence) - 1), at]
    share = step[lit >= 2 * STEP] / lit[lit >= 2 * STEP]
    sharp = float(np.median(share)) if share.size else 1.0
    light, falling = np.zeros_like(evidence), np.zeros(evidence.shape, dtype=bool)
    for column, first, last, behind in blocks:
        part = evidence[first:last, column]
        if behind >= HAZE:
            # A block hides the smoke behind it. Where it only half covers a
            # column, half of the smoke still shines through: without it, the
            # block's own share is spread out over the full range again.
            own = (part.astype(np.float32) - behind) * (level / max(level - behind, 0.25 * level))
            part = np.minimum(np.maximum(own, 0), part)
        light[first:last, column] = part
        falling[first:last, column] = True
    return Edges(light, falling, arrive, leave, sharp)


def follow_back(roll: Roll, evidence: np.ndarray) -> Edges:
    """The same backwards in time: the light that leaves with a step, whether it was seen to come or not."""
    turned = replace(roll, activity=roll.activity[::-1].copy(),
                     confirm=None if roll.confirm is None else roll.confirm[::-1].copy())
    back = follow(turned, evidence[::-1])
    return Edges(back.light[::-1], back.falling[::-1], arrive=back.leave[::-1], leave=back.arrive[::-1])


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
        sudden = _steps(look)[0] >= 2 * STEP
        return sudden.reshape(len(look), -1, roll.cols_per_white).sum(axis=2, dtype=np.float32)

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
