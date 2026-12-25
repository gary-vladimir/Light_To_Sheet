"""Smoke, glow and pictures over the lanes: what is a note, what is none, and what is left for people to decide."""

from __future__ import annotations

import tracemalloc
from dataclasses import replace

import numpy as np
import pytest

from src import edges, pipeline
from src.edges import measure_look_offset
from src.keyboard import Alignment, layout_from_alignment
from src.notes import Note, _Block, detect_notes
from src.roll import Roll
from tests.synth import TruthNote, score

# ---------------------------------------------------------------------------
# Painted rolls: quick, and exactly as smoky as a test wants them
# ---------------------------------------------------------------------------

RATE = 100              # rows of a painted roll per second
APART = 40              # rows between its two scan lines
KEYBOARD = layout_from_alignment(Alignment(x_left=0, x_right=580, y_top=300, low=36, high=84), 580, 360)

#: Plain music on both sides of the keys the tests look at.
COMPANY = [TruthNote(midi, 0.3 + 0.4 * i, 0.6 + 0.4 * i) for i, midi in enumerate((40, 43, 47, 50, 42, 46, 77, 81, 84, 78) * 2)]


def _columns(midi: int) -> slice:
    key = next(k for k in KEYBOARD.keys if k.midi == midi)
    first = (KEYBOARD.black_center(key.index) - 0.31 if key.is_black else key.index) * 8
    return slice(int(round(first)), int(round(first + (5 if key.is_black else 8))))


def _paint(notes: list[TruthNote], light: int = 230, front: int = 0, seconds: float = 9.0) -> Roll:
    """A roll with a block for each note, as both scan lines see it on a clear night.

    With ``front``, that is how bright the first few rows of every block are.
    """
    look = np.zeros((int(seconds * RATE), KEYBOARD.n_white * 8), dtype=np.uint8)
    for n in notes:
        block = look[int(round(n.start * RATE)):int(round(n.end * RATE)), _columns(n.midi)]
        block[:] = light
        block[:6] = front or light
        block[[0, -1]] = light // 2
        block[:, [0, -1]] = np.minimum(block[:, [0, -1]], 0.6 * light)
    return Roll(rgb=np.repeat(look[:, :, None], 3, axis=2), activity=look, confirm=look.copy(), confirm_shift=APART,
                rows_per_second=float(RATE), time_origin=0.0)


def _over(roll: Roll, other: Roll) -> Roll:
    """Both rolls in one."""
    for look, more in ((roll.rgb, other.rgb), (roll.activity, other.activity), (roll.confirm, other.confirm)):
        np.maximum(look, more, out=look)
    return roll


def _smoke(look: np.ndarray, midi: float, start: float, end: float, light: int = 240) -> None:
    """Let smoke gather over a key and the ones beside it from ``start``, and thin out again until ``end``."""
    rows = np.arange(int(start * RATE), int(end * RATE))
    thick = np.minimum(1.0, np.minimum(rows - rows[0], rows[-1] - rows) / (0.8 * RATE))
    around = _columns(int(midi))
    away = np.abs(np.arange(look.shape[1]) - (around.start + around.stop - 1) / 2 - 8 * (midi % 1))
    veil = light * thick[:, None] * np.clip(1.6 - away / 10, 0, 1)
    look[rows] = np.maximum(look[rows], veil.astype(np.uint8))


def _read(roll: Roll):
    notes, maybe, _, _ = detect_notes(roll, KEYBOARD)
    return notes, maybe


def test_company_alone_is_read_as_it_is():
    notes, maybe = _read(_paint(COMPANY))
    assert score(COMPANY, notes, 0.02).recall == score(COMPANY, notes, 0.02).precision == 1.0
    assert not maybe and not any(n.unsure for n in notes)


def test_blocks_with_a_bright_front_are_read_to_their_end():
    # They go in two steps: first the front, then the dimmer rest. The two on key 62 touch.
    song = COMPANY + [TruthNote(62, 3.0, 3.5), TruthNote(62, 3.5, 4.2), TruthNote(65, 3.2, 3.9)]
    notes, maybe = _read(_paint(song, light=110, front=250))
    s = score(song, notes, 0.02)
    assert s.recall == s.precision == 1.0
    assert s.offset_error < 0.02
    assert not maybe


def test_a_dim_block_right_behind_a_bright_one_is_read_too():
    bright, dim = TruthNote(62, 3.0, 3.4), TruthNote(62, 3.4, 3.9)
    notes, maybe = _read(_over(_paint(COMPANY + [bright]), _paint([dim], light=120)))
    s = score(COMPANY + [bright, dim], notes, 0.02)
    assert s.recall == s.precision == 1.0
    assert not maybe


def test_a_quick_run_in_a_dimmer_colour_is_not_the_shine_of_its_own_notes():
    # Each of them has a block beside it when it comes and when it goes, but not in between.
    run = [TruthNote(54 + i, 3 + 0.05 * i, 3.05 + 0.05 * i) for i in range(16)]
    notes, maybe = _read(_over(_paint(COMPANY), _paint(run, light=110)))
    s = score(COMPANY + run, notes, 0.02)
    assert (s.missed, s.extra, maybe) == ([], [], [])


def test_a_key_that_takes_over_from_the_ones_beside_it_is_no_doubt():
    # Black keys share their columns with their neighbours. Where one of those ends just
    # as the black key starts, it stays bright there, and nothing can be seen to come.
    song = COMPANY + [
        TruthNote(60, 2.0, 2.4), TruthNote(62, 2.0, 2.4), TruthNote(61, 2.4, 2.8),              # after both
        TruthNote(62, 3.2, 3.6), TruthNote(60, 3.6, 4.0), TruthNote(61, 3.6, 4.0),              # after one, with the other
        TruthNote(62, 4.4, 4.8), TruthNote(60, 4.4, 5.6), TruthNote(62, 5.2, 5.6), TruthNote(61, 4.8, 5.2),
    ]
    # In a trill, the key between the two isn't played.
    song += [TruthNote(65 + 2 * (i % 2), 2.0 + 0.1 * i, 2.12 + 0.1 * i) for i in range(12)]
    notes, maybe = _read(_paint(song))
    s = score(song, notes, 0.03)
    assert not s.missed and not s.extra
    assert not maybe and not any(n.unsure for n in notes)


@pytest.mark.parametrize("what, crack", [
    ({}, True), ({"seconds": 0.09}, False), ({"clear_ends": True}, False), ({"company": 0.5}, False), ({"left": 0.7}, False)])
def test_what_opens_between_two_blocks_is_no_note(what, crack):
    # Where a block fades out beside another one, the black key between them seems to light up for a moment.
    # A very short note is only left out if everything speaks against it.
    seen = {"seconds": 0.06, "came": 0.33, "left": 0.33, "clear_ends": False, "touches": False, "company": 1.0, **what}
    note = Note(70, 22.09, 22.09 + seen.pop("seconds"))
    assert _Block(note, is_black=True, light=250.0, tiny=False, **seen).is_crack == crack


@pytest.mark.parametrize("start, end, is_note", [(3.0, 3.4, False), (3.02, 3.4, False), (3.42, 3.52, True), (3.45, 3.6, True)])
def test_only_what_comes_and_goes_with_the_block_beside_it_is_its_shine(start, end, is_note):
    bright, dim = TruthNote(64, 3.0, 3.4), TruthNote(63, start, end)
    roll = _over(_paint(COMPANY + [bright]), _paint([dim], light=130))
    for look in (roll.activity, roll.confirm):
        _smoke(look, 63, 2.0, 5.0, light=60)
    notes, maybe = _read(roll)
    s = score(COMPANY + [bright, dim] if is_note else COMPANY + [bright], notes, 0.03)
    assert not s.missed and not s.extra
    assert not maybe


@pytest.mark.parametrize("midi, aside", [(61, -1), (61, 0), (61, 1), (66, 0), (66, 1)])
def test_a_black_key_in_thin_smoke_is_no_doubt(midi, aside):
    # Its block is narrow, and not always exactly where the lane says: its middle tells for sure.
    song, block = COMPANY + [TruthNote(midi, 3.0, 3.4)], _paint([TruthNote(midi, 3.0, 3.4)])
    roll = _over(_paint(COMPANY), replace(block, activity=np.roll(block.activity, aside, axis=1),
                                          confirm=np.roll(block.confirm, aside, axis=1)))
    for look in (roll.activity, roll.confirm):
        _smoke(look, midi, 2.0, 5.0, light=90)
    notes, maybe = _read(roll)
    assert score(song, notes, 0.02).recall == score(song, notes, 0.02).precision == 1.0
    assert not maybe and not any(n.unsure for n in notes)


@pytest.mark.parametrize("midi, held", [(62, None), (62, 60), (62, 61), (62, 64), (61, None), (61, 60), (61, 62)])
@pytest.mark.parametrize("hole", [10, 200])
def test_blocks_are_read_whatever_is_dark_inside_them(midi, held, hole):
    """A printed name, or all of a block drawn as an outline: its sides are neither notes beside it nor two short ones of its own."""
    blocks = [TruthNote(midi, 3.0, 3.6), TruthNote(midi, 3.62, 4.4)]
    beside = [TruthNote(held, 2.6, 5.0)] if held else []
    roll = _paint(COMPANY + beside + blocks)
    inside = slice(_columns(midi).start + (1 if midi == 61 else 2), _columns(midi).stop - (1 if midi == 61 else 2))
    for n in blocks:
        first, last = int(n.start * RATE) + 2, int(n.end * RATE) - 2
        for look in (roll.activity, roll.confirm):
            look[first:min(first + hole, last), inside] = 10
    notes, maybe = _read(roll)
    s = score(COMPANY + beside + blocks, notes)
    assert (s.missed, s.extra, maybe) == ([], [], [])
    assert s.onset_error < 0.01 and s.offset_error < 0.01


@pytest.mark.parametrize("held", [(61, 63), (60, 62), (60, 64), (60, 63)])
def test_two_keys_do_not_make_one_between_them(held):
    notes, maybe = _read(_paint(COMPANY + [TruthNote(midi, 3.0, 4.0) for midi in held]))
    assert [n.midi for n in notes if 55 < n.midi < 70] == list(held) and maybe == []


def test_smoke_alone_is_no_note():
    roll = _paint(COMPANY)
    for look, later in ((roll.activity, 0.0), (roll.confirm, 0.4)):
        for midi, start, end in ((60, 1.0, 3.0), (64, 2.2, 5.0), (61, 5.1, 6.4), (67, 6.0, 7.9)):
            _smoke(look, midi, start + later, end + later)
    notes, maybe = _read(roll)
    assert score(COMPANY, notes, 0.02).recall == score(COMPANY, notes, 0.02).precision == 1.0
    assert not maybe


@pytest.mark.parametrize("covered", ["activity", "confirm"])
def test_a_block_that_smoke_hides_from_one_scan_line_is_a_doubt(covered):
    hidden = TruthNote(62, 3.0, 3.5)
    roll = _paint(COMPANY + [hidden])
    _smoke(getattr(roll, covered), 62, 2.0, 5.0)
    notes, maybe = _read(roll)
    assert score(COMPANY, notes, 0.02).recall == score(COMPANY, notes, 0.02).precision == 1.0
    assert [(n.midi, n.why) for n in maybe] == [(62, "Half hidden by smoke")]
    assert maybe[0].start == pytest.approx(3.0, abs=0.015) and maybe[0].end == pytest.approx(3.5, abs=0.015)


def test_a_block_that_comes_out_of_smoke_is_a_doubt():
    roll = _paint(COMPANY + [TruthNote(62, 3.0, 3.6)])
    for look in (roll.activity, roll.confirm):
        _smoke(look, 60.5, 1.5, 4.0)
    notes, maybe = _read(roll)
    assert score(COMPANY, notes, 0.02).recall == 1.0
    assert [(n.midi, n.why) for n in maybe] == [(62, "Its beginning is hidden by smoke")]


def test_blocks_are_told_apart_when_light_fills_the_gap_between_them():
    pair = [TruthNote(62, 3.0, 3.3), TruthNote(62, 3.35, 3.7)]
    roll = _paint(COMPANY + pair)
    for look in (roll.activity, roll.confirm):
        _smoke(look, 62, 2.0, 5.0, light=150)
    notes, maybe = _read(roll)
    assert score(COMPANY + pair, notes, 0.03).recall == score(COMPANY + pair, notes, 0.03).precision == 1.0
    assert not maybe


def test_a_title_that_comes_and_goes_at_once_is_neither_note_nor_doubt():
    roll = _paint(COMPANY)
    # Both lines light up at the same moment, which is not the same row of the roll.
    for look, later in ((roll.activity, 0), (roll.confirm, APART)):
        for midi in (58, 62, 65, 69):
            look[300 + later:420 + later, _columns(midi)] = 250
    notes, maybe = _read(roll)
    assert score(COMPANY, notes, 0.02).recall == score(COMPANY, notes, 0.02).precision == 1.0
    assert not maybe


def test_smoke_does_not_upset_the_measured_speed():
    roll = _paint(COMPANY)
    # It drifts over both lines at once, brighter than all the notes together.
    for look, later in ((roll.activity, 0.0), (roll.confirm, APART / RATE)):
        for i in range(12):
            _smoke(look, 55 + 2 * i, 0.5 * i + later, 0.5 * i + 1.5 + later, light=250)
    offset, strength = measure_look_offset(roll)
    assert abs(offset) < 0.5 and strength > 0.5


def test_a_long_roll_is_read_piece_by_piece_with_the_same_result(monkeypatch):
    def everything():
        roll = _paint(COMPANY + [TruthNote(62, 3.0, 3.5), TruthNote(65, 2.8, 4.1), TruthNote(65, 4.1, 4.4)])
        for look, later in ((roll.activity, 0.0), (roll.confirm, 0.4)):
            _smoke(look, 60.5, 1.0 + later, 3.2 + later)
            _smoke(look, 66, 3.5 + later, 4.6 + later)
        return measure_look_offset(roll), _read(roll)

    in_one_go = everything()
    assert in_one_go[1][1] or any(n.unsure for n in in_one_go[1][0])        # it isn't all easy
    for rows in (7, 100, 333):
        monkeypatch.setattr(edges, "_CHUNK", rows)
        assert everything() == in_one_go


@pytest.mark.parametrize("step, share", [(measure_look_offset, 0.6), (lambda roll: edges.follow(roll, roll.activity), 0.65)])
def test_looking_for_edges_takes_less_memory_than_the_roll_itself(step, share):
    """That of a long video has hundreds of megabytes, and the server has only two gigabytes for everything."""
    short = _paint(COMPANY)
    roll = replace(short, **{name: np.concatenate([getattr(short, name)] * 120) for name in ("rgb", "activity", "confirm")})
    tracemalloc.start()
    step(roll)
    most = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert most < share * (roll.rgb.nbytes + roll.activity.nbytes + roll.confirm.nbytes)


# ---------------------------------------------------------------------------
# Whole videos
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("name", ["synthesia", "one_colour"])
def test_a_clear_picture_leaves_no_doubts(decoded, name):
    result, truth = decoded[name]
    s = score(truth, result.notes)
    assert not s.missed and not s.extra
    assert not result.maybe and not any(n.unsure for n in result.notes)


def test_quick_notes_are_found_through_smoke(decoded):
    result, truth = decoded["smoke"]
    s = score(truth, result.notes)
    assert not s.missed and not s.extra
    assert s.onset_error < 0.04 and s.offset_error < 0.06
    assert not result.maybe
    assert result.survey.speed == pytest.approx(96.0, rel=0.03)         # px per second, smoke or not


def test_what_thick_smoke_hides_is_asked_about_and_nothing_is_invented(decoded):
    result, truth = decoded["thick_smoke"]
    s = score(truth, result.notes)
    assert s.recall >= 0.8 and not s.extra
    # This one goes down right behind the smoke of a quick figure.
    assert 76 in [n.midi for n in s.missed]
    hidden = next(n for n in result.maybe if n.midi == 76)
    assert hidden.start == pytest.approx(3.2, abs=0.04) and hidden.end == pytest.approx(3.6, abs=0.05)
    # Whoever looks at a doubt finds a note there.
    assert not score(s.missed, result.maybe).extra


@pytest.fixture
def document(decoded, monkeypatch):
    """The document of the video with the thick smoke, as people get it."""
    monkeypatch.setattr(pipeline, "decode_video", lambda *args, **kwargs: decoded["thick_smoke"][0])
    return pipeline.transcribe("smoke.mp4", images=False).document


def test_the_document_says_where_to_look(decoded, document):
    doubt = next(d for d in document["maybe"] if d["midi"] == 76)
    assert set(doubt) == {"midi", "start", "end", "hand", "why"}
    assert doubt["hand"] == "R" and doubt["why"] == "Half hidden by smoke"
    assert all(d["hand"] == "L" for d in document["maybe"] if d["midi"] < 60)
    unsure = [n for n in document["notes"] if n.get("unsure")]
    assert len(unsure) == sum(n.unsure for n in decoded["thick_smoke"][0].notes) > 0
    assert all(n["why"] for n in unsure)


def test_doubts_stay_as_they_are_when_the_music_is_worked_out_again(document):
    again = pipeline.reinterpret(document, pipeline.Settings(transpose=2, split_point=80)).document
    assert again["maybe"] == document["maybe"]
    assert [n.get("why") for n in again["detected"]] == [n.get("why") for n in document["detected"]]
    assert sum(bool(n.get("unsure")) for n in again["notes"]) == sum(bool(n.get("unsure")) for n in document["notes"])


def test_the_command_line_names_doubts_as_the_score_names_notes(decoded, videos, monkeypatch, capsys, tmp_path):
    from main import main

    monkeypatch.setattr(pipeline, "decode_video", lambda *args, **kwargs: decoded["thick_smoke"][0])
    assert main([videos["thick_smoke"][0], "--transpose", "-12", "--no-images", "-o", str(tmp_path)]) == 0
    assert "E4 at 0:03.2" in capsys.readouterr().err                    # key 76, an octave lower


def test_doubts_follow_the_notes_when_a_part_is_chosen_and_the_octave_heard(decoded, videos, monkeypatch):
    whole = decoded["thick_smoke"][0]
    hearing = type("Hearing", (), {"shift": 12, "confidence": 1.0, "notes": 9})
    monkeypatch.setattr(pipeline, "load_audio", lambda *args: np.zeros(1))
    monkeypatch.setattr(pipeline, "_hear_octave", lambda *args: hearing)
    monkeypatch.setattr(pipeline, "follow_notes", lambda *args: {})
    part = pipeline.decode_video(videos["thick_smoke"][0], trim_start=2.8, trim_end=6.0)
    assert part.maybe and all(2.7 < n.start < 6.0 for n in part.maybe)
    assert {n.midi for n in part.maybe} <= {n.midi + 12 for n in whole.maybe}
    assert 88 in [n.midi for n in part.maybe]
