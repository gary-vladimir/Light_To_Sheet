"""
The marks beside the notes: how loud, and where the pedal goes down.

Both are read from what was heard (``src/listen.py``): how hard every note was
struck, and how long it rang on after its key was let go. A video without
sound gets no marks.

A page wants few of them. How loud a piece is, is written where it begins, and
again only where the level really changes and stays; a hairpin only under a
rise or a fall that takes its time. The pedal is written once for every
harmony, as pianists change it, and only where the notes show that it is held.

Loudness was measured against the piece itself (its middle is 80), so the
marks say how its parts compare, not how loud the room was.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np

#: The loudest velocity that is still called so.
_NAMES = ((58, "p"), (71, "mp"), (85, "mf"), (200, "f"))
_SHORTEST = 4               # bars a level must last to be one
_CHANGE = 40.0              # what a new level must explain: velocity × bars
_AUDIBLE = 9                # levels closer than this are one to the ear
_LONG_RISE, _LONGEST_RISE = 3, 8        # bars a hairpin takes
_FAR_RISE = 15              # and how far the level must move meanwhile

_HELD, _LIFTED = 0.6, 0.3   # share of the silence after the keys that is filled with sound


@dataclass
class Struck:
    """What this module needs to know of a note, in ticks from the first bar line."""
    on: int
    off: int                # the key is let go
    sound: float            # the string falls silent
    pitch: int
    velocity: int
    left: bool              # by the left hand


@dataclass
class Marks:
    levels: list[tuple[int, str]] = field(default_factory=list)             # (tick, "p" | "mp" | "mf" | "f")
    hairpins: list[tuple[int, int, str]] = field(default_factory=list)      # (from, to, "crescendo" | "diminuendo")
    #: (down, up). Where one ends as the next begins, the pedal is changed.
    pedals: list[tuple[int, int]] = field(default_factory=list)


def read_marks(notes: list[Struck], harmonies: list[int], n_measures: int, measure_ticks: int) -> Marks:
    """All marks of a piece. ``harmonies`` are the ticks at which a new harmony begins."""
    marks = Marks()
    if not notes:
        return marks
    if len({n.velocity for n in notes}) > 1:
        marks.levels, marks.hairpins = _loudness(notes, n_measures, measure_ticks)
    if any(n.sound > n.off for n in notes):
        marks.pedals = _pedal(notes, harmonies, n_measures, measure_ticks)
    return marks


# ---------------------------------------------------------------------------
# How loud
# ---------------------------------------------------------------------------

def _loudness(notes: list[Struck], n_measures: int, measure_ticks: int,
              ) -> tuple[list[tuple[int, str]], list[tuple[int, int, str]]]:
    in_bar: list[list[int]] = [[] for _ in range(n_measures)]
    for n in notes:
        in_bar[min(n.on // measure_ticks, n_measures - 1)].append(n.velocity)
    level = np.array([float(np.median(bar)) if bar else 0.0 for bar in in_bar])
    weight = np.array([min(1.0, len(bar) / 4) for bar in in_bar])      # one note alone says little

    # Join what the ear would not tell apart, and what would get the same name.
    parts: list[list] = []                              # [first bar, bar after the last, level, name]
    for first, last, height in _stretches(level, weight):
        name = next(name for most, name in _NAMES if height < most)
        if parts and (name == parts[-1][3] or abs(height - parts[-1][2]) < _AUDIBLE):
            parts[-1][1] = last
        else:
            parts.append([first, last, height, name])

    def first_note(bar: int) -> int:
        return min(n.on for n in notes if n.on >= bar * measure_ticks)

    levels, hairpins = [], []
    for before, part in zip([None] + parts, parts):
        bar = part[0]
        rise = _rise(level, weight, before[0], bar, part[1]) if before else None
        if rise:
            hairpins.append((first_note(rise[0]), rise[1] * measure_ticks,
                             "crescendo" if part[2] > before[2] else "diminuendo"))
            bar = rise[1]
        levels.append((first_note(bar), part[3]))
    return levels, hairpins


def _middle(level: np.ndarray, weight: np.ndarray) -> float:
    """The weighted median: one accent does not move it."""
    order = np.argsort(level)
    so_far = np.cumsum(weight[order])
    return float(level[order][np.searchsorted(so_far, so_far[-1] / 2)]) if so_far[-1] else 0.0


def _stretches(level: np.ndarray, weight: np.ndarray) -> list[tuple[int, int, float]]:
    """Cut the bars into stretches of one level each, as few as explain what was heard."""
    n = len(level)
    best = [(0.0, 0, 0.0)] + [(np.inf, 0, 0.0)] * n     # up to bar i: (unexplained, last cut, level since)
    for b in range(1, n + 1):
        for a in range(b):
            if b - a < _SHORTEST and (a or b < n):
                continue
            height = _middle(level[a:b], weight[a:b])
            cost = best[a][0] + float((weight[a:b] * np.abs(level[a:b] - height)).sum()) + (_CHANGE if a else 0.0)
            if cost < best[b][0]:
                best[b] = (cost, a, height)
    out, b = [], n
    while b:
        _, a, height = best[b]
        out.insert(0, (a, b, height))
        b = a
    return out


def _rise(level: np.ndarray, weight: np.ndarray, a: int, turn: int, b: int) -> tuple[int, int] | None:
    """Does the level before bar ``turn`` slope into the one after it? The slope's first bar, and the bar it leads to."""
    def unexplained(first: int, arrived: int) -> tuple[np.ndarray, float]:
        """What a slope between two bars leaves unexplained in each bar, and how far it goes."""
        low = _middle(level[a:first], weight[a:first])
        high = _middle(level[arrived:b], weight[arrived:b])
        way = np.clip((np.arange(a, b) - first + 1) / (arrived - first + 1), 0, 1)
        return weight[a:b] * np.abs(level[a:b] - low - (high - low) * way), abs(high - low)

    step, _ = unexplained(turn, turn)
    found, most = None, 0.0
    for first in range(max(a + 1, turn - _LONGEST_RISE), turn + 1):
        for arrived in range(max(first + _LONG_RISE, turn), min(b - 1, turn + _LONGEST_RISE) + 1):
            slope, far = unexplained(first, arrived)
            here = slice(max(first - 1, a) - a, arrived + 1 - a)
            left = float(slope[here].sum())
            better = float(step[here].sum()) - left
            if far >= _FAR_RISE and better > max(left, far / 2, most):
                found, most = (first, arrived), better
    return found


# ---------------------------------------------------------------------------
# The pedal
# ---------------------------------------------------------------------------

def _pedal(notes: list[Struck], harmonies: list[int], n_measures: int, measure_ticks: int) -> list[tuple[int, int]]:
    """Where the pedal is down, one span per harmony, and no harmony longer than a bar.

    It is down where the strings go on sounding although their keys were let
    go, until the harmony ends or the same string is struck again. It goes
    down, and is changed within a bar, with a note of the left hand: that is
    the one it carries, and the one a reader looks at. A bar in which nothing
    is struck has no change of its own, since that would end what still sounds.
    """
    end = n_measures * measure_ticks
    bass = sorted({n.on for n in notes if n.left})
    strikes: dict[int, list[int]] = {}
    for n in sorted(notes, key=lambda n: n.on):
        strikes.setdefault(n.pitch % 12, []).append(n.on)

    edges = sorted({bar * measure_ticks for bar in range(n_measures)} | (set(harmonies) & set(bass)))
    edges = [a for a, b in zip(edges, edges[1:] + [end]) if any(a <= n.on < b for n in notes)] + [end]
    spans = list(zip(edges, edges[1:]))
    down: list[bool] = []
    for a, b in spans:
        b = min(b, _next_bar(a, measure_ticks))         # the silence of a bar without notes tells nothing
        gap = filled = 0.0
        for n in notes:
            if a <= n.on < b:
                until = next((on for on in strikes[n.pitch % 12] if n.on < on < b and on >= n.off), b)
                gap += max(until - n.off, 0)
                filled += max(min(n.sound, until) - n.off, 0)
        before = bool(down) and down[-1]
        # Where the fingers hold everything themselves, the pedal stays as it was.
        down.append(filled / gap >= (_LIFTED if before else _HELD) if gap >= (b - a) / 4 else before)

    # One bar that differs from both its neighbours is more likely misheard than
    # played: first mend such holes in the pedal, then drop such scraps of it.
    for scrap in (False, True):
        for i, j in _runs(down):
            if down[i] == scrap and spans[j - 1][1] - spans[i][0] <= measure_ticks and (scrap or 0 < i and j < len(down)):
                down[i:j] = [not scrap] * (j - i)

    found = []
    for i, j in _runs(down):
        run = spans[i:j] if down[i] else []
        while run and not any(run[0][0] <= on < run[0][1] for on in bass):
            run = run[1:]
        if run:
            run[0] = (next(on for on in bass if on >= run[0][0]), run[0][1])
        for a, b in run:
            # In the bars without notes behind it, it is down as long as there is something to hear.
            last = max(n.sound for n in notes if a <= n.on < b)
            found.append((a, min(b, _next_bar(max(a, math.ceil(last) - 1), measure_ticks))))
    return found


def _next_bar(tick: int, measure_ticks: int) -> int:
    """Where the bar ends that this tick is in."""
    return (tick // measure_ticks + 1) * measure_ticks


def _runs(states: list[bool]) -> list[tuple[int, int]]:
    """Where equal neighbours begin and end: [False, True, True] -> [(0, 1), (1, 3)]."""
    cuts = [i for i in range(1, len(states)) if states[i] != states[i - 1]]
    return list(zip([0] + cuts, cuts + [len(states)])) if states else []
