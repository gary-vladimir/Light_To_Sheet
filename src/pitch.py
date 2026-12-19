"""Small pitch helpers shared across the engine."""

from __future__ import annotations

_SHARP_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
_BLACK_PITCH_CLASSES = frozenset((1, 3, 6, 8, 10))

PIANO_LOW = 21    # A0
PIANO_HIGH = 108  # C8


def midi_name(midi: int) -> str:
    """``60 -> "C4"``, ``61 -> "C#4"`` (scientific pitch, sharps)."""
    return f"{_SHARP_NAMES[midi % 12]}{midi // 12 - 1}"


def is_black(midi: int) -> bool:
    return midi % 12 in _BLACK_PITCH_CLASSES
