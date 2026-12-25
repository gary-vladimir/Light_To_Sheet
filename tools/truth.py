"""
A printed sheet as data, and how close the engine's score comes to it.

A truth file lies next to its video: ``My Song.mp4``, ``My Song.truth.json``.

    {
      "about": "read off the printed sheet",
      "quarters_per_bar": 4,
      "notes": [
        [1, 0,   "E2",  "L"],
        [1, 1.5, "F#4", "R", 2]
      ]
    }

One note is ``[bar, place, pitch, hand, length]``:

- the bar counts from 1; the place is the distance from its bar line in quarter
  notes, so the third beat of 4/4 is 2 and the eighth after it 2.5;
- the pitch is a name (C4 is the middle C; F#4 or Gb4) or a MIDI number;
- the hand is "R" for the upper staff and "L" for the lower one;
- the length may be left out. Given, it is how many quarter notes the note has
  to last on the page at least: 2 for a half note, 4 for a whole one.

A note tied over from the one before isn't struck, so it is left out. Notes in
any order will do. The video needn't keep a steady tempo, but it has to play
what is printed, repeats written out.
"""

from __future__ import annotations

import json
import xml.etree.ElementTree as ET
from collections import Counter, defaultdict
from dataclasses import dataclass

import numpy as np

from src.pitch import midi_name, midi_of

STEP = 0.02             # seconds between the moments a position of the sheet can fall on
NEAR = 0.25             # seconds from a moment at which a note still speaks for it
MATCH = 0.35            # seconds between a note and its place on the sheet, at most
SLOWEST, FASTEST = 3.9, 0.47    # how far the tempo may move from the average, as lengths of a beat
TICKS = 12              # of the engine's score, in a quarter note


@dataclass(frozen=True)
class PrintedNote:
    bar: int
    place: float
    midi: int
    hand: str
    length: float | None = None


@dataclass
class Sheet:
    notes: list[PrintedNote]
    quarters_per_bar: float = 4.0

    def position(self, note: PrintedNote) -> float:
        """Quarter notes from the first bar line."""
        return (note.bar - 1) * self.quarters_per_bar + note.place


def read_sheet(path: str) -> Sheet:
    """Read a truth file. Raises ValueError with the entry that is wrong."""
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict) or not data.get("notes"):
        raise ValueError("no notes in it")
    notes = []
    for entry in data["notes"]:
        try:
            bar, place, pitch, hand = entry[:4]
            length = entry[4] if len(entry) > 4 else None
            midi = midi_of(pitch) if isinstance(pitch, str) else int(pitch)
            if midi is None or hand not in ("L", "R") or bar < 1 or place < 0 or len(entry) > 5:
                raise ValueError
            notes.append(PrintedNote(int(bar), float(place), midi, hand, None if length is None else float(length)))
        except (TypeError, ValueError, KeyError, IndexError):
            raise ValueError(f"not a note: {json.dumps(entry)}") from None
    return Sheet(notes, float(data.get("quarters_per_bar", 4)))


def compare(sheet: Sheet, document: dict, musicxml: str) -> dict:
    """How much of the sheet the engine's score got right, in numbers."""
    played = document["notes"]
    octave = _octave(sheet, played)
    pairs = _match(sheet, played, octave, _follow(sheet, played, octave))
    heads = document["music"]["noteheads"]

    # The place in the bar. The video may have more or fewer bars before the
    # first note than the sheet, so any whole number of bars between them is fine.
    written = {}
    for note_id, bar, _, tick, _, tied in heads:
        if not tied:
            written.setdefault(note_id, (bar, tick / TICKS))
    bars_apart = Counter()
    for i, j in pairs.items():
        bar, place = written.get(played[j]["id"], (None, None))
        if bar is not None and abs(place - sheet.notes[i].place) < 0.02:        # 1.333 will do for a triplet
            bars_apart[bar - sheet.notes[i].bar] += 1

    lengths = _written_lengths(musicxml, heads)
    long_enough: dict[float, list[int]] = {}
    for i, j in pairs.items():
        wanted = sheet.notes[i].length
        if wanted is not None:
            count = long_enough.setdefault(wanted, [0, 0])
            count[0] += lengths.get(played[j]["id"], 0) >= wanted
            count[1] += 1

    taken = set(pairs.values())
    return {
        "notes": len(sheet.notes),
        "found": len(pairs),
        "extra": len(played) - len(pairs),
        "exact": max(bars_apart.values(), default=0),
        "wrong_staff": sum(sheet.notes[i].hand != played[j]["hand"] for i, j in pairs.items()),
        # "2": [notes written long enough, notes of that length found]
        "long_enough": {f"{length:g}": count for length, count in sorted(long_enough.items())},
        "octave": octave,
        "not_found": [[n.bar, midi_name(n.midi), n.place] for i, n in enumerate(sheet.notes) if i not in pairs],
        "extras": [[round(n["start"], 2), midi_name(n["midi"])] for j, n in enumerate(played) if j not in taken],
    }


def _octave(sheet: Sheet, played: list[dict]) -> int:
    """Semitones from the engine's notes to the sheet's: a sheet may be printed octaves away."""
    printed = Counter(n.midi for n in sheet.notes)

    def common(shift: int) -> int:
        return sum((printed & Counter(n["midi"] + shift for n in played)).values())

    return max((0, -12, 12, -24, 24), key=common)


def _follow(sheet: Sheet, played: list[dict], octave: int) -> dict[float, float]:
    """The moment of the video at which every position of the sheet is played.

    Of all ways to walk through the video, the one along which most printed
    notes sound where they should, without rushing or dragging more than needed.
    """
    chords = defaultdict(list)
    for note in sheet.notes:
        chords[sheet.position(note)].append(note.midi)
    positions = sorted(chords)
    first, last = min(n["start"] for n in played), max(n["start"] for n in played)
    beat = max(last - first, STEP) / max(positions[-1] - positions[0], 1e-6)     # seconds, on average

    moments = np.arange(0, last + 1, STEP)
    speaks = {}
    for note in played:
        near = np.maximum(1 - np.abs(moments - note["start"]) / NEAR, 0)
        pitch = note["midi"] + octave
        speaks[pitch] = np.maximum(speaks[pitch], near) if pitch in speaks else near
    silent = np.zeros(len(moments))

    best, steps = None, []
    for k, position in enumerate(positions):
        here = sum((speaks.get(midi, silent) for midi in chords[position]), silent)
        if best is None:
            best = here
            continue
        expected = (position - positions[k - 1]) * beat / STEP
        shortest = max(1, int(FASTEST * expected))
        lags = np.arange(shortest, min(int(SLOWEST * expected) + 1, len(moments) - 1) + 1)
        if len(lags) > 60:                                  # a long pause: no need to try every moment
            lags = np.unique(np.linspace(lags[0], lags[-1], 60).astype(int))
        reached, step = np.full(len(moments), -1e9), np.zeros(len(moments), int)
        for lag in lags:
            value = best[:-lag] - 0.8 * abs(np.log(lag / expected))
            better = value > reached[lag:]
            reached[lag:][better] = value[better]
            step[lag:][better] = lag
        best = reached + here
        steps.append(step)

    at = int(best.argmax())
    times = {positions[-1]: float(moments[at])}
    for k in range(len(positions) - 1, 0, -1):
        at -= steps[k - 1][at]
        times[positions[k - 1]] = float(moments[at])
    return times


def _match(sheet: Sheet, played: list[dict], octave: int, times: dict[float, float]) -> dict[int, int]:
    """Printed note -> played note, one for one, the closest first."""
    by_pitch = defaultdict(list)
    for j, note in enumerate(played):
        by_pitch[note["midi"] + octave].append(j)
    close = []
    for i, note in enumerate(sheet.notes):
        for j in by_pitch[note.midi]:
            apart = abs(played[j]["start"] - times[sheet.position(note)])
            if apart < MATCH:
                close.append((apart, i, j))
    pairs, taken = {}, set()
    for _, i, j in sorted(close):
        if i not in pairs and j not in taken:
            pairs[i] = j
            taken.add(j)
    return pairs


def _written_lengths(musicxml: str, heads: list[list]) -> dict[int, float]:
    """Quarter notes each note lasts on the page, all of its tied heads together."""
    steps = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
    lengths, divisions = {}, 1
    for bar, measure in enumerate(ET.fromstring(musicxml).iter("measure")):
        now = chord = 0
        for element in measure:
            duration = int(element.findtext("duration") or 0)
            if element.tag == "attributes":
                divisions = int(element.findtext("divisions") or divisions)
            elif element.tag == "backup":
                now -= duration
            elif element.tag == "forward":
                now += duration
            elif element.tag == "note" and element.find("grace") is None:
                if element.find("chord") is None:
                    chord, now = now, now + duration
                pitch = element.find("pitch")
                if pitch is not None:
                    midi = (12 * (int(pitch.findtext("octave")) + 1) + steps[pitch.findtext("step")]
                            + int(pitch.findtext("alter") or 0))
                    staff = int(element.findtext("staff") or 1)
                    lengths[bar, staff, chord * TICKS // divisions, midi] = duration / divisions
    out = defaultdict(float)
    for note_id, bar, staff, tick, midi, _ in heads:
        out[note_id] += lengths.get((bar, staff, tick, midi), 0)
    return dict(out)
