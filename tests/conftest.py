"""Shared fixtures: synthetic videos are rendered once per test session."""

from __future__ import annotations

import fcntl
import json
import os
import shutil
import sys
from collections.abc import Mapping
from dataclasses import asdict

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from tests.synth import (  # noqa: E402
    Style, TruthNote, demo_song, quick_song, render_video, smoky_song, stress_song,
)

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="FFmpeg is not installed")

#: name -> (style, song). Kept short: each clip is ~10 seconds.
VIDEOS = {
    # The classic: full keyboard at the bottom, one colour per hand.
    "synthesia": (Style(), lambda: demo_song(seconds=9)),
    # A filmed-style layout: keyboard mid-frame, one colour for both hands,
    # sparkles where notes land and a title card over the lanes at the start.
    "one_colour": (
        Style(keyboard_top=0.47, keyboard_height=0.23, background=(4, 4, 4), guide_lines=False,
              colors={"L": (250, 230, 150), "R": (250, 230, 150)}, black_shade=1.0,
              black_block=0.9, sparkles=True, title_card=True, corner=0.35),
        lambda: demo_song(seconds=9),
    ),
    # A partial keyboard with margins, in HD, scrolling fast.
    "small_keyboard": (
        Style(low=36, high=84, x_margin=0.08, width=1280, height=720, fall_seconds=2.0),
        lambda: demo_song(seconds=9, low=36, high=84),
    ),
    # The notes' names on their blocks, in dark letters.
    "names": (Style(low=36, high=96, width=1280, height=720, background=(12, 12, 14), guide_lines=False, fall_seconds=1.6,
                    names=0.6), quick_song),
    # Blocks with nothing inside.
    "outlines": (Style(low=36, high=96, width=1280, height=720, background=(12, 12, 14), guide_lines=False, outline=0.14),
                 quick_song),
    # The same with narrow keys, and hardly anything between two notes of the same key.
    "close_outlines": (Style(width=1280, height=720, background=(12, 12, 14), guide_lines=False, outline=0.14, seam_px=1.0),
                       lambda: demo_song(seconds=6, low=36, high=84)),
    # Every pair of neighbouring keys, with black-key blocks as wide as white ones.
    "neighbours": (
        Style(width=1280, height=720, black_block=0.95, black_shade=0.75),
        lambda: stress_song(low=55, high=79),
    ),
    # Notes that start while the picture fades in, in lanes a little beside their keys.
    "fading": (Style(low=36, high=84, width=854, height=480, fade=2.5, drift=0.3),
               lambda: demo_song(seconds=9, low=36, high=84)),
    # A title over the keys that is wiped away while the picture fades in.
    "wiped_title": (Style(low=36, high=84, width=854, height=480, fade=1.6, title_until=1.5, lead_in=3.0),
                    lambda: demo_song(seconds=6, low=36, high=84)),
    # A camera that wasn't straight.
    "tilted": (Style(width=854, height=480, tilt=3.0), lambda: demo_song(seconds=9, low=36, high=84)),
    # Cut off through the middle of keys, somewhere on the piano. Only the
    # sound tells which octaves are left.
    "cropped": (
        Style(low=36, high=84, width=854, height=480, crop=(0.055, 0.09), sound=True),
        lambda: demo_song(seconds=9, low=48, high=77),
    ),
    # Quick notes that raise smoke, and fall through that of the ones before them.
    "smoke": (Style(low=36, high=96, background=(4, 4, 6), guide_lines=False, smoke=0.6, smoke_front=0.3), quick_song),
    # Smoke that can hardly be seen through, in front of everything.
    "thick_smoke": (
        Style(low=36, high=96, background=(4, 4, 6), guide_lines=False, smoke=0.95, smoke_front=1.0), smoky_song),
}


class _OnDemand(Mapping):
    """name -> value, worked out the first time it is asked for."""

    def __init__(self, names, make):
        self._names, self._make, self._made = list(names), make, {}

    def __getitem__(self, name):
        if name not in self._names:
            raise KeyError(name)
        if name not in self._made:
            self._made[name] = self._make(name)
        return self._made[name]

    def __iter__(self):
        return iter(self._names)

    def __len__(self):
        return len(self._names)


@pytest.fixture(scope="session")
def videos(tmp_path_factory):
    """name -> (path, truth notes). A video is rendered when a test first needs
    it, and only once, also when the tests are spread over several processes."""
    if shutil.which("ffmpeg") is None:
        pytest.skip("FFmpeg is not installed")
    folder = tmp_path_factory.getbasetemp()
    if os.environ.get("PYTEST_XDIST_WORKER"):
        folder = folder.parent                          # shared by all workers

    def make(name):
        style, song = VIDEOS[name]
        path, done = str(folder / f"{name}.mp4"), folder / f"{name}.json"
        with open(folder / f"{name}.lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)            # until the file is closed
            if not done.exists():
                done.write_text(json.dumps([asdict(n) for n in render_video(path, song(), style)]))
        return path, [TruthNote(**n) for n in json.loads(done.read_text())]

    return _OnDemand(VIDEOS, make)


@pytest.fixture(scope="session")
def decoded(videos):
    """name -> (what the engine read, truth notes)."""
    from src.pipeline import decode_video

    return _OnDemand(VIDEOS, lambda name: (decode_video(videos[name][0]), videos[name][1]))
