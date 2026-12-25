"""
Fingering, held against what teachers write.

Scales and arpeggios are the standard ones, as in the fingering charts of the
University of Miami (cs.miami.edu/home/burt/music/finger-charts.html) and in
Robert Kelley's tables (robertkelleyphd.com, "Scale Fingerings" and "Arpeggio
Fingerings"); triads as in any method: 1-3-5 and 1-2-5 for the right hand,
5-3-1 and 5-2-1 for the left.

A fingering is one figure per note, chords with the lowest note first. Brackets
hold what is as good: before the first and beyond the last passing of the thumb
nothing binds a finger, and there the books differ too.
"""

from __future__ import annotations

import re
import time
import xml.etree.ElementTree as ET
from types import SimpleNamespace

import pytest

from src.corrections import FIRST_ADDED, Edits
from src.fingering import finger_notes
from src.harmony import Key
from src.musicxml import score_to_musicxml
from src.notes import Note
from src.pipeline import Settings, interpret
from tests.synth import as_notes, demo_song

STEPS = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
#: The key signature of a major scale, by its key note.
FIFTHS = {"C": 0, "G": 1, "D": 2, "A": 3, "E": 4, "B": 5, "F": -1, "Bb": -2, "Eb": -3, "Ab": -4, "Db": -5, "Gb": -6,
          "F#": 6, "C#": 7, "G#": 8}


def pitch(name: str) -> int:
    """"C4" -> 60; without an octave, "C" -> 0."""
    letter, accidental, octave = re.fullmatch(r"([A-G])([#b]?)(\d?)", name).groups()
    return STEPS[letter] + {"#": 1, "b": -1, "": 0}[accidental] + (12 * (int(octave) + 1) if octave else 0)


def play(what: str | list[list[int]], hand: str, beat: float = .2, key: Key | None = None) -> str:
    """The fingers for some music: "C4 E4 G4" one after the other, "C4+E4" together. They come back alike: "123", "13 24"."""
    groups = [[pitch(name) for name in group.split("+")] for group in what.split()] if isinstance(what, str) else what
    notes = [SimpleNamespace(id=(i, midi), midi=midi, start=i * beat, end=(i + 1) * beat, hand=hand)
             for i, group in enumerate(groups) for midi in group]
    fingers = finger_notes(notes, key)
    texts = ["".join(str(fingers.get((i, midi), 0)) for midi in sorted(group)) for i, group in enumerate(groups)]
    return (" " if any(len(group) > 1 for group in groups) else "").join(texts)


def check(found: str, wanted: str) -> None:
    assert re.fullmatch(wanted, found), f"{found}, not {wanted}"


def check_both_ways(notes: list[int], hand: str, wanted: str, key: Key | None = None) -> None:
    line = [[note] for note in notes]
    check(play(line, hand, key=key), wanted)
    check(play(line[::-1], hand, key=key), "".join(reversed(re.findall(r"\[\d+]|\d", wanted))))


# ---- scales and arpeggios -------------------------------------------------
MAJOR, MINOR = (0, 2, 4, 5, 7, 9, 11), (0, 2, 3, 5, 7, 8, 11)       # the minor scale is the harmonic one
#: Two octaves: key notes, right hand, left hand.
SCALES = [
    ("C G D A E", MAJOR, "123123412312345", "543213214321321"),
    ("B", MAJOR, "123123412312345", "[45]32143213214321"),             # the books begin with 4, which nothing asks for here
    ("F", MAJOR, "123412312341234", "543213214321321"),
    ("Bb", MAJOR, "[234]12312341231234", "32143213214321[234]"),
    ("Eb", MAJOR, "[234]1234123123412[23]", "32143213214321[234]"),
    ("Ab", MAJOR, "[23][34]123123412312[23]", "32143213214321[234]"),
    ("Db", MAJOR, "[23][34]123412312341[234]", "32143213214321[234]"),
    ("Gb", MAJOR, "23412312341231[234]", "43213214321321[234]"),
    ("A E D G C", MINOR, "123123412312345", "543213214321321"),
    ("B", MINOR, "123123412312345", "432143213214321"),
    ("F", MINOR, "123412312341234", "543213214321321"),
    ("F#", MINOR, "[23][34]123123412312[23]", "43213214321321[234]"),
    ("C# G#", MINOR, "[23][34]123123412312[23]", "32143213214321[234]"),
    ("Eb", MINOR, "[234]1234123123412[23]", "[234]14321321432132"),
    ("Bb", MINOR, "[234]12312341231234", "[234]13214321321432"),
]


@pytest.mark.parametrize("name, steps, right, left", [
    pytest.param(name, steps, right, left, id=name + ("m" if steps is MINOR else ""))
    for names, steps, right, left in SCALES for name in names.split()])
def test_scales(name, steps, right, left):
    key = Key(FIFTHS[name] - (3 if steps is MINOR else 0), steps is MINOR)
    for hand, wanted, lowest in (("R", right, 58), ("L", left, 34)):
        start = lowest + (pitch(name) - lowest) % 12
        check_both_ways([start + 12 * octave + step for octave in (0, 1) for step in steps] + [start + 24], hand, wanted, key)


THIRD_MAJOR, THIRD_MINOR = (0, 4, 7), (0, 3, 7)
#: Two octaves from the root, the third and the fifth: roots, right and left hand for each.
ARPEGGIOS = [
    ("C F G", THIRD_MAJOR, ("1231235", "5421421"), ("1241245", "5421421"), ("1241245", "5321321")),
    ("A D E", THIRD_MINOR, ("1231235", "5421421"), ("1241245", "5421421"), ("1241245", "5321321")),
    ("A D E", THIRD_MAJOR, ("1231235", "5321321"), ("[234]12412[45]", "[34]21321[234]"), ("1241245", "5321321")),
    ("C F G", THIRD_MINOR, ("1231235", "5421421"), ("[234]12312[34]", "[45]21421[234]"), ("1231235", "5321321")),
    ("Ab Db Eb", THIRD_MAJOR, ("[234]12412[45]", "[234]14214[234]"), ("1241245", "5421421"), ("[23][34]1241[234]", "[45]21421[234]")),
    ("C# F# G#", THIRD_MINOR, ("[234]12412[45]", "[234]14214[234]"), ("1241245", "5421421"), ("[23][34]1241[234]", "[45]21421[234]")),
    ("B", THIRD_MAJOR, ("1231235", "5321321"), ("[23][34]1231[234]", "[34]21321[234]"), ("[234]12312[34]", "[234]13213[23]")),
    ("B", THIRD_MINOR, ("1231235", "5421421"), ("1241245", "5421421"), ("[234]12312[34]", "[45]21421[234]")),
    ("Bb", THIRD_MAJOR, ("[234]12412[45]", "[34]21321[234]"), ("1241245", "5421421"), ("1241245", "5321321")),
    ("Bb", THIRD_MINOR, ("[23][34]1231[234]", "[34]21321[234]"), ("[234]12312[34]", "[234]13213[23]"), ("1231235", "5321321")),
]


@pytest.mark.parametrize("root, chord, wanted", [
    pytest.param(root, chord, wanted, id=root + ("m" if chord is THIRD_MINOR else ""))
    for roots, chord, *wanted in ARPEGGIOS for root in roots.split()])
def test_arpeggios(root, chord, wanted):
    for hand, lowest in (("R", 57), ("L", 33)):
        first = lowest + (pitch(root) - lowest) % 12
        keys = [first + 12 * octave + step for octave in range(3) for step in chord]
        for inversion, both in enumerate(wanted):
            check_both_ways(keys[inversion:inversion + 7], hand, both["RL".index(hand)])


# ---- chords ----------------------------------------------------------------
@pytest.mark.parametrize("chord", [THIRD_MAJOR, THIRD_MINOR], ids=["major", "minor"])
@pytest.mark.parametrize("root", "C Db D Eb E F Gb G Ab A Bb B".split())
def test_triads(root, chord):
    """Each in root position, first and second inversion. Where there is a black key, the longer third may take the place of the second finger."""
    for hand, lowest, wanted in (("R", 57, ("135", "125", "135")), ("L", 45, ("531", "531", "521"))):
        first = lowest + (pitch(root) - lowest) % 12
        for inversion, fingers in enumerate(wanted):
            keys = sorted(first + step + 12 * (i < inversion) for i, step in enumerate(chord))
            if any(key % 12 in (1, 3, 6, 8, 10) for key in keys):
                fingers = fingers.replace("2", "[23]")
            check(play([keys], hand), fingers)


@pytest.mark.parametrize("chords, hand, wanted", [
    ("C4+E4+G4+C5", "R", "1235"),
    ("E4+G4+C5+E5", "R", "1245"),
    ("G4+C5+E5+G5", "R", "12[34]5"),                                  # hands differ, and so do the books
    ("C4+E4+G4+Bb4", "R", "12[34]5"),
    ("C3+E3+G3+Bb3", "L", "5[34]21"),
    ("C4+G4", "R", "15"),
    ("C4+A4", "R", "15"),
    ("C4+B4", "R", "15"),
    ("C4+C5 D4+D5 E4+E5 G4+G5", "R", "15 15 15 15"),
    ("C3+C4 F#2+F#3 Bb2+Bb3", "L", "51 [45]1 [45]1"),
    ("A2+E3 D3+A3 E3+B3 A2+E3 G2+D3 C3+G3", "L", "51 51 51 51 51 51"),
    ("E4+C5 D4+B4 C4+A4 D4+B4 E4+C5 F4+D5 G4+E5", "R", "15 15 15 15 15 15 15"),
    ("C4+E4 D4+F4 E4+G4 D4+F4 C4+E4", "R", "13 24 35 24 13"),         # thirds without moving the hand
    ("C3+E3 D3+F3 E3+G3 D3+F3 C3+E3", "L", "53 42 31 42 53"),
    ("C4+E4+G4 C4+F4+A4 C4+E4+G4 B3+F4+G4 C4+E4+G4", "R", "135 135 135 145 135"),       # the primary chords
    ("C3+E3+G3 C3+F3+A3 C3+E3+G3 B2+F3+G3 C3+E3+G3", "L", "531 521 531 521 531"),
    ("C2+C3 F2+F3 G2+G3 C2+C3", "L", "51 51 51 51"),
    # a bass note and its chord, without moving the hand
    ("C3 E3+G3 E3+G3 C3 E3+G3 E3+G3", "L", "5 31 31 5 31 31"),
    ("C3 E3+G3+C4 E3+G3+C4 C3 E3+G3+C4 E3+G3+C4", "L", "5 [34]21 [34]21 5 [34]21 [34]21"),
    ("G3 B3+D4+F#4 B3+D4+F#4 G3 B3+D4+F#4 B3+D4+F#4", "L", "5 [34]21 [34]21 5 [34]21 [34]21"),
])
def test_chords(chords, hand, wanted):
    check(play(chords, hand, beat=.5), wanted)


# ---- melodies and accompaniments --------------------------------------------
@pytest.mark.parametrize("notes, hand, wanted", [
    # five fingers, one for each key
    ("C4 D4 E4 F4 G4 F4 E4 D4 C4", "R", "123454321"),
    ("C3 D3 E3 F3 G3 F3 E3 D3 C3", "L", "543212345"),
    ("D4 E4 F#4 G4 A4 G4 F#4 E4 D4", "R", "123454321"),
    ("D3 E3 F3 G3 A3 G3 F3 E3 D3", "L", "543212345"),
    ("E4 F#4 G#4 A4 B4 A4 G#4 F#4 E4", "R", "123454321"),
    ("C4 E4 D4 F4 E4 G4 F4 D4 C4", "R", "132435421"),
    ("E4 E4 F4 G4 G4 F4 E4 D4 C4 C4 D4 E4 E4 D4 D4", "R", "334554321123322"),                # Ode to Joy
    ("E3 E3 F3 G3 G3 F3 E3 D3 C3 C3 D3 E3 E3 D3 D3", "L", "332112345543344"),
    # out of the five keys and back
    ("D5 G4 A4 B4 C5 D5 G4 G4", "R", "51234511"),                                            # Minuet in G
    ("E5 D#5 E5 D#5 E5 B4 D5 C5 A4", "R", "[45][34][45][34][45][12]431"),                    # Für Elise
    ("C4 E4 A4 B4", "R", "1245"),
    ("A2 E3 A3", "L", "521"),
    ("C4 C#4 D4 D#4 E4 F4 F#4 G4 G#4 A4 A#4 B4 C5", "R", "[12]3131231313[14][125]"),         # in semitones
    ("C5 B4 A#4 A4 G#4 G4 F#4 F4 E4 D#4 D4 C#4 C4", "R", "[125][14]3131321313[12]"),
    # Alberti basses and other broken chords
    ("C3 G3 E3 G3 " * 4, "L", "5131" * 4),
    ("C3 G3 Eb3 G3 " * 4, "L", "5131" * 4),
    ("C3 A3 F3 A3 " * 4, "L", "5121" * 4),
    ("B2 G3 F3 G3 " * 4, "L", "5121" * 4),
    ("C4 E4 G4 E4 " * 3, "R", "1353" * 3),
    ("E4 G4 C5 G4 " * 3, "R", "1252" * 3),
    ("C3 E3 G3 E3 " * 3, "L", "5313" * 3),
    ("G2 C3 E3 C3 " * 3, "L", "5212" * 3),
    ("C4 E4 G4 C5 G4 E4 C4", "R", "1235321"),
    ("C2 G2 C3 G2 " * 3, "L", "5212" * 3),
    ("C2 G2 E3 G2 " * 3, "L", "5212" * 3),
    # the same finger for a note that is repeated, thumb and little finger for octaves
    ("G4 " * 8, "R", r"(\d)\1{7}"),
    ("C3 " * 8, "L", r"(\d)\1{7}"),
    ("C4 C5 C4 C5 D4 D5 D4 D5", "R", "15151515"),
    ("C2 C3 C2 C3 F2 F3 F2 F3", "L", "51515151"),
])
def test_lines(notes, hand, wanted):
    check(play(notes, hand), wanted)


def test_where_it_differs_from_the_books():
    """Root, fifth, octave and tenth, up and down. The books pass the thumb, 5 2 1 2 1 2. Here the hand
    opens and rolls over the keys, as many pianists do; it is a stretch for a small hand."""
    assert play("C2 G2 C3 E3 C3 G2 " * 3, "L").startswith("532123" * 2)


# ---- what one hand can do ------------------------------------------------------
def voices(hand: str, *parts: tuple[str, float, float]) -> list:
    """Notes given one by one: name, start and end in seconds."""
    return [SimpleNamespace(id=i, midi=pitch(name), start=start, end=end, hand=hand) for i, (name, start, end) in enumerate(parts)]


def test_a_held_note_keeps_its_finger():
    """A bass note under moving ones, a melody note over them: the others play around the finger that stays."""
    moving = [(name, .3 * (i + 1), .3 * (i + 2)) for i, name in enumerate("E3 G3 E3 G3 E3".split())]
    assert list(finger_notes(voices("L", ("C3", 0, 1.9), *moving)).values()) == [5, 3, 1, 3, 1, 3]
    moving = [(name, .3 * (i + 1), .3 * (i + 2)) for i, name in enumerate("C4 D4 E4 D4 C4".split())]
    assert list(finger_notes(voices("R", ("G4", 0, 1.9), *moving)).values()) == [5, 1, 2, 3, 2, 1]


def test_no_finger_is_in_two_places():
    """Through a whole piece: one key to a finger at any time, and the fingers of a chord in the order of the keys."""
    notes = as_notes(demo_song(seconds=60))
    for i, note in enumerate(notes):
        note.id = i
    fingers = finger_notes(notes)
    assert len(fingers) > .97 * len(notes)
    for hand in "LR":
        mine = sorted((n for n in notes if n.hand == hand and n.id in fingers), key=lambda n: n.start)
        for i, a in enumerate(mine):
            together = [b for b in mine[i + 1:i + 12] if b.start - a.start < .03 and b.midi != a.midi]
            for b in together:
                up = (b.midi > a.midi) == (hand == "R")
                assert (fingers[b.id] > fingers[a.id]) == up, (a, b)


def test_what_no_hand_can_play_has_no_number():
    """Six keys at once, or two octaves: what fits is fingered, the rest is left to the reader."""
    six = finger_notes(voices("R", *((name, 0, 1) for name in "C4 D4 E4 F4 G4 A4".split())))
    assert len(six) == 5 and len(set(six.values())) == 5
    wide = finger_notes(voices("L", *((name, 0, 1) for name in "C2 G2 C3 E4".split())))
    assert len(wide) == 3


def test_time_makes_a_leap_easy():
    """Bass notes far apart: with time between them each gets the strong finger, without time the hand stays in touch."""
    assert play("C2 C3 C2 C3", "L", beat=.15) == "5151"
    slow = play("C2 G2 D2 A2", "L", beat=1.5)
    assert slow.replace("4", "5") == "5151", slow


def test_a_passage_comes_back_with_the_same_fingers():
    phrase = "E4 G4 A4 C5 B4 G4 E4 D4 C4 "
    first = "G4 F4 E4 "
    found = play((phrase + first) * 3, "R")
    assert len({found[i:i + 9] for i in (0, 12, 24)}) == 1, found


# ---- in the song ----------------------------------------------------------------
def numbered(notes: list[Note]) -> list[Note]:
    notes = sorted(notes, key=lambda n: (n.start, n.midi))
    for i, note in enumerate(notes):
        note.id = i
    return notes


@pytest.fixture(scope="module")
def songs():
    """One song without and with fingering."""
    return [interpret(numbered(as_notes(demo_song(seconds=40))), Settings(fingering=on)) for on in (False, True)]


def test_switched_off_there_is_none(songs):
    plain, fingered = songs
    assert not any("finger" in n for n in plain.notes_list())
    assert "fingering" not in score_to_musicxml(plain.score)
    # ... and switched on, everything else stays as it was.
    without = re.sub(r"<technical>.*?</technical>", "", score_to_musicxml(fingered.score))
    assert re.sub(r"\s*<notations></notations>", "", without) == score_to_musicxml(plain.score)


def test_numbers_in_the_score(songs):
    """Above the right hand and below the left; the ones a reader needs, and none where a note is only held on."""
    fingers = {n["midi"]: n["finger"] for n in songs[1].notes_list() if "finger" in n}
    assert fingers and set(fingers.values()) <= {1, 2, 3, 4, 5}
    root = ET.fromstring(score_to_musicxml(songs[1].score))
    notes = [n for n in root.iter("note") if n.find("pitch") is not None]
    printed = [n for n in notes if n.find("notations/technical/fingering") is not None]
    assert .1 * len(notes) < len(printed) < .6 * len(notes)
    for note in printed:
        mark = note.find("notations/technical/fingering")
        assert mark.text in "12345"
        assert mark.get("placement") == ("above" if note.findtext("staff") == "1" else "below")
        assert "stop" not in [tie.get("type") for tie in note.findall("tie")]


def test_the_first_note_of_each_hand_has_a_number(songs):
    root = ET.fromstring(score_to_musicxml(songs[1].score))
    for staff in "12":
        first = next(n for n in root.iter("note") if n.find("pitch") is not None and n.findtext("staff") == staff)
        assert first.find("notations/technical/fingering") is not None


def test_a_chord_on_the_page_is_one_grip():
    """However unevenly it was struck. Here the top note of every second chord comes early, and stands above the others all the same."""
    notes = [Note(midi=pitch(name), start=.5 * i + (.06 if i % 2 and name != "Bb5" else 0), end=.5 * i + .45)
             for i in range(16) for name in ("A4", "C5", "F5", "A5", "Bb5")]
    song = interpret(numbered(notes), Settings(fingering=True, split_point=48))
    for i in range(16):
        chord = sorted((n for n in song.notes_list() if abs(n["start"] - .5 * i) < .1), key=lambda n: n["midi"])
        assert [n.get("finger") for n in chord] == [1, 2, 3, 4, 5]


def test_corrected_notes_are_fingered_too():
    """A note written in by hand has its finger, and the others make room for it."""
    notes = numbered(as_notes(demo_song(seconds=20)))
    added = Note(midi=84, start=notes[40].start, end=notes[40].end, hand="R", id=FIRST_ADDED)
    song = interpret(notes, Settings(fingering=True), edits=Edits(added=[added], deleted=frozenset({3})))
    by_id = {n["id"]: n for n in song.notes_list()}
    assert by_id[FIRST_ADDED]["finger"] in (1, 2, 3, 4, 5)
    assert 3 not in by_id


def test_it_is_quick():
    """The page waits for it at every correction. Counted in the processor's time, so that a busy machine doesn't matter."""
    notes = numbered(as_notes(demo_song(seconds=330)))
    assert len(notes) > 2000
    started = time.process_time()
    finger_notes(notes)
    assert time.process_time() - started < 1.0         # about a third of that on a laptop
