"""
Fingering, held against what teachers write.

Scales and arpeggios are the standard ones, as in the fingering charts of the
University of Miami (cs.miami.edu/home/burt/music/finger-charts.html) and in
Robert Kelley's tables (robertkelleyphd.com, "Scale Fingerings" and "Arpeggio
Fingerings"); triads as in any method: 1-3-5 and 1-2-5 for the right hand,
5-3-1 and 5-2-1 for the left.

A fingering is written with the lowest note of the line first, one figure per
note. Brackets hold what is as good: beyond the last passing of the thumb
nothing binds the finger any more, and there the books differ too.
"""

from __future__ import annotations

import re
import time
import xml.etree.ElementTree as ET
from types import SimpleNamespace

import numpy as np
import pytest

from src.fingering import finger_notes
from src.harmony import Key
from src.musicxml import score_to_musicxml
from src.pipeline import Settings, interpret
from tests.synth import as_notes, demo_song

MAJOR, MINOR = (0, 2, 4, 5, 7, 9, 11), (0, 2, 3, 5, 7, 8, 11)       # the minor scale is the harmonic one
PITCH = {"C": 0, "Db": 1, "C#": 1, "D": 2, "Eb": 3, "E": 4, "F": 5, "Gb": 6, "F#": 6, "G": 7, "G#": 8, "Ab": 8, "A": 9, "Bb": 10, "B": 11}
FIFTHS = {"C": 0, "G": 1, "D": 2, "A": 3, "E": 4, "B": 5, "F": -1, "Bb": -2, "Eb": -3, "Ab": -4, "Db": -5, "Gb": -6, "F#": 6, "C#": 7, "G#": 8}

#: Two octaves: (keys, right hand, left hand).
SCALES = {
    MAJOR: [
        ("C G D A E", "123123412312345", "543213214321321"),
        ("B", "123123412312345", "432143213214321"),
        ("F", "12341231234123[45]", "543213214321321"),
        ("Bb", "[234]12312341231234", "32143213214321[234]"),
        ("Eb", "[234]1234123123412[234]", "32143213214321[234]"),
        ("Ab", "[23][34]123123412312[234]", "32143213214321[234]"),
        ("Db", "[23][34]123412312341[234]", "32143213214321[234]"),
        ("Gb", "23412312341231[234]", "43213214321321[234]"),
    ],
    MINOR: [
        ("A E D G C", "123123412312345", "543213214321321"),
        ("B", "123123412312345", "432143213214321"),
        ("F", "12341231234123[45]", "543213214321321"),
        ("F#", "[23][34]123123412312[234]", "43213214321321[234]"),
        ("C# G#", "[23][34]123123412312[234]", "32143213214321[234]"),
        ("Eb", "[234]1234123123412[234]", "[234]14321321432132"),
        ("Bb", "[234]12312341231234", "[234]13214321321432"),
    ],
}


def line(notes, hand, beat=.2):
    """One note after the other; a tuple is a chord, and (pitch, start, end) in beats is timed by hand."""
    out = []
    for i, what in enumerate(notes):
        timed = isinstance(what, tuple) and any(isinstance(v, float) for v in what)
        pitches, start, end = ((what[0],), what[1], what[2]) if timed else (what if isinstance(what, tuple) else (what,), i, i + 1)
        out += [SimpleNamespace(id=(i, p), midi=p, start=1 + start * beat, end=1 + end * beat, hand=hand) for p in pitches]
    return out


def fingering(notes, hand, key=None, **timing):
    """The fingers as text, "123", with the notes of a chord joined: "135 125"."""
    played = line(notes, hand, **timing)
    fingers = finger_notes(played, key)
    chords: dict = {}
    for n in sorted(played, key=lambda n: n.midi):
        chords.setdefault(n.id[0], []).append(str(fingers.get(n.id, 0)))
    texts = ["".join(chords[i]) for i in range(len(notes))]
    return (" " if any(len(t) > 1 for t in texts) else "").join(texts)


def backwards(text):
    return "".join(reversed(re.findall(r"\[\d+]|\d", text)))


def fits(found, wanted):
    return re.fullmatch(wanted, found) is not None


@pytest.mark.parametrize("hand", ["right", "left"])
@pytest.mark.parametrize("mode", ["major", "minor"])
def test_scales(mode, hand):
    steps = MAJOR if mode == "major" else MINOR
    for names, right, left in SCALES[steps]:
        for name in names.split():
            low = (54 if hand == "right" else 36) + (PITCH[name] - 6) % 12
            up = [low + 12 * octave + step for octave in range(2) for step in steps] + [low + 24]
            wanted, key = right if hand == "right" else left, Key(FIFTHS[name] - (3 if mode == "minor" else 0), mode == "minor")
            side = hand[0].upper()
            assert fits(fingering(up, side, key), wanted), f"{name} {mode} up"
            assert fits(fingering(up[::-1], side, key), backwards(wanted)), f"{name} {mode} down"
