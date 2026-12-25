"""The benchmark must notice what is wrong with a transcription, and only that."""

import json
import os
from dataclasses import replace
from types import SimpleNamespace

import cv2
import numpy as np
import pytest

from src.keyboard import Key
from src.pitch import is_black
from tests.conftest import needs_ffmpeg
from tools import benchmark, blocks, truth
from tools.blocks import Block

# ---------------------------------------------------------------------------
# Notes and picture
# ---------------------------------------------------------------------------


@pytest.fixture(scope="module")
def song(videos):
    """What the engine makes of a short clip: (transcription, what it saw, the picture, its notes)."""
    result, decoded = benchmark._transcribe(videos["synthesia"][0])
    picture = blocks.Picture(decoded.roll, decoded.survey.layout)
    return result, decoded, picture, benchmark._as_blocks(result.document["detected"])


def _alone(notes, length=0.3):
    """A note with nothing around it that could hide it."""
    return next(n for n in notes if n.length > length and not any(
        m is not n and abs(m.midi - n.midi) < 4 and m.start < n.end + 0.3 and m.end > n.start - 0.3 for m in notes))


@needs_ffmpeg
def test_nothing_is_reported_about_a_right_result(song):
    _, _, picture, notes = song
    found = blocks.compare(picture, notes)
    assert (found.missed, found.invented, found.off) == ([], [], [])
    assert found.blocks > 0.9 * len(notes)


@needs_ffmpeg
def test_a_missing_note_is_reported(song):
    _, _, picture, notes = song
    gone = _alone(notes)
    found = blocks.compare(picture, [n for n in notes if n is not gone])
    assert [b.midi for b in found.missed] == [gone.midi]
    assert found.missed[0].start == pytest.approx(gone.start, abs=0.05)
    assert found.missed[0].length == pytest.approx(gone.length, abs=0.08)
    assert (found.invented, found.off) == ([], [])


@needs_ffmpeg
def test_a_note_that_is_not_there_is_reported(song):
    _, _, picture, notes = song
    near = _alone(notes)
    made_up = replace(near, midi=near.midi + 2)
    found = blocks.compare(picture, notes + [made_up])
    assert found.invented == [made_up]
    assert (found.missed, found.off) == ([], [])


@needs_ffmpeg
def test_one_block_read_as_two_notes_is_reported(song):
    _, _, picture, notes = song
    whole = max(notes, key=lambda n: n.length)
    middle = (whole.start + whole.end) / 2
    parts = [replace(whole, end=middle), replace(whole, start=middle)]
    found = blocks.compare(picture, [n for n in notes if n is not whole] + parts)
    assert found.invented == parts[1:]
    assert (found.missed, found.off) == ([], [])


@needs_ffmpeg
def test_a_note_that_ends_too_early_is_off(song):
    _, _, picture, notes = song
    whole = max(notes, key=lambda n: n.length)
    short = replace(whole, end=whole.start + 0.4 * whole.length)
    found = blocks.compare(picture, [n for n in notes if n is not whole] + [short])
    assert [note for _, note in found.off] == [short]
    assert (found.missed, found.invented) == ([], [])


@needs_ffmpeg
def test_measuring_a_song(song, monkeypatch, tmp_path):
    result, decoded, _, notes = song
    lost = _alone(notes)
    kept = [n for n in result.document["detected"] if (n["midi"], n["start"]) != (lost.midi, lost.start)]
    doubt = {"midi": lost.midi, "start": lost.start, "end": lost.end, "hand": "R", "why": "faint"}
    kept[0] = {**kept[0], "unsure": True}
    changed = replace(result, document={**result.document, "detected": kept, "maybe": [doubt]})
    monkeypatch.setattr(benchmark, "_transcribe", lambda path: (changed, decoded))
    pictures = tmp_path / "pictures"
    pictures.mkdir()
    for old in ("A-song-invented-1.png", "A-song-too-missed-1.png"):
        (pictures / old).write_text("")

    out = benchmark.measure(str(tmp_path / "A song.mp4"), str(pictures))
    assert [key for _, key, _ in out["missed"]] == [benchmark.midi_name(lost.midi)]
    assert (out["invented"], out["off"]) == ([], [])
    assert (out["doubts"], out["asked"]) == (2, 1)              # the doubt is about the block it missed
    assert out["notes"] == len(result.document["notes"]) and out["bars"] > 0
    # Its own pictures of an earlier run are gone, another song's are not.
    assert sorted(os.listdir(pictures)) == ["A-song-missed-1.png", "A-song-too-missed-1.png"]
    json.dumps(out)                                             # it can be saved


# ---------------------------------------------------------------------------
# What real videos do, drawn straight onto a roll: 100 rows a second, 8 columns a white key
# ---------------------------------------------------------------------------

C4, CS4, D4, E4, G4 = 60, 61, 62, 64, 67


def _keys() -> list[Key]:
    keys, index = [], 0
    for midi in range(48, 85):
        keys.append(Key(midi, is_black(midi), float(index) if is_black(midi) else index + 0.5, index))
        index += not is_black(midi)
    return keys


def _drawn(*boxes, smoke=False, extra=None) -> blocks.Picture:
    """A roll with blocks as (key, start, end, brightness), seen alike by both scan lines."""
    keys = {k.midi: k for k in _keys()}
    look = np.zeros((1000, 22 * 8), np.uint8)
    if smoke:                                       # drifts in and out, as bright as a dim block
        y, x = np.mgrid[:1000, :22 * 8]
        look[:] = 60 + 50 * np.sin(y / 45 + x / 30)
    # From the sixth second on, every key once and far from the last: that shows how wide blocks are.
    alone = [(48 + i * 7 % len(keys), 6 + 0.1 * i, 6.08 + 0.1 * i, 220) for i in range(len(keys))]
    for midi, start, end, light in [*boxes, *([] if smoke else alone)]:
        half = 2.5 if is_black(midi) else 3.6
        left, right = (int(round(keys[midi].center * 8 + d)) for d in (-half, half))
        patch = np.zeros_like(look)
        cv2.rectangle(patch, (left + 1, round(start * 100)), (right - 2, round(end * 100) - 1), light, -1)
        cv2.rectangle(patch, (left, round(start * 100) + 2), (right - 1, round(end * 100) - 3), light, -1)
        look = np.maximum(look, patch)
    look = cv2.GaussianBlur(look, (1, 3), 0)
    looks = [look, look.copy()]
    if extra:
        extra(*looks)
    roll = SimpleNamespace(activity=looks[0], confirm=looks[1], rows_per_second=100.0, time_origin=0.0,
                           cols_per_white=8, row_time=lambda row: row / 100)
    return blocks.Picture(roll, SimpleNamespace(keys=_keys()))


def _found(picture, *notes):
    """Keys that are missed, invented and off, looking only at the first six seconds."""
    known = [b for b in picture.blocks() if b.start > 5.9]
    found = blocks.compare(picture, [Block(*note) for note in notes] + known)
    return [b.midi for b in found.missed], [n.midi for n in found.invented], [b.midi for b, _ in found.off]


def test_a_dim_block_in_smoke_is_seen_and_smoke_is_not():
    picture = _drawn((C4, 1, 1.3, 200), (G4, 3, 3.1, 235), smoke=True)
    assert _found(picture) == ([C4, G4], [], [])
    smoke = [(E4, 1.2, 1.5), (D4, 3.0, 4.0), (C4, 5.0, 5.2)]
    assert _found(picture, (C4, 1, 1.3), (G4, 3, 3.1), *smoke) == ([], [E4, D4, C4], [])


def test_a_name_printed_on_a_block_does_not_cut_it():
    def name(*looks):
        for look in looks:
            look[106:112, 7 * 8 + 3:7 * 8 + 6] = 40         # C4 is the eighth white key

    picture = _drawn((C4, 1, 2, 220), extra=name)
    assert _found(picture, (C4, 1, 2)) == ([], [], [])
    assert _found(picture, (C4, 1, 1.12), (C4, 1.12, 2)) == ([], [C4], [])


def test_blocks_that_touch_are_two():
    picture = _drawn((C4, 1, 1.5, 220), (C4, 1.5, 2, 220))
    assert _found(picture, (C4, 1, 1.5), (C4, 1.5, 2)) == ([], [], [])
    assert _found(picture, (C4, 1, 2)) == ([C4], [], [])


def test_sparks_over_a_seam_for_one_scan_line():
    def sparks(_, second):
        second[140:160, 7 * 8:7 * 8 + 4] = 255

    picture = _drawn((C4, 1, 1.5, 220), (C4, 1.5, 2, 220), extra=sparks)
    assert _found(picture, (C4, 1, 1.5), (C4, 1.5, 2)) == ([], [], [])


def test_what_nobody_can_tell_is_not_reported():
    picture = _drawn((C4, 1, 1.5, 220), (D4, 1, 1.5, 220))          # a black key between them would be hidden
    assert _found(picture, (C4, 1, 1.5), (D4, 1, 1.5)) == ([], [], [])
    assert _found(picture, (C4, 1, 1.5), (D4, 1, 1.5), (CS4, 1, 1.5)) == ([], [], [])


def test_a_flash_that_does_not_travel_is_no_block():
    def flash(first, second):
        first[300:330, 7 * 8:8 * 8] = 230
        second[340:370, 7 * 8:8 * 8] = 230

    assert _found(_drawn(extra=flash)) == ([], [], [])


# ---------------------------------------------------------------------------
# The printed sheet
# ---------------------------------------------------------------------------

def _xml(bars) -> str:
    """Bars of one voice as MusicXML: a letter ("" for a rest) and its length in quarters each."""
    def note(step, length):
        what = f"<pitch><step>{step}</step><octave>4</octave></pitch>" if step else "<rest/>"
        return f"<note>{what}<duration>{int(length * 2)}</duration><staff>1</staff></note>"

    written = "".join("<measure>" + ("<attributes><divisions>2</divisions></attributes>" if i == 0 else "")
                      + "".join(note(*n) for n in bar) + "</measure>" for i, bar in enumerate(bars))
    return f"<score-partwise><part>{written}</part></score-partwise>"


def _played(sheet: truth.Sheet, seconds=0.5):
    """A document that has every printed note, a bar later than printed, as if played by a machine."""
    notes = [{"id": i, "midi": n.midi, "start": 1 + seconds * sheet.position(n), "hand": n.hand}
             for i, n in enumerate(sheet.notes)]
    heads = [[i, n.bar, 1, int(n.place * 12), n.midi, 0] for i, n in enumerate(sheet.notes)]
    return {"notes": notes, "music": {"noteheads": heads}}


@pytest.fixture
def sheet(tmp_path):
    file = tmp_path / "song.truth.json"
    file.write_text(json.dumps({"quarters_per_bar": 4, "notes": [
        [1, 0, "C4", "R", 2], [1, 2, "D4", "R"], [1, 3, "E4", "R"], [2, 0, "F4", "R", 2], [2, 2, 67, "R", 2]]}))
    return truth.read_sheet(str(file))


BARS = [[("", 4)], [("C", 2), ("D", 1), ("E", 1)], [("F", 1.5), ("", 0.5), ("G", 2)]]


def test_a_score_like_the_sheet(sheet):
    out = truth.compare(sheet, _played(sheet), _xml(BARS))
    assert (out["notes"], out["found"], out["extra"], out["exact"], out["wrong_staff"]) == (5, 5, 0, 5, 0)
    assert out["long_enough"] == {"2": [2, 3]}                  # the F lasts only a quarter and a half
    assert out["octave"] == 0


def test_a_score_unlike_the_sheet(sheet):
    document = _played(sheet)
    document["notes"][0]["hand"] = "L"
    document["notes"][1]["midi"] = 61                           # not what is printed
    document["music"]["noteheads"][2][3] += 6                   # an eighth late
    out = truth.compare(sheet, document, _xml(BARS))
    assert (out["found"], out["extra"], out["exact"], out["wrong_staff"]) == (4, 1, 3, 1)
    assert out["not_found"] == [[1, "D4", 2.0]] and out["extras"] == [[2.0, "C#4"]]


def test_a_sheet_an_octave_away_and_a_tempo_that_changes(sheet):
    document = _played(sheet)
    for i, note in enumerate(document["notes"]):
        note["midi"] += 12
        note["start"] += 0.12 * i * i                           # slower and slower
    out = truth.compare(sheet, document, _xml(BARS))
    assert (out["octave"], out["found"], out["extra"]) == (-12, 5, 0)


@pytest.mark.parametrize("note", [[1, 0, "H4", "R"], [1, 0, "C4", "both"], [0, 0, "C4", "R"], [1, 0], "C4"])
def test_mistakes_in_a_truth_file_are_named(tmp_path, note):
    file = tmp_path / "song.truth.json"
    file.write_text(json.dumps({"notes": [note]}))
    with pytest.raises(ValueError, match="not a note"):
        truth.read_sheet(str(file))


# ---------------------------------------------------------------------------
# Better or worse
# ---------------------------------------------------------------------------

def _result(missed=(), invented=(), **more) -> dict:
    return {"notes": 100, "blocks": 100, "missed": list(missed), "invented": list(invented), "off": [], "doubts": 0,
            "asked": 0, "bars": 20, "tempo": 90, "steady": 0.5, "warnings": [], "seconds": 10.0, **more}


def _sheet(**numbers) -> dict:
    return {"notes": 100, "found": 90, "extra": 5, "exact": 80, "wrong_staff": 3, "long_enough": {"2": [7, 9]},
            "octave": 0, "not_found": [], "extras": [], **numbers}


A, B, C = [1.0, "C4", 0.5], [2.0, "D4", 0.5], [3.0, "E4", 0.5]


@pytest.mark.parametrize("before, now, words, worse", [
    (_result([A, B, C]), _result([A, B, C]), "THE SAME", False),
    (_result([A, B, C]), _result(), "BETTER. Song: missed 3 -> 0", False),
    (_result(), _result([A]), "THE SAME", False),                       # one place more is put up with
    (_result(), _result([A, B]), "WORSE. Song: missed 0 -> 2", True),
    (_result([A, B, C]), _result([], [A, B]), "But better: Song: missed 3 -> 0", True),
    (_result(), _result(notes=50, bars=40, seconds=99.0), "THE SAME", False),    # just told, not judged
    (_result(), {"error": "No keyboard"}, "WORSE. Song: can't be read any more", True),
    ({"error": "No keyboard"}, _result(), "BETTER. Song: can be read now", False),
    (_result(sheet=_sheet(found=90)), _result(sheet=_sheet(found=80)), "WORSE. Song: found 90 -> 80", True),
])
def test_the_verdict(before, now, words, worse):
    said, got_worse = benchmark.verdict({"Song": now}, {"Song": before})
    assert words in said and got_worse is worse


def test_the_table_shows_what_changed_and_how():
    lines = benchmark.table(benchmark.NUMBERS, {"Song": _result([A], [B, C]), "New": _result()},
                            {"Song": _result([A, B, C])}).splitlines()
    assert len(lines) == 3
    assert "3->1 +" in lines[1] and "0->2 !" in lines[1] and "0.50 =" in lines[1]
    assert "=" not in lines[2] and "->" not in lines[2]                 # nothing to compare with


def test_only_new_places_are_listed_when_there_are_older_ones():
    moved = [A[0] + 0.05, *A[1:]]
    text = benchmark.report({"Song": _result([moved, C])}, {"Song": _result([A, B])})
    assert "now missed: E4 3.00" in text and "no longer missed: 1" in text
    assert "C4" not in text


def test_the_sheet_is_told_too():
    text = benchmark.report({"Song": _result(sheet=_sheet(found=92, not_found=[[5, "A3", 1.0]], octave=12))},
                            {"Song": _result(sheet=_sheet())})
    assert "90->92/100 +" in text and "7/9 =" in text
    assert "now printed but not found: A3 bar 5" in text and "printed +12 semitones away" in text


def test_saving_and_comparing(tmp_path, monkeypatch, capsys):
    for name in ("one.mp4", "two.mp4", "notes.txt"):
        (tmp_path / name).write_text("")
    results = {"one": _result([A]), "two": _result()}
    monkeypatch.setattr(benchmark, "run", lambda paths, *_: {benchmark.song_name(p): results[benchmark.song_name(p)]
                                                             for p in paths})
    folder = str(tmp_path)
    assert benchmark.main([folder, "--save"]) == 0
    assert "Nothing to compare with" in capsys.readouterr().out

    results["one"] = _result([A, B, C])
    assert benchmark.main([folder]) == 1
    assert "WORSE" in capsys.readouterr().out
    assert benchmark.main([folder, "--song", "TWO"]) == 0               # the other song isn't looked at
    assert benchmark.main([folder, "--song", "one", "--save"]) == 1     # said once, then remembered
    assert benchmark.main([folder]) == 0
    assert set(benchmark.load(str(tmp_path / benchmark.SAVED))) == {"one", "two"}


def test_what_cannot_be_read_is_said_at_once(tmp_path, capsys):
    with pytest.raises(SystemExit):
        benchmark.main([str(tmp_path)])
    assert "no video to read" in capsys.readouterr().err
    (tmp_path / "one.mp4").write_text("")
    (tmp_path / "one.truth.json").write_text('{"notes": [[1, 0, "X9", "R"]]}')
    with pytest.raises(SystemExit):
        benchmark.main([str(tmp_path)])
    assert 'one.truth.json: not a note: [1, 0, "X9", "R"]' in capsys.readouterr().err
