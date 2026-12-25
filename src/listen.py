"""
Listen to the video for what the picture cannot show.

**Which octave the keyboard is in.**

A picture of a whole piano says which key is which. A picture of part of one
only says which key is a C, not *which* C. The sound does: a struck string
rings at its own pitch and at multiples of it, never below. So for every note
seen on screen we ask, octave by octave, whether something started to sound
at that pitch at that moment. The lowest octave where it did is the real one:
an octave lower there is nothing, and an octave higher there are the
harmonics, but the fundamental underneath gives them away.

**How long notes ring.** A falling block ends when the finger leaves the key.
With the pedal down the note sounds on, and that is what a musician writes:
a half note, not a sixteenth and a row of rests.

**How loud notes are**, so that playback and the MIDI file breathe with the
performance.

The notes themselves are never taken from the sound: the picture shows them
exactly.

In many videos the sound comes a little after the picture, up to a fifth of a
second. So the first thing is to find out how much (``sound_lag``).
"""

from __future__ import annotations

import subprocess
from dataclasses import dataclass

import numpy as np

from .notes import Note
from .video import VideoInfo, run

RATE = 11025                    # samples per second; plenty for fundamentals
MAX_NOTES = 220                 # notes listened to, spread over the piece
_BEFORE = (-0.26, -0.05)        # seconds around a note's start: what already sounded...
_AFTER = (0.03, 0.24)           # ...and what sounds once it is struck
_OCTAVES = (-36, -24, -12, 0, 12, 24, 36)
_RISE_DB = 9.0                  # a pitch starting to sound rises at least this much
_LOWEST_AUDIBLE = 33            # below A1 the fundamental is too weak to go by (as recorded)


@dataclass
class Hearing:
    shift: int                  # semitones to add to the pitches read from the picture
    confidence: float           # 0..1: how clearly this octave beats the others
    notes: int                  # notes that could be judged
    shares: dict[int, float]    # octave shift -> share of the notes heard there first


def load_audio(info: VideoInfo, start: float, duration: float) -> np.ndarray | None:
    """The sound track as mono float samples, or None when there is none."""
    cmd = ["ffmpeg", "-nostdin", "-loglevel", "error", "-ss", f"{max(start, 0.0):.3f}", "-i", info.path,
           "-t", f"{duration:.3f}", "-vn", "-sn", "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"]
    try:
        out = run(cmd, 120)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return None
    samples = np.frombuffer(out.stdout[: len(out.stdout) // 2 * 2], dtype="<i2").astype(np.float32) / 32768.0
    if len(samples) < RATE or float(np.abs(samples).max()) < 1e-3:
        return None                                     # no sound track, or a silent one
    return samples


def _solitary(notes: list[Note]) -> list[Note]:
    """Notes with nothing an octave (or two, or a twelfth) below them ringing.

    The harmonics of a lower note would be mistaken for the note itself.
    """
    ordered = sorted(notes, key=lambda n: n.start)
    out = []
    for i, n in enumerate(ordered):
        clash = False
        for j in range(i - 1, -1, -1):
            if ordered[j].start < n.start - 1.5:
                break
            if n.midi - ordered[j].midi in (12, 19, 24, 28, 31, 36):
                clash = True
                break
        for j in range(i + 1, len(ordered)):
            if clash or ordered[j].start > n.start + _AFTER[1]:
                break
            clash = abs(n.midi - ordered[j].midi) in (12, 19, 24, 28, 31, 36) or ordered[j].midi == n.midi
        if not clash:
            out.append(n)
    return out


def find_octave(samples: np.ndarray, notes: list[Note], start: float) -> Hearing | None:
    """Which octave do these notes sound in? None when it cannot be told.

    ``start`` is what the picture shows, in video time, when the first sample is heard.
    """
    chosen = [n for n in _solitary(notes) if n.start - start > 0.3]
    if len(chosen) > MAX_NOTES:
        chosen = [chosen[int(i)] for i in np.linspace(0, len(chosen) - 1, MAX_NOTES)]

    size = 1 << 14                                      # zero-padded: 0.67 Hz per bin
    freqs = np.fft.rfftfreq(size, 1.0 / RATE)

    def spectrum(t0: float, t1: float) -> np.ndarray | None:
        a, b = int((t0 - start) * RATE), int((t1 - start) * RATE)
        if a < 0 or b > len(samples):
            return None
        piece = samples[a:b]
        return np.abs(np.fft.rfft(piece * np.hanning(len(piece)), size))

    votes = {k: 0 for k in _OCTAVES}
    judged = 0
    for n in chosen:
        before = spectrum(n.start + _BEFORE[0], n.start + _BEFORE[1])
        after = spectrum(n.start + _AFTER[0], n.start + _AFTER[1])
        if before is None or after is None:
            continue
        loudest = float(after.max())
        if loudest < 1e-2:
            continue
        heard = None
        for k in _OCTAVES:                              # from the lowest octave up
            midi = n.midi + k
            if not _LOWEST_AUDIBLE <= midi <= 108:
                continue
            f = 440.0 * 2.0 ** ((midi - 69) / 12.0)
            # Up to a third of a semitone out of tune.
            i0, i1 = np.searchsorted(freqs, (f * 0.981, f * 1.0195))
            level = float(after[i0:i1 + 1].max())
            rise = 20 * np.log10((level + 1e-6) / (float(before[i0:i1 + 1].max()) + 1e-6))
            # It must be a peak of its own, not the skirt of a louder neighbour.
            j0, j1 = np.searchsorted(freqs, (f * 0.93, f * 1.075))
            peak = i0 + int(np.argmax(after[i0:i1 + 1]))
            own = level >= 0.7 * float(after[j0:j1 + 1].max()) and i0 < peak < i1
            if rise >= _RISE_DB and own and level >= 0.06 * loudest:
                heard = k
                break
        if heard is not None:
            votes[heard] += 1
            judged += 1
    if judged < 12:
        return None
    shares = {k: votes[k] / judged for k in _OCTAVES}
    ranked = sorted(shares.values(), reverse=True)
    best = max(shares, key=lambda k: shares[k])
    return Hearing(shift=best, confidence=round(ranked[0] - ranked[1], 3), notes=judged,
                   shares={k: round(v, 3) for k, v in shares.items() if v > 0})


_FRAME = 2048                   # 186 ms: enough to tell semitones apart from the tenor up
_HOP = 512                      # 46 ms
_MAX_RING = 2.5                 # seconds a note is followed after its key is let go
_DAMPED_DB = 20.0               # a string this much quieter has been damped; fading by itself takes it longer


def _loudness_of_keys(samples: np.ndarray) -> np.ndarray:
    """How loud each MIDI pitch sounds over time: ``(frames, 128)``, in dB.

    A pitch is heard through its first two harmonics, whichever is louder.
    """
    window = np.hanning(_FRAME).astype(np.float32)
    padded = np.pad(samples, (_FRAME // 2, _FRAME // 2))
    n = 1 + (len(padded) - _FRAME) // _HOP
    per_bin = RATE / _FRAME
    pitches = np.arange(128)
    f0 = 440.0 * 2.0 ** ((pitches - 69) / 12.0)
    out = np.full((n, 128), -120.0, dtype=np.float32)
    frames = np.lib.stride_tricks.sliding_window_view(padded, _FRAME)[::_HOP]
    for a in range(0, n, 512):                      # in pieces, to stay small in memory
        level = np.abs(np.fft.rfft(frames[a:a + 512] * window, axis=1))
        best = np.zeros((len(level), 128), dtype=np.float32)
        for harmonic in (1, 2):
            centre = np.round(f0 * harmonic / per_bin).astype(int)
            ok = (centre >= 1) & (centre < level.shape[1] - 1)
            c = centre[ok]
            heard = np.maximum(np.maximum(level[:, c - 1], level[:, c]), level[:, c + 1])
            best[:, ok] = np.maximum(best[:, ok], heard)
        out[a:a + 512] = 20.0 * np.log10(best + 1e-6)
    return out


_LAGS = range(-5, 10)           # how late the sound may be, in steps of 46 ms


def sound_lag(samples: np.ndarray, notes: list[Note], start: float) -> float:
    """How many seconds the sound comes after the picture (0 when that can't be told).

    ``start`` is the video time of the first sample. Whenever a note starts, its
    pitch gets louder. We move the sound to where that is true of most notes, in
    whatever octave, because that may not be known yet.
    """
    loud = _loudness_of_keys(samples)
    # Only the last few decibels say when: a frame hears a loud note long before its middle.
    np.maximum(loud, loud.max(axis=0) - 15, out=loud)
    rise = np.zeros_like(loud)
    rise[1:-1] = np.maximum(loud[2:] - loud[:-2], 0)
    octaves = range(_LOWEST_AUDIBLE, 97, 12)
    of_class = np.stack([rise[:, [low + (c - low) % 12 for low in octaves]].max(axis=1) for c in range(12)], axis=1)
    pitch = np.array([n.midi % 12 for n in notes])
    at = (np.array([n.start for n in notes]) - start) * RATE / _HOP
    inside = (at + _LAGS[0] >= 0) & (at + _LAGS[-1] + 1 < len(loud))
    if inside.sum() < 12:
        return 0.0
    pitch, at = pitch[inside], at[inside]
    row, part = at.astype(int), at % 1
    rises = np.array([np.mean((1 - part) * of_class[row + lag, pitch] + part * of_class[row + lag + 1, pitch])
                      for lag in _LAGS])
    best = int(rises.argmax())
    if rises[best] < 3 * np.median(rises) or not 0 < best < len(_LAGS) - 1:
        return 0.0                                      # not the sound of these notes
    before, there, after = rises[best - 1:best + 2]
    between = 0.5 * (before - after) / (before - 2 * there + after)
    return float((_LAGS[best] + between) * _HOP / RATE)


def follow_notes(samples: np.ndarray, notes: list[Note], start: float) -> dict:
    """Set every note's ``ring`` and ``velocity`` from the sound.

    ``start`` is what the picture shows, in video time, when the first sample is
    heard. Returns a few figures for the record.
    """
    loud = _loudness_of_keys(samples)
    n_frames = len(loud)

    def frame(t: float) -> int:
        return int(round((t - start) * RATE / _HOP))

    onsets: dict[int, list[float]] = {}
    for n in notes:
        onsets.setdefault(n.midi % 12, []).append(n.start)
    for times in onsets.values():
        times.sort()

    peaks = np.full(len(notes), np.nan)
    rung = heard = 0
    for i, n in enumerate(notes):
        a, b = frame(n.start + 0.04), frame(n.start + 0.22)
        if a < 0 or b >= n_frames or not 0 <= n.midi < 128:
            continue
        peaks[i] = float(loud[a:b + 1, n.midi].max())
        # Follow the string after the key is let go, until it is damped, or
        # until something else sounds at its pitch (or an octave of it).
        released = frame(n.end - 0.03)
        if released >= n_frames - 2:
            continue
        again = next((t for t in onsets[n.midi % 12] if t > max(n.end - 0.03, n.start + 0.05)), np.inf)
        limit = min(n.end + _MAX_RING, again)
        level = float(loud[max(released - 1, 0):released + 1, n.midi].max())
        if level < float(peaks[i]) - 40:
            continue
        last = n.end
        quiet = 0
        for k in range(released + 2, min(frame(limit), n_frames - 1) + 1):
            if loud[k, n.midi] < level - _DAMPED_DB:
                quiet += 1
                if quiet == 2:
                    break
            else:
                quiet = 0
                last = start + k * _HOP / RATE
        heard += 1
        ring = max(0.0, min(last, limit) - n.end)
        # The analysis frame itself smears a damped note by about this much.
        n.ring = ring if ring > 0.14 else 0.0
        rung += n.ring > 0

    known = np.isfinite(peaks)
    if known.sum() >= 12:
        # High strings are quieter than low ones; judge each against its register.
        midi = np.array([n.midi for n in notes], dtype=float)
        slope, base = np.polyfit(midi[known], peaks[known], 1)
        relative = peaks - (slope * midi + base)
        spread = max(float(np.percentile(relative[known], 90) - np.percentile(relative[known], 10)), 8.0)
        for i, n in enumerate(notes):
            if known[i]:
                n.velocity = int(np.clip(round(78 + 44 * relative[i] / spread), 38, 112))
    return {"heard": int(heard), "pedalled": round(rung / heard, 3) if heard else 0.0}
