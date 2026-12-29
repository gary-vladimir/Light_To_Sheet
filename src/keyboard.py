"""
Find the piano keyboard in a video and work out which key is which.

Not every video shows all 88 keys, or a keyboard that fills the frame. So the
keyboard is *measured* from a clean background plate (the video with the
moving notes median-ed away):

1. Scan every row for the tell-tale signature of black keys — many dark runs
   of near-identical width. The tallest stack of such rows is the keyboard.
2. Black keys come in groups of two and three. Folding their centres modulo
   one octave pins down which black key is C#, D#, F#, G# or A#; a tracker
   then walks outwards key by key so that filmed keyboards (lens distortion,
   perspective, cropped edges) are followed just as well as rendered ones.
3. A smooth curve through the matched centres maps "white-key units" to
   pixels with sub-pixel accuracy; the keyboard's left/right edges give the
   number of keys, and therefore the pitch of every key.

Everything downstream works in white-key units: 0 is the left edge of the
leftmost white key, 1 the next white key, and so on.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace

import numpy as np

from .pitch import midi_name

# Semitone of each white key within an octave, indexed by diatonic step C..B.
_WHITE_SEMITONES = (0, 2, 4, 5, 7, 9, 11)
# White-key boundaries (in white widths from the left edge of C) that carry a
# black key: C|D, D|E, F|G, G|A, A|B.
_BLACK_BOUNDARIES = (1, 2, 4, 5, 6)
# Where a real piano's black keys sit relative to those boundaries. Used only
# as a starting guess; the actual offsets are measured from the video.
_PIANO_OFFSETS = {1: -0.08, 2: 0.08, 4: -0.14, 5: 0.0, 6: 0.14}

# The centre of the 88-key range; used to guess the octave of partial keyboards.
_MIDDLE_OF_PIANO = 64.5


class KeyboardNotFound(RuntimeError):
    """No piano keyboard could be located in the video."""


def white_midi(diatonic: int) -> int:
    """MIDI number of the white key with absolute diatonic index ``7*octave + step``."""
    octave, step = divmod(diatonic, 7)
    return 12 * (octave + 1) + _WHITE_SEMITONES[step]


@dataclass(frozen=True)
class Key:
    midi: int
    is_black: bool
    #: Centre in white-key units from the keyboard's left edge.
    center: float
    #: For white keys: index among whites. For black keys: the boundary index
    #: (the black key sits between white ``index-1`` and white ``index``).
    index: int


@dataclass
class KeyboardLayout:
    frame_width: int
    frame_height: int
    n_white: int
    first_diatonic: int        # absolute diatonic index of the leftmost white key
    y_top: int                 # first frame row of the keys (where notes land)
    y_bottom: int              # last frame row of the black-key band
    #: Polynomial (highest power first) mapping white-key units to frame px.
    unit_poly: tuple[float, ...] = (1.0, 0.0)
    black_offsets: dict[int, float] = field(default_factory=dict)  # boundary%7 -> offset (white units)
    black_width: float = 0.6   # black key width in white units
    octave_inferred: bool = False
    #: How the octave is known: "full" (all 88 keys in view), "heard" (from the
    #: sound), "set" (by hand) or "guessed" (closest to the middle of a piano).
    octave_source: str = "full"
    matched_black_keys: int = 0
    keys: list[Key] = field(default_factory=list)

    def __post_init__(self) -> None:
        if not self.keys:
            self.keys = self._build_keys()

    # -- geometry -----------------------------------------------------------
    def unit_to_px(self, u):
        """Frame x-coordinate(s) of position(s) ``u`` in white-key units."""
        return np.polyval(self.unit_poly, u)

    @property
    def x_left(self) -> float:
        return float(self.unit_to_px(0.0))

    @property
    def x_right(self) -> float:
        return float(self.unit_to_px(float(self.n_white)))

    @property
    def white_width(self) -> float:
        """Average white-key width in frame px."""
        return (self.x_right - self.x_left) / self.n_white

    def has_black_at(self, boundary: int) -> bool:
        """Is there a black key on the boundary left of white ``boundary``?"""
        if not 0 < boundary < self.n_white:
            return False
        return (self.first_diatonic + boundary) % 7 in _BLACK_BOUNDARIES

    def black_center(self, boundary: int) -> float:
        cls = (self.first_diatonic + boundary) % 7
        return boundary + self.black_offsets.get(cls, 0.0)

    def _build_keys(self) -> list[Key]:
        keys: list[Key] = []
        for i in range(self.n_white):
            if self.has_black_at(i):
                midi = white_midi(self.first_diatonic + i - 1) + 1
                keys.append(Key(midi=midi, is_black=True, center=self.black_center(i), index=i))
            keys.append(Key(midi=white_midi(self.first_diatonic + i), is_black=False,
                            center=i + 0.5, index=i))
        return keys

    def moved_by_octaves(self, octaves: int, source: str) -> "KeyboardLayout":
        """The same keys, named that many octaves higher."""
        return replace(self, first_diatonic=self.first_diatonic + 7 * octaves, keys=[],
                       octave_inferred=source == "guessed", octave_source=source)

    @property
    def midi_low(self) -> int:
        return self.keys[0].midi

    @property
    def midi_high(self) -> int:
        return self.keys[-1].midi

    def describe(self) -> str:
        return f"{len(self.keys)} keys ({midi_name(self.midi_low)}–{midi_name(self.midi_high)})"

    def to_dict(self) -> dict:
        return {
            "frame_width": self.frame_width,
            "frame_height": self.frame_height,
            "n_white": self.n_white,
            "n_keys": len(self.keys),
            "midi_low": self.midi_low,
            "midi_high": self.midi_high,
            "range": f"{midi_name(self.midi_low)}–{midi_name(self.midi_high)}",
            "x_left": round(self.x_left, 2),
            "x_right": round(self.x_right, 2),
            "y_top": self.y_top,
            "y_bottom": self.y_bottom,
            "octave_inferred": self.octave_inferred,
            "octave_source": self.octave_source,
            # x of every white-key boundary, for drawing overlays.
            "white_edges": [round(float(x), 2) for x in self.unit_to_px(np.arange(self.n_white + 1.0))],
            "black_keys": [
                {"midi": k.midi, "x": round(float(self.unit_to_px(k.center)), 2)}
                for k in self.keys if k.is_black
            ],
            "black_width_px": round(self.black_width * self.white_width, 2),
        }


# ---------------------------------------------------------------------------
# Alignment by hand
# ---------------------------------------------------------------------------

_WHITE_CLASSES = frozenset(_WHITE_SEMITONES)
MAX_TILT = 15.0


def diatonic_of(midi: int) -> int:
    """Absolute diatonic index of a white key (the inverse of ``white_midi``)."""
    return 7 * (midi // 12 - 1) + _WHITE_SEMITONES.index(midi % 12)


@dataclass(frozen=True)
class Alignment:
    """Where the keyboard is, as placed by a person.

    Positions are fractions of the frame, measured after the picture has been
    straightened by ``tilt``. The edges may lie outside the frame: a video
    cropped through the middle of a key is still aligned by its key lines.
    """
    x_left: float           # left edge of the lowest white key
    x_right: float          # right edge of the highest white key
    y_top: float            # where the notes land
    low: int                # MIDI number of the lowest white key
    high: int               # MIDI number of the highest white key
    tilt: float = 0.0       # degrees clockwise to turn the picture so the keys are level
    octave_known: bool = True   # False: the right keys, but work out the octave by listening

    @property
    def n_white(self) -> int:
        return diatonic_of(self.high) - diatonic_of(self.low) + 1

    @staticmethod
    def from_dict(data: dict | None) -> "Alignment | None":
        """Validated alignment from untrusted input. Raises ``ValueError``."""
        if data is None:
            return None
        if not isinstance(data, dict):
            raise ValueError("The alignment must be an object")

        def number(name: str, low: float, high: float, default: float | None = None) -> float:
            value = data.get(name, default)
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not np.isfinite(value):
                raise ValueError(f"The alignment needs a number for {name}")
            if not low <= value <= high:
                raise ValueError(f"The alignment's {name} is out of range")
            return float(value)

        low, high = number("low", 12, 120), number("high", 12, 120)
        if low != int(low) or high != int(high) or int(low) % 12 not in _WHITE_CLASSES \
                or int(high) % 12 not in _WHITE_CLASSES:
            raise ValueError("The lowest and highest keys must be white keys")
        out = Alignment(
            x_left=number("x_left", -2.0, 2.0), x_right=number("x_right", -1.0, 3.0),
            y_top=number("y_top", 0.05, 1.0), low=int(low), high=int(high),
            tilt=number("tilt", -MAX_TILT, MAX_TILT, 0.0),
            octave_known=bool(data.get("octave_known", True)),
        )
        if out.x_right - out.x_left < 0.1:
            raise ValueError("The keyboard is too narrow. Drag its edges to the ends of the keys.")
        if out.n_white < 5:
            raise ValueError("The keyboard needs at least five white keys")
        if out.x_left > 0.95 or out.x_right < 0.05:
            raise ValueError("The keyboard lies outside the picture")
        return out

    def to_dict(self) -> dict:
        return {"x_left": round(self.x_left, 5), "x_right": round(self.x_right, 5), "y_top": round(self.y_top, 5),
                "low": self.low, "high": self.high, "tilt": round(self.tilt, 3),
                "octave_known": self.octave_known}


def alignment_of(layout: KeyboardLayout, tilt: float = 0.0) -> Alignment:
    """A detected keyboard, in the terms a person would adjust it."""
    return Alignment(
        x_left=layout.x_left / layout.frame_width, x_right=layout.x_right / layout.frame_width,
        y_top=layout.y_top / layout.frame_height, low=layout.midi_low, high=layout.midi_high, tilt=tilt,
        octave_known=not layout.octave_inferred)


def layout_from_alignment(alignment: Alignment, width: int, height: int,
                          detected: KeyboardLayout | None = None) -> KeyboardLayout:
    """The keyboard a person placed.

    What they left as it was found keeps the finer points of the detection
    (the bend of a filmed keyboard, the exact spots of the black keys).
    """
    n = alignment.n_white
    left, right = alignment.x_left * width, alignment.x_right * width
    key = (right - left) / n
    y_top = int(np.clip(round(alignment.y_top * height), 2, height))
    first = diatonic_of(alignment.low)
    source = "set" if alignment.octave_known else "guessed"
    if (detected is not None and detected.n_white == n and (first - detected.first_diatonic) % 7 == 0
            and abs(detected.x_left - left) < 0.12 * key and abs(detected.x_right - right) < 0.12 * key):
        near = abs(detected.y_top - y_top) <= 3
        same = replace(detected, y_top=detected.y_top if near else y_top,
                       y_bottom=max(detected.y_bottom, min(y_top + 8, height - 1)))
        if first == detected.first_diatonic and not detected.octave_inferred:
            source = detected.octave_source                 # nothing was changed
        return same.moved_by_octaves((first - detected.first_diatonic) // 7, source)
    # Black keys are about three white-key widths long on screen.
    y_bottom = int(np.clip(y_top + max(8.0, 2.8 * key), 0, height - 1))
    return KeyboardLayout(
        frame_width=width, frame_height=height, n_white=n, first_diatonic=first,
        y_top=y_top, y_bottom=max(y_bottom, min(y_top, height - 1)),
        unit_poly=(key, left), black_offsets=dict(_PIANO_OFFSETS), black_width=0.6,
        octave_inferred=source == "guessed", octave_source=source)


# ---------------------------------------------------------------------------
# Detection
# ---------------------------------------------------------------------------

def _runs(mask: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Start (inclusive) and end (exclusive) indices of True runs."""
    padded = np.concatenate(([False], mask, [False]))
    edges = np.flatnonzero(padded[1:] != padded[:-1])
    return edges[0::2], edges[1::2]


def _local_masks(gray: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Classify pixels as dark / bright relative to their horizontal neighbourhood.

    A global threshold fails on real keyboards filmed with a vignette (the
    outer octaves are much dimmer than the middle). Comparing each pixel with
    the local min/max over a window a few keys wide does not.

    Returns ``(dark, bright)`` boolean arrays; pixels in flat regions are neither.
    """
    width = gray.shape[-1]
    k = max(17, (width // 16) | 1)
    pad = k // 2
    padded = np.pad(gray, [(0, 0)] * (gray.ndim - 1) + [(pad, pad)], mode="edge")
    windows = np.lib.stride_tricks.sliding_window_view(padded, k, axis=-1)
    lo = windows.min(axis=-1)
    hi = windows.max(axis=-1)
    mid = (lo + hi) / 2
    textured = (hi - lo) >= 40
    return textured & (gray < mid), textured & (gray >= mid)


def _black_key_candidates(dark: np.ndarray) -> tuple[np.ndarray, np.ndarray, float] | None:
    """Dark runs in one row that look like black keys.

    Returns ``(starts, ends, median_width)`` or ``None`` when the row has no
    keyboard-like structure.
    """
    starts, ends = _runs(dark)
    if len(starts) < 6:
        return None
    widths = ends - starts
    # Thin dark lines (gaps between white keys) are common; the black keys are
    # the *wide* population, so take the median of the wider half.
    wide = widths[widths >= np.median(widths)]
    med = float(np.median(wide))
    if not 0.004 * len(dark) <= med <= 0.06 * len(dark):
        return None
    keep = (widths > 0.6 * med) & (widths < 1.5 * med)
    if keep.sum() < 6:
        return None
    return starts[keep], ends[keep], med


def _next_black(boundary: int, direction: int) -> int:
    """Boundary index of the neighbouring black key in ``direction`` (+1/-1)."""
    b = boundary + direction
    while b % 7 not in _BLACK_BOUNDARIES:
        b += direction
    return b


def _assign_boundaries(centers: np.ndarray) -> tuple[np.ndarray, np.ndarray, dict[int, float]] | None:
    """Give every black-key centre its boundary index.

    Returns ``(boundary, matched, offsets)`` where ``boundary`` counts white
    keys from the left edge of an arbitrary reference C.
    """
    n = len(centers)
    if n < 6:
        return None
    gaps = np.diff(centers)
    octave = float(np.median([gaps[i:i + 5].sum() for i in range(len(gaps) - 4)]))
    if octave <= 0:
        return None
    w = octave / 7.0
    ideal = np.asarray(_BLACK_BOUNDARIES, dtype=np.float64)

    # 1. Octave phase: which fold of the centres lines up with the 2+3 pattern?
    best_score, best_phi = -np.inf, 0.0
    for c in centers:
        for b in ideal:
            phi = c - b * w
            rel = ((centers - phi) % octave) / w
            err = np.abs(rel[:, None] - ideal[None, :]).min(axis=1)
            score = np.sum(err < 0.25) - 0.5 * np.sum(err >= 0.25) - 0.1 * err[err < 0.25].sum()
            if score > best_score:
                best_score, best_phi = score, phi

    rel = (centers - best_phi) / w
    octave_idx = np.floor(rel / 7.0)
    within = rel - 7.0 * octave_idx
    err = np.abs(within[:, None] - ideal[None, :])
    cls = err.argmin(axis=1)
    err_min = err.min(axis=1)
    rough = (7 * octave_idx + ideal[cls]).astype(int)
    if (err_min < 0.25).sum() < 5:
        return None

    # 2. Seed in the middle (least distortion), then track outwards with a
    #    locally adapting key width.
    middle = centers.mean()
    good = np.flatnonzero(err_min < 0.2)
    if len(good) == 0:
        return None
    seed = int(good[np.argmin(np.abs(centers[good] - middle))])

    boundary = np.zeros(n, dtype=int)
    matched = np.zeros(n, dtype=bool)
    boundary[seed] = rough[seed]
    matched[seed] = True
    offsets = dict(_PIANO_OFFSETS)

    def pos(b: int) -> float:
        return b + offsets[b % 7]

    for direction in (+1, -1):
        w_local = w
        last = seed
        misses = 0
        i = seed + direction
        while 0 <= i < n and misses < 3:
            observed = (centers[i] - centers[last]) * direction
            cand = boundary[last]
            best_b, best_err = None, np.inf
            for _ in range(4):          # allow up to three undetected keys in between
                cand = _next_black(cand, direction)
                predicted = abs(pos(cand) - pos(boundary[last])) * w_local
                e = abs(predicted - observed)
                if e < best_err:
                    best_b, best_err = cand, e
            if best_b is not None and best_err < 0.3 * w_local:
                boundary[i] = best_b
                matched[i] = True
                span = abs(pos(best_b) - pos(boundary[last]))
                w_local = 0.6 * w_local + 0.4 * observed / span
                last = i
                misses = 0
            else:
                misses += 1
            i += direction

    if matched.sum() < 5:
        return None
    return boundary, matched, offsets


def _fit_unit_curve(
    centers: np.ndarray, boundary: np.ndarray, matched: np.ndarray, offsets: dict[int, float]
) -> tuple[np.ndarray, np.ndarray, dict[int, float]]:
    """Fit pixel-x as a smooth function of key position; measure black offsets."""
    matched = matched.copy()
    offsets = dict(offsets)
    coeffs = np.array([1.0, 0.0])
    for _ in range(3):
        u = boundary[matched] + np.array([offsets[b % 7] for b in boundary[matched]])
        x = centers[matched]
        # Rendered keyboards are perfectly linear; filmed ones need a little curvature.
        degree = 3 if matched.sum() >= 14 else 1
        coeffs = np.polyfit(u, x, degree)
        slope = np.polyval(np.polyder(coeffs), u)
        resid = (x - np.polyval(coeffs, u)) / slope      # in white units
        # Re-measure where each class of black key really sits.
        b_mod = boundary[matched] % 7
        for cls in _BLACK_BOUNDARIES:
            sel = b_mod == cls
            if sel.sum() >= 2:
                offsets[cls] += float(np.median(resid[sel]))
        # Keep the offsets zero-mean so they cannot absorb a global shift.
        mean = float(np.mean(list(offsets.values())))
        offsets = {k: v - mean for k, v in offsets.items()}
        bad = np.abs(resid) > 0.3
        if bad.any() and (matched.sum() - bad.sum()) >= 5:
            idx = np.flatnonzero(matched)
            matched[idx[bad]] = False
    return coeffs, matched, offsets


def _looks_like_keys(
    centers: np.ndarray, boundary: np.ndarray, matched: np.ndarray,
    offsets: dict[int, float], coeffs: np.ndarray,
) -> bool:
    """Is this really a keyboard, or just something striped?

    Evenly spaced bars (a test card, a fence, a progress bar) can be forced
    onto the grid; a keyboard is recognisable by its rhythm — black keys in
    twos and threes — fitting the grid tightly and almost without gaps.
    """
    idx = np.flatnonzero(matched)
    if len(idx) < 7:
        return False
    # Nearly every dark bar between the first and last key must be a key.
    if len(idx) < 0.8 * (idx[-1] - idx[0] + 1):
        return False
    # Both spacings must occur: neighbours within a group, and across a gap.
    steps = np.diff(boundary[idx])
    if np.sum(steps == 1) < 2 or np.sum(steps == 2) < 2:
        return False
    # And the fit must be tight.
    u = boundary[idx] + np.array([offsets[b % 7] for b in boundary[idx]])
    slope = np.polyval(np.polyder(coeffs), u)
    if np.any(slope <= 0):
        return False
    residual = (centers[idx] - np.polyval(coeffs, u)) / slope
    return bool(np.sqrt(np.mean(residual ** 2)) < 0.1)


def _keyboard_extent(bright: np.ndarray, first_start: int, last_end: int, w: float) -> tuple[int, int]:
    """Walk outwards from the outermost black keys to the keyboard's edges."""
    n = len(bright)
    separator = max(2.0, 0.3 * w)   # non-bright runs thinner than this are key gaps

    def walk(pos: int, step: int) -> int:
        gap = 0
        edge = pos - step
        while 0 <= pos < n:
            if bright[pos]:
                gap = 0
                edge = pos
            else:
                gap += 1
                if gap > separator:
                    break
            pos += step
        return edge

    left = walk(first_start - 1, -1)
    right = walk(last_end, +1)
    return left, right + 1


def detect_keyboard(plate: np.ndarray) -> KeyboardLayout:
    """Locate the keyboard in a BGR background plate.

    Raises :class:`KeyboardNotFound` when nothing keyboard-like is visible.
    """
    height, width = plate.shape[:2]
    gray = (0.114 * plate[..., 0] + 0.587 * plate[..., 1] + 0.299 * plate[..., 2]).astype(np.float32)

    dark, _ = _local_masks(gray)
    valid = np.zeros(height, dtype=bool)
    for y in range(height):
        valid[y] = _black_key_candidates(dark[y]) is not None

    # Group valid rows into bands, tolerating a few bad rows inside a band.
    bands: list[tuple[int, int]] = []
    y = 0
    max_gap = max(3, height // 180)
    while y < height:
        if not valid[y]:
            y += 1
            continue
        start = end = y
        gap = 0
        y += 1
        while y < height and gap <= max_gap:
            if valid[y]:
                end, gap = y, 0
            else:
                gap += 1
            y += 1
        bands.append((start, end))

    min_rows = max(4, int(0.012 * height))
    best: tuple[float, dict] | None = None
    for y0, y1 in bands:
        if y1 - y0 + 1 < min_rows:
            continue
        profile = gray[y0:y1 + 1].mean(axis=0)
        profile_dark, profile_bright = _local_masks(profile)
        cand = _black_key_candidates(profile_dark)
        if cand is None:
            continue
        starts, ends, med_width = cand
        centers = (starts + ends) / 2.0
        assigned = _assign_boundaries(centers)
        if assigned is None:
            continue
        boundary, matched, offsets = assigned
        coeffs, matched, offsets = _fit_unit_curve(centers, boundary, matched, offsets)
        n_matched = int(matched.sum())
        if not _looks_like_keys(centers, boundary, matched, offsets, coeffs):
            continue
        score = n_matched * np.sqrt(y1 - y0 + 1)
        if best is None or score > best[0]:
            best = (score, dict(y0=y0, y1=y1, bright=profile_bright, starts=starts, ends=ends,
                                med_width=med_width, coeffs=coeffs, boundary=boundary,
                                matched=matched, offsets=offsets))

    if best is None:
        raise KeyboardNotFound(
            "Couldn't find a piano keyboard in this video. It needs to show a "
            "keyboard with falling notes above it (Synthesia style)."
        )

    b = best[1]
    coeffs = b["coeffs"]
    matched = b["matched"]
    idx = np.flatnonzero(matched)
    first, last = int(idx[0]), int(idx[-1])
    b_first, b_last = int(b["boundary"][first]), int(b["boundary"][last])
    w_mid = float(np.polyval(np.polyder(coeffs), (b_first + b_last) / 2))
    if w_mid < 4:
        raise KeyboardNotFound("The keyboard in this video is too small to read reliably.")

    left_px, right_px = _keyboard_extent(b["bright"], int(b["starts"][first]), int(b["ends"][last]), w_mid)

    # Snap the edges to the nearest white-key boundary on the fitted curve.
    search = np.arange(b_first - 12, b_last + 13)
    edges = np.polyval(coeffs, search.astype(float))
    n_left = int(search[np.argmin(np.abs(edges - left_px))])
    n_right = int(search[np.argmin(np.abs(edges - right_px))])
    # A black key always has a white key on either side.
    n_left = min(n_left, b_first - 1)
    n_right = max(n_right, b_last + 1)
    n_white = n_right - n_left
    if n_white < 7:
        raise KeyboardNotFound("The keyboard in this video is too small to read reliably.")

    # Absolute octave. A leftmost white key of A with 52 whites is a full 88.
    step = n_left % 7
    octave_inferred = True
    if n_white == 52 and step == 5:
        first_diatonic = 5          # A0
        octave_inferred = False
    else:
        candidates = []
        for octave in range(0, 9):
            d0 = 7 * octave + step
            low, high = white_midi(d0), white_midi(d0 + n_white - 1)
            if low < 12 or high > 120:
                continue
            candidates.append((abs((low + high) / 2 - _MIDDLE_OF_PIANO), d0))
        if not candidates:
            raise KeyboardNotFound("The keyboard layout in this video could not be mapped to pitches.")
        first_diatonic = min(candidates)[1]

    # Re-express the curve so that unit 0 is the keyboard's left edge.
    shifted = np.poly1d(coeffs)(np.poly1d([1.0, float(n_left)]))

    return KeyboardLayout(
        frame_width=width,
        frame_height=height,
        n_white=n_white,
        first_diatonic=first_diatonic,
        y_top=int(b["y0"]),
        y_bottom=int(b["y1"]),
        unit_poly=tuple(float(c) for c in shifted.coeffs),
        black_offsets={k: float(v) for k, v in b["offsets"].items()},
        black_width=float(b["med_width"] / w_mid),
        octave_inferred=octave_inferred,
        octave_source="guessed" if octave_inferred else "full",
        matched_black_keys=int(matched.sum()),
    )
