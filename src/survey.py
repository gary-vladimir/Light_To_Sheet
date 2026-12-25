"""
First look at a video: background, keyboard and scroll speed.

A handful of short bursts of frames are pulled from across the video. From
them we derive everything the main decoding pass needs up front:

- **Background plate** — the per-pixel median over time. Falling notes move,
  so the median erases them and leaves the static scene (keyboard included).
  Unlike calibrating on the first two seconds, this survives intros, title
  cards and fades.
- **Keyboard layout** — see :mod:`src.keyboard`.
- **Scroll speed** — how many pixels per second the notes fall, measured by
  correlating each burst's frames against each other along the vertical axis.
- **Scan line** — the row where notes are read, placed mid-way down the lane
  so it clears both watermarks at the top and impact sparkles at the bottom.
"""

from __future__ import annotations

import os
import threading
import zlib
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from functools import wraps
from typing import Callable

import cv2
import numpy as np

from .keyboard import (
    Alignment, KeyboardLayout, KeyboardNotFound, detect_keyboard, layout_from_alignment,
)
from .video import VideoInfo, grab_burst

BURST_SECONDS = 0.5
BURST_COUNT = 16
SEEK_RUN_UP = 6.0          # seconds of decode run-up for files that seek badly
_NOISE_FLOOR = 36.0        # summed |BGR| difference below this is treated as background

PIXELS_AT_ONCE = 2 * 1920 * 1088    # two decoders for full HD, one for anything larger

_WORKERS = min(4, os.cpu_count() or 4)

# Decoders need the most memory of all while a video is looked at, so videos
# that come at the same time are looked at one after the other.
_turn = threading.RLock()


class NoFallingNotes(RuntimeError):
    """A keyboard was found, but nothing was seen falling towards it."""


@dataclass
class Survey:
    plate: np.ndarray            # (H, W, 3) uint8 background
    layout: KeyboardLayout
    speed: float                 # analysis px per second (positive = falling)
    speed_confidence: float      # 0..1 mean normalised correlation at the chosen speed
    zone_top: int                # first row where falling notes are visible
    scan_y: int                  # row where notes are read
    size: tuple[int, int]        # analysis (width, height)
    #: Seconds of decode run-up this file needs after a seek (0 for most).
    seek_run_up: float = 0.0
    tilt: float = 0.0            # degrees the picture is turned by to level the keyboard


def _activity(frames: np.ndarray, plate: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Summed absolute BGR difference from the plate, noise-gated.

    Returns it with every 4 columns made one, float32 ``(n, h, w / 4)``, which
    is cheaper and immune to sub-pixel jitter; and how much there is in each
    row of the picture on average.
    """
    plate, w4 = np.ascontiguousarray(plate), plate.shape[1] // 4 * 4
    out = np.empty((len(frames), len(plate), w4 // 4), dtype=np.float32)
    per_row = np.zeros(len(plate))
    for i, frame in enumerate(frames):
        diff = cv2.absdiff(np.ascontiguousarray(frame), plate).sum(axis=-1, dtype=np.float32)
        diff[diff < _NOISE_FLOOR] = 0.0
        per_row += diff.sum(axis=1)
        out[i] = diff[:, :w4].reshape(len(plate), -1, 4).mean(axis=2)
    return out, per_row / (len(frames) * plate.shape[1])


def _is_frozen(burst: np.ndarray) -> bool:
    """True when (nearly) every frame of the burst is a copy of the previous one."""
    sample = burst[:, ::4, ::4].astype(np.int16)
    change = np.abs(np.diff(sample, axis=0)).mean(axis=(1, 2, 3))
    return bool(np.median(change) < 0.02)


def _has_content(frame: np.ndarray, plate: np.ndarray) -> bool:
    """True when the frame shows something the background plate does not."""
    diff = np.abs(frame[::4, ::4].astype(np.int16) - plate[::4, ::4].astype(np.int16)).sum(axis=-1)
    return bool((diff > 3 * _NOISE_FLOOR).mean() > 0.002)


def _burst_speed_curve(act: np.ndarray, max_shift: float, grid: np.ndarray) -> tuple[np.ndarray, float]:
    """Score every candidate per-frame shift for one burst.

    ``act`` is ``(n, h, w)``. Only the *edges* of blocks carry motion
    information — a long held note looks the same at every vertical shift —
    so the correlation is run on the vertical gradient. For each lag ``k``
    between frames we compute the normalised cross-correlation; a candidate
    speed ``s`` is scored by how well the correlations at shifts ``s*k`` line
    up across all lags. Returns ``(curve over grid, edge energy)``.
    """
    n, h, _ = act.shape
    # Light vertical blur first, so a sub-pixel shift between frames does not
    # destroy the match between two sharp edges.
    soft = act.copy()
    soft[:, 1:-1] = 0.25 * act[:, :-2] + 0.5 * act[:, 1:-1] + 0.25 * act[:, 2:]
    edges = np.zeros_like(act)
    edges[:, 1:-1] = soft[:, 2:] - soft[:, :-2]
    power = (edges ** 2).sum(axis=(1, 2))
    energy = float(np.sqrt(power).mean())
    size = 1 << int(np.ceil(np.log2(2 * h)))
    spectra = np.fft.rfft(edges, n=size, axis=1)
    total = np.zeros_like(grid)
    counts = np.zeros_like(grid)
    shifts = np.arange(-size // 2, size // 2)
    for k in range(1, n):
        cross = (np.conj(spectra[:-k]) * spectra[k:]).sum(axis=(0, 2))
        corr = np.fft.irfft(cross, n=size)
        norm = float(np.sqrt(power[:-k] * power[k:]).sum())
        if norm <= 0:
            continue
        corr = np.fft.fftshift(corr) / norm
        wanted = grid * k
        usable = np.abs(wanted) <= max_shift
        total[usable] += np.interp(wanted[usable], shifts, corr)
        counts[usable] += 1
    curve = np.where(counts >= 3, total / np.maximum(counts, 1), -1.0)
    return curve, energy


class Burst:
    """Some frames in a row, put away small until the still picture behind them is known.

    All bursts of a video together would take 700 MB. Most of a picture is
    the same as in the one before, so what changes takes a tenth of that.
    """

    def __init__(self, frames: np.ndarray, still: bool) -> None:
        """Takes the frames over. If only the ``still`` picture is asked for, their ends are enough."""
        self.ends = frames[[0, -1]]
        self.frozen = _is_frozen(frames)
        self._shape = frames.shape
        self._changes = b""
        if not still:
            for i in range(len(frames) - 1, 0, -1):
                frames[i] -= frames[i - 1]
            self._changes = zlib.compress(frames, 1)

    def frames(self) -> np.ndarray:
        frames = np.frombuffer(bytearray(zlib.decompress(self._changes)), dtype=np.uint8).reshape(self._shape)
        for before, frame in zip(frames, frames[1:]):
            frame += before
        return frames


def decoders(info: VideoInfo) -> tuple[int, int]:
    """How many bursts of a video are decoded at the same time, and with how many threads each.

    Every decoder keeps a dozen pictures as they were recorded, and those of a
    phone in 4K take 350 MB. So such a video has only one, which is as quick as
    two when it has two threads.
    """
    at_once = max(1, min(_WORKERS, PIXELS_AT_ONCE // (info.width * info.height)))
    return at_once, 1 if at_once > 1 else 2


@dataclass
class Samples:
    """Frames from all over the video, and the still picture behind them."""
    bursts: list[Burst]
    plate: np.ndarray
    fps: float
    seek_run_up: float


def _in_turn(look: Callable) -> Callable:
    @wraps(look)
    def wait_and_look(*args, **kwargs):
        with _turn:
            return look(*args, **kwargs)
    return wait_and_look


@_in_turn
def sample_video(info: VideoInfo, start: float = 0.0, duration: float | None = None, still: bool = False) -> Samples:
    """Pull bursts of frames from across the video and derive the background.

    Whoever asks for the ``still`` picture only can't ask the bursts for their frames.
    """
    size = info.analysis_size()
    span = duration if duration is not None else max(info.duration - start, 0.0)
    if span <= 0.5:
        raise NoFallingNotes("The selected part of the video is too short to analyse.")

    # Sample at a whole fraction of the native frame rate (about 24 fps), so
    # every sampled frame is a real frame and the motion between them is even.
    survey_fps = info.fps / max(1, int(round(info.fps / 24.0)))
    burst_frames = int(round(BURST_SECONDS * survey_fps)) + 1
    usable = max(span - BURST_SECONDS, 0.0)
    count = BURST_COUNT if usable > 4.0 else max(3, int(usable) + 2)
    times = [start + usable * (i + 0.5) / count for i in range(count)]
    at_once, threads = decoders(info)

    def grab(time: float, run_up: float) -> Burst | None:
        frames = grab_burst(info.path, time, burst_frames, size, survey_fps, run_up, info.straighten, threads)
        return Burst(frames, still) if len(frames) >= 2 else None

    def grab_all(run_up: float) -> list[Burst]:
        with ThreadPoolExecutor(max_workers=at_once) as pool:
            return [burst for burst in pool.map(lambda time: grab(time, run_up), times) if burst]

    def build_plate(found: list[Burst]) -> np.ndarray:
        # First and last frame of every burst (decorrelated in time), some rows at a time.
        rows = [np.median([frame[y:y + 32] for burst in found for frame in burst.ends], axis=0)
                for y in range(0, size[1], 32)]
        return np.concatenate(rows).astype(np.uint8)

    bursts = grab_all(0.0)
    if not bursts:
        raise NoFallingNotes("No frames could be read from this video.")
    plate = build_plate(bursts)

    # A burst whose frames are all identical although notes are on screen
    # means the decoder had not recovered from the seek. If that happens more
    # than occasionally, sample again with a decode run-up.
    seek_run_up = 0.0
    stuck = sum(burst.frozen and _has_content(burst.ends[0], plate) for burst in bursts)
    if stuck > max(1, len(bursts) // 6):
        seek_run_up = SEEK_RUN_UP
        bursts = grab_all(seek_run_up) or grab_all(0.0)
        plate = build_plate(bursts)
    return Samples(bursts=bursts, plate=plate, fps=survey_fps, seek_run_up=seek_run_up)


_TILTS = (-6.0, -5.0, -4.0, -3.0, -2.0, -1.0, 0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0)


def turned(image: np.ndarray, tilt: float) -> np.ndarray:
    """The picture turned clockwise by ``tilt`` degrees about its centre, like the decoder does."""
    if abs(tilt) < 0.01:
        return image
    height, width = image.shape[:2]
    matrix = cv2.getRotationMatrix2D(((width - 1) / 2, (height - 1) / 2), -tilt, 1.0)
    return cv2.warpAffine(image, matrix, (width, height), flags=cv2.INTER_LINEAR)


def find_keyboard(plate: np.ndarray) -> tuple[KeyboardLayout, float]:
    """The keyboard in a background plate, and the tilt that makes it level.

    A camera is rarely perfectly straight. The keys are looked for in the
    picture as it is and turned a few degrees either way; a turn is only
    used when the keyboard is much easier to recognise with it, so level
    videos stay untouched. Raises :class:`KeyboardNotFound`.
    """
    def look(tilt: float) -> KeyboardLayout | None:
        try:
            return detect_keyboard(turned(plate, tilt))
        except KeyboardNotFound:
            return None

    def height(layout: KeyboardLayout) -> float:
        return (layout.y_bottom - layout.y_top) / layout.white_width

    # The black keys of a tilted keyboard are spread over more rows than they
    # are tall, so the turn that makes the band of keys *lowest* is the one
    # that levels it.
    with ThreadPoolExecutor(max_workers=_WORKERS) as pool:
        tried = {tilt: found for tilt, found in zip(_TILTS, pool.map(look, _TILTS)) if found}
    level = tried.get(0.0)
    if level is None:
        # Stripes in any picture can pass for a few keys at one odd angle. A
        # keyboard is seen from many angles, and its keys are longer than wide.
        tried = {tilt: found for tilt, found in tried.items() if height(found) > 1.2}
        if len(tried) < 3:
            return detect_keyboard(plate), 0.0          # raises, with the words for it

    def flattest() -> float:
        most = max(found.matched_black_keys for found in tried.values())
        clear = [tilt for tilt, found in tried.items() if found.matched_black_keys >= 0.85 * most]
        return min(clear, key=lambda tilt: (height(tried[tilt]), abs(tilt)))

    best = flattest()
    if level is not None and height(tried[best]) > 0.93 * height(level):
        return level, 0.0
    # Refine to a quarter of a degree.
    for tilt in (best - 0.5, best - 0.25, best + 0.25, best + 0.5):
        found = look(tilt)
        if found:
            tried[tilt] = found
    best = flattest()
    return tried[best], best


@_in_turn
def survey_video(
    info: VideoInfo,
    start: float = 0.0,
    duration: float | None = None,
    alignment: Alignment | None = None,
) -> Survey:
    """Sample the video and work out plate, keyboard, speed and scan line.

    With an ``alignment`` the keyboard is where a person said it is, whether
    or not it can be recognised.
    """
    size = info.analysis_size()
    width, height = size
    samples = sample_video(info, start, duration)
    plate = samples.plate

    if alignment is None:
        layout, tilt = find_keyboard(plate)
        if tilt:
            # Everything from here on reads the straightened picture.
            info = replace(info, tilt=tilt)
            samples = sample_video(info, start, duration)
            plate = samples.plate
            layout = detect_keyboard(plate)
    else:
        try:
            detected = detect_keyboard(plate)
        except KeyboardNotFound:
            detected = None
        layout = layout_from_alignment(alignment, width, height, detected)

    # Notes fall in the area above the keys, across the keyboard's width.
    zone_bottom = layout.y_top - max(2, height // 60)
    x0 = max(0, int(np.floor(layout.x_left)))
    x1 = min(width, int(np.ceil(layout.x_right)))
    if zone_bottom < max(24, height // 12) or x1 - x0 < 16:
        raise NoFallingNotes(
            "The keyboard sits at the very top of the frame, so there is no "
            "room above it for falling notes."
        )

    # --- scroll speed -------------------------------------------------------
    # Fastest plausible scroll: a note crossing the whole lane in 0.5 s.
    max_per_frame = zone_bottom / 0.5 / samples.fps
    grid = np.arange(-max_per_frame, max_per_frame + 0.05, 0.05)
    total = np.zeros_like(grid)
    row_energy = np.zeros(zone_bottom, dtype=np.float64)
    used = 0
    energies: list[float] = []
    curves: list[np.ndarray] = []
    for burst in samples.bursts:
        act, per_row = _activity(burst.frames()[:, :zone_bottom, x0:x1], plate[:zone_bottom, x0:x1])
        row_energy += per_row
        if len(act) < 4 or burst.frozen:
            continue
        curve, energy = _burst_speed_curve(act, max_shift=0.8 * zone_bottom, grid=grid)
        curves.append(curve)
        energies.append(energy)

    if energies:
        floor = 0.15 * max(energies)
        for curve, energy in zip(curves, energies):
            if energy > floor and energy > 0:
                total += curve
                used += 1
    if used == 0:
        raise NoFallingNotes(
            "A keyboard was found, but no notes were seen falling towards it."
        )
    total /= used

    # Ignore near-zero speeds (static overlays correlate perfectly with themselves).
    searchable = np.abs(grid) >= 0.4
    best = int(np.argmax(np.where(searchable, total, -np.inf)))
    confidence = float(total[best])
    per_frame = float(grid[best])
    if 0 < best < len(grid) - 1:
        a, b, c = total[best - 1], total[best], total[best + 1]
        denom = a - 2 * b + c
        if denom < 0:
            per_frame += 0.05 * 0.5 * (a - c) / denom
    speed = per_frame * samples.fps

    if confidence < 0.2:
        raise NoFallingNotes(
            "A keyboard was found, but the notes above it don't move in a way "
            "that can be tracked."
        )
    if speed <= 0:
        raise NoFallingNotes(
            "The notes in this video move away from the keyboard. Only videos "
            "where notes fall down onto the keys are supported."
        )

    # --- where do notes actually appear? -----------------------------------
    row_energy /= max(len(samples.bursts), 1)
    lower = row_energy[zone_bottom // 2:]
    typical = float(np.median(lower)) if len(lower) else 0.0
    zone_top = 0
    if typical > 0:
        visible = np.flatnonzero(row_energy >= 0.25 * typical)
        if len(visible):
            zone_top = int(visible[0])
    zone_top = min(zone_top, zone_bottom - 16)

    scan_y = int(round(zone_bottom - 0.42 * (zone_bottom - zone_top)))

    return Survey(
        plate=plate,
        layout=layout,
        speed=speed,
        speed_confidence=confidence,
        zone_top=max(zone_top, 0),
        scan_y=scan_y,
        size=size,
        seek_run_up=samples.seek_run_up,
        tilt=info.tilt,
    )
