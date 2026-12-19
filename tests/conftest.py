"""Shared fixtures: synthetic videos are rendered once per test session."""

from __future__ import annotations

import os
import shutil
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from tests.synth import Style, demo_song, render_video, stress_song  # noqa: E402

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
    # Every pair of neighbouring keys, with black-key blocks as wide as white ones.
    "neighbours": (
        Style(width=1280, height=720, black_block=0.95, black_shade=0.75),
        lambda: stress_song(low=55, high=79),
    ),
}


@pytest.fixture(scope="session")
def videos(tmp_path_factory):
    """Render every synthetic video once. Returns name -> (path, truth notes)."""
    if shutil.which("ffmpeg") is None:
        pytest.skip("FFmpeg is not installed")
    folder = tmp_path_factory.mktemp("videos")
    out = {}
    for name, (style, song) in VIDEOS.items():
        path = str(folder / f"{name}.mp4")
        out[name] = (path, render_video(path, song(), style))
    return out
