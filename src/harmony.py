"""
Key signature and note spelling.

A video only knows keys on a keyboard: the black key between G and A is the
same block whether the music calls it G♯ or A♭. Sheet music has to choose.
The key is estimated from which pitch classes carry the most weight
(Krumhansl–Schmuckler), and each note is then spelled the way that key would
spell it — by picking the name closest to the key on the circle of fifths.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .notes import Note

# Krumhansl–Kessler key profiles: how strongly each scale degree belongs.
_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])

# Major-key tonic pitch class -> number of sharps (+) or flats (-).
_FIFTHS = {0: 0, 7: 1, 2: 2, 9: 3, 4: 4, 11: 5, 6: 6, 1: -5, 8: -4, 3: -3, 10: -2, 5: -1}
_STEPS = "FCGDAEB"
_MAJOR_NAMES = {-6: "G♭", -5: "D♭", -4: "A♭", -3: "E♭", -2: "B♭", -1: "F", 0: "C",
                1: "G", 2: "D", 3: "A", 4: "E", 5: "B", 6: "F♯", 7: "C♯", -7: "C♭"}
_MINOR_NAMES = {-6: "E♭", -5: "B♭", -4: "F", -3: "C", -2: "G", -1: "D", 0: "A",
                1: "E", 2: "B", 3: "F♯", 4: "C♯", 5: "G♯", 6: "D♯", 7: "A♯", -7: "A♭"}


@dataclass(frozen=True)
class Key:
    fifths: int          # -7..7, as written in the key signature
    minor: bool
    confidence: float = 0.0

    @property
    def name(self) -> str:
        table = _MINOR_NAMES if self.minor else _MAJOR_NAMES
        return f"{table.get(self.fifths, '?')} {'minor' if self.minor else 'major'}"

    def spell(self, midi: int) -> tuple[str, int, int]:
        """``(step, alter, octave)`` for a MIDI pitch in this key."""
        # Window of twelve consecutive positions on the line of fifths. Both
        # modes lean towards raised notes (secondary dominants, leading
        # tones); minor keys a step further.
        low = self.fifths - 2 if self.minor else self.fifths - 3
        pc = midi % 12
        for k in range(low, low + 12):
            if (7 * k) % 12 == pc:
                # Never write a double sharp or flat; use the plain enharmonic.
                if (k + 1) // 7 >= 2:
                    k -= 12
                elif (k + 1) // 7 <= -2:
                    k += 12
                step = _STEPS[(k + 1) % 7]
                alter = (k + 1) // 7
                natural = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}[step]
                octave = (midi - natural - alter) // 12 - 1
                return step, alter, octave
        raise AssertionError("every pitch class has a spelling")   # pragma: no cover

    def signature_alter(self, step: str) -> int:
        """Alteration the key signature gives ``step`` (e.g. F -> +1 in G major)."""
        k = _STEPS.index(step) - 1                 # F=-1, C=0 ... B=5
        if self.fifths > 0:
            return 1 if k < self.fifths - 1 else 0
        if self.fifths < 0:
            return -1 if k > 5 + self.fifths else 0
        return 0

    def to_dict(self) -> dict:
        return {"fifths": self.fifths, "minor": self.minor, "name": self.name,
                "confidence": round(self.confidence, 3)}


# Pitch classes (above the tonic) that belong to a key. Minor keys also own
# their raised sixth and seventh, which melodies borrow all the time.
_MAJOR_SCALE = (0, 2, 4, 5, 7, 9, 11)
_MINOR_SCALE = (0, 2, 3, 5, 7, 8, 9, 10, 11)
_FOREIGN_NOTE_COST = 1.0


def detect_key(notes: list[Note]) -> Key:
    """Estimate the key from how long each pitch class sounds.

    Two things are weighed: how well the distribution matches the profile of
    a key (Krumhansl and Schmuckler's method), and how much of the music
    falls outside that key's scale. The second settles close calls between
    neighbouring keys — a piece in D with plenty of A and E in it profiles
    much like A major, but its G naturals do not belong there.
    """
    if not notes:
        return Key(0, False, 0.0)
    weight = np.zeros(12)
    for n in notes:
        weight[n.midi % 12] += min(max(n.duration, 0.05), 2.0)
    if weight.sum() <= 0:
        return Key(0, False, 0.0)
    share = weight / weight.sum()

    scores = []
    for tonic in range(12):
        for minor, profile, scale in ((False, _MAJOR, _MAJOR_SCALE), (True, _MINOR, _MINOR_SCALE)):
            r = float(np.corrcoef(weight, np.roll(profile, tonic))[0, 1])
            foreign = 1.0 - float(sum(share[(tonic + step) % 12] for step in scale))
            scores.append((r - _FOREIGN_NOTE_COST * foreign, tonic, minor))
    scores.sort(reverse=True)
    best, tonic, minor = scores[0]
    runner_up = scores[1][0]
    major_tonic = (tonic + 3) % 12 if minor else tonic
    return Key(fifths=_FIFTHS[major_tonic], minor=minor,
               confidence=float(np.clip(best - runner_up, 0.0, 1.0)))


def key_from_fifths(fifths: int, minor: bool = False) -> Key:
    return Key(fifths=int(np.clip(fifths, -7, 7)), minor=minor, confidence=1.0)
