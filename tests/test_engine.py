"""The vision half, end to end: render a video with known notes, read it back."""

from __future__ import annotations

import pytest

from src.hands import assign_hands
from src.pipeline import TranscriptionError, decode_video
from tests.synth import score


@pytest.fixture(scope="module")
def decoded(videos):
    return {name: (decode_video(path), truth) for name, (path, truth) in videos.items()}


@pytest.mark.parametrize("name", ["synthesia", "one_colour", "small_keyboard", "neighbours"])
def test_every_note_is_found_and_nothing_is_invented(decoded, name):
    result, truth = decoded[name]
    s = score(truth, result.notes)
    assert s.recall >= 0.98, f"missed {[(n.midi, round(n.start, 2)) for n in s.missed]}"
    assert s.precision >= 0.98, f"invented {[(n.midi, round(n.start, 2)) for n in s.extra]}"
    assert s.onset_error < 0.04
    assert s.offset_error < 0.06


def test_full_keyboard_is_recognised(decoded):
    layout = decoded["synthesia"][0].survey.layout
    assert (layout.midi_low, layout.midi_high) == (21, 108)
    assert len(layout.keys) == 88
    assert not layout.octave_inferred


def test_partial_keyboard_gets_the_right_keys(decoded):
    layout = decoded["small_keyboard"][0].survey.layout
    assert (layout.midi_low, layout.midi_high) == (36, 84)      # C2..C6
    assert layout.octave_inferred


def test_scroll_speed_is_measured(decoded, videos):
    # 360p frame, keyboard at 80%, three seconds to fall: 96 px per second.
    speed = decoded["synthesia"][0].survey.speed
    assert speed == pytest.approx(96.0, rel=0.03)


def test_hands_follow_the_colours(decoded):
    result, truth = decoded["synthesia"]
    tracks, method = assign_hands(result.notes)
    assert method == "colour"
    assert len(tracks) == 2
    assert score(truth, result.notes).hand_accuracy >= 0.98


def test_one_colour_falls_back_to_pitch(decoded):
    result, truth = decoded["one_colour"]
    _, method = assign_hands(result.notes)
    assert method == "pitch"
    # The test song's hands share the octave around middle C, where pitch
    # alone cannot separate them; see test_music for the method's real mark.
    assert score(truth, result.notes).hand_accuracy >= 0.7


def test_title_card_is_not_mistaken_for_notes(decoded):
    # The "one_colour" video shows a big title over the lanes for its first
    # second; nothing may be detected before the first real note.
    result, truth = decoded["one_colour"]
    first = min(n.start for n in truth)
    assert min(n.start for n in result.notes) >= first - 0.1


def test_a_video_without_a_keyboard_is_refused(tmp_path):
    import subprocess

    path = str(tmp_path / "noise.mp4")
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=4:size=320x240:rate=24",
         "-pix_fmt", "yuv420p", path], check=True)
    with pytest.raises(TranscriptionError) as e:
        decode_video(path)
    assert e.value.kind == "no_keyboard"


def test_trimming_keeps_notes_that_are_already_falling(videos):
    # Start two seconds in: notes then in mid-air must still be caught.
    path, truth = videos["synthesia"]
    result = decode_video(path, trim_start=3.0)
    later = [n for n in truth if n.start >= 3.3]
    s = score(later, [n for n in result.notes if n.start >= 3.3])
    assert s.recall >= 0.97
