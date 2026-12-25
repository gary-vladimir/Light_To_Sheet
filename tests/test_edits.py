"""Corrections made by hand: notes removed, moved, stretched, added, and taken back again."""

from __future__ import annotations

import json
import math
import random
import xml.etree.ElementTree as ET

import pytest

from src.corrections import FIRST_ADDED, Edits
from src.notes import Note
from src.pipeline import Settings, interpret, reinterpret
from tests.synth import as_notes, demo_song, six_eight, waltz
from tests.test_api import _saved_song, client  # noqa: F401  (a fixture)

A, B, C = FIRST_ADDED, FIRST_ADDED + 1, FIRST_ADDED + 2         # ids of added notes


def _document(notes, seconds=60.0, **more) -> dict:
    """A saved transcription, as far as the corrections care."""
    return {"title": "Test", "video": {"duration": seconds}, "detected": [n.to_dict() for n in notes], **more}


def _song(bpm=120, bars=8):
    """A waltz whose notes are in the order of time, as the engine detects them."""
    return sorted(as_notes(waltz(bpm, bars=bars)), key=lambda n: (n.start, n.midi))


def _note(id, midi, start, end, hand="R"):
    return {"id": id, "midi": midi, "start": start, "end": end, "hand": hand}


def _corrected(notes, settings=None, **edits):
    """The document of a song with these corrections."""
    document = _document(notes)
    result = reinterpret(document, Settings.from_dict(settings), edits=Edits.from_dict(edits, document))
    return result.document


def _by_id(document) -> dict:
    return {n["id"]: n for n in document["notes"]}


def _heads(document, note_id) -> list:
    return [head for head in document["music"]["noteheads"] if head[0] == note_id]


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
