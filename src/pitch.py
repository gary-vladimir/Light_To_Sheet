"""Small pitch helpers shared across the engine."""

from __future__ import annotations

import re

_SHARP_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
_BLACK_PITCH_CLASSES = frozenset((1, 3, 6, 8, 10))

PIANO_LOW = 21    # A0
PIANO_HIGH = 108  # C8


def midi_name(midi: int) -> str:
    """``60 -> "C4"``, ``61 -> "C#4"`` (scientific pitch, sharps)."""
    return f"{_SHARP_NAMES[midi % 12]}{midi // 12 - 1}"


def midi_of(name: str) -> int | None:
    """``"C4" -> 60``, ``"F#3" -> 54``, ``"Bb2" -> 46``; None for anything else."""
    match = re.fullmatch(r"\s*([A-Ga-g])([#b]?)(-?\d)\s*", name)
    if not match:
        return None
    letter, accidental, octave = match.groups()
    return _SHARP_NAMES.index(letter.upper()) + {"#": 1, "b": -1, "": 0}[accidental] + 12 * (int(octave) + 1)


def is_black(midi: int) -> bool:
    return midi % 12 in _BLACK_PITCH_CLASSES
