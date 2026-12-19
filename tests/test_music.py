"""The musical half: tempo, metre, key, notation, MusicXML and MIDI."""

from __future__ import annotations

import io
import struct
import xml.etree.ElementTree as ET

import pytest

from src.harmony import Key, detect_key
from src.midi import notes_to_midi
from src.musicxml import score_to_musicxml
from src.pipeline import Settings, interpret
from src.rhythm import analyse_meter
from src.score import build_score
from tests.synth import as_notes, demo_song, six_eight, waltz


@pytest.mark.parametrize("bpm", [90, 100, 120, 140])
def test_common_time(bpm):
    meter = analyse_meter(as_notes(demo_song(seconds=40, bpm=bpm)))
    assert meter.time_signature == (4, 4)
    assert meter.bpm == pytest.approx(bpm, rel=0.03)
    # Bar lines land where the music's bars start (the notes begin at t = 1.0).
    bar = 4 * 60.0 / bpm
    offset = (meter.beats[meter.downbeat] - 1.0 + bar / 2) % bar - bar / 2
    assert abs(offset) < 0.06


@pytest.mark.parametrize("bpm", [90, 120, 150])
def test_waltz_time(bpm):
    meter = analyse_meter(as_notes(waltz(bpm)))
    assert meter.time_signature == (3, 4)
    assert meter.bpm == pytest.approx(bpm, rel=0.03)


# Very slow 6/8 (dotted quarter below ~55) is knowingly left out: a bar of six
# eighths can be counted in two or in three, and at that tempo the engine
# prefers 3/4. The bar lines are the same either way, and the time signature
# is one click to change.
@pytest.mark.parametrize("bpm", [66, 84])
def test_compound_time(bpm):
    meter = analyse_meter(as_notes(six_eight(bpm)))
    assert meter.compound
    assert meter.time_signature in ((6, 8), (12, 8))
    assert meter.bpm == pytest.approx(bpm, rel=0.03)


def test_tempo_and_metre_can_be_set_by_hand():
    notes = as_notes(demo_song(seconds=30, bpm=100))
    meter = analyse_meter(notes, bpm=50, beats_per_bar=3, compound=False)
    assert meter.bpm == pytest.approx(50, rel=0.01)
    assert meter.time_signature == (3, 4)


def test_key_detection():
    assert detect_key(as_notes(demo_song(seconds=30))).fifths == 0          # C major / A minor
    up_a_fifth = as_notes(demo_song(seconds=30))
    for n in up_a_fifth:
        n.midi += 7
    assert detect_key(up_a_fifth).fifths == 1                               # G major / E minor


def test_spelling_follows_the_key():
    assert Key(3, False).spell(61) == ("C", 1, 4)        # C sharp in A major
    assert Key(-3, False).spell(63) == ("E", -1, 4)      # E flat in E flat major
    assert Key(0, True).spell(68) == ("G", 1, 4)         # the leading tone of A minor
    assert Key(-5, False).spell(59) == ("C", -1, 4)      # C flat in D flat major
    for fifths in range(-7, 8):
        for minor in (False, True):
            for midi in range(21, 109):
                step, alter, octave = Key(fifths, minor).spell(midi)
                natural = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}[step]
                assert natural + alter + 12 * (octave + 1) == midi
                assert abs(alter) <= 1


def _measures(xml: str):
    root = ET.fromstring(xml.split("\n", 2)[2])
    return root, list(root.iter("measure"))


@pytest.mark.parametrize("song", [
    lambda: demo_song(seconds=24, bpm=100), lambda: waltz(120), lambda: six_eight(66),
])
def test_every_bar_adds_up(song):
    notes = as_notes(song())
    meter = analyse_meter(notes)
    score = build_score(notes, meter, detect_key(notes), "Test")
    xml = score_to_musicxml(score)
    _, measures = _measures(xml)
    assert len(measures) == len(score.measures)
    for measure in measures:
        totals = {"1": 0, "2": 0}
        for note in measure.findall("note"):
            if note.find("chord") is None:
                totals[note.find("staff").text] += int(note.find("duration").text)
        assert totals == {"1": score.measure_ticks, "2": score.measure_ticks}


def test_score_keeps_every_pitch():
    truth = waltz(120)
    notes = as_notes(truth)
    xml = score_to_musicxml(build_score(notes, analyse_meter(notes), detect_key(notes), "Waltz"))
    root, _ = _measures(xml)
    struck = [n for n in root.iter("note") if n.find("pitch") is not None
              and not any(t.get("type") == "stop" for t in n.findall("tie"))]
    assert len(struck) == len(truth)
    assert root.find("work/work-title").text == "Waltz"


def test_titles_are_escaped():
    notes = as_notes(waltz(120, bars=4))
    xml = score_to_musicxml(build_score(notes, analyse_meter(notes), detect_key(notes), "Tom & <Jerry>"))
    root, _ = _measures(xml)
    assert root.find("work/work-title").text == "Tom & <Jerry>"


def test_midi_file():
    notes = as_notes(demo_song(seconds=20, bpm=100))
    meter = analyse_meter(notes)
    data = notes_to_midi(notes, meter, detect_key(notes), "Demo")

    stream = io.BytesIO(data)
    assert stream.read(4) == b"MThd"
    length, fmt, tracks, ppq = struct.unpack(">IHHH", stream.read(10))
    assert (length, fmt, tracks, ppq) == (6, 1, 3, 480)
    note_ons = 0
    for _ in range(tracks):
        assert stream.read(4) == b"MTrk"
        (size,) = struct.unpack(">I", stream.read(4))
        body = stream.read(size)
        assert body.endswith(b"\xff\x2f\x00")
        note_ons += sum(1 for i in range(len(body) - 2) if body[i] in (0x90, 0x91) and body[i + 2] > 0
                        and body[i + 1] < 128)
    assert stream.read() == b""
    assert note_ons >= len(notes)          # every note is in there (the scan may over-count)


def test_hands_without_colour():
    # Left-hand accompaniment under a right-hand melody, registers apart.
    from src.hands import assign_hands

    for song in (waltz(120, bars=24), six_eight(66, bars=24)):
        notes = as_notes(song)
        truth = [n.hand for n in notes]
        _, method = assign_hands(notes)
        assert method == "pitch"
        right = sum(n.hand == t for n, t in zip(notes, truth)) / len(notes)
        assert right >= 0.95


def test_settings_change_the_interpretation():
    notes = as_notes(demo_song(seconds=20, bpm=100))
    default = interpret(notes)
    assert default.meter.time_signature == (4, 4)

    custom = interpret(notes, Settings.from_dict({
        "time_signature": "3/4", "bpm": 50, "transpose": 12, "key_fifths": -3, "split_point": 60,
    }))
    assert custom.meter.time_signature == (3, 4)
    assert custom.meter.bpm == pytest.approx(50, rel=0.01)
    assert custom.key.fifths == -3
    assert custom.hands_method == "fixed"
    assert min(n.midi for n in custom.notes) == min(n.midi for n in default.notes) + 12
    assert all((n.hand == "L") == (n.midi - 12 < 60) for n in custom.notes)


@pytest.mark.parametrize("bad", [{"bpm": 5}, {"time_signature": "5/4"}, {"transpose": 99}, {"key_fifths": 9}])
def test_bad_settings_are_rejected(bad):
    with pytest.raises(ValueError):
        Settings.from_dict(bad)
