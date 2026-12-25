"""Corrections made by hand: notes removed, moved, stretched, added, and taken back again."""

from __future__ import annotations

import io
import json
import random
import re
import threading
import time
import tracemalloc
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import replace
from itertools import islice
from types import SimpleNamespace

import numpy as np
import pytest

from src.corrections import FIRST_ADDED, OVERTIME, Edits
from src.notes import Note
from src.pipeline import Settings, reinterpret
from src.rhythm import Meter
from src.steady import keep_bars
from tests.synth import alberti, as_notes, demo_song, six_eight, stride, waltz
from tests.test_api import _saved_song, client  # noqa: F401  (a fixture)
from tests.test_music import bars_that_add_up

A, B, C = FIRST_ADDED, FIRST_ADDED + 1, FIRST_ADDED + 2         # ids of added notes
ORANGE, BLUE = (250, 150, 40), (110, 160, 235)
SECONDS = 60.0                                                  # how long the videos of these songs are


def _document(notes, **more) -> dict:
    """A saved transcription, as far as the corrections care."""
    return {"title": "Test", "video": {"duration": SECONDS}, "detected": [n.to_dict() for n in notes], **more}


def _song(bpm=120, bars=8, colours=False):
    """A waltz whose notes are in the order of time, as the engine detects them."""
    notes = sorted(as_notes(waltz(bpm, bars=bars)), key=lambda n: (n.start, n.midi))
    for n in notes:
        if colours:
            n.color = ORANGE if n.hand == "R" else BLUE
    return notes


def _note(id, midi, start, end, hand="R"):
    return {"id": id, "midi": midi, "start": start, "end": end, "hand": hand}


def _result(notes, settings=None, **edits):
    document = _document(notes)
    return reinterpret(document, Settings.from_dict(settings), edits=Edits.from_dict(edits, document))


def _corrected(notes, settings=None, **edits) -> dict:
    """The document of a song with these corrections."""
    return _result(notes, settings, **edits).document


def _by_id(document) -> dict:
    return {n["id"]: n for n in document["notes"]}


def _heads(document, note_id) -> list:
    return [head for head in document["music"]["noteheads"] if head[0] == note_id]


def _bars_add_up(result) -> bool:
    beats, unit = result.document["music"]["time_signature"]
    return bars_that_add_up(result.musicxml, 48 * beats // unit) == result.document["music"]["measures"]


def test_what_is_said_about_a_song_goes_once_it_is_dealt_with():
    song = _document(_song(), video={"duration": SECONDS, "height": 360}, keyboard={"octave_inferred": True, "n_keys": 37})

    def said(**settings) -> list[bool]:
        text = " ".join(reinterpret(song, Settings.from_dict(settings)).document["warnings"])
        return ["octave" in text, "one colour" in text, "360p" in text, "tempo" in text]

    assert said() == [True, True, True, False]
    assert said(transpose=12) == [False, True, True, False]
    assert said(split_point=60) == [True, False, True, False]


# ---------------------------------------------------------------------------
# What corrections do to the music
# ---------------------------------------------------------------------------

def test_a_missed_note_is_added():
    song = _song()
    before = _corrected(song)
    after = _corrected(song, added=[_note(A, 91, 7.0, 7.5, "R")])
    note = _by_id(after)[A]
    assert (note["midi"], note["start"], note["end"], note["hand"], note["name"]) == (91, 7.0, 7.5, "R", "G6")
    assert note["added"] is True and "changed" not in note
    assert after["summary"]["notes"] == before["summary"]["notes"] + 1
    assert after["summary"]["highest"] == "G6"
    assert [head[2:5:2] for head in _heads(after, A)] == [[1, 91]]          # on the treble staff, at its pitch
    assert after["detected"] == before["detected"]
    # The others are what they were.
    assert [n for n in after["notes"] if n["id"] != A] == before["notes"]


def test_pitch_start_and_length_are_changed():
    song = _song()
    before = _corrected(song)
    victim = next(n for n in before["notes"] if n["hand"] == "R" and n["start"] > 4)
    i = victim["id"]
    start, end = round(victim["start"] - 0.25, 3), round(victim["end"] + 0.5, 3)
    after = _corrected(song, changed={str(i): {"midi": victim["midi"] + 1, "start": start, "end": end}})
    note = _by_id(after)[i]
    assert (note["midi"], note["start"], note["end"]) == (victim["midi"] + 1, start, end)
    assert note["changed"] is True and "added" not in note
    assert note["was"] == {name: victim[name] for name in ("midi", "start", "end")}
    assert {head[4] for head in _heads(after, i)} == {victim["midi"] + 1}
    assert after["detected"] == before["detected"]
    assert [n["start"] for n in after["notes"]] == sorted(n["start"] for n in after["notes"])


def test_corrections_go_together_with_settings_and_can_be_taken_back():
    song = _song()
    plain = _corrected(song)
    earlier = round(song[9].start - 0.1, 3)
    edits = {
        "deleted": [0], "hands": {"2": "R"}, "changed": {"2": {"midi": song[2].midi + 1}, "9": {"start": earlier}},
        "added": [_note(A, 60, 3.0, 3.4, "L")],
    }
    after = _corrected(song, {"transpose": 12, "split_point": 62}, **edits)
    notes = _by_id(after)
    assert 0 not in notes
    assert (notes[2]["midi"], notes[2]["hand"], notes[2]["auto_hand"]) == (song[2].midi + 13, "R", "L")
    assert notes[2]["was"]["midi"] == song[2].midi                          # as detected, not transposed
    assert (notes[A]["midi"], notes[A]["hand"]) == (72, "L")                # its own hand, whatever the split
    assert after["edits"]["changed"] == edits["changed"]                    # nor are the corrections transposed

    # Another change of settings keeps them; without them everything is as before.
    again = reinterpret(after, Settings()).document
    assert again["edits"] == after["edits"]
    assert {n["id"]: n["midi"] for n in again["notes"]} == {i: n["midi"] - 12 for i, n in notes.items()}
    undone = reinterpret(again, edits=Edits()).document
    assert undone["notes"] == plain["notes"] and undone["music"] == plain["music"]


def test_a_note_moved_across_the_keyboard_changes_hands_unless_told_otherwise():
    song = _song()                                                          # one colour: the pitch decides
    top = next(n["id"] for n in _corrected(song)["notes"] if n["hand"] == "R")
    low = {str(top): {"midi": 28}}
    assert _by_id(_corrected(song, changed=low))[top]["hand"] == "L"
    note = _by_id(_corrected(song, changed=low, hands={str(top): "R"}))[top]
    assert (note["midi"], note["hand"], note["auto_hand"]) == (28, "R", "L")


@pytest.mark.parametrize("colours", [True, False])
def test_added_notes_have_no_say_in_which_hand_plays_the_others(colours):
    song = _song(colours=colours)
    before = _corrected(song)
    # A left hand far up and a right hand far down, with more notes than there were.
    crossed = [_note(A + k, 96 + k % 5 if k % 2 else 30 + k % 5, round(1 + k * 0.1, 3), round(1.08 + k * 0.1, 3), "RL"[k % 2])
               for k in range(120)]
    after = _corrected(song, added=crossed)
    notes = _by_id(after)
    for n in before["notes"]:                                               # (the key, and with it a name, may be another)
        assert {**notes[n["id"]], "name": n["name"]} == n
    assert all(notes[n["id"]]["hand"] == n["hand"] for n in crossed)
    # They are counted with the colour of their hand, and shown in it.
    assert sum(t["notes"] for t in after["tracks"]) == len(after["notes"])
    if colours:
        assert [(t["hand"], t["color"]) for t in after["tracks"]] == [(t["hand"], t["color"]) for t in before["tracks"]]
        color = {t["hand"]: t["color"] for t in after["tracks"]}
        assert len(color) == 2 and all(notes[n["id"]]["color"] == color[n["hand"]] for n in crossed)


def test_a_changed_note_keeps_its_loudness_and_the_moment_it_falls_silent():
    song = [Note(midi=60 + i % 5, start=i * 0.5, end=i * 0.5 + 0.4, velocity=50 + i) for i in range(16)]
    song[6].ring = 1.0                                                      # from 3.0 to 3.4, heard until 4.4

    def ring_when(**change):
        note = _by_id(_corrected(song, changed={"6": change}))[6]
        assert note["velocity"] == 56
        return note.get("ring", 0)

    assert ring_when(end=3.9) == pytest.approx(0.5)
    assert ring_when(end=4.6) == 0
    assert ring_when(start=3.2) == ring_when(midi=72) == pytest.approx(1.0)
    assert ring_when(start=2.7, end=3.1) == pytest.approx(1.3)              # moved, as long as it was
    assert ring_when(start=1.0, end=1.4) == 0                               # over before the sound had begun
    # Who makes a note shorter wants it to be over there.
    assert ring_when(end=3.2) == ring_when(start=2.9, end=3.1) == 0


def test_an_added_note_is_as_loud_as_its_hand_is_there():
    song = [Note(midi=76 + i % 3, start=i * 0.5, end=i * 0.5 + 0.4, color=ORANGE, velocity=45 if i < 10 else 100, ring=0.3)
            for i in range(20)]
    song += [Note(midi=45 + i % 3, start=i * 0.5, end=i * 0.5 + 0.4, color=BLUE, velocity=70) for i in range(20)]
    notes = _by_id(_corrected(song, added=[
        _note(A, 90, 1.2, 1.6, "R"), _note(B, 90, 8.2, 8.6, "R"), _note(C, 40, 8.2, 8.6, "L")]))
    assert [notes[i]["velocity"] for i in (A, B, C)] == [45, 100, 70]
    assert not any("ring" in notes[i] for i in (A, B, C))


# ---------------------------------------------------------------------------
# One key can only be down once
# ---------------------------------------------------------------------------

def test_two_notes_on_a_key_may_touch():
    after = _corrected(_song(), added=[_note(A, 96, 4.0, 4.5), _note(B, 96, 4.5, 5.0)])
    notes = _by_id(after)
    assert [(notes[i]["start"], notes[i]["end"]) for i in (A, B)] == [(4.0, 4.5), (4.5, 5.0)]
    first, second = _heads(after, A), _heads(after, B)
    assert first and second and first[-1][1:4] < second[0][1:4]             # one after the other on the page


def test_the_later_note_on_a_key_ends_the_earlier_one():
    song = [Note(midi=60, start=1.0, end=3.0, ring=1.5)]
    song += [Note(midi=64 + i % 3, start=1.0 + i * 0.5, end=1.4 + i * 0.5) for i in range(12)]
    notes = _by_id(_corrected(song, added=[_note(A, 60, 2.0, 2.5)]))
    assert (notes[0]["start"], notes[0]["end"], notes[0].get("ring", 0)) == (1.0, 2.0, 0)
    assert (notes[A]["start"], notes[A]["end"]) == (2.0, 2.5)

    # The other way round it is the added one. What was asked for stays on record.
    after = _corrected(song, added=[_note(A, 60, 0.4, 1.8)])
    notes = _by_id(after)
    assert notes[A]["end"] == 1.0
    assert (notes[0]["end"], notes[0]["ring"]) == (3.0, 1.5)
    assert after["edits"]["added"][0]["end"] == 1.8

    # A string that rings on is stopped by the next strike, too.
    notes = _by_id(_corrected(song, added=[_note(A, 60, 3.5, 4.0)]))
    assert (notes[0]["end"], notes[0]["ring"]) == (3.0, 0.5)


def test_of_two_notes_struck_together_the_corrected_one_stays():
    song = [Note(midi=60 + 4 * (i % 3), start=1.0 + i // 3, end=1.8 + i // 3) for i in range(12)]
    notes = _by_id(_corrected(song, added=[_note(A, 64, 2.01, 2.3)]))
    assert A in notes and 4 not in notes and len(notes) == 12
    notes = _by_id(_corrected(song, changed={"3": {"midi": 64}}))           # moved onto its neighbour
    assert 3 in notes and 4 not in notes and len(notes) == 11
    # What the engine detected is left as it is where nobody corrected anything.
    song.append(Note(midi=64, start=3.01, end=3.5))
    assert len(_corrected(song, added=[_note(A, 90, 1.0, 1.5)])["notes"]) == 14


# ---------------------------------------------------------------------------
# The bars stay where they are
# ---------------------------------------------------------------------------

STARTS = np.arange(0, 60, 0.25)                                 # a minute of music, a note on every eighth


def _counted(*lines, bars=4, holds=()) -> Meter:
    """A way to count it: a bar line at each of these moments, and even beats in between."""
    beats = np.concatenate([np.linspace(a, b, bars, endpoint=False) for a, b in zip(lines, lines[1:])] + [lines[-1:]])
    return Meter(beats=beats, bpm=round(60 / float(np.median(np.diff(beats))), 1), beats_per_bar=bars, compound=False,
                 downbeat=0, confidence=1.0, holds=[int(np.argmin(np.abs(beats - t))) for t in holds])


def _kept(before, after, corrected, first=0.0, end=60.0) -> list:
    """The bar lines to go by when the notes that begin at these moments have been corrected."""
    meter = keep_bars(before, after, STARTS, np.isin(STARTS, corrected), first, end)
    assert (np.diff(meter.beats) > 0).all() and meter.beats[-1] >= end
    return [round(float(t), 3) for t in meter.beats[meter.downbeat::meter.beats_per_bar] if t <= end]


def test_bars_move_only_where_a_good_part_of_the_notes_was_corrected():
    even = list(range(0, 61, 2))
    before = _counted(*even)
    # From 18 on every bar begins a beat later, to the very end.
    later = [*range(0, 19, 2), *np.arange(20.5, 60, 2)]
    late = _counted(*later, 60.5)
    assert _kept(before, late, [40.0]) == even
    assert _kept(before, late, STARTS[STARTS < 17]) == even                 # however many there are elsewhere
    assert _kept(before, late, STARTS[(STARTS >= 18) & (STARTS < 20)]) == even
    assert _kept(before, late, STARTS[(STARTS >= 18) & (STARTS < 24)]) == later
    # From 18 to 30 there are five bars in the place of six; what comes after is as it was.
    slower = [*range(0, 18, 2), 18, 20.4, 22.8, 25.2, 27.6, *range(30, 61, 2)]
    assert _kept(before, _counted(*slower), [20.0, 25.0]) == even
    assert _kept(before, _counted(*slower), STARTS[(STARTS >= 20) & (STARTS < 22)]) == slower


@pytest.mark.parametrize("lines, bars", [
    (np.arange(0, 60.1, 1.5), 3),                                   # in three
    (np.arange(0, 60.1, 1.0), 4),                                   # twice as fast
    (np.arange(0.5, 60.6, 2.0), 4),                                 # every bar a beat later
])
def test_another_way_to_count_takes_a_good_part_of_the_song(lines, bars):
    before, after = _counted(*range(0, 61, 2)), _counted(*lines, bars=bars)
    assert _kept(before, after, STARTS[:36]) == list(range(0, 61, 2))
    assert _kept(before, after, STARTS[::5]) == [t for t in lines if t <= 60]


def test_the_old_bars_go_on_for_notes_outside_them():
    before = _counted(*range(10, 51, 2), holds=(20.5, 40.0))
    after = _counted(*range(0, 61, 2))
    assert _kept(before, after, [0.0, 59.0], first=0.3, end=60.0) == list(range(0, 61, 2))
    assert _kept(before, before, [10.0], first=14.1, end=50.0) == list(range(14, 51, 2))    # the first bars are empty now
    meter = keep_bars(before, after, STARTS, STARTS == 0.0, 0.3, 60.0)
    assert [round(float(meter.beats[h]), 3) for h in meter.holds] == [20.5, 40.0]


@pytest.mark.parametrize("shift", [-48, 36, 0])
def test_bars_stay_where_they_are_when_notes_fall_off_the_end(shift):
    """Transposed that far, a song loses its lowest notes or its highest. A correction must not count them again."""
    for song in (as_notes(demo_song(seconds=40, seed=3)), as_notes(waltz(100, bars=30)), as_notes(alberti(100, bars=12)),
                 as_notes(stride(120, bars=14))):
        settings = {"transpose": shift}
        plain = _corrected(song, settings)["music"]
        there = next(i for i, n in enumerate(song) if 48 <= n.midi <= 91)
        for one in ({"hands": {str(there): "R"}}, {"deleted": [there]}, {"changed": {str(there): {"midi": song[there].midi + 1}}}):
            music = _corrected(song, settings, **one)["music"]
            assert music["time_signature_name"] == plain["time_signature_name"]
            assert music["measure_times"] == pytest.approx(plain["measure_times"], abs=0.05)


def test_the_bars_of_a_very_long_song_are_compared_without_much_memory():
    half_an_hour = _counted(*np.arange(0, 1800.1, 0.3), bars=2)
    tracemalloc.start()
    assert len(_kept(half_an_hour, half_an_hour, [5.0], end=1800.0)) == 6001
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert peak < 20e6


def _freely(truth, seed) -> list[Note]:
    """These notes from somebody who takes their time: the tempo wanders, and now and then it stands still."""
    rng = random.Random(seed)
    pace, times = 1.0, [0.0]
    while len(times) < 200:
        pace = min(max(pace * rng.gauss(1, 0.12), 0.7), 1.5)
        times.append(times[-1] + 0.5 * pace + (rng.uniform(0.4, 1.2) if rng.random() < 0.08 else 0.0))
    notes = as_notes(truth)
    for n in notes:
        n.start, n.end = np.interp([n.start, n.end], np.arange(200) * 0.5, times).tolist()
    return sorted(notes, key=lambda n: (n.start, n.midi))


def test_one_note_does_not_move_the_bars_far_away(monkeypatch):
    song = _freely(stride(100, bars=14), seed=8)
    before = _corrected(song)["music"]["measure_times"]

    def lost(i) -> list[float]:
        """The bar lines more than ten seconds away that are gone when note i is removed."""
        after = _corrected(song, deleted=[i])["music"]["measure_times"]
        return [t for t in before if abs(t - song[i].start) > 10 and t not in after]

    assert not any(lost(i) for i in range(5, len(song), 12))
    monkeypatch.setattr("src.pipeline.keep_bars", lambda before, after, *where, **sounding: after)
    assert lost(53) and lost(65), "this song no longer shows what the rule is for: take another one"


def test_the_order_of_corrections_makes_no_difference():
    song, rng = _song(), random.Random(5)
    edits = _random_edits(rng, song)
    shuffled = {part: dict(rng.sample(list(given.items()), len(given))) if isinstance(given, dict) else
                rng.sample(given, len(given)) for part, given in edits.items()}
    assert shuffled["added"] != edits["added"]
    assert _corrected(song, **shuffled) == _corrected(song, **edits)


# ---------------------------------------------------------------------------
# At the edges
# ---------------------------------------------------------------------------

def test_notes_before_the_first_bar_and_after_the_last():
    last = SECONDS + OVERTIME
    result = _result(_song(), added=[_note(A, 88, 0.0, 0.4), _note(B, 88, last - 1, last, "L")])
    music = result.document["music"]
    assert _bars_add_up(result)
    assert {head[0] for head in music["noteheads"]} == {n["id"] for n in result.document["notes"]}
    assert _heads(result.document, A)[0][1] == 0
    assert _heads(result.document, B)[-1][1] == music["measures"] - 1
    assert music["beats"][0] <= 0.05 and music["beats"][-1] >= last - 1


def test_a_song_may_consist_of_added_notes_alone():
    song = _song()
    everything = list(range(len(song)))
    for added in ([_note(A, 60, 2.0, 3.0, "L")], [_note(A, 60, 2.0, 3.0, "L"), _note(B, 72, 2.5, 3.0, "R")]):
        result = _result(song, deleted=everything, added=added)
        assert [(n["id"], n["hand"]) for n in result.document["notes"]] == [(n["id"], n["hand"]) for n in added]
        assert result.document["summary"]["notes"] == len(added) == sum(t["notes"] for t in result.document["tracks"])
        assert _bars_add_up(result)
    with pytest.raises(ValueError, match="Put at least one back"):
        _corrected(song, deleted=everything)


# ---------------------------------------------------------------------------
# What the engine was not sure of
# ---------------------------------------------------------------------------

def test_a_note_somebody_looked_at_is_no_longer_in_doubt():
    song = _song()
    for i in (3, 5, 7, 9, 11):
        song[i].unsure = True

    def in_doubt(document):
        return [n["id"] for n in document["notes"] if n.get("unsure")]

    assert in_doubt(_corrected(song)) == [3, 5, 7, 9, 11]
    after = _corrected(song, kept=[3, 4, 11], deleted=[11], changed={"5": {"midi": 90}}, hands={"7": "L"})
    assert in_doubt(after) == [9]
    assert after["edits"]["kept"] == [3, 4]                                 # 4 was never in doubt, which does no harm
    assert [i for i, n in enumerate(after["detected"]) if n.get("unsure")] == [3, 5, 7, 9, 11]


def test_what_was_left_out_is_carried_along():
    maybe = [{"midi": 70, "start": 2.0, "end": 2.4, "hand": "R", "why": "smoke"},
             {"midi": 50, "start": 5.0, "end": 5.1, "hand": "L", "why": "short"}]
    document = _document(_song(), maybe=maybe)
    after = reinterpret(document, edits=Edits.from_dict({"dismissed": [1, 1]}, document)).document
    assert after["maybe"] == maybe and after["edits"]["dismissed"] == [1]
    assert reinterpret(after, Settings(transpose=3)).document["maybe"] == maybe
    with pytest.raises(ValueError, match="doesn't have"):
        Edits.from_dict({"dismissed": [2]}, document)


# ---------------------------------------------------------------------------
# How corrections are given and kept
# ---------------------------------------------------------------------------

UNREADABLE, UNKNOWN, NUMBERS = "couldn't be read", "a note this song doesn't have", "must be numbers"


@pytest.mark.parametrize("edits, says", [
    ([3], UNREADABLE), ("all", UNREADABLE), ({"deleted": {"3": True}}, UNREADABLE), ({"deleted": 3}, UNREADABLE),
    ({"hands": ["L"]}, UNREADABLE), ({"changed": [7]}, UNREADABLE), ({"changed": {"7": 64}}, UNREADABLE),
    ({"added": {}}, UNREADABLE), ({"added": [60]}, UNREADABLE),
    ({"deleted": [10_000]}, UNKNOWN), ({"deleted": [-1]}, UNKNOWN), ({"deleted": [1.5]}, UNKNOWN),
    ({"deleted": [True]}, UNKNOWN), ({"deleted": [None]}, UNKNOWN), ({"deleted": ["first"]}, UNKNOWN),
    ({"kept": [10_000]}, UNKNOWN), ({"dismissed": [0]}, UNKNOWN), ({"hands": {"10000": "L"}}, UNKNOWN),
    ({"changed": {"x": {"midi": 60}}}, UNKNOWN),
    # An added note is changed where it is listed.
    ({"deleted": [A]}, UNKNOWN), ({"hands": {str(A): "L"}}, UNKNOWN), ({"changed": {str(A): {"midi": 60}}}, UNKNOWN),
    ({"hands": {"3": "B"}}, "left hand (L)"), ({"hands": {"3": None}}, "left hand (L)"),
    ({"changed": {"3": {"midi": 20}}}, "A0 to C8"), ({"changed": {"3": {"midi": 109}}}, "A0 to C8"),
    ({"changed": {"3": {"midi": 60.5}}}, "A0 to C8"),
    ({"changed": {"3": {"midi": "60"}}}, NUMBERS), ({"changed": {"3": {"midi": True}}}, NUMBERS),
    ({"changed": {"3": {"midi": None}}}, NUMBERS), ({"changed": {"3": {"end": [5]}}}, NUMBERS),
    ({"changed": {"3": {"start": float("nan")}}}, NUMBERS), ({"changed": {"3": {"end": float("inf")}}}, NUMBERS),
    ({"changed": {"3": {"midi": float("-inf")}}}, NUMBERS), ({"changed": {"3": {"end": 10 ** 400}}}, NUMBERS),
    ({"changed": {"3": {"start": -0.01}}}, "before the video does"),
    ({"changed": {"3": {"end": SECONDS + OVERTIME + 0.01}}}, "after the end of the video"),
    ({"changed": {"3": {"start": 5.0, "end": 5.0}}}, "end after it starts"),
    ({"changed": {"3": {"end": 0.5}}}, "end after it starts"),              # before where it begins
    ({"changed": {"3": {"start": 5.0, "end": 5.02}}}, "too short"),
    ({"changed": {"3": {"start": 1.0, "end": 61.1}}}, "too long"),
    ({"added": [_note(A, 60, 5.0, 4.0)]}, "end after it starts"), ({"added": [_note(A, 60, 5.0, 5.01)]}, "too short"),
    ({"added": [_note(A, 60, 5.0, 65.5)]}, "too long"), ({"added": [_note(A, 60, 5.0, None)]}, NUMBERS),
    ({"added": [_note(A, 12, 5.0, 6.0)]}, "A0 to C8"), ({"added": [_note(A, 60, 5.0, 6.0, "both")]}, "left hand (L)"),
    ({"added": [_note(3, 60, 5.0, 6.0)]}, "from 1,000,000 up"), ({"added": [_note("x", 60, 5.0, 6.0)]}, "from 1,000,000 up"),
    ({"added": [_note(10 ** 12, 60, 5.0, 6.0)]}, "from 1,000,000 up"),
    ({"added": [{"midi": 60, "start": 5.0, "end": 6.0, "hand": "R"}]}, "from 1,000,000 up"),
    ({"added": [{"id": A}]}, NUMBERS),
    ({"added": [_note(A, 60, 5.0, 6.0), _note(A, 62, 7.0, 8.0)]}, "the same number"),
    ({"deleted": [3] * 20_001}, "too many"),
])
def test_nonsense_is_refused_in_plain_words(edits, says):
    with pytest.raises(ValueError, match=re.escape(says)):
        Edits.from_dict(edits, _document(_song()))


def test_corrections_cannot_make_a_song_endless():
    """Every bar a note lasts for is written out: 2,500 notes of a minute each made a score of 130 MB."""
    song = _song()
    document = _document(song)
    minutes = [_note(A + k, 21 + k % 88, 5.0, 65.0) for k in range(12)]     # the video has one minute, and ten fingers play
    assert len(Edits.from_dict({"added": minutes[:11]}, document).added) == 11
    with pytest.raises(ValueError, match="too long altogether"):
        Edits.from_dict({"added": minutes}, document)
    # The same for notes that are there already, but only for what they gain.
    held = {str(i): {"end": round(n.start + 50, 3)} for i, n in enumerate(song[:20])}
    with pytest.raises(ValueError, match="too long altogether"):
        Edits.from_dict({"changed": held}, document)
    assert not Edits.from_dict({"changed": held, "deleted": list(range(20))}, document).changed
    long_ones = _document([replace(n, end=n.start + 50) for n in song])
    assert len(Edits.from_dict({"changed": {str(i): {"midi": 60 + i % 9} for i in range(len(song))}}, long_ones).changed) > 20


def test_corrections_are_kept_in_their_shortest_form():
    song = _song()
    document = _document(song)
    edits = Edits.from_dict({
        "deleted": [4, "2", 4], "hands": {"12": "L", "5": "R", "2": "L"}, "kept": [8, 2, 8, 6],
        "changed": {
            "12": {"end": round(song[12].end, 3) + 0.50049},
            "7": {"midi": song[7].midi, "end": song[7].end},                # as it was
            "6": {"midi": song[6].midi + 1, "start": song[6].start},
            "5": {}, "4": {"midi": 50},                                     # nothing, and of a deleted note
        },
        "added": [_note(B, 61.0, 4, 5), {**_note(A, 60, 3.00049, 3.4996, "L"), "name": "C4"}],
    }, document)
    kept = edits.to_dict()
    assert kept == {
        "deleted": [2, 4], "hands": {"5": "R", "12": "L"}, "kept": [6, 8], "dismissed": [],
        "changed": {"6": {"midi": song[6].midi + 1}, "12": {"end": round(round(song[12].end, 3) + 0.5, 3)}},
        "added": [_note(A, 60, 3.0, 3.5, "L"), _note(B, 61, 4.0, 5.0)],
    }
    assert list(kept["hands"]) == ["5", "12"] and list(kept["changed"]) == ["6", "12"]      # by number, not as text
    assert Edits.from_dict(json.loads(json.dumps(kept)), document) == edits
    assert Edits.from_dict(None, document) == Edits.from_dict({}, document) == Edits()


@pytest.mark.parametrize("saved", [None, {}, {"deleted": [3], "hands": {"5": "L"}}])
def test_songs_of_earlier_versions_can_be_corrected(saved):
    song = _song()
    document = {"version": 4, "title": "Old", "detected": [
        {"midi": n.midi, "start": n.start, "end": n.end, "color": "#fa9628"} for n in song]}
    if saved is not None:
        document["edits"] = saved
    opened = reinterpret(document).document
    assert opened["edits"] == {**Edits().to_dict(), **(saved or {})}
    assert len(opened["notes"]) == len(song) - len(opened["edits"]["deleted"])
    more = {**opened["edits"], "added": [_note(A, 90, 3.0, 3.5)]}
    after = reinterpret(opened, edits=Edits.from_dict(more, opened)).document
    assert len(after["notes"]) == len(opened["notes"]) + 1


# ---------------------------------------------------------------------------
# Whatever anyone comes up with
# ---------------------------------------------------------------------------

def _random_edits(rng: random.Random, notes: list[Note]) -> dict:
    """Anything a person could do to a song, and a good deal that nobody would."""
    def shape() -> dict:
        n = rng.choice(notes)                               # often right where something is already
        start = round(rng.choice((0.0, rng.uniform(0, notes[-1].end), n.start, n.end, n.start + rng.uniform(0, 0.06))), 3)
        return {"midi": rng.choice((n.midi, rng.randint(21, 108))), "start": start,
                "end": round(start + rng.choice((0.03, 0.1, 0.5, 2.0, 9.0)), 3)}

    def some(share: float) -> list[int]:
        return rng.sample(range(len(notes)), rng.randint(0, int(share * len(notes))))

    changed = {}
    for i in some(0.5):
        which = rng.choice((("midi",), ("start", "end"), ("midi", "start", "end")))
        changed[str(i)] = {name: value for name, value in shape().items() if name in which}
    return {
        "deleted": some(0.6), "kept": some(0.1), "hands": {str(i): rng.choice("LR") for i in some(0.5)}, "changed": changed,
        "added": [{"id": A + k, "hand": rng.choice("LR"), **shape()} for k in range(rng.choice((0, 1, 5, 30)))],
    }


@pytest.mark.parametrize("seed", range(10))
def test_no_corrections_ever_break_the_score(seed):
    rng = random.Random(seed)
    truth = (demo_song(seconds=14, seed=seed) if seed % 3 == 0 else
             rng.choice((waltz, six_eight, alberti))(rng.choice((66, 100, 132)), bars=6))
    song = sorted(as_notes(truth, seed=seed), key=lambda n: (n.start, n.midi))
    for n in song:
        n.ring, n.unsure = max(rng.uniform(-1, 2), 0.0), rng.random() < 0.1
    document = _document(song)
    for _ in range(10):
        settings = Settings(transpose=rng.choice((0, 0, -12, 5)), time_signature=rng.choice((None, None, "4/4", "6/8")),
                            bpm=rng.choice((None, None, 77.0)))
        edits = Edits.from_dict(_random_edits(rng, song), document)
        result = reinterpret(document, settings, edits=edits)
        assert _bars_add_up(result)

        # Every notehead is that of its note, and every note is struck once ...
        notes, music = _by_id(result.document), result.document["music"]
        struck = [head[0] for head in music["noteheads"] if not head[5]]
        assert len(set(struck)) == len(struck)
        for i, _, staff, _, midi, _ in music["noteheads"]:
            assert (midi, staff) == (notes[i]["midi"], 1 if notes[i]["hand"] == "R" else 2)
        # ... but for those that would sit in the very place of another.
        for n in (notes[i] for i in notes.keys() - set(struck)):
            assert any((o["midi"], o["hand"]) == (n["midi"], n["hand"]) and abs(o["start"] - n["start"]) < 60 / music["bpm"]
                       for o in map(notes.get, struck))
        assert all(n["end"] > n["start"] >= 0 and n.get("ring", 0) >= 0 for n in notes.values())
        json.dumps(result.document, allow_nan=False)
        assert Edits.from_dict(result.document["edits"], document) == edits


# ---------------------------------------------------------------------------
# Through the web API
# ---------------------------------------------------------------------------

def _open(client, job_id):                                                  # noqa: F811
    return client.get(f"/api/jobs/{job_id}").get_json()["transcription"]


def _change(client, job_id, **body):                                        # noqa: F811
    return client.patch(f"/api/jobs/{job_id}", json=body)


def _correct(client, job_id, **body):                                       # noqa: F811
    return _change(client, job_id, **body).get_json()["transcription"]


def test_notes_are_added_and_changed_through_the_api(client):               # noqa: F811
    job_id = _saved_song()
    before = _open(client, job_id)
    edits = {"added": [_note(A, 101, 3.0, 3.6)], "changed": {"4": {"midi": 25}}, "deleted": [0]}
    after = _correct(client, job_id, edits=edits)
    notes = _by_id(after)
    assert (notes[A]["name"], notes[A]["added"]) == ("F7", True)
    assert (notes[4]["midi"], notes[4]["was"]["midi"], notes[4]["changed"]) == (25, before["detected"][4]["midi"], True)
    assert 0 not in notes and len(notes) == len(before["notes"])
    assert {name: part for name, part in after["edits"].items() if part} == edits
    assert (after["summary"]["lowest"], after["summary"]["highest"]) == ("C#1", "F7")

    # They are in the files, and there when the song is opened again.
    assert b"<octave>7</octave>" in client.get(f"/api/jobs/{job_id}/files/sheet.musicxml").data
    midi = client.get(f"/api/jobs/{job_id}/files/song.mid").data
    assert any(bytes([0x90 | channel, 101]) in midi for channel in range(16))
    assert _open(client, job_id) == after

    # Other settings leave the corrections alone, and an empty set undoes them all.
    octave_down = _correct(client, job_id, settings={"transpose": -12})
    assert octave_down["edits"] == after["edits"] and _by_id(octave_down)[A]["midi"] == 89
    undone = _correct(client, job_id, edits={}, settings={})
    assert undone["notes"] == before["notes"] and undone["music"] == before["music"]


def test_refused_corrections_leave_the_song_as_it_was(client):              # noqa: F811
    job_id = _saved_song()
    before = _open(client, job_id)
    refused = client.patch(f"/api/jobs/{job_id}", json={"edits": {"deleted": [1], "added": [_note(A, 130, 1.0, 2.0)]}})
    assert refused.status_code == 400
    assert refused.get_json()["error"] == "That key isn't on a piano, which goes from A0 to C8."
    not_a_number = client.patch(f"/api/jobs/{job_id}", data='{"edits": {"changed": {"3": {"start": NaN}}}}',
                                content_type="application/json")
    assert not_a_number.status_code == 400
    for nothing_we_know in ('["deleted", 1]', '{"title": ', "null", b"\xff"):
        # Not "fine": the page would think that its corrections have arrived. And not their fault either.
        unread = client.patch(f"/api/jobs/{job_id}", data=nothing_we_know, content_type="application/json")
        assert (unread.status_code, unread.get_json()["error_type"]) == (400, "unreadable")
    assert _open(client, job_id) == before


@pytest.mark.parametrize("settings", [
    [1], [], False, "3/4", 7, {"time_signature": [3, 4]}, {"time_signature": {"beats": 3}}, {"time_signature": 34}, {"bpm": [120]}, {"bpm": 10 ** 400},
    {"transpose": float("inf")}, {"downbeat_shift": float("-inf")}, {"split_point": float("nan")}, {"key_fifths": {}}],
    ids=lambda settings: repr(settings)[:40])
def test_settings_that_make_no_sense_are_refused(client, settings):         # noqa: F811
    job_id = _saved_song()
    before = _open(client, job_id)
    answer = _change(client, job_id, settings=settings)
    assert answer.status_code == 400 and answer.get_json()["error_type"] == "validation"
    assert _open(client, job_id) == before


def test_whatever_the_title_the_score_can_be_opened(client, tmp_path):      # noqa: F811
    job_id = _saved_song()

    def printed() -> str:
        return ET.fromstring(client.get(f"/api/jobs/{job_id}/files/sheet.musicxml").get_data()).find("work/work-title").text

    song = _change(client, job_id, title="\x07Für\x01\u2028\ud800Elise & <Co> \U0001f3b9\n").get_json()
    assert song["title"] == song["transcription"]["title"] == printed() == "Für Elise & <Co> \U0001f3b9"
    assert _change(client, job_id, title="\x00\n").status_code == 400        # nothing is left of it

    # One that was stored like this before is put right when it is worked on.
    [stored] = tmp_path.rglob("transcription.json")
    stored.write_text(json.dumps({**json.loads(stored.read_text()), "version": 6, "title": "Moon\x0blight"}))
    assert _open(client, job_id)["title"] == printed() == "Moon light"


def test_a_change_may_not_be_as_large_as_a_video(client):                   # noqa: F811
    job_id = _saved_song()
    assert _change(client, job_id, title="New", nothing="x" * 1_900_000).get_json()["title"] == "New"
    refused = _change(client, job_id, title="Newer", nothing="x" * 2_200_000)
    assert refused.status_code == 413 and refused.get_json()["error"] == "That request is too large."
    assert client.get(f"/api/jobs/{job_id}").get_json()["title"] == "New"


def test_nothing_but_a_piece_of_a_video_may_be_large(client):               # noqa: F811
    """Read as JSON, 32 MB of empty lists would take 800 MB: that is almost half of what the server has."""
    lists = b'{"size": [' + b"[]," * 800_000 + b"0]}"
    for path in ("/api/uploads", "/api/inspect", "/api/process"):
        assert client.post(path, data=lists, content_type="application/json").status_code == 413
    upload = client.post("/api/uploads", json={"filename": "a.mp4", "size": 3_000_000}).get_json()
    piece = client.put(f"/api/uploads/{upload['upload_id']}?offset=0", data=b"\0" * 3_000_000)
    assert piece.status_code == 200 and piece.get_json()["received"] == 3_000_000


def test_a_second_device_does_not_wipe_out_the_corrections_of_the_first(client):       # noqa: F811
    job_id = _saved_song()
    opened = _open(client, job_id)["edits_version"]                         # by both, before either did anything
    phone = _correct(client, job_id, edits_version=opened,
                     edits={"deleted": [0, 1], "added": [_note(A, 72, 3.0, 3.5)]})
    before = client.get(f"/api/jobs/{job_id}").get_json()
    assert before["transcription"]["edits_version"] == phone["edits_version"] != opened

    laptop = _change(client, job_id, edits_version=opened, edits={"hands": {"5": "L"}},
                     settings={"transpose": 2}, title="Mine")
    assert laptop.status_code == 409
    answer = laptop.get_json()
    assert answer["error_type"] == "changed_elsewhere" and "another device" in answer["error"]
    assert answer["job"] == before == client.get(f"/api/jobs/{job_id}").get_json()      # nothing at all has changed

    now = answer["job"]["transcription"]
    both = {**now["edits"], "hands": {"5": "L"}}
    assert _correct(client, job_id, edits_version=now["edits_version"], edits=both)["edits"] == both


def _as_a_browser(response) -> dict:
    """What a browser reads in an answer. It is stricter than Python: to it, NaN is no number."""
    def refuse(name):
        raise AssertionError(f"{name} in an answer")
    return json.loads(response.get_data(as_text=True), parse_constant=refuse)


def test_a_song_in_no_key_at_all_can_still_be_opened(client, tmp_path):     # noqa: F811
    job_id = _saved_song()
    detected = _open(client, job_id)["detected"]
    # Nothing but a chromatic scale, each key held for just as long.
    scale = [_note(A + k, 60 + k, 1.0 + k, 2.0 + k) for k in range(12)]
    changed = _change(client, job_id, edits={"deleted": list(range(len(detected))), "added": scale})
    assert _as_a_browser(changed)["transcription"]["music"]["key"]["confidence"] == 0.0
    song = client.get(f"/api/jobs/{job_id}")
    assert _as_a_browser(song) == changed.get_json()

    # One that was stored with NaN in this place opens again.
    [stored] = tmp_path.rglob("transcription.json")
    document = json.loads(stored.read_text())
    document["music"]["key"]["confidence"] = float("nan")
    stored.write_text(json.dumps(document))
    assert "NaN" in stored.read_text()
    assert _as_a_browser(client.get(f"/api/jobs/{job_id}")) == song.get_json()


def test_what_no_browser_could_read_is_not_stored(client, monkeypatch):     # noqa: F811
    from src import pipeline
    job_id, really = _saved_song(), pipeline.reinterpret
    before = _open(client, job_id)

    def mistaken(*args, **kwargs):
        result = really(*args, **kwargs)
        result.document["music"]["bpm"] = float("nan")
        return result

    monkeypatch.setattr(pipeline, "reinterpret", mistaken)
    answer = _change(client, job_id, edits={"deleted": [1]})
    assert answer.status_code == 500 and answer.get_json()["error"].startswith("Something went wrong on the server")
    assert _open(client, job_id) == before


def test_corrections_whose_answer_got_lost_can_be_sent_again(client):       # noqa: F811
    job_id = _saved_song()
    sent = {"edits": {"hands": {"5": "L"}, "deleted": [2, 1]}, "edits_version": _open(client, job_id)["edits_version"]}
    assert [_change(client, job_id, **sent).status_code for _ in range(2)] == [200, 200]
    assert _change(client, job_id, **{**sent, "edits": {}}).status_code == 409


def test_the_last_change_of_a_page_that_is_closed_is_kept(client):          # noqa: F811
    """It goes out right behind the one before, whose answer nobody waits for any more."""
    job_id = _saved_song()
    based = _open(client, job_id)["edits_version"]
    first = {"edits_version": based, "edits": {"deleted": [1]}}
    last = {"edits_version": based, "edits": {"deleted": [1, 2]}, "edits_sent": first["edits"]}

    def after(before: dict, *changes) -> tuple:
        _correct(client, job_id, edits=before)
        return [_change(client, job_id, **change).status_code for change in changes], _open(client, job_id)["edits"]["deleted"]

    assert after({}, first, last) == ([200, 200], [1, 2])
    assert after({}, last, first) == ([200, 409], [1, 2])                   # one overtook the other: the newer one stays
    assert after({"deleted": [7]}, last) == ([409], [7])                    # this was done on another device
    # The one before may have been refused. That is no reason to refuse this one, nor to let it through.
    unlucky = {**last, "edits_sent": {"deleted": [10 ** 6]}}
    assert after({}, unlucky) == ([200], [1, 2]) and after({"deleted": [7]}, unlucky) == ([409], [7])
    # Without it nothing is taken for granted, not even that there are no corrections.
    elsewhere = {"edits_version": "of another day", "edits": {"deleted": [3]}, "edits_sent": None}
    assert after({}, elsewhere) == ([409], [])


def test_the_version_of_corrections_differs_when_they_do_and_only_then(client, tmp_path):    # noqa: F811
    job_id = _saved_song()

    def version(**body) -> str:
        sent = _correct(client, job_id, **body)["edits_version"]
        assert sent == _open(client, job_id)["edits_version"]
        return sent

    none = version()
    assert isinstance(none, str) and none
    seen = [none] + [version(edits=edits) for edits in (
        {"deleted": [1]}, {"deleted": [2]}, {"kept": [1]}, {"hands": {"1": "L"}}, {"hands": {"1": "R"}}, {"deleted": [1, 2]},
        {"changed": {"1": {"end": 9.0}}}, {"added": [_note(A, 60, 1.0, 2.0)]}, {"added": [_note(A, 60, 1.0, 2.1)]})]
    assert len(set(seen)) == len(seen)
    assert version(settings={"transpose": 12}, title="Other") == seen[-1]   # these are no corrections
    assert version(edits={"deleted": [2, "1", 2]}) == seen[6]               # the same, said in another way
    assert version(edits={}) == none                                        # all taken back
    stored = [path.read_text() for path in tmp_path.rglob("transcription.json")]
    assert stored and not any("edits_version" in text for text in stored)   # it is worked out when it is sent


def test_a_song_says_which_score_is_its_own(client):                        # noqa: F811
    job_id = _saved_song(version=2)                                         # it is brought up to date when it is opened

    def version() -> str:
        own = _open(client, job_id)["score_version"]
        score = client.get(f"/api/jobs/{job_id}/files/sheet.musicxml", headers={"Accept-Encoding": "gzip"})
        assert score.headers["Score-Version"] == own
        return own

    seen = [version()]
    for change in ({"settings": {"time_signature": "3/4"}}, {"title": "Other"}, {"edits": {"deleted": [1]}}):
        assert _correct(client, job_id, **change)["score_version"] == version()
        seen.append(version())
    assert len(set(seen)) == 4


@pytest.fixture()
def busy(client, monkeypatch):                                              # noqa: F811
    """A song on which the server works until it is told to ``finish``; ``started`` says that it has begun."""
    import app as web

    save = web._save_notation
    work = SimpleNamespace(web=web, job=f"/api/jobs/{_saved_song()}", started=threading.Event(), finish=threading.Event())

    def slowly(*args):
        work.started.set()
        assert work.finish.wait(30)
        return save(*args)

    def ask(method, **body):
        answer = web.app.test_client().open(work.job, method=method, json=body or None)
        return answer.status_code, answer.get_json()

    monkeypatch.setattr(web, "_save_notation", slowly)
    work.ask = ask
    with ThreadPoolExecutor() as pool:
        work.meanwhile = lambda *args, **body: pool.submit(ask, *args, **body)
        yield work
        work.finish.set()


def test_changes_made_at_the_same_moment_are_all_kept(busy):
    changes = [busy.meanwhile("PATCH", **body) for body in (
        {"edits": {"deleted": [1]}}, {"settings": {"transpose": 3}}, {"title": "Both"})]
    time.sleep(0.2)                                                         # they are all there by now
    busy.finish.set()
    assert [change.result()[0] for change in changes] == [200, 200, 200]
    after = busy.ask("GET")[1]["transcription"]
    assert (after["edits"]["deleted"], after["settings"]["transpose"], after["title"]) == ([1], 3, "Both")


def test_a_song_can_be_deleted_while_it_is_being_corrected(busy, tmp_path):
    correction = busy.meanwhile("PATCH", edits={"deleted": [1]})
    assert busy.started.wait(30)
    deletion = busy.meanwhile("DELETE")
    time.sleep(0.2)
    assert not deletion.done()                                              # one after the other
    busy.finish.set()
    assert correction.result()[0] == 200 and deletion.result() == (200, {"ok": True})
    assert busy.ask("PATCH", edits={})[0] == busy.ask("GET")[0] == 404
    assert not [path for path in tmp_path.rglob("*") if path.is_file()]     # and nothing is left behind


def test_only_a_few_wait_for_the_same_song(busy):
    """Everyone who waits keeps a thread of the server."""
    changes = [busy.meanwhile("PATCH", edits={"deleted": [k]}) for k in range(8)]
    refused = [change.result() for change in islice(as_completed(changes, timeout=30), 5)]
    for status, answer in refused:
        assert (status, answer["error_type"]) == (429, "busy") and "Try again in a moment" in answer["error"]
    other = f"/api/jobs/{_saved_song()}"
    assert busy.web.app.test_client().get(other).status_code == 200         # it is only this song that is busy
    busy.finish.set()
    assert sorted(change.result()[0] for change in changes) == [200] * 3 + [429] * 5
    assert busy.ask("GET")[0] == 200 and not busy.web._lines                # and nobody is left standing in line


def test_a_slow_connection_holds_up_nobody(client):                         # noqa: F811
    job, asked, here = f"/api/jobs/{_saved_song()}", threading.Event(), threading.Event()

    class Slow(io.BytesIO):
        def readinto(self, buffer):
            asked.set()
            assert here.wait(30)
            return super().readinto(buffer)

    text = b'{"title": "Through at last"}'
    with ThreadPoolExecutor() as pool:
        change = pool.submit(client.application.test_client().patch, job, input_stream=Slow(text),
                             content_length=len(text), content_type="application/json")
        assert asked.wait(30)
        try:
            assert pool.submit(client.get, job).result(timeout=10).get_json()["title"] == "Demo"
        finally:
            here.set()
        assert change.result().get_json()["title"] == "Through at last"


def test_nobody_waits_for_ever(busy, monkeypatch):
    monkeypatch.setattr(busy.web, "PATIENCE_SECONDS", 0.1)
    stuck = busy.meanwhile("PATCH", edits={"deleted": [1]})
    assert busy.started.wait(30)
    status, job = busy.ask("GET")
    assert status == 200 and job["transcription"]["edits"]["deleted"] == []
    assert not stuck.done()
    busy.finish.set()
    assert stuck.result()[0] == 200
    assert busy.ask("GET")[1]["transcription"]["edits"]["deleted"] == [1]   # and all is well again
