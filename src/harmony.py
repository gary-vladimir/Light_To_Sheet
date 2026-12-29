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
_EVEN = 0.25                 # in music with a key, some of the twelve notes are hardly ever played


def detect_key(notes: list[Note], fifths: int | None = None) -> Key:
    """Estimate the key from how long each pitch class sounds.

    Two things are weighed: how well the distribution matches the profile of
    a key (Krumhansl and Schmuckler's method), and how much of the music
    falls outside that key's scale. The second settles close calls between
    neighbouring keys — a piece in D with plenty of A and E in it profiles
    much like A major, but its G naturals do not belong there. With
    ``fifths`` the signature is given and only major or minor is decided.
    """
    weight = np.zeros(12)
    for n in notes:
        weight[n.midi % 12] += min(max(n.duration, 0.05), 2.0)
    if np.ptp(weight) <= _EVEN * weight.max():
        # No notes, or a chromatic scale: no key fits it any better than the others.
        return Key(fifths or 0, False, 0.0)
    share = weight / weight.sum()

    scores = []
    for tonic in range(12):
        for minor, profile, scale in ((False, _MAJOR, _MAJOR_SCALE), (True, _MINOR, _MINOR_SCALE)):
            r = float(np.corrcoef(weight, np.roll(profile, tonic))[0, 1])
            foreign = 1.0 - float(sum(share[(tonic + step) % 12] for step in scale))
            scores.append((r - _FOREIGN_NOTE_COST * foreign, tonic, minor))
    if fifths is not None:
        scores = [s for s in scores if _FIFTHS[(s[1] + 3) % 12 if s[2] else s[1]] == fifths] or scores
    scores.sort(reverse=True)
    best, tonic, minor = scores[0]
    runner_up = scores[1][0]
    major_tonic = (tonic + 3) % 12 if minor else tonic
    return Key(fifths=_FIFTHS[major_tonic], minor=minor,
               confidence=float(np.clip(best - runner_up, 0.0, 1.0)))


_CHANGE_COST = 1.6           # bars of plainly foreign notes a change of key must explain
_MIN_KEY_BARS = 8            # a shorter excursion is a passing colour, not a new key


def key_regions(notes: list[Note], bar_of: np.ndarray, n_bars: int) -> list[tuple[int, Key]]:
    """The key signatures of a piece, as ``(first bar, key)`` pairs.

    Most pieces have one. A song that moves up for its last chorus has two,
    and with a single signature the whole chorus is littered with
    accidentals. The bars are divided so that as few notes as possible fall
    outside the signature in force, where every change has a price: it must
    be paid for by a good stretch of music that the old signature gets wrong.

    ``bar_of`` gives the bar each note starts in.
    """
    whole = detect_key(notes)
    if n_bars < 2 * _MIN_KEY_BARS or not notes:
        return [(0, whole)]
    weight = np.zeros((n_bars, 12))
    for n, bar in zip(notes, bar_of):
        weight[int(np.clip(bar, 0, n_bars - 1)), n.midi % 12] += min(max(n.duration, 0.05), 2.0)
    total = weight.sum(axis=1, keepdims=True)
    share = np.divide(weight, total, out=np.zeros_like(weight), where=total > 0)

    signatures = list(range(-5, 7))
    cost = np.zeros((n_bars, 12))
    for s, fifths in enumerate(signatures):
        tonic = (7 * fifths) % 12
        price = np.ones(12)
        price[[(tonic + step) % 12 for step in _MAJOR_SCALE]] = 0.0
        price[(tonic + 8) % 12] = 0.6                    # the relative minor's leading tone
        # A faint pull towards the tonic triad settles stretches that fit two signatures.
        price[[tonic, (tonic + 4) % 12, (tonic + 7) % 12]] -= 0.04
        cost[:, s] = share @ price * 6.0

    # Cheapest way through the bars, a change allowed at any bar line.
    change = _CHANGE_COST * (1 - np.eye(12))
    running = cost[0].copy()
    back = np.zeros((n_bars, 12), dtype=int)
    for b in range(1, n_bars):
        options = running[:, None] + change
        back[b] = options.argmin(axis=0)
        running = options.min(axis=0) + cost[b]
    path = [int(running.argmin())]
    for b in range(n_bars - 1, 0, -1):
        path.append(int(back[b, path[-1]]))
    path.reverse()

    starts = [0] + [b for b in range(1, n_bars) if path[b] != path[b - 1]] + [n_bars]
    regions = [[a, b, path[a]] for a, b in zip(starts, starts[1:])]
    # Take back excursions that are too short, giving them to the longer neighbour.
    while len(regions) > 1:
        i = min(range(len(regions)), key=lambda k: regions[k][1] - regions[k][0])
        if regions[i][1] - regions[i][0] >= _MIN_KEY_BARS:
            break
        near = [k for k in (i - 1, i + 1) if 0 <= k < len(regions)]
        host = max(near, key=lambda k: regions[k][1] - regions[k][0])
        regions[host][0] = min(regions[host][0], regions[i][0])
        regions[host][1] = max(regions[host][1], regions[i][1])
        del regions[i]
        merged = [regions[0]]
        for r in regions[1:]:
            if r[2] == merged[-1][2]:
                merged[-1][1] = r[1]
            else:
                merged.append(r)
        regions = merged
    if len(regions) == 1:
        return [(0, whole)]

    bars = np.asarray(bar_of)
    out = []
    for a, b, s in regions:
        members = [n for n, bar in zip(notes, bars) if a <= bar < b]
        found = detect_key(members, fifths=signatures[s])
        out.append((a, found))
    return out


def key_from_fifths(fifths: int, minor: bool = False) -> Key:
    return Key(fifths=int(np.clip(fifths, -7, 7)), minor=minor, confidence=1.0)


# ---------------------------------------------------------------------------
# Chord names
# ---------------------------------------------------------------------------

#: MusicXML kind -> (semitones above the root, how it is written, how readily it is chosen)
_CHORDS: dict[str, tuple[tuple[int, ...], str, float]] = {
    "major": ((0, 4, 7), "", 0.06),
    "minor": ((0, 3, 7), "m", 0.06),
    "dominant": ((0, 4, 7, 10), "7", 0.0),
    "major-seventh": ((0, 4, 7, 11), "maj7", 0.0),
    "minor-seventh": ((0, 3, 7, 10), "m7", 0.0),
    "suspended-fourth": ((0, 5, 7), "sus4", 0.0),
    "suspended-second": ((0, 2, 7), "sus2", 0.0),
    "diminished": ((0, 3, 6), "dim", 0.0),
    "power": ((0, 7), "5", -0.02),
}


@dataclass(frozen=True)
class ChordName:
    root: int                # pitch class
    kind: str                # a MusicXML harmony kind
    bass: int                # pitch class of the lowest note
    fit: float

    @property
    def suffix(self) -> str:
        return _CHORDS[self.kind][1]


def name_chord(weight: np.ndarray, bass: int) -> ChordName | None:
    """The chord a stretch of music spells out, or None when it is not clear.

    ``weight`` is how much each pitch class sounds; ``bass`` the lowest one.
    """
    total = float(weight.sum())
    if total <= 0:
        return None
    share = weight / total
    best: ChordName | None = None
    for kind, (steps, _, ease) in _CHORDS.items():
        for root in range(12):
            tones = [(root + s) % 12 for s in steps]
            present = share[tones]
            if kind != "power" and present[1] < 0.04:
                continue                                  # the note that makes it this chord is missing
            if len(steps) > 3 and present[3] < 0.06:
                continue
            if kind not in ("major", "minor", "power") and present.min() < 0.04:
                continue                                  # colour chords must be spelled out in full
            fit = float(present.sum()) - 0.12 * float(np.sum(present < 0.03)) + ease
            fit += 0.12 if root == bass else (0.03 if bass in tones else -0.1)
            if best is None or fit > best.fit:
                best = ChordName(root, kind, bass, round(fit, 3))
    return best if best is not None and best.fit >= 0.8 else None
