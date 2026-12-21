"""
A look at a video before it is transcribed.

The web app shows people where the keyboard was found and lets them put it
right: videos come cropped, tilted, trimmed, or with only the octaves the
song needs. ``inspect_video`` gathers what that screen shows; ``frame_jpeg``
is any moment of the video as a picture.
"""

from __future__ import annotations

import subprocess

import numpy as np

from .keyboard import KeyboardLayout, KeyboardNotFound, alignment_of, detect_keyboard
from .render import encode_jpeg
from .survey import NoFallingNotes, find_keyboard, sample_video, turned
from .video import VideoInfo, probe


def _found(layout: KeyboardLayout, tilt: float) -> dict:
    return {
        "alignment": alignment_of(layout, tilt).to_dict(),
        "octave_known": not layout.octave_inferred,
        "keys": layout.describe(),
        "n_white": layout.n_white,
    }


def inspect_video(path: str, tilt: float | None = None) -> tuple[dict, np.ndarray | None]:
    """What the alignment screen needs to know, and the still background picture.

    ``found`` is None when no keyboard was recognised; that is not an error
    here, since a person may well see it. Raises ``VideoError`` for a file
    that is no video.
    """
    info = probe(path)
    about = {
        "width": info.width, "height": info.height, "fps": round(info.fps, 3),
        "duration": round(info.duration, 3), "found": None,
    }
    try:
        plate = sample_video(info).plate
    except NoFallingNotes:
        return about, None
    about["found"] = find_in(plate, tilt)
    return about, plate


def find_in(plate: np.ndarray, tilt: float | None = None) -> dict | None:
    """Look for the keyboard, with the picture turned by ``tilt`` (None: whatever suits)."""
    try:
        if tilt is None:
            return _found(*find_keyboard(plate))
        return _found(detect_keyboard(turned(plate, tilt)), tilt)
    except KeyboardNotFound:
        return None


def frame_jpeg(info: VideoInfo, at: float, max_width: int = 1280) -> bytes | None:
    """One frame of the video as a JPEG, or None when there is none at that time."""
    at = min(max(at, 0.0), max(info.duration - 0.1, 0.0))
    width, height = info.analysis_size(max_width)
    out = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-ss", f"{at:.3f}", "-i", info.path,
         "-an", "-sn", "-frames:v", "1", "-vf", f"scale={width}:{height}:flags=area",
         "-f", "rawvideo", "-pix_fmt", "bgr24", "-"],
        capture_output=True, timeout=60)
    size = width * height * 3
    if len(out.stdout) < size:
        return None
    return encode_jpeg(np.frombuffer(out.stdout[:size], np.uint8).reshape(height, width, 3), quality=80)
