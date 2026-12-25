"""
What a person sees in a roll, worked out without the note reader.

``tools/benchmark.py`` uses this as a second opinion on ``src/notes.py``, so it
must not share its way of thinking. The note reader asks, row by row, which
keys explain the light. This asks where the *boxes* are:

- A block has edges. All of its columns light up at one moment, stay lit, and
  go dark at one moment. Smoke and glow drift in and out.
- A block has an outline. How far blocks reach beside their key is measured on
  those that stand alone; a key whose outline is only half lit has no block,
  its neighbour has.
- A block travels, so both scan lines see all of that at the same row of the
  roll. A sparkle or a title is seen by one line only, or by both at different
  rows.
- How bright it is, and in which colour, doesn't matter: a dim red block among
  bright yellow ones has edges like any other.
- Two blocks of one key that touch have rounded corners, so the outer columns
  dim at the seam. A printed note name dims only the middle, a shimmer nothing.

Sometimes nobody can tell: a black key's block between two white ones that
sound is hidden. Such places are never held against the engine.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import cv2
import numpy as np

# An edge is measured from the darkest of the FAR rows on its dark side to the
# brightest of the NEAR rows on its lit side. Rows, not seconds: a drawn edge is
# a few pixels soft at any speed. The two scan lines may disagree by SLACK rows.
NEAR, FAR, SLACK = 4, 6, 2
SEAM = 5                # rows: what is dark for longer than this is a gap, not a seam
NEARBY = 15             # rows around a place that tell how bright its key gets

# How much an edge changes, in the roll's units (0..255). In real videos blocks
# change by 85 and more, smoke by 20 at most.
CLEAR = 60              # so much is surely an edge: used to say that a block was missed
FAINT = 35              # less than this is surely none: used to say that a note was invented
FAINT_SEAM = 24         # the same for the seam between two blocks that touch

# How much of a key's outline is dark (or not explained by its neighbours), in columns.
LITTLE, MUCH = 0.45, 0.7

SHORTEST = 0.022        # seconds: a thinner line may be anything
CROWD = 12              # more blocks than this never start at once: that's a line across the screen
SAME = 0.09             # seconds between the start of a block and the start of its note, at most


@dataclass
class Block:
    """A box on the roll, or a note taken for one. Times are seconds of the video."""
    midi: int
    start: float
    end: float

    @property
    def length(self) -> float:
        return self.end - self.start


def _over(image: np.ndarray, brightest: bool, first: int, last: int) -> np.ndarray:
    """The brightest (or darkest) of rows ``r + first`` to ``r + last``, for every row ``r``."""
    pad = max(-first, last, 0) + 1
    padded = np.pad(image, ((pad, pad), (0, 0)), mode="edge")
    kernel = np.ones((last - first + 1, 1), np.uint8)
    out = (cv2.dilate if brightest else cv2.erode)(padded, kernel, anchor=(0, 0))
    return out[pad + first:pad + first + len(image)]


def _runs(mask: np.ndarray) -> list[tuple[int, int]]:
    edges = np.flatnonzero(np.diff(np.concatenate(([0], mask.astype(np.int8), [0]))))
    return list(zip(edges[::2].tolist(), edges[1::2].tolist()))


def _wider(shape: np.ndarray) -> np.ndarray:
    """An outline that may lie one column further left or right: blocks aren't drawn to the pixel."""
    return np.maximum(shape, np.maximum(np.append(shape[1:], 0), np.append(0, shape[:-1])))


@dataclass
class _Lane:
    """One key's lane: what happens at every row."""
    start: np.ndarray       # how clearly the block's columns light up; -1 where neighbours cover them
    end: np.ndarray         # ... and go dark
    seam: np.ndarray        # how much its outermost columns dim for a moment (rows x scan lines x left, right)
    on: np.ndarray          # whether it is lit from side to side


class Picture:
    """The roll as edges and outlines."""

    def __init__(self, roll, layout) -> None:
        self.roll, self.scale = roll, roll.cols_per_white
        self.keys = {key.midi: key for key in layout.keys}
        looks = [roll.activity] + ([roll.confirm] if roll.confirm is not None else [])

        def agreed(maps) -> np.ndarray:
            """What both scan lines saw, give or take a few rows."""
            return np.minimum.reduce([_over(m, True, -SLACK, SLACK) for m in maps])

        self.lit_after = agreed(_over(e, True, 0, NEAR - 1) for e in looks)
        self.lit_before = agreed(_over(e, True, -NEAR, -1) for e in looks)
        self.dark_before = np.minimum.reduce([_over(e, False, -FAR, -2) for e in looks])
        self.dark_after = np.minimum.reduce([_over(e, False, 1, FAR - 1) for e in looks])
        self.rise = agreed(cv2.subtract(_over(e, True, 0, NEAR - 1), _over(e, False, -FAR, -2)) for e in looks)
        self.fall = agreed(cv2.subtract(_over(e, True, -NEAR, -1), _over(e, False, 1, FAR - 1)) for e in looks)
        seam, gap = np.ones((SEAM, 1), np.uint8), np.ones((2 * SEAM + 1, 1), np.uint8)
        self.dips = [_over(cv2.morphologyEx(e, cv2.MORPH_BLACKHAT, gap), True, -SLACK, SLACK) for e in looks]
        both = np.minimum.reduce([looks[0]] + [_over(e, True, -1, 1) for e in looks[1:]])
        self.light = cv2.morphologyEx(both, cv2.MORPH_CLOSE, seam)      # seams and thin letters filled in

        self.outlines = self._outlines()
        self.reach = {midi: _wider(shape) for midi, shape in self.outlines.items()}
        self.neighbours = {
            midi: [k.midi for k in layout.keys if k.midi != midi and abs(k.center - key.center) < 1.7]
            for midi, key in self.keys.items()}
        self._lanes: dict[int, _Lane] = {}

    # -- outlines -----------------------------------------------------------

    def _outlines(self) -> dict[int, np.ndarray]:
        """For every key, how bright its block makes each column of the roll (0..1).

        Taken from the blocks that light up alone. White keys are all alike;
        each black key of the octave sits off-centre in its own way, and videos
        copy that or not. Without examples, a block is as wide as its key.
        """
        s, cols = self.scale, self.rise.shape[1]
        up = self.rise >= CLEAR
        fresh = up.copy()
        fresh[1:] &= ~up[:-1]
        whites = {k.index: k for k in self.keys.values() if not k.is_black}
        blacks = {k.index: k for k in self.keys.values() if k.is_black}
        examples: dict[int | str, list[np.ndarray]] = {}

        def kind(key) -> int | str:
            return key.midi % 12 if key.is_black else "white"

        for row in np.flatnonzero(fresh.sum(axis=1) >= 3):
            at = min(row + SLACK + 1, len(up) - 1)
            for a, b in _runs(up[at]):
                if not 0.35 * s <= b - a <= 1.5 * s or fresh[row, a:b].mean() < 0.6:
                    continue
                line = self.rise[at].astype(np.float32) / self.rise[at, a:b].max()
                # Beside the block its light only falls off. What rises again is another block.
                line[:a + 1] = np.minimum.accumulate(line[a::-1])[::-1]
                line[b - 1:] = np.minimum.accumulate(line[b - 1:])
                lit = a + np.flatnonzero(line[a:b] >= 0.5)
                middle = (lit[0] + lit[-1] + 1) / 2 / s
                near = [k for k in (whites.get(int(middle)), blacks.get(int(middle)), blacks.get(int(middle) + 1)) if k]
                key = min(near, key=lambda k: abs(k.center - middle), default=None)
                first = key.index * s - s if key else -1
                if key and abs(key.center - middle) < 0.25 and first >= 0 and first + 3 * s <= cols:
                    examples.setdefault(kind(key), []).append(np.minimum(line[first:first + 3 * s], 1.0))
        out = {}
        for midi, key in self.keys.items():
            seen = examples.get(kind(key), [])
            if len(seen) >= 5:
                shape = np.median(np.array(seen), axis=0)
            else:
                half = 0.3 if key.is_black else 0.5
                left = np.arange(3 * s) / s - 1 + key.index         # of every column, in white keys
                inside = np.minimum(key.center + half, left + 1 / s) - np.maximum(key.center - half, left)
                shape = np.clip(inside * s, 0, 1)
            whole = np.zeros(cols + 2 * s, np.float32)          # a key's width of room on both sides
            whole[key.index * s:key.index * s + 3 * s] = shape
            out[midi] = whole[s:-s]
        return out

    def outlined(self, midi: int, row: int) -> str:
        """Whether there is a block of this key just after ``row``, going by its outline.

        "yes", "no", or "unclear" when the blocks beside it explain all of the light.
        """
        light = self.lit_after[row].astype(np.float32)

        def dark(key: int) -> float:
            """How much of a key's outline is not lit, in columns."""
            shape = self.outlines[key]
            level = max(float(np.median(light[shape >= 0.75])) if (shape >= 0.75).any() else 0.0, 1.0)
            return float(np.maximum(shape - light / level, 0.0).sum())

        missing = dark(midi)
        if missing >= MUCH:
            return "no"
        beside = [self.reach[k] for k in self.neighbours[midi] if dark(k) <= LITTLE]
        own = self.outlines[midi] - np.minimum(np.sum(beside, axis=0), 1.0)
        return "yes" if missing <= LITTLE and np.maximum(own, 0.0).sum() >= MUCH else "unclear"

    # -- edges --------------------------------------------------------------

    @staticmethod
    def _edge(columns: np.ndarray, turn: np.ndarray, lit: np.ndarray, dark: np.ndarray) -> np.ndarray:
        """Per row: how much *every* one of the columns turns, from dark to lit or back.

        A column that a neighbour's block lights on both sides of the edge says
        nothing. Where fewer than two are left to speak for the block: -1.
        """
        level = lit[:, columns].max(axis=1)
        covered = dark[:, columns] >= 0.6 * level[:, None]
        strength = np.where(covered, 255, turn[:, columns]).min(axis=1).astype(np.int16)
        strength[(~covered).sum(axis=1) < 2] = -1
        return strength

    def columns(self, midi: int) -> np.ndarray:
        """The columns of the roll that a block of this key fills."""
        return np.flatnonzero(self.outlines[midi] >= 0.75)

    def sides(self, midi: int) -> np.ndarray:
        """Its two outermost columns, which no printed name reaches."""
        return np.flatnonzero(self.outlines[midi] >= 0.5)[[0, -1]]

    def lane(self, midi: int) -> _Lane:
        if midi not in self._lanes:
            columns = self.columns(midi)
            if len(columns) < 3:                        # outside the picture
                nothing = np.full(len(self.light), -1, np.int16)
                self._lanes[midi] = _Lane(nothing, nothing, np.zeros((len(self.light), len(self.dips), 2), np.int16),
                                          np.zeros(len(self.light), bool))
                return self._lanes[midi]
            # Lit from side to side: both sides and at least half of it. A printed name may be dark.
            light = np.sort(self.light[:, columns], axis=1)
            across = np.minimum.reduce([self.light[:, columns[:2]].max(axis=1), self.light[:, columns[-2:]].max(axis=1),
                                        light[:, len(columns) // 2]])
            nearby = _over(across[:, None], True, -NEARBY, NEARBY)[:, 0]
            self._lanes[midi] = _Lane(
                start=self._edge(columns, self.rise, self.lit_after, self.dark_before),
                end=self._edge(columns, self.fall, self.lit_before, self.dark_after),
                seam=np.stack([dip[:, self.sides(midi)] for dip in self.dips], axis=1).astype(np.int16),
                on=across >= np.maximum(np.maximum(light[:, -1], nearby) // 2, 30))
        return self._lanes[midi]

    # -- blocks -------------------------------------------------------------

    def blocks(self) -> list[Block]:
        """Every box that is clearly there: sharp at both ends, on one key, seen by both lines."""
        shortest = max(3, int(np.ceil(SHORTEST * self.roll.rows_per_second)))
        found = []
        for midi in self.keys:
            lane = self.lane(midi)
            seam = lane.seam.min(axis=(1, 2))
            for a, b in _runs(lane.on):
                if lane.start[max(a - 1, 0):a + 2].max() < CLEAR or lane.end[b - 1:b + 2].max() < CLEAR:
                    continue
                pieces = [[a, b]]
                for c, d in _runs(seam[a:b] >= CLEAR):
                    until, again = a + c + SLACK, max(a + d - SLACK, a + c + SLACK)
                    if until - pieces[-1][0] >= shortest and b - again >= shortest:
                        pieces[-1][1] = until
                        pieces.append([again, b])
                for p, q in pieces:
                    if q - p >= shortest and self.outlined(midi, p) == "yes":
                        found.append((p, Block(midi, self.roll.row_time(p), self.roll.row_time(q))))
        # A line across the whole screen, scrolling with the notes, is no chord.
        rows = np.array([row for row, _ in found])
        return [block for row, block in found if (np.abs(rows - row) <= 2).sum() <= CROWD]

    # -- notes --------------------------------------------------------------

    def solid(self, blocks: list[Block]) -> dict[int, np.ndarray]:
        """For every key, the rows that lie in one of these blocks."""
        rows = {midi: np.zeros(len(self.light), bool) for midi in self.keys}
        for block in blocks:
            rows[block.midi][self._row(block.start):self._row(block.end)] = True
        return rows

    def _row(self, time: float) -> int:
        return int(round((time - self.roll.time_origin) * self.roll.rows_per_second))

    def shows(self, note: Block, solid: dict[int, np.ndarray]) -> str:
        """Whether anything can be seen of a note where it starts: "yes", "no", or "unclear".

        It is unclear where the blocks beside it (``solid``) hide the place.
        """
        lane, row = self.lane(note.midi), self._row(note.start)
        if not FAR < row < len(lane.on) - NEAR or len(self.columns(note.midi)) < 3:     # at the picture's edge
            return "unclear"
        near = slice(row - NEAR, row + NEAR + 1)
        start = int(lane.start[near].max())
        hidden_by = [k for k in self.neighbours[note.midi] if solid[k][near].any()]
        inside = solid[note.midi][row - FAR:row + 2].all()
        if start >= FAINT and not inside:
            return "yes"
        if inside or self.outlined(note.midi, row - FAR) == "yes":
            # The key was lit already. Is this a second block, or was one taken for two?
            free = [side for side, column in enumerate(self.sides(note.midi))
                    if not any(self.outlines[k][column] >= 0.5 for k in hidden_by)]
            if not free:
                return "unclear"
            seen = lane.seam[near].max(axis=0)[:, free].min(axis=1)     # by each scan line
            # Sparks may cover the seam for one of them. With one end hidden, both have to see the other.
            return "yes" if (seen.max() if len(free) == 2 else seen.min()) >= FAINT_SEAM else "no"
        if hidden_by:
            return "unclear" if start < 0 else "no"
        # A block that lies beside its key lights most of the key's columns, and no other block explains that.
        lit = self.rise[near][:, self.columns(note.midi)].max(axis=0) >= CLEAR
        return "unclear" if lit.mean() >= 0.5 else "no"


@dataclass
class Findings:
    """How notes and picture fit together."""
    blocks: int = 0                                             # clear blocks in the picture
    missed: list[Block] = field(default_factory=list)           # blocks without a note of their own
    invented: list[Block] = field(default_factory=list)         # notes where nothing can be seen
    off: list[tuple[Block, Block]] = field(default_factory=list)    # (block, note): one starts or ends elsewhere


def compare(picture: Picture, notes: list[Block]) -> Findings:
    """Find the blocks without a note and the notes without a block."""
    blocks = picture.blocks()
    pairs = _pair(blocks, notes, lambda b, n: SAME - abs(b.start - n.start))
    left = [b for i, b in enumerate(blocks) if i not in pairs]
    over = [n for j, n in enumerate(notes) if j not in pairs.values()]
    # A note over most of a block belongs to it, even if it starts elsewhere.
    late = _pair(left, over, lambda b, n: (min(b.end, n.end) - max(b.start, n.start)) / min(b.length, n.length) - 0.5)
    found, solid = Findings(blocks=len(blocks)), picture.solid(blocks)
    found.off = [(left[i], over[j]) for i, j in late.items()]
    found.missed = [b for i, b in enumerate(left) if i not in late]
    found.invented = [n for j, n in enumerate(over) if j not in late.values() and picture.shows(n, solid) == "no"]
    for i, j in pairs.items():
        block, note = blocks[i], notes[j]
        # Where another block or note starts before the end, that one is the question, not this one's end.
        begun, ended = max(block.start, note.start), max(block.end, note.end)
        if abs(block.end - note.end) > max(0.12, 0.25 * block.length) and not any(
                other.midi == block.midi and begun < other.start < ended for other in blocks + notes):
            found.off.append((block, note))
    found.off.sort(key=lambda pair: pair[0].start)
    found.missed.sort(key=lambda b: b.start)
    found.invented.sort(key=lambda n: n.start)
    return found


def _pair(blocks: list[Block], notes: list[Block], fit) -> dict[int, int]:
    """One note for each block, the best fits first. ``fit`` is above 0 where two may belong together."""
    keyed: dict[int, list[int]] = {}
    for j, note in enumerate(notes):
        keyed.setdefault(note.midi, []).append(j)
    fits = sorted(((fit(b, notes[j]), i, j) for i, b in enumerate(blocks) for j in keyed.get(b.midi, [])), reverse=True)
    pairs: dict[int, int] = {}
    for value, i, j in fits:
        if value > 0 and i not in pairs and j not in pairs.values():
            pairs[i] = j
    return pairs
