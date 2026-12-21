"""
Write the performance as a Standard MIDI File.

The MIDI keeps the timing exactly as played in the video — nothing is
quantised — but it is laid out against the detected beat: a tempo map bends
MIDI time so that every beat falls on a quarter-note tick. Opened in a DAW or
notation program, the bar lines are where they belong and the feel is intact.

Track 0 holds tempo, time and key signatures; track 1 the right hand; track 2
the left hand. Pure Python, no dependencies.
"""

from __future__ import annotations

import struct

import numpy as np

from .harmony import Key
from .notes import Note
from .rhythm import Meter

PPQ = 480


def _vlq(value: int) -> bytes:
    """MIDI variable-length quantity."""
    value = max(int(value), 0)
    out = [value & 0x7F]
    value >>= 7
    while value:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    return bytes(reversed(out))


def _track(events: list[tuple[int, int, bytes]]) -> bytes:
    """Encode ``(tick, order, data)`` events as an MTrk chunk."""
    events.sort(key=lambda e: (e[0], e[1]))
    body = bytearray()
    previous = 0
    for tick, _, data in events:
        body += _vlq(tick - previous) + data
        previous = tick
    body += b"\x00\xff\x2f\x00"
    return b"MTrk" + struct.pack(">I", len(body)) + bytes(body)


def _meta(kind: int, payload: bytes) -> bytes:
    return bytes([0xFF, kind]) + _vlq(len(payload)) + payload


def notes_to_midi(notes: list[Note], meter: Meter, key: Key, title: str = "",
                  keys: list[tuple[int, Key]] | None = None) -> bytes:
    """Return the bytes of a format-1 MIDI file.

    ``keys`` lists changes of key signature as ``(first bar, key)``.
    """
    # One notated beat is a quarter (480 ticks) or, in compound time, a
    # dotted quarter (720 ticks).
    beat_ticks = PPQ * 3 // 2 if meter.compound else PPQ
    origin = meter.downbeat

    def tick(seconds: float) -> int:
        return max(int(round((float(meter.position(seconds)) - origin) * beat_ticks)), 0)

    numerator, denominator = meter.time_signature
    conductor: list[tuple[int, int, bytes]] = [
        (0, 0, _meta(0x03, (title or "Light to Sheet").encode("utf-8")[:120])),
        (0, 1, _meta(0x58, bytes([numerator, int(np.log2(denominator)),
                                  36 if meter.compound else 24, 8]))),
    ]
    for bar, k in keys or [(0, key)]:
        conductor.append((bar * meter.beats_per_bar * beat_ticks, 2,
                          _meta(0x59, bytes([meter_key_byte(k), 1 if k.minor else 0]))))
    # Tempo map: one event per beat whose length differs from the last.
    last = None
    for i in range(origin, len(meter.beats) - 1):
        seconds = float(meter.beats[i + 1] - meter.beats[i])
        micro = int(round(seconds * 1_000_000 * PPQ / beat_ticks))
        micro = int(np.clip(micro, 1, 0xFFFFFF))
        if last is None or abs(micro - last) > 0.004 * last:
            conductor.append(((i - origin) * beat_ticks, 3, _meta(0x51, micro.to_bytes(3, "big"))))
            last = micro

    chunks = [_track(conductor)]
    for channel, (hand, name) in enumerate((("R", "Right hand"), ("L", "Left hand"))):
        events: list[tuple[int, int, bytes]] = [
            (0, 0, _meta(0x03, name.encode())),
            (0, 1, bytes([0xC0 | channel, 0])),          # acoustic grand piano
        ]
        for n in notes:
            if n.hand != hand or not 0 <= n.midi <= 127:
                continue
            on = tick(n.start)
            off = max(tick(n.end), on + 1)
            velocity = int(np.clip(n.velocity, 1, 127))
            events.append((on, 3, bytes([0x90 | channel, n.midi, velocity])))
            events.append((off, 2, bytes([0x80 | channel, n.midi, 0])))
        chunks.append(_track(events))

    header = b"MThd" + struct.pack(">IHHH", 6, 1, len(chunks), PPQ)
    return header + b"".join(chunks)


def meter_key_byte(key: Key) -> int:
    """Key signature as MIDI wants it: sharps positive, flats two's-complement."""
    return key.fifths & 0xFF
