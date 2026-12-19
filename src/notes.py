"""
Read notes off the piano roll.

Each row of the roll is a horizontal slice through the falling blocks at one
instant. The question per row is: *which keys are sounding?* The catch is
geometry — a white-key block spans its whole key, while a black-key block
straddles the boundary between two white keys and may be as wide as a white
one. Looking at one key's lane in isolation therefore sees its neighbours
(the "spillover" the previous engine patched over with a brightness ratio).

Here every row is explained jointly: we look for the smallest set of blocks
whose known footprints best reproduce the observed activity. Because a block
only overlaps its immediate neighbours, the optimum is found exactly with a
short dynamic program along the keyboard.

Rows are then chained in time into notes, repeated notes are split at the
seam between their blocks, and each note keeps the colour it was drawn in.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .keyboard import KeyboardLayout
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
MAX_SEAM_SECONDS = 0.045   # a gap longer than this is a rest, not a seam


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
        if self.id >= 0:
            out["id"] = self.id
        return out


@dataclass
class _BlockShape:
    white_margin: float     # gap between a white block and its key edge (white units)
    black_half: float       # half-width of a black-key block (white units)


def _thresholds(activity: np.ndarray) -> tuple[float, float]:
    """Activity levels separating background noise from a drawn block."""
    strong = activity[activity > 60]
    level = float(np.median(strong)) if strong.size else 120.0
    lo = max(40.0, 0.22 * level)
    hi = max(lo + 25.0, 0.42 * level)
    return lo, hi


def _measure_blocks(binary: np.ndarray, layout: KeyboardLayout, cols_per_white: int) -> _BlockShape:
    """Estimate how wide white-key and black-key blocks are drawn in this video."""
    rows = np.flatnonzero(binary.any(axis=1))
    if len(rows) > 3000:
        rows = rows[np.linspace(0, len(rows) - 1, 3000).astype(int)]
    black_centers = np.array([k.center for k in layout.keys if k.is_black])
    white_widths: list[float] = []
    black_widths: list[float] = []
    for r in rows:
        row = binary[r]
        padded = np.concatenate(([False], row, [False]))
        edges = np.flatnonzero(padded[1:] != padded[:-1])
        for s, e in zip(edges[0::2], edges[1::2]):
            width = (e - s) / cols_per_white
            if not 0.3 <= width <= 1.3:
                continue
            center = (s + e) / 2 / cols_per_white
            if len(black_centers) and np.abs(black_centers - center).min() < 0.13:
                black_widths.append(width)
            elif abs((center % 1.0) - 0.5) < 0.1 and width >= 0.6:
                white_widths.append(width)
    white = float(np.median(white_widths)) if len(white_widths) >= 20 else 1.0
    black = float(np.median(black_widths)) if len(black_widths) >= 20 else max(0.6, layout.black_width)
    return _BlockShape(
        white_margin=float(np.clip((1.0 - white) / 2, 0.0, 0.15)),
        black_half=float(np.clip(black / 2, 0.25, 0.55)),
    )


def _coverage(lo: float, hi: float, cols: int) -> np.ndarray:
    """Fraction of each of ``cols`` unit-wide cells covered by the interval [lo, hi]."""
    left = np.arange(cols, dtype=np.float64)
    return np.clip(np.minimum(hi, left + 1) - np.maximum(lo, left), 0.0, 1.0)


def _footprints(layout: KeyboardLayout, shape: _BlockShape, s: int) -> np.ndarray:
    """Predicted coverage of each white span for the 8 on/off combinations.

    Returns ``(n_white, 8, s)`` where the combination index is
    ``4*left_black + 2*white + right_black``.
    """
    n = layout.n_white
    out = np.zeros((n, 8, s), dtype=np.float32)
    white = _coverage(shape.white_margin * s, (1 - shape.white_margin) * s, s)
    for i in range(n):
        left = np.zeros(s)
        right = np.zeros(s)
        if layout.has_black_at(i):
            c = (layout.black_center(i) - i) * s
            left = _coverage(c - shape.black_half * s, c + shape.black_half * s, s)
        if layout.has_black_at(i + 1):
            c = (layout.black_center(i + 1) - i) * s
            right = _coverage(c - shape.black_half * s, c + shape.black_half * s, s)
        for combo in range(8):
            f = np.zeros(s)
            if combo & 4:
                f = np.maximum(f, left)
            if combo & 2:
                f = np.maximum(f, white)
            if combo & 1:
                f = np.maximum(f, right)
            out[i, combo] = f
    return out


def _explain_rows(
    soft: np.ndarray, layout: KeyboardLayout, footprints: np.ndarray,
    col_weight: np.ndarray, white_penalty: float, black_penalty: float,
) -> tuple[np.ndarray, np.ndarray]:
    """Per-row optimal on/off state of every key.

    ``soft`` is ``(rows, cols)`` in [0, 1]. Returns boolean arrays
    ``(white_on[rows, n_white], black_on[rows, n_white + 1])`` where the black
    array is indexed by boundary.
    """
    n_rows = soft.shape[0]
    n_white, _, s = footprints.shape
    a = soft.reshape(n_rows, n_white, s)
    w = col_weight.reshape(n_white, s)

    # cost[r, i, combo] = sum_x w * (a - f)^2
    wf = footprints * w[:, None, :]
    cost = (
        (a * a * w[None]).sum(axis=2)[:, :, None]
        - 2.0 * np.einsum("ris,ics->ric", a, wf, optimize=True)
        + (footprints * wf).sum(axis=2)[None]
    )

    inf = np.float32(1e9)
    state = np.zeros((n_rows, 2), dtype=np.float32)
    state[:, 1] = inf                       # no black key left of the first white
    back = np.zeros((n_white, n_rows, 2), dtype=np.int8)
    for i in range(n_white):
        c = cost[:, i].reshape(n_rows, 2, 2, 2)                 # [zL, zW, zR]
        total = state[:, :, None, None] + c
        total[:, :, 1, :] += white_penalty                      # white key on
        if not layout.has_black_at(i + 1):
            total[:, :, :, 1] = inf
        flat = total.reshape(n_rows, 4, 2)
        back[i] = flat.argmin(axis=1)
        state = flat.min(axis=1)
        state[:, 1] += black_penalty                            # right black on

    white_on = np.zeros((n_rows, n_white), dtype=bool)
    black_on = np.zeros((n_rows, n_white + 1), dtype=bool)
    z = state.argmin(axis=1)
    rows = np.arange(n_rows)
    for i in range(n_white - 1, -1, -1):
        black_on[:, i + 1] = z.astype(bool)
        choice = back[i][rows, z]
        white_on[:, i] = (choice % 2).astype(bool)
        z = choice // 2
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
        c, h = key.center, shape.black_half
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


def detect_notes(roll: Roll, layout: KeyboardLayout) -> tuple[list[Note], dict]:
    """Turn the roll into a list of notes (hands not yet assigned)."""
    s = roll.cols_per_white
    n_white = layout.n_white
    n_rows = roll.rows
    lo, hi = _thresholds(roll.activity)

    shape = _measure_blocks(roll.activity >= hi, layout, s)
    footprints = _footprints(layout, shape, s)
    col_weight = roll.coverage if roll.coverage is not None else np.ones(n_white * s, np.float32)

    white_on = np.zeros((n_rows, n_white), dtype=bool)
    black_on = np.zeros((n_rows, n_white + 1), dtype=bool)
    busy = np.zeros(n_rows, dtype=bool)
    chunk = 4096
    for r0 in range(0, n_rows, chunk):
        act = roll.activity[r0:r0 + chunk].astype(np.float32)
        soft = np.clip((act - lo) / (hi - lo), 0.0, 1.0)
        # A flash or fade lights up the whole width at once; no chord does.
        busy[r0:r0 + chunk] = (soft > 0.5).mean(axis=1) > 0.4
        w_on, b_on = _explain_rows(soft, layout, footprints, col_weight,
                                   white_penalty=WHITE_PENALTY, black_penalty=BLACK_PENALTY)
        white_on[r0:r0 + chunk] = w_on
        black_on[r0:r0 + chunk] = b_on
    rps = roll.rows_per_second
    busy |= _unplayable_rows(white_on, black_on, layout, rps)
    white_on[busy] = False
    black_on[busy] = False

    min_rows = max(2, int(round(MIN_NOTE_SECONDS * rps)))
    max_seam = max(4, int(round(MAX_SEAM_SECONDS * rps)))
    sticky = int(round(0.25 * rps))

    notes: list[Note] = []
    rejected = 0
    for key in layout.keys:
        on = black_on[:, key.index] if key.is_black else white_on[:, key.index]
        if not on.any():
            continue
        lane = _lane(key, layout, shape, s, col_weight)
        if not lane.visible:
            continue

        core_activity = roll.activity[:, lane.core].mean(axis=1)
        foot_activity = roll.activity[:, lane.foot].mean(axis=1)
        second = roll.confirm[:, lane.core].mean(axis=1) if roll.confirm is not None else None
        previous_end = 0
        confirmed_until = -10 ** 9          # end row of the last confirmed run on this key
        rejected_until = -10 ** 9           # a rejected run casts doubt on what follows
        for r0, r1 in _steady_runs(on, foot_activity):
            if second is not None:
                static = False
                if r0 <= rejected_until:
                    # Still inside something painted on the screen: the edge
                    # of a static graphic flickers in and out of the lane.
                    ok, static = False, True
                elif r0 - confirmed_until <= max_seam + 1:
                    # Follows a confirmed block across a seam-sized gap: it is
                    # that block's repeat, and the second line may not resolve
                    # so thin a gap.
                    ok = True
                else:
                    ok, static = _scrolls(roll, lane, core_activity, second, r0, r1, (lo + hi) / 2)
                if not ok:
                    rejected += 1
                    if static:
                        rejected_until = r1 + sticky
                    continue
                confirmed_until = r1
            pieces = _split_at_seams(roll.rgb[r0:r1], core_activity[r0:r1], lane, r0, max_seam)
            for index, (a, b) in enumerate(pieces):
                if b - a < min_rows:
                    continue
                # Only the outer ends of a run border on background; ends that
                # sit on a seam are already exact.
                start = _refine_edge(core_activity, a, b, -1, previous_end) if index == 0 else float(a)
                end = _refine_edge(core_activity, a, b, +1, n_rows) if index == len(pieces) - 1 else float(b)
                bgr = np.median(roll.rgb[a:b, lane.core].reshape(-1, 3), axis=0)
                notes.append(Note(
                    midi=key.midi,
                    start=roll.row_time(start),
                    end=roll.row_time(end),
                    color=(int(bgr[2]), int(bgr[1]), int(bgr[0])),
                ))
                previous_end = b

    notes, rattles = _drop_rattles(notes)
    notes.sort(key=lambda n: (n.start, n.midi))
    notes, strays = _drop_strays(notes)
    stats = {
        "threshold": [round(lo, 1), round(hi, 1)],
        "white_block_margin": round(shape.white_margin, 3),
        "black_block_width": round(2 * shape.black_half, 3),
        "discarded_seconds": round(float(busy.sum()) / rps, 2),
        "not_scrolling": rejected,
        "rattles": rattles,
        "strays": strays,
    }
    return notes, stats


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


def _steady_runs(on: np.ndarray, foot_activity: np.ndarray) -> list[tuple[int, int]]:
    """On-runs of one key, with flicker removed.

    The per-row decision can waver when something only half fills a key's
    footprint (the edge of a title, a glow). If the picture under the
    footprint did not actually dim during a short "off" stretch, the key never
    went off: the stretch is bridged. A real gap or seam always dims.
    """
    runs = _runs(on)
    if len(runs) < 2:
        return runs
    merged = [runs[0]]
    for r0, r1 in runs[1:]:
        p0, p1 = merged[-1]
        gap = r0 - p1
        if gap <= 6:
            level = float(np.median(foot_activity[p0:p1]))
            if level > 0 and float(foot_activity[p1:r0].min()) >= 0.8 * level:
                merged[-1] = (p0, r1)
                continue
        merged.append((r0, r1))
    return merged


def _scrolls(
    roll: Roll, lane: _Lane, first: np.ndarray, second: np.ndarray,
    r0: int, r1: int, threshold: float,
) -> tuple[bool, bool]:
    """Did the second scan line see this block arrive when the first one did?

    Something that scrolls reaches the upper scan line, then the lower one a
    fixed time later; after alignment both show the block starting on the same
    row. Something painted on the screen (a title, a logo) lights both lines
    at the same instant instead, and a sparkle only ever touches one.

    "Arriving" means the picture under the block's footprint actually changes
    at its first row — from background, or from a neighbouring block it is
    drawn over.

    Returns ``(scrolls, static)``; ``static`` is set when the second line was
    lit all along, i.e. the thing is sitting still on the screen.
    """
    if r0 < 5:
        return False, False                   # nothing before it to compare with
    level = float(np.median(first[r0:r1]))

    def arrives(activity: np.ndarray) -> bool:
        # Give or take a row or two: the two lines sample the block's soft
        # leading edge at different phases.
        before = activity[r0 - 5:r0, lane.foot].astype(np.float32)
        after = activity[r0:min(r0 + 5, r1), lane.foot].astype(np.float32)
        brighter = after.max(axis=0) - before.min(axis=0)
        darker = before.max(axis=0) - after.min(axis=0)
        return bool((np.maximum(brighter, darker) >= 0.35 * level).mean() >= 0.3)

    # A lane that was already lit like this before the key "switched on" is
    # not a block arriving.
    if not arrives(roll.activity):
        return False, True
    # The block must be there on the second line...
    check = min(r1 - r0, max(roll.confirm_shift, 3))
    if (second[r0:r0 + check] >= threshold).mean() < 0.6:
        return False, False
    # ...and must arrive there at the same moment.
    if arrives(roll.confirm):
        return True, False
    return False, True


def _split_at_seams(
    rgb: np.ndarray, core_activity: np.ndarray, lane: _Lane, r0: int, max_seam: int,
) -> list[tuple[int, int]]:
    """Split one on-run where two blocks of the same key meet.

    Repeated notes are separate blocks with rounded ends. Even when the gap
    between them is thinner than one roll row, the block's outer edges change
    colour at the seam (to the background, or to whatever lies underneath)
    while the middle dims a little. A printed note name does the opposite —
    it darkens the middle and leaves the edges alone — so it is not a seam.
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

    edge = np.maximum(deviation(lane.left), deviation(lane.right))
    middle = deviation(lane.core)
    seam = (edge >= 0.45) & (middle >= 0.07)
    seam[:2] = False
    seam[-2:] = False
    if not seam.any():
        return [(r0, r1)]

    pieces: list[tuple[int, int]] = []
    start = 0
    for d0, d1 in _runs(seam):
        if d1 - d0 > max_seam:
            continue                      # too long to be a seam; leave it alone
        if d0 - start < 3 or n - d1 < 3:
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
    """
    level = float(np.percentile(core[a:b], 75))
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
