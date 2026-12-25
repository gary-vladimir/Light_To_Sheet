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
from tests.synth import TruthNote, as_notes, demo_song, six_eight, waltz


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


# Rolling eighths with nothing but the tune to group them. Very slow ones
# (dotted quarter around 50) are knowingly left out: there the eighth itself
# is a comfortable beat, and the engine counts it.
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


@pytest.mark.parametrize("beats", [1, 2, 4, 7])
@pytest.mark.parametrize("signature", ["4/4", "3/4", "2/4", "6/8", "9/8", "12/8"])
def test_what_is_set_by_hand_counts_for_the_shortest_song_too(beats, signature):
    """There is nothing to judge in less than three bars, but that is no reason to ignore what a person chose."""
    notes = as_notes([TruthNote(60 + k, k * 0.6, k * 0.6 + 0.5, "R") for k in range(beats)], jitter=0.0)
    for bpm in (None, 50, 100, 77, 200):
        meter = interpret(notes, Settings.from_dict({"time_signature": signature, "bpm": bpm})).meter
        assert "/".join(map(str, meter.time_signature)) == signature
        assert bpm is None or meter.bpm == pytest.approx(bpm, rel=0.09)


def test_key_detection():
    assert detect_key(as_notes(demo_song(seconds=30))).fifths == 0          # C major / A minor
    up_a_fifth = as_notes(demo_song(seconds=30))
    for n in up_a_fifth:
        n.midi += 7
    assert detect_key(up_a_fifth).fifths == 1                               # G major / E minor
    # A tune in D that leans on A and E profiles much like A major; its G
    # naturals say otherwise.
    from tools.make_sample import song
    assert detect_key(as_notes(song())).fifths == 2


def test_a_chromatic_scale_is_in_no_key():
    for octaves, jitter in ((1, 0.0), (2, 0.0), (1, 0.008), (3, 0.008)):
        keys = [TruthNote(36 + k, k * 0.5, k * 0.5 + 0.45, "R") for k in range(12 * octaves)]
        scale = as_notes(keys, jitter=jitter)
        assert detect_key(scale) == Key(0, False, 0.0) == detect_key([])
        assert detect_key(scale, fifths=3) == Key(3, False, 0.0)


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


def bars_that_add_up(xml: str, measure_ticks: int) -> int:
    """Check that every voice that is written fills its bar (a second one with blanks). Returns how many bars there are."""
    _, measures = _measures(xml)
    for measure in measures:
        totals, now = {"1": 0, "5": 0}, 0
        for part in measure:
            if part.tag in ("note", "backup", "forward") and part.find("chord") is None:
                ticks, voice = int(part.find("duration").text), part.findtext("voice")
                now += -ticks if part.tag == "backup" else ticks
                assert 0 <= now <= measure_ticks
                if voice:                       # without one it only goes to the place of a mark, and back
                    totals[voice] = totals.get(voice, 0) + ticks
        assert set(totals) <= {"1", "2", "5", "6"}
        assert set(totals.values()) == {measure_ticks} == {now}
    return len(measures)


@pytest.mark.parametrize("song", [
    lambda: demo_song(seconds=24, bpm=100), lambda: waltz(120), lambda: six_eight(66),
])
def test_every_bar_adds_up(song):
    notes = as_notes(song())
    meter = analyse_meter(notes)
    score = build_score(notes, meter, detect_key(notes), "Test")
    assert bars_that_add_up(score_to_musicxml(score), score.measure_ticks) == len(score.measures)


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


def _drifting(notes, depth=0.5):
    """Bend time so the tempo swells and ebbs, as a person's playing does."""
    import math

    for n in notes:
        n.start, n.end = (t + depth * math.sin(t / 6.0) for t in (n.start, n.end))
    return notes


def _beats_on_notes(meter, notes) -> float:
    """Share of the beats (within the music) that coincide with a note."""
    import numpy as np

    onsets = np.array(sorted({round(n.start, 2) for n in notes}))
    beats = meter.beats[(meter.beats > onsets.min()) & (meter.beats < onsets.max())]
    return float((np.abs(beats[:, None] - onsets[None, :]).min(axis=1) < 0.05).mean())


def test_a_changed_tempo_still_follows_the_player():
    notes = _drifting(as_notes(demo_song(seconds=40, bpm=100)))
    detected = analyse_meter(notes)
    assert detected.time_signature == (4, 4)
    assert _beats_on_notes(detected, notes) > 0.95
    # "Half as fast" is the same pulse counted in twos, not a ruler laid over
    # a performance that speeds up and slows down.
    halved = analyse_meter(notes, bpm=detected.bpm / 2)
    assert halved.bpm == pytest.approx(detected.bpm / 2, rel=0.05)
    assert _beats_on_notes(halved, notes) > 0.95
    doubled = analyse_meter(notes, bpm=detected.bpm * 2)
    assert doubled.bpm == pytest.approx(detected.bpm * 2, rel=0.05)
    # A tempo that has nothing to do with the music is taken at its word.
    literal = analyse_meter(notes, bpm=77)
    assert literal.bpm == pytest.approx(77, rel=0.01)


def test_a_steady_piece_has_one_reading():
    assert analyse_meter(as_notes(demo_song(seconds=40, bpm=100))).alternatives == []
    assert analyse_meter(as_notes(waltz(120))).alternatives == []


def test_close_readings_are_offered_and_can_be_taken():
    from src.pipeline import TIME_SIGNATURES
    from tests.synth import two_against_three

    notes = as_notes(two_against_three())
    meter = analyse_meter(notes)
    assert meter.time_signature in ((3, 4), (6, 8))
    offered = {a["time_signature"] for a in meter.alternatives}
    assert ({"3/4", "6/8"} - {"%d/%d" % meter.time_signature}) <= offered
    for alternative in meter.alternatives:
        assert 0.9 <= alternative["closeness"] <= 1.0
        bars, compound = TIME_SIGNATURES[alternative["time_signature"]]
        taken = analyse_meter(notes, bpm=alternative["bpm"], beats_per_bar=bars, compound=compound)
        assert "%d/%d" % taken.time_signature == alternative["time_signature"]
        assert taken.bpm == pytest.approx(alternative["bpm"], rel=0.05)


def _reading(song, bpm, beats_in_bar, lead=0.0):
    """(time signature, tempo ratio, how far the bar lines are off, in beats)."""
    meter = analyse_meter(as_notes(song))
    beat = 60.0 / bpm
    bar = beats_in_bar * beat
    off = ((meter.beats[meter.downbeat] - 1.0 - lead + bar / 2) % bar - bar / 2) / beat
    return meter.time_signature, meter.bpm / bpm, off


# What marks a bar is the bass note and the change of harmony, not how many
# notes are struck at once: in most accompaniments the off-beat chords have
# more notes than the bass note they answer.
@pytest.mark.parametrize("texture, bpm", [
    ("ode", 80), ("ode", 100), ("ode", 112), ("ode", 132),
    ("alberti", 90), ("alberti", 120), ("alberti", 150),
    ("stride", 100), ("stride", 140),
    ("ballad", 90), ("ballad", 116),
    ("upbeat", 100), ("upbeat", 132),
])
def test_bar_lines_in_common_time(texture, bpm):
    from tests import synth
    from tools.make_sample import BPM as SAMPLE_BPM, song as sample_song

    lead = 0.0
    if texture == "ode":
        scale = SAMPLE_BPM / bpm
        song = [synth.TruthNote(n.midi, n.start * scale, n.end * scale, n.hand) for n in sample_song()]
    elif texture == "upbeat":
        lead = 60.0 / bpm
        song = synth.with_upbeat(synth.alberti(bpm, seed=11), lead)
    else:
        song = getattr(synth, texture)(bpm)
    signature, tempo, off = _reading(song, bpm, 4, lead)
    assert signature == (4, 4)
    assert tempo == pytest.approx(1.0, rel=0.04)
    assert abs(off) < 0.15, f"bar lines are {off:+.2f} beats off"


@pytest.mark.parametrize("texture, bpm", [
    ("light_waltz", 100), ("light_waltz", 132), ("light_waltz", 168),
    ("arpeggio_waltz", 90), ("arpeggio_waltz", 120), ("arpeggio_waltz", 150),
])
def test_bar_lines_in_three(texture, bpm):
    from tests import synth

    signature, tempo, off = _reading(getattr(synth, texture)(bpm), bpm, 3)
    assert signature == (3, 4)
    assert tempo == pytest.approx(1.0, rel=0.04)
    assert abs(off) < 0.15, f"bar lines are {off:+.2f} beats off"


@pytest.mark.parametrize("bpm", [56, 72, 96])
def test_six_eight_with_chords(bpm):
    from tests.synth import six_eight_chords

    signature, tempo, off = _reading(six_eight_chords(bpm), bpm, 2)
    assert signature == (6, 8)
    assert tempo == pytest.approx(1.0, rel=0.04)
    assert abs(off) < 0.15


def test_corrections_change_the_music():
    from src.pipeline import Edits

    raw = as_notes(waltz(120, bars=8))
    plain = interpret(raw)
    assert [n.id for n in plain.notes] == list(range(len(raw)))

    flipped = "L" if plain.notes[2].hand == "R" else "R"
    document = {"detected": [n.to_dict() for n in raw]}
    edits = Edits.from_dict({"deleted": [0, 1], "hands": {"2": flipped, "1": "L"}}, document)
    assert edits.hands == {2: flipped}                    # a removed note has no hand
    fixed = interpret(raw, edits=edits)
    assert [n.id for n in fixed.notes] == list(range(2, len(raw)))
    assert fixed.notes[0].hand == flipped
    assert Edits.from_dict(edits.to_dict(), document) == edits

    with pytest.raises(ValueError):
        interpret(raw, edits=Edits.from_dict({"deleted": list(range(len(raw)))}, document))


# ---------------------------------------------------------------------------
# Engraving: ties, and tracing noteheads back to notes
# ---------------------------------------------------------------------------

def _steady_meter(bpm=120.0, bars=4):
    """Four beats to the bar from t = 1.0, without asking the beat tracker."""
    import numpy as np

    from src.rhythm import Meter
    beats = 1.0 + np.arange(-2, 4 * bars + 3) * (60.0 / bpm)
    return Meter(beats=beats, bpm=bpm, beats_per_bar=4, compound=False, downbeat=2, confidence=1.0)


def _symbols(score, staff):
    return [seg for measure in score.measures for seg in measure.staves[staff]]


def _check_ties(score):
    """Every tie leaves a note and arrives on the same pitch in the next symbol."""
    from src.score import BASS, TREBLE

    for staff in (TREBLE, BASS):
        symbols = _symbols(score, staff)
        for before, after in zip(symbols, symbols[1:]):
            assert set(before.tied_out) <= set(before.pitches)
            if after.tie_in:
                assert after.pitches and set(after.pitches) == set(before.tied_out)
            else:
                assert not before.tied_out
        assert not symbols[0].tie_in and not symbols[-1].tied_out


def test_notes_struck_together_and_released_apart_are_tied():
    from src.notes import Note
    from src.score import TREBLE

    beat = 0.5
    notes = [
        Note(midi=60, start=1.0, end=1.0 + 2 * beat, hand="R", id=0),      # held for two beats
        Note(midi=64, start=1.0, end=1.0 + 1 * beat, hand="R", id=1),      # let go after one
        Note(midi=67, start=1.0 + 2 * beat, end=1.0 + 4 * beat, hand="R", id=2),
    ]
    score = build_score(notes, _steady_meter(), Key(0, False))
    first, second, third = _symbols(score, TREBLE)[:3]
    assert (first.pitches, first.kind, first.tied_out) == ((60, 64), "quarter", (60,))
    assert (second.pitches, second.kind, second.tie_in) == ((60,), "quarter", True)
    assert (third.pitches, third.kind, third.tie_in) == ((67,), "half", False)
    _check_ties(score)

    xml = score_to_musicxml(score)
    root, _ = _measures(xml)
    starts = [n.find("pitch/step").text for n in root.iter("note")
              if any(t.get("type") == "start" for t in n.findall("tie"))]
    assert starts == ["C"]                       # the E is not tied on, only the C


def test_fingers_leaving_a_chord_a_moment_apart_are_not_tied():
    from src.notes import Note
    from src.score import TREBLE

    notes = [Note(midi=m, start=1.0, end=1.0 + length, hand="R", id=i)
             for i, (m, length) in enumerate([(60, 0.98), (64, 0.90), (67, 0.83)])]
    notes.append(Note(midi=72, start=2.0, end=3.0, hand="R", id=3))
    score = build_score(notes, _steady_meter(), Key(0, False))
    first, second = _symbols(score, TREBLE)[:2]
    assert (first.pitches, first.kind, first.tied_out) == ((60, 64, 67), "half", ())
    assert second.pitches == (72,)


@pytest.mark.parametrize("song", [
    lambda: demo_song(seconds=24, bpm=100), lambda: waltz(120), lambda: six_eight(66),
])
def test_ties_always_connect_the_same_pitch(song):
    notes = as_notes(song())
    _check_ties(build_score(notes, analyse_meter(notes), detect_key(notes), "Test"))


def test_every_notehead_leads_back_to_its_note():
    from src.pipeline import Edits

    raw = as_notes(waltz(120, bars=8))
    music = interpret(raw)
    heads = music.score.noteheads()
    by_id = {n.id: n for n in music.notes}
    assert {h[0] for h in heads} == set(by_id)              # every note is on the page
    for note_id, bar, staff, tick, midi, tied in heads:
        note = by_id[note_id]
        assert midi == note.midi
        assert staff == (1 if note.hand == "R" else 2)
        assert 0 <= bar < len(music.score.measures) and 0 <= tick < music.score.measure_ticks
    assert sum(1 for h in heads if not h[5]) == len(raw)    # one struck head per note

    # Moving a note to the other hand moves its head to the other staff, and
    # the engine's own choice is remembered so that it can be gone back to.
    victim = music.notes[4]
    other = "L" if victim.hand == "R" else "R"
    fixed = interpret(raw, edits=Edits(hands={victim.id: other}))
    staves = {h[2] for h in fixed.score.noteheads() if h[0] == victim.id}
    assert staves == {1 if other == "R" else 2}
    entry = next(n for n in fixed.notes_list() if n["id"] == victim.id)
    assert entry["hand"] == other and entry["auto_hand"] == victim.hand
    assert all("auto_hand" not in n for n in fixed.notes_list() if n["id"] != victim.id)
    _check_ties(fixed.score)


def test_notes_carry_the_name_the_score_gives_them():
    from src.notes import Note

    notes = [Note(midi=m, start=1.0 + 0.5 * i, end=1.4 + 0.5 * i) for i, m in enumerate([61, 68, 63, 69])]
    in_a = interpret(notes, Settings.from_dict({"key_fifths": 3, "key_minor": False}))        # A major
    assert [n["name"] for n in in_a.notes_list()] == ["C♯4", "G♯4", "D♯4", "A4"]
    notes[-1].midi = 60
    in_a_flat = interpret(notes, Settings.from_dict({"key_fifths": -4, "key_minor": False}))  # A flat major
    assert [n["name"] for n in in_a_flat.notes_list()] == ["D♭4", "A♭4", "E♭4", "C4"]


def test_long_notes_are_let_go_on_the_eighth():
    from src.notes import Note
    from src.score import BASS

    # A chord held for a beat and three quarters, then silence: written as a
    # half note and a rest, not as a quarter tied to a dotted eighth and a
    # sixteenth rest.
    beat = 0.5
    notes = [Note(midi=m, start=1.0, end=1.0 + 1.75 * beat, hand="L", id=i) for i, m in enumerate((41, 45))]
    notes.append(Note(midi=72, start=1.0 + 4 * beat, end=1.0 + 6 * beat, hand="R", id=2))
    score = build_score(notes, _steady_meter(), Key(0, False))
    first_bar = score.measures[0].staves[BASS]
    assert [(seg.pitches, seg.kind) for seg in first_bar] == [((41, 45), "half"), ((), "half")]
    assert all(seg.kind != "16th" for seg in _symbols(score, BASS))


def test_very_high_passages_get_an_octave_line():
    from src.notes import Note
    from src.score import BASS, TREBLE

    def bar(index, pitches, hand="R"):
        start = 1.0 + index * 2.0
        return [Note(midi=p, start=start + k * 0.5, end=start + (k + 1) * 0.5 - 0.03, hand=hand, id=index * 10 + k)
                for k, p in enumerate(pitches)]

    notes = (bar(0, [72, 76, 79, 76])           # around the staff: as written
             + bar(1, [84, 88, 91, 96])         # up to C7: 8va begins
             + bar(2, [86, 84, 88, 84])         # still above C6: the line carries on
             + bar(3, [72, 67, 64, 60])         # back down: it ends
             + bar(4, [91, 60, 91, 60])         # a leap, but with notes that would fall off the staff
             + bar(0, [36, 43, 36, 43], hand="L"))
    score = build_score(notes, _steady_meter(bars=6), Key(0, False))
    assert [m.octaves[TREBLE] for m in score.measures] == [0, 1, 1, 0, 0]
    assert all(m.octaves[BASS] == 0 for m in score.measures)

    xml = score_to_musicxml(score)
    root, measures = _measures(xml)
    shifts = [(m.get("number"), s.get("type"), s.get("size")) for m in measures for s in m.iter("octave-shift")]
    assert shifts == [("2", "down", "8"), ("3", "stop", "8")]
    # The file keeps the pitches as they sound; only the printing moves.
    octaves = [int(n.find("pitch/octave").text) for n in measures[1].findall("note") if n.find("pitch") is not None]
    assert max(octaves) == 7


# ---------------------------------------------------------------------------
# What a pianist would expect to read
# ---------------------------------------------------------------------------

def _n(midi, start, end, hand="R", **more):
    from src.notes import Note
    return Note(midi=midi, start=start, end=end, hand=hand, **more)


def _score(notes, bars=4, key=Key(0, False), **more):
    return build_score(notes, _steady_meter(bars=bars), key, **more)


def test_a_held_note_and_a_moving_line_are_two_voices():
    # A whole-note melody over quarters in the same hand, twice.
    notes = []
    for bar in range(2):
        t = 1.0 + 2.0 * bar
        notes.append(_n(79, t, t + 1.95))
        notes += [_n(m, t + 0.5 * i, t + 0.5 * i + 0.45) for i, m in enumerate((64, 67, 72, 67))]
    score = _score(notes, bars=2)
    first = _measures(score_to_musicxml(score))[1][0]
    voices = {}
    for note in first.iter("note"):
        if note.find("pitch") is not None and note.findtext("staff") == "1":
            voices.setdefault(note.findtext("voice"), []).append(note.findtext("type"))
    assert len(voices) == 2
    assert sorted(voices.values(), key=len) == [["whole"], ["quarter"] * 4]
    assert "<accidental>" not in score_to_musicxml(score)


def test_a_rolled_chord_is_one_chord():
    from src.rhythm import rolled_chords

    notes = []
    for bar in range(4):
        t = 1.0 + 2.0 * bar
        notes += [_n(m, t + 0.05 * i, t + 1.9) for i, m in enumerate((60, 64, 67, 72))]
    assert [len(group) for group in rolled_chords(notes)] == [4] * 4
    score = _score(notes)
    xml = score_to_musicxml(score)
    assert xml.count("<arpeggiate") >= 4
    chords = [s for s in _symbols(score, 1) if s.pitches]
    assert all(len(s.pitches) == 4 for s in chords)
    # A quick scale is no chord, however quick.
    scale = [_n(60 + 2 * i, 1.0 + 0.11 * i, 1.1 + 0.11 * i) for i in range(6)]
    assert rolled_chords(scale) == []


def test_a_change_of_key_is_written_where_it_happens():
    def tune(root, start, bars):
        out = []
        for bar in range(bars):
            t = start + 2.0 * bar
            for i, step in enumerate(((0, 4, 7, 11), (5, 9, 12, 9), (7, 11, 14, 17), (12, 7, 4, 0))[bar % 4]):
                out.append(_n(60 + root + step, t + 0.5 * i, t + 0.5 * i + 0.45))
            out.append(_n(48 + root + (0, 5, 7, 0)[bar % 4], t, t + 1.9, "L"))
        return out

    music = interpret(tune(0, 1.0, 16) + tune(4, 33.0, 16), Settings(bpm=120, time_signature="4/4"))
    assert [key.fifths for _, key in music.keys] == [0, 4]
    assert abs(music.keys[1][0] - 16) <= 1
    assert "<fifths>4</fifths>" in score_to_musicxml(music.score)
    steady = interpret(tune(0, 1.0, 32), Settings(bpm=120, time_signature="4/4"))
    assert [key.fifths for _, key in steady.keys] == [0]
    # Set by hand, a key holds throughout.
    fixed = interpret(tune(0, 1.0, 16) + tune(4, 33.0, 16), Settings(bpm=120, time_signature="4/4", key_fifths=0))
    assert [key.fifths for _, key in fixed.keys] == [0]


@pytest.mark.parametrize("pitches, bass, name", [
    ((0, 4, 7), 0, ("major", 0)), ((9, 0, 4), 9, ("minor", 9)), ((7, 11, 2, 5), 7, ("dominant", 7)),
    ((0, 4, 7), 4, ("major", 0)), ((2, 7, 9), 2, ("suspended-fourth", 2)),
])
def test_chords_are_named(pitches, bass, name):
    import numpy as np

    from src.harmony import name_chord

    weight = np.zeros(12)
    weight[list(pitches)] = 1.0
    chord = name_chord(weight, bass)
    assert (chord.kind, chord.root) == name and chord.bass == bass


def test_chord_names_can_be_left_out():
    notes = [_n(m, 1.0 + 2 * bar, 2.9 + 2 * bar) for bar in range(4) for m in (60, 64, 67)]
    for chord_names in (True, False):
        music = interpret(notes, Settings(bpm=120, time_signature="4/4", chord_names=chord_names))
        assert ("<harmony" in score_to_musicxml(music.score)) is chord_names


def test_the_pedal_is_heard_and_written_out():
    import numpy as np

    from src.listen import RATE, follow_notes
    from tests.synth import TruthNote, piano

    # Struck for half a second; the second one rings on for two under the pedal.
    sound = piano([TruthNote(60, 1.0, 1.5), TruthNote(67, 3.0, 5.0)], 7.0, RATE)
    notes = [_n(60, 1.0, 1.5), _n(67, 3.0, 3.5)]
    follow_notes(np.asarray(sound, dtype=np.float32), notes, 0.0)
    assert notes[0].ring < 0.35
    assert notes[1].ring > 0.9


@pytest.mark.parametrize("late", [-0.06, 0.0, 0.08, 0.17, 0.3])
@pytest.mark.parametrize("shown_off_by", [0, 12])
def test_sound_that_comes_late_is_heard_all_the_same(late, shown_off_by):
    """In many videos picture and sound are apart. The octave used to be missed for it, and loudness was guesswork."""
    import numpy as np

    from src.listen import RATE, find_octave, follow_notes, sound_lag
    from tests.synth import TruthNote, piano

    rng = np.random.default_rng(3)
    pitches = [int(p) for p in rng.choice([48, 50, 52, 53, 55, 57, 59, 60, 62, 64, 65, 67, 69, 71, 72], 60)]
    truth = [TruthNote(p, 1.0 + 0.4 * i, 1.35 + 0.4 * i) for i, p in enumerate(pitches)]
    sound = np.asarray(piano([TruthNote(n.midi, n.start + late, n.end + late) for n in truth], 27.0, RATE), dtype=np.float32)
    t = np.arange(len(sound)) / RATE - late
    sound *= np.where((t > 9) & (t < 17), 1.0, 0.2)             # some of them are played louder
    notes = [_n(n.midi + shown_off_by, n.start, n.end) for n in truth]

    lag = sound_lag(sound, notes, 0.0)
    assert lag == pytest.approx(late, abs=0.035)
    hearing = find_octave(sound, notes, -lag)
    assert hearing.shift == -shown_off_by and hearing.confidence > 0.5
    notes = [_n(n.midi, n.start, n.end) for n in truth]
    follow_notes(sound, notes, -lag)
    loud = [n.velocity for n in notes if 9 < n.start < 16.5]
    quiet = [n.velocity for n in notes if n.start < 8.5 or n.start > 17]
    assert min(loud) > max(quiet)


def test_sound_that_has_nothing_to_do_with_the_notes_is_not_moved():
    import numpy as np

    from src.listen import RATE, sound_lag

    notes = [_n(60 + i * 7 % 24, 1.0 + 0.3 * i, 1.25 + 0.3 * i) for i in range(60)]
    noise = np.random.default_rng(1).normal(0, 0.1, 20 * RATE).astype(np.float32)
    assert sound_lag(noise, notes, 0.0) == 0.0
    assert sound_lag(noise, notes[:5], 0.0) == 0.0


def test_ring_and_velocity_survive_saving():
    from src.pipeline import notes_from_document, reinterpret

    notes = [_n(60 + i, 1.0 + 0.5 * i, 1.4 + 0.5 * i) for i in range(12)]
    notes[3].ring, notes[3].velocity = 1.25, 101
    doc = {"detected": [n.to_dict() for n in notes]}
    back = notes_from_document(doc)
    assert (back[3].ring, back[3].velocity) == (1.25, 101)
    assert (back[0].ring, back[0].velocity) == (0.0, 80)


@pytest.mark.parametrize("extra, sign", [(0.0, False), (0.5, False), (0.85, False), (1.35, True)])
def test_after_a_pause_the_bars_go_on(extra, sign):
    # Eight bars; the chord that fills the fourth is held longer than written.
    notes, t = [], 1.0
    for bar in range(8):
        length = 2.0 + (extra if bar == 3 else 0.0)
        for i, m in enumerate((72, 74, 76, 74) if bar != 3 else (72,)):
            notes.append(_n(m, t + 0.5 * i, t + 0.5 * i + (0.45 if bar != 3 else length - 0.2)))
        notes += [_n(m, t, t + length - 0.1, "L") for m in (48, 55, 60)]
        t += length
    music = interpret(notes, Settings(bpm=120, time_signature="4/4"))
    starts = music.score.measure_times
    assert starts[:4] == pytest.approx([1, 3, 5, 7], abs=0.05)
    assert starts[4:8] == pytest.approx([9 + extra + 2 * i for i in range(4)], abs=0.05)
    assert ("<fermata" in score_to_musicxml(music.score)) is sign


def test_a_held_line_never_overlaps_itself_or_leaves_its_bar_untied():
    for song in (lambda: demo_song(seconds=24, bpm=100), lambda: waltz(120), lambda: six_eight(66)):
        score = _score_of(song())
        for measure in score.measures:
            for staff in (1, 2):
                for voice in measure.voices(staff):
                    assert sum(seg.ticks for seg in voice if not getattr(seg, "grace", False)) == score.measure_ticks


def _score_of(truth):
    notes = as_notes(truth)
    return build_score(notes, analyse_meter(notes), detect_key(notes))
