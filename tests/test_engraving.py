"""The printed page: rests, dynamics and pedal, and MusicXML that strict programs accept."""

from __future__ import annotations

import random
import xml.etree.ElementTree as ET

import numpy as np
import pytest

from src.harmony import Key, detect_key
from src.musicxml import score_to_musicxml
from src.notes import Note
from src.rhythm import Meter, analyse_meter
from src.score import build_score
from tests import synth

QUARTER, HALF, WHOLE = 12, 24, 48
STEPS = "CDEFGAB"
#: The middle line of the staff, in steps of the scale from C0.
MIDDLE = {"G": 34, "F": 22}


def _meter(bars: int, beats: int = 4, compound: bool = False) -> Meter:
    """An even beat of half a second, the first bar at t = 1.0."""
    times = 1.0 + np.arange(-2, beats * bars + 3) * 0.5
    return Meter(beats=times, bpm=120.0, beats_per_bar=beats, compound=compound, downbeat=2, confidence=1.0)


def _n(midi: int, beat: float, length: float, hand: str = "R", **more) -> Note:
    """A note by its place in beats, let go a little early as players do."""
    return Note(midi=midi, start=1.0 + 0.5 * beat, end=1.0 + 0.5 * (beat + length) - 0.03, hand=hand, **more)


def _page(notes: list[Note], bars: int = 1, beats: int = 4, compound: bool = False, key: Key = Key(0, False), **more):
    """What is written, bar by bar: [{(staff, voice): [(tick, <note>), …]}, …]"""
    return _read(score_to_musicxml(build_score(notes, _meter(bars, beats, compound), key, **more)))


def _read(xml: str) -> list[dict]:
    pages = []
    for measure in ET.fromstring(xml.split("\n", 2)[2]).iter("measure"):
        written, tick = {}, 0
        for part in measure:
            length = int(part.findtext("duration", "0"))
            if part.tag == "backup":
                tick -= length
            elif part.tag == "forward":
                tick += length
            elif part.tag == "note":
                chord = part.find("chord") is not None
                written.setdefault((part.findtext("staff"), part.findtext("voice")), []).append(
                    (tick - length if chord else tick, part))
                tick += 0 if chord else length
        pages.append(written)
    return pages


def _rests(bar: dict, staff: str = "1") -> list[tuple[int, str, str | None]]:
    """The rests a reader sees on a staff: (tick, kind, where it stands)."""
    found = []
    for (at, _), notes in bar.items():
        for tick, note in notes:
            rest = note.find("rest")
            if at != staff or rest is None or note.get("print-object") == "no":
                continue
            kind = "bar" if rest.get("measure") == "yes" else note.findtext("type") + "." * len(note.findall("dot"))
            place = rest.findtext("display-step", "") + rest.findtext("display-octave", "")
            found.append((tick, kind, place or None))
    return sorted(found, key=lambda rest: rest[0])


# ---------------------------------------------------------------------------
# Rests
# ---------------------------------------------------------------------------

def test_rests_keep_to_the_side_of_their_voice():
    # A whole note, and a line over it that pauses on the second beat.
    line = [_n(76, 0, 1), _n(77, 2, 1), _n(76, 3, 1)]
    assert _rests(_page([_n(60, 0, 4)] + line)[0]) == [(QUARTER, "quarter", "D5")]
    # The same under a whole note.
    line = [_n(64, 0, 1), _n(65, 2, 1), _n(64, 3, 1)]
    assert _rests(_page([_n(79, 0, 4)] + line)[0]) == [(QUARTER, "quarter", "G4")]
    # The left hand's staff has another middle line.
    line = [_n(57, 0, 1, "L"), _n(55, 2, 1, "L"), _n(57, 3, 1, "L")]
    assert _rests(_page([_n(41, 0, 4, "L")] + line)[0], "2") == [(QUARTER, "quarter", "F3")]


def test_a_rest_gets_out_of_the_way_of_the_other_voice_and_no_farther():
    # The held chord reaches above the staff: the rest stands level with its top.
    line = [_n(88, 0, 1), _n(88, 2, 1), _n(88, 3, 1)]
    assert _rests(_page([_n(72, 0, 4), _n(81, 0, 4)] + line)[0]) == [(QUARTER, "quarter", "A5")]
    # Struck at the same moment, right under the rest, it needs some air as well.
    notes = [_n(84, 1, 0.5), _n(84, 1.5, 0.5), _n(84, 2.5, 0.5), _n(84, 3, 1), _n(77, 0, 2), _n(77, 2, 2)]
    (tick, kind, place), = [rest for rest in _rests(_page(notes)[0]) if rest[0] == HALF]
    assert kind == "eighth"
    assert STEPS.index(place[0]) + 7 * int(place[1]) - 2 > STEPS.index("F") + 7 * 5


def test_no_rests_for_a_voice_that_only_passes_through():
    held = [_n(76, 0, 4), _n(72, 0, 4)]
    assert _rests(_page(held + [_n(64, 2, 1), _n(65, 3, 1)])[0]) == []       # comes in on the third beat
    assert _rests(_page(held + [_n(64, 0, 1), _n(65, 1, 1)])[0]) == []       # is gone after the second
    # Off the beat, the rest says where in the beat it comes in.
    assert [rest[:2] for rest in _rests(_page(held + [_n(64, 1.5, 0.5), _n(65, 2, 1), _n(64, 3, 1)])[0])] \
        == [(QUARTER, "eighth")]


def test_one_rest_stands_for_both_voices():
    # A half note over two quarters, then nothing in either voice.
    bar = _page([_n(76, 0, 2), _n(64, 0, 1), _n(65, 1, 1)])[0]
    assert _rests(bar) == [(HALF, "half", None)]


def test_an_empty_bar_has_one_rest_in_the_middle():
    first, second = _page([_n(72, 0, 4), _n(48, 0, 4, "L"), _n(48, 4, 4, "L")], bars=2)
    assert _rests(first) == []
    assert _rests(second) == [(0, "bar", None)]


def test_a_line_lets_go_where_the_same_hand_strikes_a_held_chord():
    # A broken chord in eighths, with a low octave held from the third beat.
    first = [_n(m, i / 2, 0.5, "L") for i, m in enumerate((57, 48, 53, 48))]
    after = [_n(m, 2.5 + i / 2, 0.5, "L") for i, m in enumerate((50, 57, 50))]
    octave = [_n(31, 2, 2, "L"), _n(43, 2, 2, "L")]
    bar = _page(first + octave + after)[0]
    assert not any(note.find("tie") is not None for notes in bar.values() for _, note in notes)
    assert [rest[:2] for rest in _rests(bar, "2")] == [(HALF, "eighth")]
    # A key that clearly stays down is written so.
    first[-1].end += 0.27
    bar = _page(first + octave + after)[0]
    assert [tick for tick, note in bar["2", "5"] if note.find("tie") is not None] == [HALF - 6, HALF]


@pytest.mark.parametrize("beats, compound, notes, rests", [
    (4, False, [(0, 1)], [(12, "quarter"), (24, "half")]),
    (4, False, [(3, 1)], [(0, "half"), (24, "quarter")]),
    (4, False, [(0, 1), (3, 1)], [(12, "quarter"), (24, "quarter")]),
    (4, False, [(0, 0.5), (2, 2)], [(6, "eighth"), (12, "quarter")]),
    (3, False, [(0, 1)], [(12, "quarter"), (24, "quarter")]),
    (3, False, [(2, 1)], [(0, "quarter"), (12, "quarter")]),
    (2, True, [(1, 1)], [(0, "quarter.")]),
])
def test_rests_show_the_beats(beats, compound, notes, rests):
    bar = _page([_n(72, *note) for note in notes], beats=beats, compound=compound)[0]
    assert [rest[:2] for rest in _rests(bar)] == rests


def _two_voices(seed: int, bars: int = 12) -> list[Note]:
    """Both hands hold chords while a line of their own comes and goes, at random."""
    rng = random.Random(seed)
    notes: list[Note] = []

    def add(midi: int, beat: float, length: float, hand: str) -> None:
        end = 1.0 + 0.5 * beat
        if all(n.midi != midi or n.end <= end for n in notes):
            notes.append(_n(midi, beat, length, hand))

    for bar in range(bars):
        for hand, low, high in (("R", 60, 88), ("L", 36, 60)):
            middle = rng.randint(low + 6, high - 6)
            ranges = [range(low, middle), range(middle, high)]
            rng.shuffle(ranges)
            for start, length in rng.choice([[(0, 4)], [(0, 2), (2, 2)], [(0, 3)], [(2, 2)], [(1, 3)], []]):
                for midi in rng.sample(ranges[0], rng.randint(1, 3)):
                    add(midi, 4 * bar + start, length, hand)
            at = 0.0
            while at < 4:
                length = min(rng.choice([0.5, 0.5, 1, 1, 1.5, 2]), 4 - at)
                if rng.random() < 0.6:
                    add(rng.choice(ranges[1]), 4 * bar + at, length, hand)
                at += length
    return notes


#: Every texture the engine is tried on, and some that change voices all the time.
TEXTURES = {
    "demo": lambda: synth.as_notes(synth.demo_song(seconds=30, bpm=100)),
    "waltz": lambda: synth.as_notes(synth.waltz(120)),
    "six eight": lambda: synth.as_notes(synth.six_eight(66)),
    "six eight chords": lambda: synth.as_notes(synth.six_eight_chords(66)),
    "alberti": lambda: synth.as_notes(synth.alberti(100)),
    "stride": lambda: synth.as_notes(synth.stride(100)),
    "light waltz": lambda: synth.as_notes(synth.light_waltz(120)),
    "arpeggio waltz": lambda: synth.as_notes(synth.arpeggio_waltz(120)),
    "ballad": lambda: synth.as_notes(synth.ballad(72)),
    "two against three": lambda: synth.as_notes(synth.two_against_three()),
    **{f"two voices {seed}": lambda seed=seed: _two_voices(seed) for seed in range(6)},
}


def _performed(notes: list[Note], seed: int = 0) -> list[Note]:
    """As if it had been heard: louder and softer passages, and a pedal that comes and goes."""
    rng = random.Random(seed)
    level, pedal, at = 80.0, True, 0.0
    for n in sorted(notes, key=lambda n: n.start):
        if n.start - at > 8.0:
            level, pedal, at = rng.uniform(45, 105), rng.random() < 0.7, n.start
        n.velocity = int(min(max(rng.gauss(level, 6), 38), 112))
        n.ring = rng.uniform(0.8, 2.5) if pedal else 0.0
    return notes


@pytest.fixture(scope="module", params=TEXTURES)
def engraved(request):
    """(score, MusicXML) of one texture, with everything a score can show."""
    notes = _performed(TEXTURES[request.param]())
    meter = _meter(12) if request.param.startswith("two voices") else analyse_meter(notes)
    score = build_score(notes, meter, detect_key(notes), "Test", chord_names=True, dynamics=True)
    return score, score_to_musicxml(score)


def test_every_voice_fills_its_bar(engraved):
    score, xml = engraved
    for measure in ET.fromstring(xml.split("\n", 2)[2]).iter("measure"):
        filled = {"1": 0, "5": 0}
        for part in measure:
            if part.tag in ("note", "forward") and part.find("chord") is None:
                voice = part.findtext("voice")
                filled[voice] = filled.get(voice, 0) + int(part.findtext("duration"))
        assert set(filled.values()) == {score.measure_ticks}


def test_rests_are_never_doubled_and_never_on_a_note(engraved):
    score, xml = engraved
    reach = {"half": (0, 1), "quarter": (3, 3), "eighth": (2, 2), "16th": (4, 2)}      # steps below, above
    for measure, bar in zip(score.measures, _read(xml)):
        for staff in ("1", "2"):
            rests = _rests(bar, staff)
            assert len({tick for tick, *_ in rests}) == len(rests)
            up = measure.octaves[int(staff)]
            for tick, kind, place in rests:
                if place is None:
                    continue
                line = 7 * int(place[1:]) + STEPS.index(place[0])
                below, above = reach[kind.rstrip(".")]
                heads = [7 * int(note.findtext("pitch/octave")) + STEPS.index(note.findtext("pitch/step")) - 7 * up
                         for (at, _), notes in bar.items() if at == staff
                         for start, note in notes if start == tick and note.find("pitch") is not None]
                assert all(head < line - below or head > line + above for head in heads)
                assert (line - MIDDLE[measure.clefs[int(staff)]]) % 2 == 0          # on a line, as every rest


# ---------------------------------------------------------------------------
# Clefs, octave lines, and the first bar
# ---------------------------------------------------------------------------

def _clefs(hand: str, bars: list[list[int]], others: list[Note] = ()) -> list[tuple[str, int]]:
    """The clef and the octave line of each bar when a hand plays these quarters."""
    notes = [_n(midi, 4 * bar + beat, 1, hand) for bar, midis in enumerate(bars) for beat, midi in enumerate(midis)]
    measures = build_score([*notes, *others], _meter(len(bars)), Key(0, False)).measures
    staff = 1 if hand == "R" else 2
    return [(measure.clefs[staff], measure.octaves[staff]) for measure in measures]


def test_a_new_clef_must_be_worth_it():
    low, high = [48, 55, 52, 55], [72, 79, 76, 79]
    assert _clefs("L", [low, low, high, high, high, low, low]) == [("F", 0)] * 2 + [("G", 0)] * 3 + [("F", 0)] * 2
    # Neither one high note nor middle C and its neighbours are a reason.
    assert _clefs("L", [low, low, [48, 55, 72, 55], low, low]) == [("F", 0)] * 5
    assert _clefs("L", [low, [60, 64, 60, 64], [60, 57, 60, 64], low]) == [("F", 0)] * 4
    assert _clefs("R", [high, [45, 48, 52, 48], [43, 47, 50, 47], [45, 48, 52, 48], high]) == \
        [("G", 0)] + [("F", 0)] * 3 + [("G", 0)]


def test_an_octave_line_cuts_no_tie():
    high = [[88, 91, 96], [91, 88, 91, 96], [96, 91, 88, 84], [60, 64, 67, 72]]
    beats = [5, 6, 7]                                       # after a note that is held over the bar line
    notes = [_n(midi, beat, 1) for beat, midi in zip([0, 1, 2], [72, 76, 79])] + [_n(84, 3, 2)]
    notes += [_n(midi, beat, 1) for beat, midi in zip(beats, high[0])]
    notes += [_n(midi, 4 * bar + beat, 1) for bar, midis in enumerate(high[1:], start=2) for beat, midi in enumerate(midis)]
    measures = build_score(notes, _meter(5), Key(0, False)).measures
    lines = [measure.octaves[1] for measure in measures]
    assert lines[1:] == [1, 1, 1, 0]
    for before, measure in zip(lines, measures[1:]):
        if measure.octaves[1] != before:
            assert not any(seg.tie_in for seg in measure.staves[1] if seg.start == 0)


@pytest.mark.parametrize("song", ["waltz", "ballad", "six_eight"])
def test_a_first_note_a_hair_early_opens_the_first_bar(song):
    notes = synth.as_notes(getattr(synth, song)(80))
    first = min(n.start for n in notes)
    for n in notes:
        n.start -= 0.02 if n.start < first + 0.03 else 0.0
    score = build_score(notes, analyse_meter(notes), detect_key(notes))
    assert any(not seg.is_rest for bar in score.measures[0].staves.values() for seg in bar)


# ---------------------------------------------------------------------------
# Loudness and pedal
# ---------------------------------------------------------------------------

def _tune(levels: list[float], ring: float = 0.0, seed: int = 0) -> list[Note]:
    """Four quarters over two in the bass for each level, struck a little unevenly."""
    rng = random.Random(seed)
    notes = []
    for bar, level in enumerate(levels):
        loud = [int(level + rng.uniform(-4, 4)) for _ in range(5)]
        notes += [_n(72 + 2 * (i % 3), 4 * bar + i, 1, velocity=loud[i], ring=ring) for i in range(4)]
        notes += [_n(midi + bar % 2, 4 * bar + i, 1, "L", velocity=loud[4], ring=ring)
                  for i, midi in enumerate((48, 55))]
    return notes


def _directions(notes: list[Note], **more) -> list[tuple[int, int, str, str]]:
    """The marks beside the notes: (bar, tick, what, which), in the order they are written."""
    bars = round(max(n.end for n in notes) / 2)
    xml = score_to_musicxml(build_score(notes, _meter(bars), Key(0, False), **more))
    found = []
    for bar, measure in enumerate(ET.fromstring(xml.split("\n", 2)[2]).iter("measure"), start=1):
        tick = 0
        for part in measure:
            length = int(part.findtext("duration", "0"))
            if part.tag == "backup":
                tick -= length
            elif part.tag == "forward" or part.tag == "note" and part.find("chord") is None:
                tick += length
            elif part.tag == "direction":
                mark = part.find("direction-type")[0]
                found.append((bar, tick, mark.tag, mark[0].tag if mark.tag == "dynamics" else mark.get("type", "")))
    return [mark for mark in found if mark[2] != "metronome"]


def test_loudness_is_written_where_it_changes_and_stays():
    soft_then_loud = _tune([62] * 8 + [95] * 8)
    assert _directions(soft_then_loud, dynamics=True) == [(1, 0, "dynamics", "mp"), (9, 0, "dynamics", "f")]
    assert _directions(soft_then_loud) == []                                    # only when asked for
    # One loud bar is an accent, and small differences are only a pianist's hand.
    assert _directions(_tune([62] * 6 + [95] + [62] * 6), dynamics=True) == [(1, 0, "dynamics", "mp")]
    assert _directions(_tune([76, 81, 74, 79] * 4), dynamics=True) == [(1, 0, "dynamics", "mf")]


def test_the_first_mark_stands_under_the_first_note():
    notes = [n for n in _tune([62] * 6) if n.start > 2.4]
    assert _directions(notes, dynamics=True) == [(1, 36, "dynamics", "mp")]


def test_a_long_rise_gets_a_hairpin_and_a_sudden_one_does_not():
    rise = _directions(_tune([50] * 6 + [58, 66, 74, 82, 90] + [98] * 6), dynamics=True)
    assert [mark[2:] for mark in rise] == [("dynamics", "p"), ("wedge", "crescendo"), ("wedge", "stop"),
                                           ("dynamics", "f")]
    (_, *_), (first, *_), (last, tick, *_), (arrived, *_) = rise
    assert 5 <= first <= 7 and tick == WHOLE and arrived == last + 1 and 10 <= last <= 12
    fall = _directions(_tune([98] * 6 + [90, 82, 74, 66, 58] + [50] * 6), dynamics=True)
    assert ("wedge", "diminuendo") in [mark[2:] for mark in fall]


def _pedalled(rings: list[float | None]) -> list[tuple[int, int, str]]:
    """The pedal marks (bar, tick, which) when the notes of each bar ring on for so many seconds. None: nothing is struck in it."""
    notes = _tune([80] * len(rings))
    for n in notes:
        n.ring = rings[int((n.start - 1.0) / 2)]
    notes = [n for n in notes if n.ring is not None]
    return [(bar, tick, which) for bar, tick, what, which in _directions(notes, dynamics=True) if what == "pedal"]


def test_the_pedal_is_written_once_for_every_harmony():
    assert _pedalled([2.0] * 4) == [(1, 0, "start"), (2, 0, "change"), (3, 0, "change"), (4, 0, "change"),
                                    (4, WHOLE, "stop")]
    # Where the player does without, there is none, and it goes down anew afterwards.
    assert _pedalled([2.0] * 3 + [0.0] * 3 + [2.0] * 2) == [
        (1, 0, "start"), (2, 0, "change"), (3, 0, "change"), (3, WHOLE, "stop"),
        (7, 0, "start"), (8, 0, "change"), (8, WHOLE, "stop")]
    assert _pedalled([0.0] * 4) == []


def test_a_single_bar_does_not_interrupt_the_pedal():
    assert [bar for bar, _, _ in _pedalled([2.0] * 3 + [0.0] + [2.0] * 3)] == [1, 2, 3, 4, 5, 6, 7, 7]
    assert _pedalled([0.0] * 3 + [2.0] + [0.0] * 3) == []


def test_where_nothing_is_struck_the_pedal_is_not_changed():
    # What was struck in the second bar sounds through the third one. A change would end it.
    assert _pedalled([2.0, 3.0, None, 2.0]) == [(1, 0, "start"), (2, 0, "change"), (4, 0, "change"), (4, WHOLE, "stop")]
    # Here it ends in the third bar, and so does the pedal, until there is something new to hold.
    assert _pedalled([2.0, 1.5, None, None, 2.0]) == [(1, 0, "start"), (2, 0, "change"), (3, WHOLE, "stop"),
                                                      (5, 0, "start"), (5, WHOLE, "stop")]
    # A chord that the fingers hold for two bars has its pedal once.
    held = _tune([80] * 3, ring=2.0) + [_n(60, 12, 8, velocity=80), _n(48, 12, 8, "L", velocity=80)]
    assert [mark for mark in _directions(held, dynamics=True) if mark[2] == "pedal"] == [
        (1, 0, "pedal", "start"), (2, 0, "pedal", "change"), (3, 0, "pedal", "change"), (4, 0, "pedal", "change"),
        (5, WHOLE, "pedal", "stop")]


def test_the_pedal_goes_down_with_the_left_hand():
    notes = [n for n in _tune([80] * 4, ring=2.0) if n.hand == "R" or n.start >= 3.0]
    assert [mark for mark in _directions(notes, dynamics=True) if mark[2] == "pedal"][0] == (2, 0, "pedal", "start")
    late = [n for n in _tune([80] * 4, ring=2.0) if n.hand == "R" or n.start > 1.2]     # from the second beat on
    assert [mark for mark in _directions(late, dynamics=True) if mark[2] == "pedal"][0] == (1, 12, "pedal", "start")


def test_a_video_without_sound_has_no_marks():
    notes = _tune([80] * 6)
    for n in notes:
        n.velocity = 80
    assert _directions(notes, dynamics=True) == []


def test_pedals_and_hairpins_open_and_close(engraved):
    _, xml = engraved
    open_now = {"pedal": False, "wedge": False}
    for mark in ET.fromstring(xml.split("\n", 2)[2]).iterfind(".//direction-type/*"):
        if mark.tag in open_now:
            kind = mark.get("type")
            assert open_now[mark.tag] == (kind in ("stop", "change"))
            open_now[mark.tag] = kind != "stop"
    assert not any(open_now.values())


# ---------------------------------------------------------------------------
# A file that MuseScore and Finale accept
# ---------------------------------------------------------------------------

#: The order of what stands inside each element, from the MusicXML schema.
ORDER = {
    "note": ["chord", "pitch", "rest", "duration", "tie", "voice", "type", "dot", "accidental", "time-modification",
             "stem", "notehead", "staff", "beam", "notations", "lyric"],
    "rest": ["display-step", "display-octave"],
    "direction": ["direction-type", "offset", "voice", "staff", "sound"],
    "harmony": ["root", "kind", "bass", "degree", "offset", "staff"],
    "forward": ["duration", "voice", "staff"],
    "attributes": ["divisions", "key", "time", "staves", "clef"],
}


def test_elements_come_in_the_order_of_the_schema(engraved):
    _, xml = engraved
    for element in ET.fromstring(xml.split("\n", 2)[2]).iter():
        order = ORDER.get(element.tag)
        if order:
            places = [order.index(child.tag) for child in element]
            assert places == sorted(places)
        if element.tag == "rest":
            assert len(element) in (0, 2) and not (len(element) and element.get("measure"))
