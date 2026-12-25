"""
Read notes off the piano roll.

Each row of the roll is a horizontal slice through the falling blocks at one
instant. The question per row is: *which keys are sounding?* The catch is
geometry — a white-key block spans its whole key, while a black-key block
straddles the boundary between two white keys and may be as wide as a white
one. Looking at one key's lane in isolation therefore sees its neighbours.

So every row is explained jointly: we look for the smallest set of blocks
whose known footprints best reproduce the observed activity. Because a block
only overlaps its immediate neighbours, the optimum is found exactly with a
short dynamic program along the keyboard.

Rows are then chained in time into notes, repeated notes are split at the
seam between their blocks, and each note keeps the colour it was drawn in.

Only light that came down the lanes counts (see ``edges.py``), so smoke, glow
and titles make no notes. Where smoke is so thick that a block can hardly be
told from it, the reader says so: a note that was read on thin evidence is
marked ``unsure``, and a block that only shows on one of the scan lines, or
only when it leaves, isn't a note but a doubt for people to look at.

Many videos print the notes' names on the blocks, and in some the blocks are
mere outlines. All that is left of a block then are its two sides, but that is
enough: light along both sides of a lane, with none beyond one of them, can
only be that key's block.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Callable, Iterator

import cv2
import numpy as np

from .edges import Edges, Steps, chunks, follow, follow_back
from .keyboard import KeyboardLayout
from .lanes import LaneFit, bend_roll, fit_lanes
from .roll import Roll

# Cost of switching a key on, in "columns of unexplained activity". A block is
# only added when it explains more than this. Black keys get a lower bar: the
# only evidence for a black-key block hiding behind its white neighbour is the
# thin sliver poking out across the key boundary — and a white block's blur
# alone can never produce that, because the footprint model would then have to
# claim a full column that is mostly dark.
WHITE_PENALTY = 1.0
BLACK_PENALTY = 0.45

MIN_NOTE_SECONDS = 0.035   # anything shorter is a sparkle, not a note
MIN_DOUBT_SECONDS = 0.07   # anything shorter isn't worth asking about
MAX_SEAM_SECONDS = 0.045   # a gap longer than this is a rest, not a seam

# How much of a block's light has to come and go with it. On a plain background
# that is nearly all; what the block hides, or shares with its neighbours, isn't.
CLEAR = 0.6                # surely a block
THIN = 0.45                # below this at both ends, someone should have a look
FAINT = 0.25               # below this, nothing came or went
SHARP = 0.75               # how much comes at the edge of a sharp block; if edges are softer, less will do above


@dataclass
class Note:
    midi: int
    start: float          # seconds, video time at which the note is struck
    end: float            # seconds
    color: tuple[int, int, int] = (255, 255, 255)   # RGB as drawn in the video
    hand: str = "R"       # "L" or "R"
    track: int = 0        # colour group (0-based)
    velocity: int = 80
    id: int = -1          # position among the detected notes; -1 until numbered
    ring: float = 0.0     # seconds it goes on sounding after the key is let go (pedal)
    unsure: bool = False  # it may not be a note at all: worth a look
    why: str = ""         # what makes it doubtful, in a few words for people

    @property
    def duration(self) -> float:
        return self.end - self.start

    def to_dict(self) -> dict:
        out = {
            "midi": self.midi,
            "start": round(self.start, 4),
            "end": round(self.end, 4),
            "hand": self.hand,
            "track": self.track,
            "color": "#%02x%02x%02x" % self.color,
        }
        if self.velocity != 80:
            out["velocity"] = self.velocity
        if self.ring > 0:
            out["ring"] = round(self.ring, 2)
        if self.unsure:
            out["unsure"] = True
            if self.why:
                out["why"] = self.why
        if self.id >= 0:
            out["id"] = self.id
        return out


@dataclass
class _BlockShape:
    white_margin: float         # gap between a white block and its key edge (white units);
                                # negative when blocks are drawn wider than their key
    black_half: float           # half-width of a black-key block (white units)
    black_offset: float = 1.0   # how much of the keys' off-centre placement the blocks copy

    def black_center(self, layout: KeyboardLayout, boundary: int) -> float:
        return boundary + self.black_offset * (layout.black_center(boundary) - boundary)


def _thresholds(activity: np.ndarray) -> tuple[float, float]:
    """Activity levels separating background noise from a drawn block."""
    # The median of what is brighter than 60, counted level by level: in a long video it is millions of values.
    counts = sum(np.bincount(activity[rows].ravel(), minlength=256) for rows, _, _ in chunks(len(activity)))
    counts[:61] = 0
    below, strong = np.cumsum(counts), int(counts.sum())
    middle = [int(np.searchsorted(below, place, side="right")) for place in ((strong - 1) // 2, strong // 2)]
    level = sum(middle) / 2 if strong else 120.0
    lo = max(40.0, 0.22 * level)
    hi = max(lo + 25.0, 0.42 * level)
    return lo, hi


def _coverage(lo, hi, cols: int) -> np.ndarray:
    """Fraction of each of ``cols`` unit-wide cells covered by the interval [lo, hi], or by many of them ``(n, 1)``."""
    left = np.arange(cols, dtype=np.float64)
    return np.maximum(np.minimum(np.minimum(hi, left + 1) - np.maximum(lo, left), 1.0), 0.0)


def _footprints(layout: KeyboardLayout, shape: _BlockShape, s: int) -> np.ndarray:
    """Predicted coverage of each white span for the 32 on/off combinations.

    Returns ``(n_white, 32, s)`` where the combination index is
    ``16*previous_white + 8*left_black + 4*white + 2*right_black + next_white``.
    The neighbouring white keys matter when blocks are drawn (or glow) wider
    than their key: ``white_margin`` is then negative.
    """
    n = layout.n_white
    m = shape.white_margin * s
    parts = np.zeros((n, 5, s), dtype=np.float32)
    parts[:, 0] = _coverage(m - s, -m, s)             # the block one key to the left, seen from here
    parts[:, 2] = _coverage(m, s - m, s)
    parts[:, 4] = _coverage(s + m, 2 * s - m, s)
    black = [b for b in range(n + 1) if layout.has_black_at(b)]
    centers = np.array([shape.black_center(layout, b) for b in black])
    for slot, span in ((1, np.array(black, dtype=int)), (3, np.array(black, dtype=int) - 1)):
        inside = (span >= 0) & (span < n)
        c = (centers[inside] - span[inside])[:, None] * s
        parts[span[inside], slot] = _coverage(c - shape.black_half * s, c + shape.black_half * s, s)
    on = (np.arange(32)[:, None] >> np.arange(4, -1, -1)) & 1             # (combination, block)
    return (parts[:, None] * on[:, :, None].astype(np.float32)).max(axis=2)


def _explain_rows(
    soft: np.ndarray, layout: KeyboardLayout, footprints: np.ndarray,
    col_weight: np.ndarray, white_penalty: float, black_penalty: float, cost_only: bool = False,
) -> tuple[np.ndarray, np.ndarray] | np.ndarray:
    """Per-row optimal on/off state of every key.

    ``soft`` is ``(rows, cols)`` in [0, 1]. ``col_weight`` says how much each
    column counts, for all rows ``(cols,)`` or for each ``(rows, cols)``.
    Returns boolean arrays ``(white_on[rows, n_white], black_on[rows, n_white
    + 1])`` where the black array is indexed by boundary. With ``cost_only``,
    returns instead how badly each row is explained even by the best answer.
    """
    n_rows = soft.shape[0]
    n_white, _, s = footprints.shape
    a = soft.reshape(n_rows, n_white, s)
    w = np.broadcast_to(col_weight, soft.shape).reshape(n_rows, n_white, s)
    squares = footprints ** 2

    inf = np.float32(1e9)
    # What is known on entering white span i: (white i-1, black i, white i).
    state = np.full((n_rows, 2, 2, 2), inf, dtype=np.float32)
    state[:, 0, 0, 0] = 0.0
    state[:, 0, 0, 1] = white_penalty
    back = np.zeros((n_white, n_rows, 2, 2, 2), dtype=np.int8)
    for i in range(n_white):
        # cost[r, combo] = sum_x w * (a - f)^2
        wa = w[:, i] * a[:, i]
        cost = (wa * a[:, i]).sum(axis=1)[:, None] - 2.0 * (wa @ footprints[i].T) + w[:, i] @ squares[i].T
        total = state[:, :, :, :, None, None] + cost.reshape(n_rows, 2, 2, 2, 2, 2)
        # -> (rows, [white i-1, black i], white i, black i+1, white i+1)
        flat = total.reshape(n_rows, 4, 2, 2, 2)
        back[i] = flat.argmin(axis=1)
        state = flat.min(axis=1)
        state[:, :, 1, :] += black_penalty if layout.has_black_at(i + 1) else inf
        state[:, :, :, 1] += white_penalty if i + 1 < n_white else inf

    final = state.reshape(n_rows, 8)
    if cost_only:
        return final.min(axis=1)
    white_on = np.zeros((n_rows, n_white), dtype=bool)
    black_on = np.zeros((n_rows, n_white + 1), dtype=bool)
    rows = np.arange(n_rows)
    best = final.argmin(axis=1)
    here, right, after = best // 4, (best // 2) % 2, best % 2
    for i in range(n_white - 1, -1, -1):
        white_on[:, i] = here.astype(bool)
        black_on[:, i + 1] = right.astype(bool)
        choice = back[i][rows, here, right, after]              # 2 * white i-1 + black i
        here, right, after = choice // 2, choice % 2, here
    return white_on, black_on


def _runs(mask: np.ndarray) -> list[tuple[int, int]]:
    padded = np.concatenate(([False], mask, [False]))
    edges = np.flatnonzero(padded[1:] != padded[:-1])
    return list(zip(edges[0::2].tolist(), edges[1::2].tolist()))


def _unplayable_rows(
    white_on: np.ndarray, black_on: np.ndarray, layout: KeyboardLayout, rows_per_second: float,
) -> np.ndarray:
    """Rows that cannot be piano music: title cards, logos, intro animations.

    Anything drawn over the lanes is dutifully "explained" as a wall of keys.
    No pianist plays more than a dozen keys at once, nor five neighbouring
    semitones together, so such rows (and a short margin around them) are
    discarded.
    """
    n_rows = white_on.shape[0]
    # Keys in pitch order -> boolean matrix (rows, keys).
    columns = [black_on[:, k.index] if k.is_black else white_on[:, k.index] for k in layout.keys]
    keys_on = np.stack(columns, axis=1)
    count = keys_on.sum(axis=1)

    # Longest run of adjacent keys per row, via a running counter along pitch.
    run = np.zeros(n_rows, dtype=np.int16)
    longest = np.zeros(n_rows, dtype=np.int16)
    for j in range(keys_on.shape[1]):
        run = np.where(keys_on[:, j], run + 1, 0)
        np.maximum(longest, run, out=longest)

    bad = (count > 12) | (longest >= 5)
    if not bad.any():
        return bad
    # Widen each bad stretch a little so its ragged edges go too.
    margin = max(1, int(round(0.12 * rows_per_second)))
    kernel = np.ones(2 * margin + 1, dtype=np.float32)
    return np.convolve(bad.astype(np.float32), kernel, mode="same") > 0


@dataclass
class _Lane:
    """Roll columns belonging to one key."""
    core: slice       # where only this key's block can be (colour, timing)
    left: slice       # outer edge columns of the block
    right: slice
    foot: slice       # every column the block covers
    visible: bool     # False when the key lies outside the frame


def _lane(key, layout: KeyboardLayout, shape: _BlockShape, s: int, col_weight: np.ndarray) -> _Lane:
    total = layout.n_white * s

    def cols(lo_u: float, hi_u: float) -> slice:
        c0 = int(np.clip(round(lo_u * s), 0, total - 1))
        c1 = int(np.clip(round(hi_u * s), c0 + 1, total))
        return slice(c0, c1)

    if key.is_black:
        c, h = shape.black_center(layout, key.index), shape.black_half
        core = cols(c - 0.15, c + 0.15)
        left = cols(c - h, c - h + 0.22)
        right = cols(c + h - 0.22, c + h)
        foot = cols(c - h, c + h)
    else:
        i = key.index
        # The part of the white key no black-key block can reach.
        core = cols(i + (0.36 if layout.has_black_at(i) else 0.1),
                    i + (0.64 if layout.has_black_at(i + 1) else 0.9))
        left = cols(i + 0.02, i + 0.25)
        right = cols(i + 0.75, i + 0.98)
        foot = cols(i, i + 1)
    return _Lane(core=core, left=left, right=right, foot=foot,
                 visible=bool(col_weight[core].mean() >= 0.5))


def _spans(key, n_white: int) -> list[tuple[int, int]]:
    """The white keys' widths a key's block lies in, and its number in the footprints there."""
    spans = [(key.index - 1, 2), (key.index, 8)] if key.is_black else [(key.index, 4)]
    return [(span, bit) for span, bit in spans if 0 <= span < n_white]


def _outline(key, footprints: np.ndarray) -> list[slice]:
    """Five groups of columns: beside a key's block, along its left side, inside it, along its right side, beside it."""
    n_white, _, s = footprints.shape
    block = [span * s + column for span, bit in _spans(key, n_white)
             for column in np.flatnonzero(footprints[span, bit] >= 0.5)]
    first, last = int(block[0]), int(block[-1]) + 1
    side = 2 if last - first >= 6 else 1
    return [slice(max(first - 2, 0), first), slice(first, first + side), slice(first + 1, max(last - 1, first + 1)),
            slice(last - side, last), slice(last, min(last + 2, n_white * s))]


def _fill_holes(light: np.ndarray, outlines: list[list[slice]], lo: float, hi: float) -> None:
    """Light up what is dark inside the blocks, in place: names printed on them, or all of it if they are outlines.

    Where a lane is lit along both of its sides, and dark beyond one of them,
    there is that key's block: no other one, nor any two, would look like
    that. So whatever is dark in between is inside it.
    """
    for rows, _, _ in chunks(len(light)):
        part = light[rows]
        for before, left, inside, right, after in outlines:
            sides = np.minimum(part[:, left].max(axis=1), part[:, right].max(axis=1))
            lit = np.flatnonzero(sides >= hi)
            if not len(lit) or inside.start == inside.stop:
                continue
            level = sides[lit]
            hole = part[lit, inside].min(axis=1) < 0.6 * level          # the rest is just a pattern on the block
            # At its rounded front, half a block is dim as well: beyond the side it has to be really dark.
            # Beyond the edge of the picture there is nothing, either.
            alone = [part[lit, beside].min(axis=1) < np.minimum(lo, 0.25 * level) if beside.start < beside.stop else True
                     for beside in (before, after)]
            lit = lit[hole & np.logical_or(*alone)]
            part[lit, inside] = np.maximum(part[lit, inside], sides[lit, None])


def _agreed(roll: Roll) -> np.ndarray:
    """Activity that both scan lines saw.

    The light of landing notes splashes up as far as the lower scan line and
    clings to the front of the next block, or fills the gap before it. The
    upper line is out of its reach. A block crosses both, so what counts is
    the lesser of the two sightings (give or take a couple of rows, because
    the lines sample a block's soft edge at different phases).
    """
    if roll.confirm is None:
        return roll.activity
    seen = np.empty_like(roll.activity)
    for wide, wanted, here in chunks(roll.rows, reach=2):
        np.minimum(roll.activity[here], _nearby(roll.confirm[wide])[wanted], out=seen[here])
    return seen


def _nearby(look: np.ndarray) -> np.ndarray:
    """The brightest that each column gets within two rows."""
    return cv2.dilate(look, np.ones((5, 1), np.uint8), borderType=cv2.BORDER_REPLICATE)


def detect_notes(roll: Roll, layout: KeyboardLayout) -> tuple[list[Note], list[Note], dict, Roll]:
    """Turn the roll into a list of notes (hands not yet assigned).

    Also returns what was left out although it may well be a note, some
    statistics, and the roll with its lanes moved to where the blocks turned
    out to be (see ``lanes.py``). That is done in place: the roll of a long
    video takes hundreds of megabytes, and there is no room for a second one.
    """
    seen = _agreed(roll)
    edges = follow(roll, seen)
    lo, hi = _thresholds(edges.light)
    # Where the blocks are, and how wide, is measured on whole blocks: the usual width will do to fill them.
    usual = _footprints(layout, _BlockShape(LaneFit.white_margin, LaneFit.black_half), roll.cols_per_white)
    _fill_holes(edges.light, [_outline(key, usual) for key in layout.keys], lo, hi)
    fit = fit_lanes(roll, layout, edges.light, lo, hi)
    if fit.moved:
        del seen, edges
        roll = bend_roll(roll, layout, fit)
        seen = _agreed(roll)
        edges = follow(roll, seen)

    shape = _BlockShape(fit.white_margin, fit.black_half, fit.black_offset)
    reader = _Reader(layout, shape, roll, lo, hi, edges.sharp)
    blocks, busy = reader.read(roll, edges, seen)
    usual = _usual_light(blocks)
    real = [b for b in blocks if b.arrived and not b.is_shine(usual) and not b.is_crack]
    notes, rattles = _drop_rattles([b.note for b in real])
    notes.sort(key=lambda n: (n.start, n.midi))
    notes, strays = _drop_strays(notes)

    doubtful = [b for b in blocks if b.only_left] + _look_again(reader, roll, edges, seen, busy)
    maybe = _worth_asking([b for b in doubtful if not (b.in_company and b.light < 0.75 * usual[b.is_black])], notes)
    for b in real:
        if b.is_thin:
            b.note.unsure, b.note.why = True, "Hard to make out in the smoke"
    stats = {
        "threshold": [round(lo, 1), round(hi, 1)],
        "lanes": fit.to_dict(layout.n_white),
        "discarded_seconds": round(float(busy.sum()) / roll.rows_per_second, 2),
        "not_scrolling": len(blocks) - len(real),
        "rattles": rattles,
        "strays": strays,
    }
    return notes, maybe, stats, roll


def _look_again(reader: _Reader, roll: Roll, edges: Edges, seen: np.ndarray, busy: np.ndarray) -> list[_Block]:
    """Blocks that something bright hides from one of the scan lines, or at their beginning.

    They can only be where there is light as bright as a block, several
    columns wide, that wasn't seen to come down the lanes. Rows that are too
    ``busy`` to be music stay out of it.
    """
    if roll.confirm is None:
        return []
    stray = np.concatenate([reader.stray(edges.light[rows], seen[rows]).sum(axis=1) >= 3
                            for rows, _, _ in chunks(roll.rows)])
    near = np.convolve(stray & ~busy, np.ones(int(roll.rows_per_second)), mode="same") > 0.5
    found: list[_Block] = []
    for first, last in _runs(near):
        part, lit, skip = roll.part(first, last), seen[first:last], busy[first:last]
        for look, other in ((part.activity, part.confirm), (part.confirm, part.activity)):
            # Where the other line is dark there is no block. Where it is lit, it may just be covered.
            alone = follow(replace(part, activity=look, confirm=None), look)
            for wide, wanted, here in chunks(part.rows, reach=2):
                alone.light[here][_nearby(other[wide])[wanted] < reader.hi] = 1
            alone.light[skip] = 0
            found += [b for b in reader.read(part, alone, look)[0] if b.clear_ends and min(b.came, b.left) >= THIN]
        leaving = follow_back(part, lit)
        leaving.light[skip] = 0
        found += [b for b in reader.read(part, leaving, lit)[0] if b.only_left]
    return found


def _worth_asking(doubtful: list[_Block], notes: list[Note]) -> list[Note]:
    """The blocks to ask about, in order of time: none twice, none that is a note already or far from the music."""
    taken: list[Note] = list(notes)
    maybe: list[Note] = []
    for block in sorted(doubtful, key=lambda b: -min(b.came, b.left)):
        note = block.note
        if note.duration < MIN_DOUBT_SECONDS:
            continue
        if not notes or not notes[0].start - 2.5 < note.start < notes[-1].end + 2.5:
            continue
        near = [n for n in taken if n.midi == note.midi
                and n.start < note.end + MAX_SEAM_SECONDS and note.start < n.end + MAX_SEAM_SECONDS]
        if len(near) > 1 or any(n.start < note.end and note.start < n.end for n in near):
            continue                    # it is a note already, or just the gap between two
        note.why = "Half hidden by smoke" if block.came >= FAINT else "Its beginning is hidden by smoke"
        taken.append(note)
        maybe.append(note)
    return sorted(maybe, key=lambda n: (n.start, n.midi))


@dataclass
class _Block:
    """Something that was read as a note, and what speaks for it."""
    note: Note
    is_black: bool
    came: float         # how much of its light came at its start, and left at its end (0..1)
    left: float
    clear_ends: bool    # both could be judged: the blocks beside it weren't in the way
    light: float        # how bright it is where nothing else shines, without the smoke behind it
    touches: bool       # it follows another block of its key without a rest
    company: float      # for how much of its time there is a block right beside it (0..1)
    tiny: bool          # shorter than notes usually are

    @property
    def arrived(self) -> bool:
        """Whether it came down the lane, as every block does."""
        return self.touches or self.came >= FAINT

    @property
    def in_company(self) -> bool:
        """Whether there is a block right beside it nearly all the while."""
        return self.company > 0.8

    @property
    def only_left(self) -> bool:
        """Whether it was seen to go, but not to come. In company that takes more to be believed."""
        return not self.arrived and self.left >= (THIN if self.in_company else FAINT)

    @property
    def is_thin(self) -> bool:
        """Whether little speaks for it."""
        return not self.touches and max(self.came, self.left) < THIN

    @property
    def is_crack(self) -> bool:
        """Whether it is only what the end of one block leaves open beside another.

        That is very short, and the two hide where it would begin or end.
        """
        return self.is_thin and self.in_company and not self.clear_ends and self.note.duration < MIN_DOUBT_SECONDS

    def is_shine(self, usual: dict[bool, float]) -> bool:
        """Whether it is only the edge of the block beside it, shining on smoke.

        That comes and goes with the block, but its light is much weaker than
        that of other blocks on such keys.
        """
        return (self.in_company and not self.touches and self.light < 0.55 * usual[self.is_black]
                and (self.tiny or max(self.came, self.left) < CLEAR))


def _usual_light(blocks: list[_Block]) -> dict[bool, float]:
    """How bright blocks on white and on black keys are, judged by those that are beyond doubt."""
    usual = {}
    for black in (False, True):
        lights = [b.light for b in blocks if b.is_black == black and max(b.came, b.left) >= CLEAR]
        usual[black] = float(np.percentile(lights, 75)) if lights else 0.0
    return usual


class _Reader:
    """Reads blocks off the light in a roll, once it is known where the lanes are and how bright blocks are."""

    def __init__(self, layout: KeyboardLayout, shape: _BlockShape, roll: Roll, lo: float, hi: float,
                 sharp: float) -> None:
        s = roll.cols_per_white
        self.layout, self.lo, self.hi = layout, lo, hi
        self.sharp = min(1.0, sharp / SHARP)
        self.footprints = _footprints(layout, shape, s)
        self.weight = roll.coverage if roll.coverage is not None else np.ones(layout.n_white * s, np.float32)
        self.lanes = [(key, _lane(key, layout, shape, s, self.weight)) for key in layout.keys]
        self.outlines = [_outline(key, self.footprints) for key in layout.keys]

    def _keys_on(
        self, light: np.ndarray, seen: np.ndarray, rows_per_second: float,
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Which white and which black keys sound in every row, and which rows can't be music."""
        n_rows, n_white = len(light), self.layout.n_white
        white_on = np.zeros((n_rows, n_white), dtype=bool)
        black_on = np.zeros((n_rows, n_white + 1), dtype=bool)
        busy = np.zeros(n_rows, dtype=bool)
        lit = np.flatnonzero(np.concatenate([(light[part] >= (self.lo + self.hi) / 2).any(axis=1)
                                             for part, _, _ in chunks(n_rows)]))    # no key is on in the other rows
        for at in range(0, len(lit), 4096):
            rows = lit[at:at + 4096]
            soft = np.clip((light[rows].astype(np.float32) - self.lo) / (self.hi - self.lo), 0.0, 1.0)
            # A flash or fade lights up the whole width at once; no chord does.
            busy[rows] = (soft > 0.5).mean(axis=1) > 0.4
            unknown = self.stray(light[rows], seen[rows])
            weight = np.where(unknown, np.float32(0), self.weight) if unknown.any() else self.weight
            white_on[rows], black_on[rows] = _explain_rows(
                soft, self.layout, self.footprints, weight, white_penalty=WHITE_PENALTY, black_penalty=BLACK_PENALTY)
        busy |= _unplayable_rows(white_on, black_on, self.layout, rows_per_second)
        white_on[busy] = False
        black_on[busy] = False
        return white_on, black_on, busy

    def stray(self, light: np.ndarray, seen: np.ndarray) -> np.ndarray:
        """Where it is as bright as a block, but nothing came down the lane.

        There may be a block in it or not, so these places don't count when rows are explained.
        """
        return (seen >= self.hi) & (light == 0)

    def read(self, roll: Roll, edges: Edges, seen: np.ndarray) -> tuple[list[_Block], np.ndarray]:
        """Every block in the light that falls, and the rows that were skipped because they can't be music.

        ``seen`` is all the light there is, whether it falls or not.
        """
        n_rows = len(seen)
        _fill_holes(edges.light, self.outlines, self.lo, self.hi)
        white_on, black_on, busy = self._keys_on(edges.light, seen, roll.rows_per_second)
        cores = {key.midi: lane.core for key, lane in self.lanes}
        own = _OwnColumns(white_on, black_on, self.footprints, cores, self.sharp)
        min_rows = max(2, int(round(MIN_NOTE_SECONDS * roll.rows_per_second)))
        max_seam = max(4, int(round(MAX_SEAM_SECONDS * roll.rows_per_second)))

        blocks: list[_Block] = []
        for key, lane in self.lanes:
            on = black_on[:, key.index] if key.is_black else white_on[:, key.index]
            if not on.any() or not lane.visible:
                continue

            def light(cols, first: int, last: int) -> np.ndarray:
                """How bright the lane is, row by row."""
                rows = slice(first, last)
                falling, all_light = edges.light[rows][:, cols], seen[rows][:, cols]
                # Where a block passes over another one's end, some of its columns were lit before it came.
                covered = self.stray(falling, all_light) & on[rows, None]
                return np.where(covered, all_light, falling).mean(axis=1)

            def edge(a: int, b: int, direction: int, limit: int) -> float:
                """Where a block really starts (-1) or ends (+1), judged by what only it lights up."""
                row = a if direction < 0 else b
                first, last = max(row - 40, 0), min(row + 40, n_rows)
                profile = light(own.middle(key, row), first, last)
                return first + _refine_edge(profile, max(a - first, 0), min(b, last) - first, direction, limit - first)

            def colour(first: int, last: int) -> tuple[int, int, int]:
                """What colour a block is in its middle, or if that is dark, where it is lit."""
                pixels, bright = roll.rgb[first:last, lane.core], seen[first:last, lane.core]
                if np.median(bright) < self.hi:
                    lit = seen[first:last, lane.foot] >= self.hi
                    pixels = roll.rgb[first:last, lane.foot][lit] if lit.any() else pixels
                blue, green, red = np.median(pixels.reshape(-1, 3), axis=0)
                return int(red), int(green), int(blue)

            previous_end = 0
            arrived_until = -10 ** 9            # end row of the last run on this key that came down the lane
            for r0, r1 in _steady_runs(on, lambda first, last: light(lane.foot, first, last)):
                came = own.change(edges.arrive, seen, key, r0, r0, min(r0 + 12, r1))
                left = own.change(edges.leave, seen, key, r1, max(r1 - 12, r0), r1)
                clear_ends = came is not None and left is not None
                if came is None and left is None:
                    # At least it has to be seen on its own in between.
                    came = left = THIN if own.of(key, (r0 + r1) // 2)[1].any() else 0.0
                # Where only one end can be judged, it speaks for both.
                came = left if came is None else came
                left = came if left is None else left
                # What follows a block across a seam-sized gap is its repeat; the
                # second line may not resolve so thin a gap.
                touches = r0 - arrived_until <= max_seam + 1
                hidden = came < FAINT and not touches
                if hidden:
                    r0 += _faint_rise(edges.arrive[r0:max(r1 - min_rows, r0), own.alone(key, r0)])
                else:
                    arrived_until = r1
                bright = own.level(edges.light, key, r0, r1)
                # It is brighter than it was seen only where a hole was filled.
                filled = (edges.light[r0:r1, lane.core] > np.maximum(seen[r0:r1, lane.core], 1)).any(axis=1)
                pieces = _split_at_seams(roll.rgb[r0:r1], light(lane.core, r0, r1), seen[r0:r1], edges.light[r0:r1], filled,
                                         lane, r0, max_seam, lambda row: own.sides(key, row))
                # Something very short is only a note when both of its edges are beyond doubt.
                shortest = 3 if len(pieces) == 1 and min(came, left) >= CLEAR else min_rows
                for index, (a, b) in enumerate(pieces):
                    if b - a < shortest:
                        continue
                    # Only the outer ends of a run border on background; ends that
                    # sit on a seam are already exact.
                    start = edge(a, b, -1, previous_end) if index == 0 and not hidden else float(a)
                    end = edge(a, b, +1, n_rows) if index == len(pieces) - 1 else float(b)
                    note = Note(midi=key.midi, start=roll.row_time(start), end=roll.row_time(end), color=colour(a, b))
                    blocks.append(_Block(note, key.is_black, came, left, clear_ends, bright, touches,
                                         own.company(key, r0, r1), b - a < min_rows))
                    previous_end = b
        return blocks, busy


class _OwnColumns:
    """The columns of the roll that show one key's block and nothing of the blocks beside it."""

    def __init__(self, white_on: np.ndarray, black_on: np.ndarray, footprints: np.ndarray, cores: dict[int, slice],
                 sharp: float) -> None:
        self.white_on, self.black_on, self.footprints = white_on, black_on, footprints
        self.cores, self.sharp = cores, sharp
        self.n_white, _, self.s = footprints.shape

    def _reaching(self, span: int) -> Iterator[tuple[int, np.ndarray]]:
        """The keys whose blocks reach into a white key's width, numbered like the footprints, and the rows they are on."""
        for bit, keys, index in ((16, self.white_on, span - 1), (8, self.black_on, span), (4, self.white_on, span),
                                 (2, self.black_on, span + 1), (1, self.white_on, span + 1)):
            if 0 <= index < keys.shape[1]:
                yield bit, keys[:, index]

    def _around(self, span: int, row: int) -> int:
        """Which of these blocks are there around this row."""
        near = slice(max(row - 6, 0), row + 7)
        return sum(bit for bit, on in self._reaching(span) if on[near].any())

    def of(self, key, row: int) -> tuple[np.ndarray, np.ndarray]:
        """The columns of a key's block, and which of them are its own around ``row``."""
        columns, alone = [], []
        for span, bit in _spans(key, self.n_white):
            block = np.flatnonzero(self.footprints[span, bit] >= 0.5)
            columns.append(span * self.s + block)
            alone.append(self.footprints[span, self._around(span, row) & ~bit][block] <= 0.35)
        return np.concatenate(columns), np.concatenate(alone)

    def company(self, key, first: int, last: int) -> float:
        """For how much of the time between two rows there is a block right beside this one.

        All of it if there is one at both ends: what is printed on a block may interrupt it.
        """
        if all(any(self._around(span, row) & ~bit for span, bit in _spans(key, self.n_white)) for row in (first, last)):
            return 1.0
        others = [on[first:last] for span, own in _spans(key, self.n_white) for bit, on in self._reaching(span) if bit != own]
        return float(np.any(others, axis=0).mean())

    def sides(self, key, row: int) -> tuple[bool, bool]:
        """Whether a block's left and right edge can be seen."""
        _, alone = self.of(key, row)
        return bool(alone[0]), bool(alone[-1])

    def alone(self, key, row: int) -> np.ndarray:
        """The columns that show only this key's block around ``row``, or all of its columns if there are none."""
        columns, alone = self.of(key, row)
        return columns[alone] if alone.any() else columns

    def middle(self, key, row: int) -> np.ndarray:
        """Those of them in the middle of the block, if there are any.

        They tell best when it comes and goes: its corners may be rounded, and
        its sides aren't always exactly where the lane says.
        """
        columns = self.alone(key, row)
        middle = (columns >= self.cores[key.midi].start) & (columns < self.cores[key.midi].stop)
        return columns[middle] if middle.any() else columns

    def level(self, image: np.ndarray, key, first: int, last: int) -> float:
        """How bright a block is between two rows."""
        middle = slice(first, last) if last - first < 24 else slice(first, last, (last - first) // 12)
        return float(np.median(image[middle][:, self.alone(key, (first + last) // 2)]))

    def change(self, steps: Steps, seen: np.ndarray, key, row: int, first: int, last: int) -> float | None:
        """How much of the light of a block (rows ``first`` to ``last``) came or went at ``row``.

        None if that can't be told, because the blocks beside it are in the way.
        """
        def share_of(columns: np.ndarray) -> float:
            step = steps[max(row - 3, 0):row + 4, columns].max(axis=0).mean()
            return float(step) / max(float(np.median(seen[first:last, columns])), 40.0) / self.sharp

        share = max(share_of(self.middle(key, row)), share_of(self.alone(key, row)))    # letters may hide the middle
        return share if self.of(key, row)[1].any() or share >= CLEAR else None


def _drop_rattles(notes: list[Note]) -> tuple[list[Note], int]:
    """Remove machine-gun repeats of one key.

    The edge of a static graphic can flicker in and out of a lane many times
    a second. No pianist re-strikes a key faster than about twelve times a
    second, let alone for five strikes running.
    """
    by_key: dict[int, list[Note]] = {}
    for n in notes:
        by_key.setdefault(n.midi, []).append(n)
    drop: set[int] = set()
    for key_notes in by_key.values():
        key_notes.sort(key=lambda n: n.start)
        streak = [key_notes[0]]
        for prev, cur in zip(key_notes, key_notes[1:]):
            if cur.start - prev.start < 0.085:
                streak.append(cur)
            else:
                if len(streak) >= 5:
                    drop.update(id(n) for n in streak)
                streak = [cur]
        if len(streak) >= 5:
            drop.update(id(n) for n in streak)
    if not drop:
        return notes, 0
    return [n for n in notes if id(n) not in drop], len(drop)


def _drop_strays(notes: list[Note]) -> tuple[list[Note], int]:
    """Remove a few lone detections cut off from the music by a long silence.

    Intros and outros (logos, fades, end cards) sometimes leave one or two
    false notes seconds away from the performance. A handful of notes
    separated from everything else by more than 2.5 s of nothing is not part
    of the piece. ``notes`` must be sorted by start time.
    """
    if len(notes) < 12:
        return notes, 0
    limit = max(1, min(6, len(notes) // 20))
    gap = 2.5

    lead = 0
    reach = notes[0].end
    for i in range(1, limit + 1):
        if notes[i].start - reach >= gap:
            lead = i
        reach = max(reach, notes[i].end)

    tail = 0
    for i in range(1, limit + 1):
        cut = len(notes) - i
        before = max(n.end for n in notes[max(0, cut - 40):cut])
        if notes[cut].start - before >= gap:
            tail = i

    kept = notes[lead:len(notes) - tail] if tail else notes[lead:]
    return kept, lead + tail


def _steady_runs(on: np.ndarray, light: Callable[[int, int], np.ndarray]) -> list[tuple[int, int]]:
    """On-runs of one key, with flicker removed.

    The per-row decision can waver when something only half fills a key's
    footprint (the edge of a title, a glow). If the picture under the
    footprint (``light`` between two rows) did not actually dim during a short
    "off" stretch, the key never went off: the stretch is bridged. A real gap
    or seam always dims.
    """
    runs = _runs(on)
    if len(runs) < 2:
        return runs
    merged = [runs[0]]
    for r0, r1 in runs[1:]:
        p0, p1 = merged[-1]
        if r0 - p1 <= 6:
            level = float(np.median(light(p0, p1)))
            if level > 0 and float(light(p1, r0).min()) >= 0.8 * level:
                merged[-1] = (p0, r1)
                continue
        merged.append((r0, r1))
    return merged


def _faint_rise(arrive: np.ndarray) -> int:
    """The row where the light rises most, however little: a block that comes in smoke. 0 if it hardly rises."""
    rise = arrive.mean(axis=1)
    if len(rise) < 2 or rise.max() < 5:
        return 0
    # An edge is felt for a few rows on either side of it.
    a = b = int(np.argmax(rise))
    while b + 1 < len(rise) and rise[b + 1] >= 0.9 * rise[a]:
        b += 1
    return (a + b + 1) // 2


def _split_at_seams(
    rgb: np.ndarray, core_activity: np.ndarray, seen: np.ndarray, light: np.ndarray, filled: np.ndarray, lane: _Lane,
    r0: int, max_seam: int, sides: Callable[[int], tuple[bool, bool]],
) -> list[tuple[int, int]]:
    """Split one on-run where two blocks of the same key meet.

    Repeated notes are separate blocks with rounded ends. Even when the gap
    between them is thinner than one roll row, the block's outer edges change
    colour at the seam (to the background, or to whatever lies underneath)
    while the middle dims a little. A printed note name does the opposite: it
    darkens the middle, and at most one of the edges. ``sides`` tells whether
    the left and right edge can be seen around a row, or lie under a
    neighbour's block; where both can, both have to dim.

    Where a hole in a block was ``filled``, only its sides can tell. If that is
    most of it, it is a mere outline, whose colour says nothing about seams:
    there its ``light`` counts, as if there was something inside.
    """
    n = len(core_activity)
    r1 = r0 + n
    if n < 6:
        return [(r0, r1)]
    level = float(np.median(core_activity))
    if level <= 1:
        return [(r0, r1)]

    def deviation(cols: slice) -> np.ndarray:
        mean = rgb[:, cols].astype(np.float32).mean(axis=1)             # (n, 3)
        ref = np.median(mean, axis=0)
        return np.sqrt(((mean - ref) ** 2).sum(axis=1)) / level

    hollow = filled.mean() > 0.5
    left, right = deviation(lane.left), deviation(lane.right)
    middle = deviation(lane.core)
    seam = (np.maximum(left, right) >= 0.45) & (middle >= 0.07) & (not hollow)
    # Smoke, or the glow of the blocks, may fill a seam with light. What is left of it is a darker line right across.
    block = (light if hollow else seen)[:, lane.foot]
    whole = cv2.morphologyEx(block, cv2.MORPH_CLOSE, np.ones((2 * max_seam + 1, 1), np.uint8),
                             borderType=cv2.BORDER_REPLICATE)
    line = ((block <= 0.85 * whole) | (whole < 0.5 * level)).all(axis=1) & (whole.max(axis=1) >= 0.5 * level)
    seam |= line
    if hollow:                                  # where two outlines meet, only their sides stop, however thin the gap is
        edges = [light[:, cols].mean(axis=1) for cols in (lane.left, lane.right)]
        seam |= np.all([edge <= 0.6 * np.median(edge) for edge in edges], axis=0)
    seam[:2] = False
    seam[-2:] = False
    if not seam.any():
        return [(r0, r1)]

    def dims(cols: slice, d0: int, d1: int) -> bool:
        edge = seen[max(d0 - 6, 0):d1 + 6, cols].mean(axis=1)
        d0, d1 = d0 - max(d0 - 6, 0), d1 - max(d0 - 6, 0)
        return bool(edge[max(d0 - 1, 0):d1 + 1].min() <= 0.75 * min(np.median(edge[:d0]), np.median(edge[d1:])))

    pieces: list[tuple[int, int]] = []
    start = 0
    for d0, d1 in _runs(seam):
        if d0 - start < 3 or n - d1 < 3:
            continue
        # The bright front of the next block, or its outline, stands out as well: the seam is the darker part before it.
        core = core_activity[d0:d1]
        dark = _runs(core <= max(1.1 * level, 1.25 * core.min()))[0]
        d0, d1 = d0 + dark[0], d0 + dark[1]
        across = (line & ~filled)[d0:d1].any()
        if d1 - d0 > (2 * max_seam if across else max_seam):
            continue                      # too long to be a seam; leave it alone
        if not across:
            visible = [cols for cols, there in zip((lane.left, lane.right), sides(r0 + (d0 + d1) // 2)) if there]
            if (len(visible) == 2 or filled[d0:d1].any()) and not all(dims(cols, d0, d1) for cols in visible):
                continue
        pieces.append((r0 + start, r0 + d0))
        start = d1
    pieces.append((r0 + start, r1))
    return pieces


def _refine_edge(core: np.ndarray, a: int, b: int, direction: int, limit: int) -> float:
    """Sub-row position of a block's leading (-1) or trailing (+1) edge.

    A row straddling the edge is only partly lit; the lit fraction is exactly
    how far the block reaches into it. Summing those fractions around the
    first fully lit row gives the edge position regardless of blur.

    "Fully lit" is judged by the rows next to the edge: many videos let a
    shimmer run along the block, and the far end may be twice as bright.
    """
    near = core[a:min(b, a + 12)] if direction < 0 else core[max(a, b - 12):b]
    level = float(np.percentile(near, 75))
    if level <= 1 or b - a < 3:
        return float(a if direction < 0 else b)
    full = core[a:b] >= 0.85 * level
    if not full.any():
        return float(a if direction < 0 else b)
    if direction < 0:
        first = a + int(np.argmax(full))
        lo = max(limit, first - 3, 0)
        partial = np.clip(core[lo:first] / level, 0.0, 1.0)
        partial[partial < 0.12] = 0.0
        return float(first - partial.sum())
    last = a + len(full) - 1 - int(np.argmax(full[::-1]))
    hi = min(limit, last + 4, len(core))
    partial = np.clip(core[last + 1:hi] / level, 0.0, 1.0)
    partial[partial < 0.12] = 0.0
    return float(last + 1 + partial.sum())
