"""The vision half, end to end: render a video with known notes, read it back."""

from __future__ import annotations

import pytest

from src.hands import assign_hands
from src.pipeline import TranscriptionError, decode_video
from tests.synth import score


@pytest.mark.parametrize("name", ["synthesia", "one_colour", "small_keyboard", "names", "outlines",
                                  "close_outlines", "neighbours"])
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


@pytest.mark.parametrize("name", ["synthesia", "outlines"])
def test_hands_follow_the_colours(decoded, name):
    result, truth = decoded[name]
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


# ---------------------------------------------------------------------------
# Keyboards that are tilted, cut off, or placed by hand
# ---------------------------------------------------------------------------

def test_a_tilted_picture_is_straightened(decoded):
    result, truth = decoded["tilted"]
    assert result.info.tilt == pytest.approx(-3.0, abs=0.3)
    s = score(truth, result.notes)
    assert s.recall >= 0.97 and s.precision >= 0.97, s


def test_notes_are_read_through_a_fade_and_in_lanes_beside_their_keys(decoded):
    result, truth = decoded["fading"]
    visible = [n for n in truth if n.start >= 2.0]
    s = score(visible, [n for n in result.notes if n.start >= 1.9])
    assert s.recall >= 0.97 and s.precision >= 0.97, s


def test_a_title_that_is_wiped_away_leaves_no_notes(decoded):
    result, truth = decoded["wiped_title"]
    s = score(truth, result.notes)
    assert s.recall >= 0.97 and s.precision >= 0.97, s


def test_level_pictures_are_left_alone(decoded):
    for name in ("synthesia", "one_colour", "small_keyboard", "neighbours"):
        assert decoded[name][0].info.tilt == 0


def test_the_sound_tells_the_octave_of_a_cut_off_keyboard(decoded):
    result, truth = decoded["cropped"]
    layout = result.survey.layout
    assert layout.octave_source == "heard" and not layout.octave_inferred
    s = score(truth, result.notes)
    assert s.recall >= 0.97 and s.precision >= 0.97, s


def test_a_part_too_short_to_tell_the_octave_borrows_from_the_rest(videos):
    path, truth = videos["cropped"]
    result = decode_video(path, trim_start=6.0, trim_end=8.5)
    assert result.survey.layout.octave_source == "heard"
    # Every note of the part, up to the last one, and nothing from outside it.
    s = score([n for n in truth if 6.0 <= n.start < 8.4], result.notes)
    assert s.recall == 1 and s.precision == 1, s


def test_a_keyboard_placed_by_hand(videos, decoded):
    from src.keyboard import Alignment, alignment_of

    path, truth = videos["small_keyboard"]
    right = alignment_of(decoded["small_keyboard"][0].survey.layout)
    # Placed by eye, a fraction of a key off at each end.
    rough = Alignment(right.x_left + 0.004, right.x_right - 0.004, right.y_top, right.low, right.high)
    s = score(truth, decode_video(path, alignment=rough).notes)
    assert s.recall >= 0.97 and s.precision >= 0.97, s
    # The names of the keys are the person's to give.
    higher = Alignment(right.x_left, right.x_right, right.y_top, right.low + 12, right.high + 12)
    s = score([type(n)(n.midi + 12, n.start, n.end, n.hand) for n in truth], decode_video(path, alignment=higher).notes)
    assert s.recall >= 0.97


def test_a_tilt_set_by_hand(videos, decoded):
    from src.keyboard import alignment_of

    path, truth = videos["tilted"]
    found = decoded["tilted"][0]
    placed = alignment_of(found.survey.layout, found.info.tilt)
    s = score(truth, decode_video(path, alignment=placed).notes)
    assert s.recall >= 0.97 and s.precision >= 0.97, s


@pytest.mark.parametrize("change", [
    {"x_left": "0"}, {"x_left": float("nan")}, {"x_left": 0.95}, {"low": 37}, {"low": 36.5}, {"high": 40},
    {"tilt": 40}, {"y_top": 0}, {"high": None}, {"x_right": True},
])
def test_alignments_that_make_no_sense_are_refused(change):
    from src.keyboard import Alignment

    good = {"x_left": 0.0, "x_right": 1.0, "y_top": 0.8, "low": 36, "high": 84}
    assert Alignment.from_dict(good).n_white == 29
    assert Alignment.from_dict(None) is None
    with pytest.raises(ValueError):
        Alignment.from_dict({**good, **change})


def test_the_command_line_places_the_keyboard(videos, tmp_path):
    import json

    from main import main

    path, truth = videos["cropped"]
    assert main([path, "-q", "-o", str(tmp_path), "--no-images", "--no-chords", "--keys", "D2-A5"]) == 0
    doc = json.loads((tmp_path / "transcription.json").read_text())
    assert doc["aligned_by_hand"] and doc["alignment"]["low"] == 38 and doc["settings"]["chord_names"] is False
    assert main([path, "-q", "--keys", "C#2-B5"]) == 1
    assert main([path, "-q", "--edges", "wide"]) == 1
