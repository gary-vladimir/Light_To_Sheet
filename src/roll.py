"""
Unroll a Synthesia-style video into one continuous piano-roll image.

Notes scroll down the screen at a constant speed, so a single row of pixels
(the *scan line*) sees every note pass through it. Instead of sampling that
row once per frame — which limits timing to the frame rate and merges
repeated notes whose gap falls between two frames — each frame contributes
the thin band of rows that scrolled past since the previous frame. Stacked
together the bands tile the whole performance without gaps:

    roll row  r  <->  time  r / rows_per_second

The roll's horizontal axis is resampled into a fixed number of columns per
white key, so the rest of the engine never deals with frame pixels again.
"""

from __future__ import annotations

import subprocess
from dataclasses import dataclass
from typing import Callable

import cv2
import numpy as np

from .survey import Survey
from .video import VideoError, VideoInfo, _base_cmd, grab_burst

MAX_INTRO_SECONDS = 45.0  # how far to look for the keyboard when a video opens without it
COLS_PER_WHITE = 8
MAX_PROCESS_FPS = 30.0
MAX_ROLL_ROWS = 160_000


@dataclass
class Roll:
    rgb: np.ndarray              # (rows, cols, 3) uint8, BGR as decoded
    activity: np.ndarray         # (rows, cols) uint8, colour distance from the background
    rows_per_second: float
    #: Video time (seconds) at which the content of row 0 reaches the keyboard.
    time_origin: float
    cols_per_white: int = COLS_PER_WHITE
    #: Fraction of each column that lies inside the frame (cropped keyboards).
    coverage: np.ndarray | None = None
    #: Activity seen by a second scan line higher up the lane, shifted so that
    #: row ``r`` shows the same moment as ``activity[r]``. Real notes appear in
    #: both; anything that does not scroll (titles, logos, sparkles) does not.
    confirm: np.ndarray | None = None
    #: How many rows apart the two scan lines are.
    confirm_shift: int = 0

    @property
    def rows(self) -> int:
        return self.activity.shape[0]

    @property
    def duration(self) -> float:
        return self.rows / self.rows_per_second

    def row_time(self, row: float) -> float:
        """Video time at which the content of ``row`` hits the keys."""
        return self.time_origin + row / self.rows_per_second


class _ColumnResampler:
    """Area-average frame pixels into roll columns (exact, fractional edges)."""

    def __init__(self, edges_px: np.ndarray, width: int) -> None:
        clipped = np.clip(edges_px, 0.0, float(width))
        self.i0 = np.minimum(np.floor(clipped).astype(np.int64), width - 1)
        self.frac = (clipped - self.i0).astype(np.float32)
        span = clipped[1:] - clipped[:-1]
        full = np.maximum(edges_px[1:] - edges_px[:-1], 1e-6)
        self.coverage = np.clip(span / full, 0.0, 1.0).astype(np.float32)
        self.inv_span = (1.0 / np.maximum(span, 1e-6)).astype(np.float32)
        self.empty = span < 0.05

    def __call__(self, band: np.ndarray) -> np.ndarray:
        """``(rows, width, 3)`` -> ``(rows, cols, 3)`` float32."""
        band = band.astype(np.float32)
        cum = np.cumsum(band, axis=1)
        cum = np.concatenate([np.zeros_like(cum[:, :1]), cum], axis=1)
        at = cum[:, self.i0] + band[:, self.i0] * self.frac[None, :, None]
        out = (at[:, 1:] - at[:, :-1]) * self.inv_span[None, :, None]
        if self.empty.any():
            out[:, self.empty] = 0.0
        return out


def _distance(colours: np.ndarray, background: np.ndarray) -> np.ndarray:
    """Colour distance from the background, ``(rows, cols)`` float32 in 0..255.

    Fades and flashes change the whole picture at once. Most lanes are empty
    at any moment, so the median over the band tells us how the background
    itself is currently rendered: first as a gain (a fade from black dims
    bright details more than dark ones), then as a residual offset.
    """
    bg_level = np.median(background, axis=(0, 1))
    level = np.median(colours, axis=(0, 1))
    gain = np.where(bg_level > 24, np.clip(level / np.maximum(bg_level, 1.0), 0.0, 1.5), 1.0)
    diff = colours - background * gain.astype(np.float32)
    diff -= np.median(diff, axis=(0, 1), keepdims=True)
    return np.clip(np.sqrt((diff * diff).sum(axis=2)), 0, 255)


def build_roll(
    info: VideoInfo,
    survey: Survey,
    start: float = 0.0,
    duration: float | None = None,
    progress: Callable[[float], None] | None = None,
) -> Roll:
    """Decode the video once and stitch the roll."""
    layout = survey.layout
    an_width, an_height = survey.size
    span = duration if duration is not None else max(info.duration - start, 0.0)
    # A whole fraction of the native frame rate: every frame used is a real one.
    fps = info.fps / max(1, int(np.ceil(info.fps / MAX_PROCESS_FPS - 1e-6)))

    # Vertical resolution of the roll. Native is one row per analysis pixel;
    # very long videos are thinned so the roll stays a sane size.
    speed = survey.speed                                  # analysis px / s
    rows_per_second = min(speed, MAX_ROLL_ROWS / max(span, 1.0))
    squash = rows_per_second / speed                      # <= 1
    rows_per_frame = rows_per_second / fps

    # Band of the frame read each time: everything that scrolled past since the
    # previous frame, plus a little slack.
    band_rows = int(np.ceil(rows_per_frame)) + 2          # roll rows
    scale = info.height / an_height                       # analysis px -> source px
    crop_h = int(round(band_rows / squash * scale))
    crop_h = max(2, min(crop_h, info.height))
    crop_bottom = int(round((survey.scan_y + 1) * scale))
    crop_bottom = max(crop_h, min(crop_bottom, info.height))
    # What we actually got after rounding to source pixels.
    squash = band_rows / (crop_h / scale)
    rows_per_second = speed * squash
    rows_per_frame = rows_per_second / fps
    scan = crop_bottom / scale                            # analysis px, bottom edge of the band

    # Second scan line, a fixed whole number of rows higher up.
    zone = max(survey.scan_y - survey.zone_top, 0)
    gap_px = min(max(12.0, 0.16 * (layout.y_top - survey.zone_top)), zone - crop_h / scale - 2)
    shift = int(round(gap_px * squash))
    crops = [(crop_bottom - crop_h, crop_h)]
    if shift >= 4:
        gap_src = int(round(shift / squash * scale))
        crops.append((crop_bottom - gap_src - crop_h, crop_h))
    else:
        shift = 0

    cols = layout.n_white * COLS_PER_WHITE
    edges = layout.unit_to_px(np.arange(cols + 1) / COLS_PER_WHITE)
    resample = _ColumnResampler(np.asarray(edges, dtype=np.float64), an_width)

    def plate_band(top_src: int) -> np.ndarray:
        """Background for a band, resampled exactly like the frames will be."""
        y0 = int(np.floor(top_src / scale))
        y1 = max(y0 + 1, int(np.ceil((top_src + crop_h) / scale)))
        band = cv2.resize(survey.plate[y0:y1], (an_width, band_rows), interpolation=cv2.INTER_AREA)
        return resample(band)

    plates = [plate_band(top) for top, _ in crops]

    total_rows = int(np.ceil(span * rows_per_second)) + band_rows + shift + 8
    rgb = np.zeros((total_rows, cols, 3), dtype=np.uint8)
    activity = np.zeros((total_rows, cols), dtype=np.uint8)
    confirm = np.zeros((total_rows, cols), dtype=np.uint8) if shift else None

    # A picture that fades in is brightened to how it looks afterwards.
    dark, fade = _fade_in(info, survey, start, fps)

    def light(frame: int) -> float:
        return fade[frame - dark] if dark <= frame < dark + len(fade) else 1.0

    # Crop inside FFmpeg so only the bands travel through the pipe.
    frames = _read_bands(info.path, fps, info.width, crops, an_width, band_rows, start, duration,
                         survey.seek_run_up, info.straighten)

    expected = max(int(span * fps), 1)
    filled = 0
    for index, stacked in enumerate(frames):
        row0 = int(round(index * rows_per_frame))
        row1 = int(round((index + 1) * rows_per_frame))
        n = min(row1 - row0, band_rows)
        if n <= 0:
            continue
        if row0 + n + shift > total_rows:
            break
        # Bottom of a band is its scan line (= "now"); rows above are later.
        take = slice(band_rows - n, band_rows)
        if light(index) < 1.0:
            stacked = np.clip(stacked / light(index), 0, 255).astype(np.float32)
        colours = resample(stacked[:band_rows][take])[::-1]     # (n, cols, 3), time increasing
        rgb[row0:row0 + n] = np.clip(colours + 0.5, 0, 255).astype(np.uint8)
        activity[row0:row0 + n] = _distance(colours, plates[0][take][::-1]).astype(np.uint8)
        if confirm is not None:
            upper = resample(stacked[band_rows:][take])[::-1]
            confirm[row0 + shift:row0 + shift + n] = _distance(upper, plates[1][take][::-1]).astype(np.uint8)
        filled = row0 + n
        if progress is not None and index % 30 == 0:
            progress(min(index / expected, 1.0))

    if filled == 0:
        raise RuntimeError("No frames were decoded from the video.")
    rgb = rgb[:filled]
    activity = activity[:filled]
    if confirm is not None:
        confirm = confirm[:filled]

    # ------------------------------------------------------------------
    # Lead-in. Notes that had already passed the scan line when the video (or
    # the trim window) starts never cross it. They are still on screen in the
    # opening frame, between the scan line and the keys, so read them there.
    #
    # Many videos fade in from black or open with a title card, and then the
    # very first frame shows nothing: the opening frame is the first one with
    # the keyboard clearly in view, and nothing before it is music.
    # ------------------------------------------------------------------
    lead = (layout.y_top - scan) / speed                  # scan line -> keyboard, seconds
    lead_rows = 0
    px_per_frame = speed / fps
    dark_rows = int(round(dark * rows_per_frame))
    later = int(np.clip(np.ceil(10.0 / px_per_frame), 2, fps))     # frames until content moved ~10 px
    opening = grab_burst(info.path, start + dark / fps, later + 1, survey.size, fps,
                         survey.seek_run_up, info.straighten)
    opening = [frame if light(dark + i) >= 1.0 else np.clip(frame / light(dark + i), 0, 255).astype(np.uint8)
               for i, frame in enumerate(opening)]
    y_scan = int(np.ceil(scan))
    y_keys = layout.y_top

    # The plate near the keys carries a ghost of the impact sparkles (they are
    # there more often than not). A frame without sparkles is then *darker*
    # than the plate, which is not a note. The lane's clean background, as
    # seen at the scan line, settles it: a real block differs from both.
    clean = plates[0].mean(axis=0, keepdims=True)                   # (1, cols, 3)

    def lane_activity(frame: np.ndarray, y0: int, y1: int, rows: int) -> tuple[np.ndarray, np.ndarray]:
        colours = resample(frame[y0:y1])
        dist = np.minimum(_distance(colours, resample(survey.plate[y0:y1])),
                          _distance(colours, np.broadcast_to(clean, colours.shape)))
        size = (cols, rows)
        return (cv2.resize(np.clip(colours + 0.5, 0, 255).astype(np.uint8), size, interpolation=cv2.INTER_AREA),
                cv2.resize(dist.astype(np.uint8), size, interpolation=cv2.INTER_AREA))

    def put(target: np.ndarray, row: int, block: np.ndarray) -> None:
        """Write rows into the roll, as far as it reaches."""
        n = min(len(block), len(target) - row)
        if n > 0:
            target[row:row + n] = block[:n]

    if len(opening) and y_keys - y_scan >= 2:
        lead_rows = max(1, int(round((y_keys - y_scan) * squash)))
        rgb = np.concatenate([np.zeros((lead_rows, cols, 3), np.uint8), rgb], axis=0)
        activity = np.concatenate([np.zeros((lead_rows, cols), np.uint8), activity], axis=0)
        pre_rgb, pre_act = lane_activity(opening[0], y_scan, y_keys, lead_rows)
        # Rows nearest the keys were played first.
        activity[:dark_rows] = 0                          # played before anything could be seen
        put(rgb, dark_rows, pre_rgb[::-1])
        put(activity, dark_rows, pre_act[::-1])

        if confirm is not None:
            # The same content, seen again a few frames later after it has
            # moved down. Whatever is closest to the keys has gone by then.
            confirm = np.concatenate([np.zeros((lead_rows, cols), np.uint8), confirm], axis=0)
            confirm[:dark_rows] = 0
            moved = int(round((len(opening) - 1) * px_per_frame))
            if len(opening) > 1 and y_keys - (y_scan + moved) >= 2:
                rows = max(1, int(round((y_keys - y_scan - moved) * squash)))
                rows = min(rows, lead_rows)
                _, again = lane_activity(opening[-1], y_scan + moved, y_keys, rows)
                put(confirm, dark_rows + lead_rows - rows, again[::-1])
            # And what was between the two scan lines in the opening frame.
            y_upper = max(0, y_scan - int(round(shift / squash)))
            if y_scan - y_upper >= 1:
                _, between = lane_activity(opening[0], y_upper, y_scan, shift)
                put(confirm, dark_rows + lead_rows, between[::-1])

    if progress is not None:
        progress(1.0)

    return Roll(
        rgb=rgb,
        activity=activity,
        rows_per_second=rows_per_second,
        time_origin=start + lead - lead_rows / rows_per_second,
        coverage=resample.coverage,
        confirm=confirm,
        confirm_shift=shift,
    )


_DIMMEST = 0.35         # share of the full brightness below which a fading picture is not worth reading


def _fade_in(info: VideoInfo, survey: Survey, start: float, fps: float) -> tuple[int, list[float]]:
    """The first frame that shows the performance, and how bright it and the next ones are.

    Videos fade in from black, or open with a title card. The keyboard's
    stripes are the one thing known to be in every frame of the performance,
    so they serve as a light meter: compared with the background plate they
    tell how far a fade has come. Frames from ``_DIMMEST`` on are usable once
    brightened. That only holds for a fade from black; under a title card
    that dissolves there is something else in the picture, and the music is
    read from where the keyboard is (nearly) in full view.
    """
    layout = survey.layout
    scale = info.height / survey.size[1]
    y0, y1 = layout.y_top, min(max(layout.y_bottom, layout.y_top + 4), survey.size[1])
    if y1 - y0 < 4:
        return 0, []                        # the keys are below the picture; nothing to go by
    top, height = int(round(y0 * scale)), max(2, int(round((y1 - y0) * scale)))
    height = min(height, info.height - top)
    width, rows = survey.size[0], 4
    reference = cv2.resize(survey.plate[y0:y1], (width, rows), interpolation=cv2.INTER_AREA).astype(np.float32)
    usual = max(float(reference.mean()), 1.0)
    reference -= reference.mean()
    power = max(float((reference * reference).sum()), 1.0)

    bands = _read_bands(info.path, fps, info.width, [(top, height)], width, rows,
                        start, MAX_INTRO_SECONDS, survey.seek_run_up, info.straighten)
    seen: list[float] = []
    level: list[float] = []
    streak = 0
    try:
        for index, band in enumerate(bands):
            band = band.astype(np.float32)
            # How strongly the plate's own pattern is in there: 1 = fully lit.
            seen.append(float((band * reference).sum()) / power)
            level.append(float(band.mean()) / usual)
            if index == 0 and seen[0] >= 0.88:
                return 0, []
            streak = streak + 1 if seen[-1] >= 0.88 else 0
            if streak == 3:
                break
        else:
            return 0, []
    finally:
        bands.close()
    lit = first = len(seen) - 3
    # Walk back down the fade for as long as it is the same picture, only darker.
    while first > 0 and seen[first - 1] >= _DIMMEST and abs(level[first - 1] - seen[first - 1]) < 0.12 \
            and seen[first - 1] <= seen[first] + 0.03:
        first -= 1
    if first and seen[0] >= 0.75:
        return 0, []                        # in view from the start; it only got a little clearer
    if first and seen[first - 1] >= _DIMMEST:
        return lit, []                      # it didn't come out of the dark: a title was in the way
    return first, [min(s, 1.0) for s in seen[first:lit]]


def _read_bands(path, fps, src_w, crops, out_w, out_h, start, duration, run_up=0.0, straighten=""):
    """Stream the scan bands of every frame, cropped and scaled by FFmpeg.

    Yields ``(len(crops) * out_h, out_w, 3)`` arrays: the bands stacked in the
    order given. The array is a view into a reused buffer.
    """
    parts = []
    labels = []
    split = "".join(f"[s{i}]" for i in range(len(crops)))
    graph = f"[0:v]fps={fps:.6f},{straighten}split={len(crops)}{split};"
    for i, (top, height) in enumerate(crops):
        parts.append(f"[s{i}]crop={src_w}:{height}:0:{max(top, 0)},scale={out_w}:{out_h}:flags=area[b{i}]")
        labels.append(f"[b{i}]")
    graph += ";".join(parts)
    if len(crops) > 1:
        graph += ";" + "".join(labels) + f"vstack=inputs={len(crops)}[out]"
        out_label = "[out]"
    else:
        out_label = "[b0]"
    cmd = _base_cmd(path, start, duration, run_up) + [
        "-an", "-sn", "-filter_complex", graph, "-map", out_label,
        "-f", "rawvideo", "-pix_fmt", "bgr24", "-",
    ]
    total_h = out_h * len(crops)
    frame_bytes = out_w * total_h * 3
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                bufsize=max(frame_bytes, 1 << 16))
    except FileNotFoundError as e:
        raise VideoError("FFmpeg is not installed.") from e

    buffer = bytearray(frame_bytes)
    view = memoryview(buffer)
    frame = np.frombuffer(buffer, dtype=np.uint8).reshape(total_h, out_w, 3)
    count = 0
    err = ""
    try:
        while True:
            filled = 0
            while filled < frame_bytes:
                n = proc.stdout.readinto(view[filled:])
                if not n:
                    break
                filled += n
            if filled < frame_bytes:
                break
            count += 1
            yield frame
    finally:
        proc.stdout.close()
        if proc.poll() is None:
            proc.kill()
        if proc.stderr:
            err = proc.stderr.read().decode("utf-8", "replace")
            proc.stderr.close()
        proc.wait()
    if count == 0:
        detail = err.strip().splitlines()[-1] if err.strip() else "no frames decoded"
        raise VideoError(f"The video could not be decoded ({detail}).")


def measure_look_offset(roll: Roll, threshold: float = 90.0) -> tuple[float, float]:
    """How many rows the second scan line is out of step with the first.

    Returns ``(offset, strength)``: ``activity[r]`` matches
    ``confirm[r + offset]`` (sub-row precision); ``strength`` is the normalised
    correlation there (0 when there is nothing to compare). A non-zero offset
    means the scroll speed used to build the roll was slightly off.
    """
    if roll.confirm is None or roll.confirm_shift <= 0:
        return 0.0, 0.0
    s = roll.cols_per_white
    n_white = roll.activity.shape[1] // s

    def lanes(a: np.ndarray) -> np.ndarray:
        on = (a >= threshold).astype(np.float32)
        return on.reshape(a.shape[0], n_white, s).sum(axis=2)

    first = lanes(roll.activity)
    second = lanes(roll.confirm)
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


def realign_second_look(roll: Roll, offset: float) -> None:
    """Shift the second look in place so that it lines up with the first."""
    offset = int(round(offset))
    if roll.confirm is None or offset == 0:
        return
    shifted = np.zeros_like(roll.confirm)
    if offset > 0:
        shifted[:-offset] = roll.confirm[offset:]
    else:
        shifted[-offset:] = roll.confirm[:offset]
    roll.confirm = shifted
