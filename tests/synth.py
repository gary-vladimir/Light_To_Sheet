"""
Synthetic Synthesia-style videos with known ground truth.

``render_video`` draws falling blocks over a keyboard from a list of notes and
encodes the result with FFmpeg, so the engine can be scored against exactly
what was drawn. The style knobs cover the variation seen in real videos:
keyboard size and position, block widths, colours, compression, names on
the blocks, sparkles and title cards.
"""

from __future__ import annotations

import random
import subprocess
import wave
from dataclasses import dataclass, field

import cv2
import numpy as np

_WHITE_PC = (0, 2, 4, 5, 7, 9, 11)
# Black-key centre offset from the boundary right of the white key below it.
_BLACK_OFFSET = {1: -0.08, 3: 0.08, 6: -0.14, 8: 0.0, 10: 0.14}


@dataclass
class TruthNote:
    midi: int
    start: float
    end: float
    hand: str = "R"


@dataclass
class Style:
    width: int = 640
    height: int = 360
    fps: float = 30.0
    low: int = 21                    # lowest key drawn (must be a white key)
    high: int = 108                  # highest key drawn (must be a white key)
    keyboard_top: float = 0.80       # fraction of frame height
    keyboard_height: float = 0.20
    x_margin: float = 0.0            # fraction of width left empty on each side
    fall_seconds: float = 3.0        # time for a note to cross the lane
    background: tuple[int, int, int] = (48, 48, 48)      # RGB
    guide_lines: bool = True
    colors: dict = field(default_factory=lambda: {"L": (110, 160, 235), "R": (250, 150, 40)})
    black_shade: float = 0.6         # black-key blocks are drawn this much darker
    black_block: float = 0.62        # black-key block width in white-key widths
    white_inset: float = 0.06        # gap each side of a white block, in white widths
    seam_px: float = 1.5             # gap left at the top of every block (frame px)
    corner: float = 0.25             # corner radius in white widths
    names: float = 0.0               # how tall the notes' names on the blocks are, in white-key widths
    outline: float = 0.0             # blocks are only lines this thick, in white-key widths, with nothing inside
    sparkles: bool = False
    title_card: bool = False
    crf: int = 26
    lead_in: float = 1.0
    tail: float = 1.0
    tilt: float = 0.0                # camera tilt, degrees clockwise
    crop: tuple[float, float] = (0.0, 0.0)       # fraction of the width cut off left and right
    fade: float = 0.0                # seconds the picture takes to appear
    title_until: float = 0.0         # bright title over lanes and keys, wiped off from the right
    drift: float = 0.0               # lanes beside their keys mid-keyboard, in white-key widths
    sound: bool = False              # a simple piano on the sound track
    smoke: float = 0.0               # how thick the smoke is that rises from where notes land (0 to 1)
    smoke_front: float = 0.0         # share of it that drifts in front of the blocks, not behind them
    smoke_color: tuple | None = None # RGB; as a rule smoke is lit in the colour of its note
    glow: float = 0.0                # light that blocks throw on what is around them (0 to 1)


def _is_black(midi: int) -> bool:
    return midi % 12 in _BLACK_OFFSET


def _white_index(midi: int) -> int:
    """Number of white keys below ``midi`` (absolute)."""
    octave, pc = divmod(midi, 12)
    return octave * 7 + sum(1 for w in _WHITE_PC if w < pc)


class _Geometry:
    def __init__(self, style: Style, scale: int) -> None:
        self.scale = scale
        self.W = style.width * scale
        self.H = style.height * scale
        n_white = _white_index(style.high) - _white_index(style.low) + 1
        margin = style.x_margin * self.W
        self.white_w = (self.W - 2 * margin) / n_white
        self.x0 = margin
        self.low_white = _white_index(style.low)
        self.kb_top = int(round(style.keyboard_top * self.H))
        self.kb_bottom = int(round((style.keyboard_top + style.keyboard_height) * self.H))
        self.n_white = n_white
        self.style = style

    def white_left(self, midi: int) -> float:
        return self.x0 + (_white_index(midi) - self.low_white) * self.white_w

    def black_center(self, midi: int) -> float:
        boundary = self.white_left(midi + 1)
        return boundary + _BLACK_OFFSET[midi % 12] * self.white_w

    def block_span(self, midi: int) -> tuple[float, float]:
        s = self.style
        if _is_black(midi):
            c = self.black_center(midi)
            half = s.black_block * self.white_w / 2
            return c - half, c + half
        left = self.white_left(midi)
        inset = s.white_inset * self.white_w
        return left + inset, left + self.white_w - inset


def _draw_keyboard(img: np.ndarray, geo: _Geometry, lit: dict[int, tuple[int, int, int]]) -> None:
    s = geo.style
    top, bottom = geo.kb_top, geo.kb_bottom
    img[top:bottom] = (10, 10, 10)
    gap = max(1, geo.scale)
    for midi in range(s.low, s.high + 1):
        if _is_black(midi):
            continue
        x = geo.white_left(midi)
        color = lit.get(midi, (236, 236, 228))
        cv2.rectangle(img, (int(round(x)) + gap // 2, top), (int(round(x + geo.white_w)) - gap, bottom - 1),
                      color, -1)
    black_h = int(0.62 * (bottom - top))
    half = 0.3 * geo.white_w
    for midi in range(s.low, s.high + 1):
        if not _is_black(midi):
            continue
        c = geo.black_center(midi)
        color = lit.get(midi, (18, 18, 18))
        cv2.rectangle(img, (int(round(c - half)), top), (int(round(c + half)), top + black_h), color, -1)


def _rounded_rect(img, x0, y0, x1, y1, radius, color) -> None:
    x0, y0, x1, y1 = int(round(x0)), int(round(y0)), int(round(x1)), int(round(y1))
    if x1 <= x0 or y1 <= y0:
        return
    r = int(max(0, min(radius, (x1 - x0) / 2, (y1 - y0) / 2)))
    if r <= 0:
        cv2.rectangle(img, (x0, y0), (x1, y1), color, -1)
        return
    cv2.rectangle(img, (x0 + r, y0), (x1 - r, y1), color, -1)
    cv2.rectangle(img, (x0, y0 + r), (x1, y1 - r), color, -1)
    for cx, cy in ((x0 + r, y0 + r), (x1 - r, y0 + r), (x0 + r, y1 - r), (x1 - r, y1 - r)):
        cv2.circle(img, (cx, cy), r, color, -1)


def _print_name(img, midi: int, box: tuple[float, float, float, float], white_w: float, size: float) -> None:
    """Write a note's name on its block in dark letters, close to the end that lands."""
    name = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")[midi % 12]
    font, thick = cv2.FONT_HERSHEY_SIMPLEX, max(2, round(0.07 * white_w))
    scale = size * white_w * (0.75 if _is_black(midi) else 1.0) / 22        # letters of this font are 22 px tall
    (width, height), _ = cv2.getTextSize(name, font, scale, thick)
    x0, y_top, x1, y_bottom = box
    if y_bottom - y_top > 1.4 * height:
        place = int((x0 + x1 - width) / 2), int(y_bottom - 0.15 * height)
        cv2.putText(img, name, place, font, scale, (10, 10, 10), thick, cv2.LINE_AA)


class _Smoke:
    """Soft plumes that rise from where notes land, drift, spread over the lanes beside them, and fade.

    A plume is a string of puffs sent up for as long as its note sounds. They
    are painted small and enlarged, which is quick and leaves no hard edge.
    """
    CELL = 16                   # px of the big picture to one of the small

    def __init__(self, geo: _Geometry, notes: list[TruthNote], rng: random.Random) -> None:
        s = geo.style
        self.size = (geo.W, geo.kb_top)
        self.shape = (geo.kb_top // self.CELL, geo.W // self.CELL)
        self.y, self.x = np.mgrid[0:self.shape[0], 0:self.shape[1]].astype(np.float32) * self.CELL
        self.thickness = s.smoke
        height, width = geo.kb_top, geo.white_w
        puffs = []                              # born, life, x, drift, sway, phase, rise, radius, weight, front, colour
        for n in notes:
            x0, x1 = geo.block_span(n.midi)
            sent, last = n.start, max(n.start + 0.12, min(n.end, n.start + 1.5))
            while sent < last:
                puffs.append((sent, rng.uniform(1.3, 2.4), (x0 + x1) / 2 + rng.uniform(-0.6, 0.6) * width,
                              rng.uniform(-0.9, 0.9) * width, rng.uniform(0.2, 0.9) * width, rng.uniform(0, 6.3),
                              rng.uniform(0.38, 0.62) * height, rng.uniform(0.7, 1.3) * width, rng.uniform(0.35, 1.0),
                              rng.random() < s.smoke_front, *(s.smoke_color or s.colors[n.hand])))
                sent += rng.uniform(0.05, 0.11)
        self.puffs = np.array(puffs, dtype=np.float32).reshape(-1, 13)
        self.bottom = height

    def over(self, img: np.ndarray, t: float, front: bool) -> None:
        """Lay the smoke that is behind (or in ``front`` of) the blocks at time ``t`` over the lanes."""
        born, life = self.puffs[:, 0], self.puffs[:, 1]
        now = self.puffs[(born <= t) & (t < born + life) & ((self.puffs[:, 9] > 0) == front)]
        if not len(now):
            return
        age = t - now[:, 0]
        old = age / now[:, 1]
        cx = now[:, 2] + now[:, 3] * age + now[:, 4] * np.sin(1.7 * age + now[:, 5]) * old
        cy = self.bottom - now[:, 6] * age * (1 - 0.25 * old)
        r = now[:, 7] * (0.7 + 1.8 * old)
        weight = 1.1 * now[:, 8] * np.minimum(1, age / 0.15) * (1 - old) ** 0.8
        blobs = np.exp(-(((self.x[None] - cx[:, None, None]) / r[:, None, None]) ** 2
                         + ((self.y[None] - cy[:, None, None]) / (1.5 * r[:, None, None])) ** 2)) * weight[:, None, None]
        total = blobs.sum(axis=0)
        color = np.einsum("nyx,nc->yxc", blobs, now[:, 10:13]) / np.maximum(total, 1e-6)[..., None]
        opacity = self.thickness * (1 - np.exp(-total))
        veil = cv2.resize(np.dstack([color * opacity[..., None], opacity]), self.size, interpolation=cv2.INTER_LINEAR)
        lanes = img[:self.bottom]
        lanes[:] = np.clip(lanes * (1 - veil[..., 3:]) + veil[..., :3], 0, 255)


def _add_glow(img: np.ndarray, geo: _Geometry, blocks: list) -> None:
    """Let ``blocks`` (rectangle, colour) shine on what is around them."""
    cell = 8
    light = np.zeros((geo.H // cell, geo.W // cell, 3), dtype=np.uint8)
    for box, color in blocks:
        _rounded_rect(light, *(v / cell for v in box), 0, color)
    light = cv2.GaussianBlur(light, (0, 0), 0.45 * geo.white_w / cell)
    light = cv2.resize(light, (geo.W, geo.H), interpolation=cv2.INTER_LINEAR)
    cv2.add(img, cv2.convertScaleAbs(light, alpha=geo.style.glow), dst=img)


def piano(notes: list[TruthNote], seconds: float, rate: int = 22050) -> np.ndarray:
    """What ``notes`` sound like: decaying strings with a few overtones, damped on release."""
    out = np.zeros(int(seconds * rate) + rate, dtype=np.float32)
    for n in notes:
        first = int(n.start * rate)
        t = np.arange(int((n.end - n.start + 0.15) * rate)) / rate
        f = 440.0 * 2 ** ((n.midi - 69) / 12)
        tone = sum(a * np.sin(2 * np.pi * k * f * t) for k, a in ((1, 1.0), (2, 0.5), (3, 0.3), (4, 0.15)))
        damp = np.minimum(1.0, np.exp(-(t - (n.end - n.start)) / 0.03))
        out[first:first + len(t)] += (tone * np.exp(-t / 1.2) * damp * np.minimum(1, t / 0.004))[:len(out) - first]
    return out[:int(seconds * rate)] / max(1.0, float(np.abs(out).max()))


def _sound(path: str, notes: list[TruthNote], seconds: float) -> str:
    with wave.open(path, "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(22050)
        f.writeframes((piano(notes, seconds) * 30000).astype("<i2").tobytes())
    return path


def render_video(path: str, notes: list[TruthNote], style: Style | None = None, seed: int = 0) -> list[TruthNote]:
    """Render ``notes`` to ``path``. Returns the notes shifted by the lead-in."""
    style = style or Style()
    rng = random.Random(seed)
    scale = 2                                   # supersample for soft, realistic edges
    geo = _Geometry(style, scale)
    speed = geo.kb_top / style.fall_seconds     # supersampled px per second

    shifted = [TruthNote(n.midi, n.start + style.lead_in, n.end + style.lead_in, n.hand) for n in notes]
    total = max(n.end for n in shifted) + style.tail
    n_frames = int(round(total * style.fps))

    base = np.zeros((geo.H, geo.W, 3), dtype=np.uint8)
    base[:] = style.background
    if style.guide_lines:
        for midi in range(style.low, style.high + 1):
            if midi % 12 == 0 and not _is_black(midi):
                x = int(round(geo.white_left(midi)))
                cv2.line(base, (x, 0), (x, geo.kb_top), tuple(min(255, c + 14) for c in style.background), 1)

    cmd = [
        "ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{style.width}x{style.height}", "-r", f"{style.fps}", "-i", "-",
        *(["-i", _sound(path + ".wav", shifted, total), "-c:a", "aac"] if style.sound else []),
        "-c:v", "libx264", "-preset", "veryfast", "-crf", str(style.crf),
        "-pix_fmt", "yuv420p", path,
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    ordered = sorted(shifted, key=lambda n: _is_black(n.midi))   # black blocks on top
    smoke = _Smoke(geo, shifted, rng) if style.smoke else None
    for f in range(n_frames):
        t = f / style.fps
        img = base.copy()
        lit: dict[int, tuple[int, int, int]] = {}
        falling = []                        # note, its rectangle and its colour
        for n in ordered:
            y_bottom = geo.kb_top - (n.start - t) * speed
            y_top = geo.kb_top - (n.end - t) * speed + style.seam_px * scale
            if y_bottom < 0 or y_top > geo.kb_top:
                continue
            color = style.colors[n.hand]
            if _is_black(n.midi):
                color = tuple(int(c * style.black_shade) for c in color)
            x0, x1 = geo.block_span(n.midi)
            aside = style.drift * geo.white_w * np.sin(np.pi * (x0 + x1) / 2 / geo.W)
            falling.append((n, (x0 + aside, y_top, x1 + aside, y_bottom), color))
            if n.start <= t < n.end:
                lit[n.midi] = color
        if smoke:
            smoke.over(img, t, front=False)
        if style.glow:
            _add_glow(img, geo, [(box, color) for _, box, color in falling])
        for n, (x0, y_top, x1, y_bottom), color in falling:
            _rounded_rect(img, x0, y_top, x1, y_bottom, style.corner * geo.white_w, color)
            if style.outline:
                line = style.outline * geo.white_w
                _rounded_rect(img, x0 + line, y_top + line, x1 - line, y_bottom - line, style.corner * geo.white_w - line,
                              style.background)
            if style.names:
                _print_name(img, n.midi, (x0, y_top, x1, y_bottom), geo.white_w, style.names)
        if smoke:
            smoke.over(img, t, front=True)
        if style.sparkles:
            for midi in lit:
                x0, x1 = geo.block_span(midi)
                for _ in range(6):
                    px = int(rng.uniform(x0 - geo.white_w, x1 + geo.white_w))
                    py = int(geo.kb_top - rng.uniform(0, 0.12 * geo.kb_top))
                    cv2.circle(img, (px, py), scale, (255, 255, 230), -1)
        if style.title_card and t < style.lead_in * 0.8:
            cv2.putText(img, "PIANO", (int(geo.W * 0.25), int(geo.kb_top * 0.5)),
                        cv2.FONT_HERSHEY_DUPLEX, 3.0 * scale, (240, 240, 240), 4 * scale)
        _draw_keyboard(img, geo, lit)
        frame = cv2.resize(img, (style.width, style.height), interpolation=cv2.INTER_AREA)
        if t < style.fade:
            frame = (frame * (t / style.fade)).astype(np.uint8)
        if t < style.title_until:
            shown = frame.copy()
            for y in (0.45, 0.95):
                cv2.putText(shown, "PIANO", (int(0.2 * style.width), int(y * style.height)),
                            cv2.FONT_HERSHEY_DUPLEX, 0.005 * style.width, (250, 250, 250), 8)
            edge = int(style.width * min(1.0, 2 * (1 - t / style.title_until)))
            frame[:, :edge] = shown[:, :edge]
        if style.tilt:
            turn = cv2.getRotationMatrix2D((style.width / 2, style.height / 2), -style.tilt, 1.0)
            frame = cv2.warpAffine(frame, turn, (style.width, style.height), flags=cv2.INTER_LINEAR)
        if any(style.crop):
            left, right = (int(round(c * style.width)) for c in style.crop)
            frame = cv2.resize(frame[:, left:style.width - right], (style.width, style.height),
                               interpolation=cv2.INTER_LINEAR)
        proc.stdin.write(frame.tobytes())
    proc.stdin.close()
    if proc.wait() != 0:
        raise RuntimeError("ffmpeg failed while encoding the synthetic video")
    return shifted


# ---------------------------------------------------------------------------
# Songs
# ---------------------------------------------------------------------------

def demo_song(seconds: float = 12.0, bpm: float = 100.0, seed: int = 1,
              low: int = 36, high: int = 96) -> list[TruthNote]:
    """A pop-style two-hand arrangement: left-hand chords, right-hand melody.

    Deliberately includes the cases that are hard to read off a video:
    repeated notes with no gap, adjacent white+black keys sounding together,
    neighbouring black keys, and wide chords.
    """
    rng = random.Random(seed)
    beat = 60.0 / bpm
    notes: list[TruthNote] = []
    scale = [0, 2, 4, 5, 7, 9, 11]
    roots = [0, 9, 5, 7]                         # I vi IV V in C
    t = 0.0
    bar = 0
    melody = 72
    while t < seconds:
        root = 48 + roots[bar % 4]
        # Left hand: root + fifth held, octave repeated on the beat.
        notes.append(TruthNote(root - 12, t, t + 4 * beat, "L"))
        for b in range(4):
            notes.append(TruthNote(root, t + b * beat, t + (b + 1) * beat, "L"))       # repeated, no gap
            notes.append(TruthNote(root + 7, t + b * beat + beat / 2, t + (b + 1) * beat, "L"))
        # Right hand: eighths and sixteenths on the scale, with chromatic neighbours.
        pos = t
        while pos < t + 4 * beat - 1e-6:
            dur = rng.choice([beat / 2, beat / 2, beat / 4, beat])
            dur = min(dur, t + 4 * beat - pos)
            step = rng.choice([-2, -1, -1, 0, 1, 1, 2])
            idx = scale.index(melody % 12) if melody % 12 in scale else 0
            idx += step
            melody = 12 * (melody // 12 + idx // 7) + scale[idx % 7]
            melody = max(60, min(88, melody))
            notes.append(TruthNote(melody, pos, pos + dur, "R"))
            if rng.random() < 0.2:               # chromatic neighbour sounding together
                notes.append(TruthNote(melody + 1, pos, pos + dur, "R"))
            if rng.random() < 0.15:              # a third above
                notes.append(TruthNote(melody + 4, pos, pos + dur, "R"))
            pos += dur
        t += 4 * beat
        bar += 1
    notes = [n for n in notes if low <= n.midi <= high]
    return _dedupe(notes)


def stress_song(low: int = 48, high: int = 84) -> list[TruthNote]:
    """Every adjacent-key combination, one after another."""
    notes: list[TruthNote] = []
    t = 0.0
    for base in range(low, high - 2):
        notes.append(TruthNote(base, t, t + 0.3, "R"))
        notes.append(TruthNote(base + 1, t, t + 0.3, "R"))         # semitone pair
        t += 0.4
        notes.append(TruthNote(base, t, t + 0.3, "L"))
        notes.append(TruthNote(base + 2, t, t + 0.3, "L"))         # whole-tone pair
        t += 0.4
    return notes


def quick_song() -> list[TruthNote]:
    """Quick notes on a few keys at a time: the same key again and again, a run, a chord.

    In a video with smoke, each of them falls into the smoke of the ones before it.
    """
    notes: list[TruthNote] = []
    t = 0.0
    for base, hand in ((72, "R"), (48, "L"), (79, "R")):
        for rest in (0.0, 0.05, 0.1, 0.2):                         # the same key again after a breath
            notes.append(TruthNote(base + 4, t, t + 0.12, hand))
            t += 0.12 + rest
        for step in (0, 2, 1, 5, 7):
            notes.append(TruthNote(base + step, t, t + 0.1, hand))
            t += 0.11
        for step in (0, 4, 7):
            notes.append(TruthNote(base + step, t, t + 0.35, hand))
        t += 0.7
    return notes


def smoky_song() -> list[TruthNote]:
    """A quick figure that raises a lot of smoke, a few notes that fall into it, and quiet company far away."""
    notes = [TruthNote(midi, 0.2 * i, 0.2 * i + 0.12, "R") for i in range(5) for midi in (72, 76)]
    notes += [TruthNote(74, 1.2, 1.5, "R"), TruthNote(77, 1.5, 1.8, "R"), TruthNote(72, 1.7, 2.1, "R"),
              TruthNote(76, 2.2, 2.6, "R")]
    company = (41, 48, 55, 36, 45, 52, 38, 50, 43, 57, 40, 47, 53, 37, 46, 54, 39, 49)
    return notes + [TruthNote(midi, 0.5 * i, 0.5 * i + 0.4, "L") for i, midi in enumerate(company)]


def _dedupe(notes: list[TruthNote]) -> list[TruthNote]:
    """Drop notes that would overlap another note on the same key."""
    notes = sorted(notes, key=lambda n: (n.midi, n.start))
    out: list[TruthNote] = []
    last_end: dict[int, float] = {}
    for n in notes:
        if n.start < last_end.get(n.midi, -1.0) - 1e-9:
            continue
        out.append(n)
        last_end[n.midi] = n.end
    return sorted(out, key=lambda n: (n.start, n.midi))


# ---------------------------------------------------------------------------
# Scoring
# ---------------------------------------------------------------------------

@dataclass
class Score:
    truth: int
    detected: int
    matched: int
    onset_error: float       # mean |error| in seconds over matched notes
    offset_error: float
    hand_accuracy: float
    missed: list
    extra: list

    @property
    def recall(self) -> float:
        return self.matched / self.truth if self.truth else 1.0

    @property
    def precision(self) -> float:
        return self.matched / self.detected if self.detected else 1.0

    def __str__(self) -> str:
        return (f"recall {self.recall:.3f} precision {self.precision:.3f} "
                f"({self.matched}/{self.truth} truth, {self.detected} detected) "
                f"onset ±{self.onset_error * 1000:.0f}ms offset ±{self.offset_error * 1000:.0f}ms "
                f"hands {self.hand_accuracy:.2f}")


def score(truth: list[TruthNote], detected: list, tolerance: float = 0.06) -> Score:
    """Match detected notes to ground truth by pitch and onset time."""
    remaining = list(detected)
    matched = 0
    onset_err = offset_err = 0.0
    hands_ok = 0
    missed = []
    for t in sorted(truth, key=lambda n: n.start):
        best, best_err = None, tolerance
        for d in remaining:
            if d.midi != t.midi:
                continue
            err = abs(d.start - t.start)
            if err <= best_err:
                best, best_err = d, err
        if best is None:
            missed.append(t)
            continue
        remaining.remove(best)
        matched += 1
        onset_err += best_err
        offset_err += abs(best.end - t.end)
        hands_ok += int(getattr(best, "hand", t.hand) == t.hand)
    return Score(
        truth=len(truth), detected=len(detected), matched=matched,
        onset_error=onset_err / matched if matched else 0.0,
        offset_error=offset_err / matched if matched else 0.0,
        hand_accuracy=hands_ok / matched if matched else 0.0,
        missed=missed, extra=remaining,
    )


# ---------------------------------------------------------------------------
# Note lists for testing the musical half without rendering a video
# ---------------------------------------------------------------------------

def waltz(bpm: float, bars: int = 16) -> list[TruthNote]:
    """Oom-pah-pah in 3/4 with a melody on top."""
    beat = 60.0 / bpm
    rng = random.Random(3)
    out: list[TruthNote] = []
    for b in range(bars):
        t = b * 3 * beat
        root = 48 + [0, 5, 7, 0][b % 4]
        out.append(TruthNote(root - 12, t, t + 3 * beat, "L"))
        for k in (1, 2):
            out.append(TruthNote(root + 4, t + k * beat, t + (k + 1) * beat, "L"))
            out.append(TruthNote(root + 7, t + k * beat, t + (k + 1) * beat, "L"))
        m = 72 + rng.choice([0, 2, 4, 5, 7])
        out.append(TruthNote(m, t, t + 2 * beat, "R"))
        out.append(TruthNote(m + 2, t + 2 * beat, t + 2.5 * beat, "R"))
        out.append(TruthNote(m + 4, t + 2.5 * beat, t + 3 * beat, "R"))
    return out


def six_eight(dotted_bpm: float, bars: int = 16) -> list[TruthNote]:
    """Rolling eighths in 6/8; ``dotted_bpm`` counts dotted quarters."""
    beat = 60.0 / dotted_bpm
    eighth = beat / 3
    rng = random.Random(4)
    out: list[TruthNote] = []
    for b in range(bars):
        t = b * 2 * beat
        root = 45 + [0, 5, 7, 3][b % 4]
        for k, interval in enumerate([0, 7, 12, 16, 12, 7]):
            out.append(TruthNote(root + interval, t + k * eighth, t + (k + 1) * eighth, "L"))
        m = 69 + rng.choice([0, 3, 5, 7])
        out.append(TruthNote(m, t, t + beat, "R"))
        out.append(TruthNote(m + 2, t + beat, t + beat + 2 * eighth, "R"))
        out.append(TruthNote(m + 3, t + beat + 2 * eighth, t + 2 * beat, "R"))
    return out


# More textures, for the rhythm tests. In all of them the bass note or the
# harmony marks the bar, never the number of notes struck at once.

def _tune(rng: random.Random, start: float, beats: float, beat: float, lengths: list[float]) -> list[TruthNote]:
    """A wandering right-hand line filling ``beats`` with notes of the given lengths."""
    out: list[TruthNote] = []
    pos, pitch = 0.0, 72
    while pos < beats - 1e-9:
        length = min(rng.choice(lengths), beats - pos)
        pitch = max(62, min(86, pitch + rng.choice([-4, -3, -2, -1, 1, 2, 3, 4])))
        out.append(TruthNote(pitch, start + pos * beat, start + (pos + length) * beat - 0.03, "R"))
        pos += length
    return out


def alberti(bpm: float, bars: int = 16, seed: int = 5) -> list[TruthNote]:
    """4/4: broken chords in left-hand eighths (low, high, middle, high) under a tune."""
    beat, rng, out = 60.0 / bpm, random.Random(seed), []
    for b in range(bars):
        t, root = b * 4 * beat, [48, 43, 45, 41][b % 4]
        for k in range(8):
            pitch = root + [0, 7, 4, 7][k % 4]
            out.append(TruthNote(pitch, t + k * beat / 2, t + (k + 1) * beat / 2 - 0.03, "L"))
        out += _tune(rng, t, 4, beat, [1, 1, 2, 0.5, 0.5])
    return out


def stride(bpm: float, bars: int = 16, seed: int = 6) -> list[TruthNote]:
    """4/4: bass note, chord, bass note, chord."""
    beat, rng, out = 60.0 / bpm, random.Random(seed), []
    for b in range(bars):
        t, root = b * 4 * beat, [36, 41, 43, 36][b % 4]
        for k, bass in ((0, root), (2, root + 7)):
            out.append(TruthNote(bass, t + k * beat, t + (k + 1) * beat - 0.03, "L"))
            out += [TruthNote(root + 12 + i, t + (k + 1) * beat, t + (k + 2) * beat - 0.03, "L") for i in (4, 7)]
        out += _tune(rng, t, 4, beat, [0.5, 0.5, 1, 1, 1.5])
    return out


def light_waltz(bpm: float, bars: int = 16, seed: int = 8) -> list[TruthNote]:
    """3/4: bass, chord, chord with nothing held."""
    beat, rng, out = 60.0 / bpm, random.Random(seed), []
    for b in range(bars):
        t, root = b * 3 * beat, [36, 43, 41, 36][b % 4]
        out.append(TruthNote(root, t, t + beat - 0.03, "L"))
        for k in (1, 2):
            out += [TruthNote(root + 12 + i, t + k * beat, t + (k + 1) * beat - 0.03, "L") for i in (4, 7)]
        out += _tune(rng, t, 3, beat, [1, 1, 2, 0.5])
    return out


def arpeggio_waltz(bpm: float, bars: int = 16, seed: int = 9) -> list[TruthNote]:
    """3/4: six left-hand eighths to the bar under a tune in quarters."""
    beat, rng, out = 60.0 / bpm, random.Random(seed), []
    for b in range(bars):
        t, root = b * 3 * beat, [45, 41, 48, 43][b % 4]
        for k, interval in enumerate([0, 7, 12, 7, 16, 7]):
            out.append(TruthNote(root + interval, t + k * beat / 2, t + (k + 1) * beat / 2 - 0.03, "L"))
        out += _tune(rng, t, 3, beat, [1, 1, 2, 3])
    return out


def ballad(bpm: float, bars: int = 16) -> list[TruthNote]:
    """4/4: left-hand arpeggio in eighths, right-hand chords pushed off the beat."""
    beat, out = 60.0 / bpm, []
    for b in range(bars):
        t, root = b * 4 * beat, [41, 43, 45, 36][b % 4]
        for k, interval in enumerate([0, 7, 12, 7, 0, 7, 12, 7]):
            out.append(TruthNote(root + interval, t + k * beat / 2, t + (k + 1) * beat / 2 - 0.03, "L"))
        for pos, length in ((0, 1.5), (1.5, 1.5), (3, 1)):
            out += [TruthNote(root + 24 + i, t + pos * beat, t + (pos + length) * beat - 0.03, "R") for i in (0, 4, 7)]
    return out


def six_eight_chords(dotted_bpm: float, bars: int = 16, seed: int = 13) -> list[TruthNote]:
    """6/8: bass note then two chords, twice a bar."""
    beat, rng, out = 60.0 / dotted_bpm, random.Random(seed), []
    eighth = beat / 3
    for b in range(bars):
        t, root = b * 2 * beat, [45, 50, 52, 45][b % 4]
        for half, bass in ((0, root - 12), (1, root - 5)):
            h = t + half * beat
            out.append(TruthNote(bass, h, h + eighth - 0.03, "L"))
            for k in (1, 2):
                out += [TruthNote(root + i, h + k * eighth, h + (k + 1) * eighth - 0.03, "L") for i in (3, 7)]
        out += _tune(rng, t, 2, beat, [1, 1, 2 / 3, 1 / 3, 2])
    return out


def with_upbeat(song: list[TruthNote], beat: float) -> list[TruthNote]:
    """The same song starting with a one-beat pickup note."""
    shifted = [TruthNote(n.midi, n.start + beat, n.end + beat, n.hand) for n in song]
    return [TruthNote(67, 0.0, beat - 0.03, "R")] + shifted


def two_against_three(bars: int = 24) -> list[TruthNote]:
    """Six eighths to the bar: the left hand groups them in threes, the right in twos.

    Honestly ambiguous between 6/8 and 3/4, which is the point.
    """
    eighth, out = 0.25, []
    for b in range(bars):
        t, root = b * 6 * eighth, 45 + [0, 5, 7, 3][b % 4]
        for k, interval in enumerate([0, 7, 12, 0, 7, 12]):
            out.append(TruthNote(root + interval, t + k * eighth, t + (k + 1) * eighth - 0.03, "L"))
        for k in range(3):
            out.append(TruthNote(72 + [0, 4, 7][(b + k) % 3], t + 2 * k * eighth, t + 2 * (k + 1) * eighth - 0.03, "R"))
    return out


def as_notes(truth: list[TruthNote], jitter: float = 0.008, offset: float = 1.0, seed: int = 0):
    """Ground truth as engine ``Note`` objects, with detection-like timing jitter."""
    from src.notes import Note

    rng = random.Random(seed)
    return [
        Note(midi=t.midi, start=t.start + offset + rng.gauss(0, jitter),
             end=t.end + offset + rng.gauss(0, jitter), hand=t.hand)
        for t in truth
    ]
