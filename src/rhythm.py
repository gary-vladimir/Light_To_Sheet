"""
Find the beat, the bar and the feel of a list of notes.

The video gives exact onset times but says nothing about tempo or metre, and
sheet music needs both. Three steps:

1. **Beat tracking** — an onset-strength curve is built from the notes, its
   autocorrelation proposes a tempo, and a dynamic program (after Ellis, 2007)
   picks the sequence of beat times that best lands on onsets while keeping a
   steady pulse. Because the pulse may drift, this follows human rubato as
   well as it locks onto machine-perfect MIDI.
2. **Metre** — bars are found from where the weight falls: bass notes and
   long notes mark downbeats.
3. **Feel** — whether beats divide in two (4/4, 3/4) or three (6/8, 12/8).
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .notes import Note

RATE = 100                      # envelope samples per second
MIN_BPM, MAX_BPM = 40.0, 220.0
PREFERRED_PERIOD = 0.5          # seconds per beat the ear gravitates to (120 BPM)


@dataclass
class Meter:
    beats: np.ndarray           # beat times (seconds), strictly increasing, covering every note
    bpm: float                  # tempo of the notated beat
    beats_per_bar: int
    compound: bool              # beats divide in three (6/8, 9/8, 12/8)
    downbeat: int               # index into ``beats`` of the first bar line
    confidence: float           # 0..1, how regular the pulse is

    @property
    def time_signature(self) -> tuple[int, int]:
        if self.compound:
            return 3 * self.beats_per_bar, 8
        return self.beats_per_bar, 4

    def position(self, t: float | np.ndarray) -> float | np.ndarray:
        """Time in seconds -> position in beats (fractional index into ``beats``)."""
        beats = self.beats
        idx = np.clip(np.searchsorted(beats, t, side="right") - 1, 0, len(beats) - 2)
        return idx + (t - beats[idx]) / (beats[idx + 1] - beats[idx])

    def time(self, position: float | np.ndarray) -> float | np.ndarray:
        """Position in beats -> seconds (inverse of :meth:`position`)."""
        beats = self.beats
        idx = np.clip(np.floor(position).astype(int), 0, len(beats) - 2)
        return beats[idx] + (position - idx) * (beats[idx + 1] - beats[idx])


def chord_onsets(notes: list[Note], window: float = 0.045) -> np.ndarray:
    """Nominal onset time of every note, with chords pulled together.

    A pianist never strikes the notes of a chord at exactly the same instant,
    and rolled chords are spread on purpose. Notes that start within a few
    hundredths of a second of each other are one musical event; they all get
    that event's time. Returned in the order of ``notes``.
    """
    order = np.argsort([n.start for n in notes], kind="stable")
    out = np.zeros(len(notes))
    i = 0
    while i < len(order):
        first = notes[order[i]].start
        j = i + 1
        while j < len(order) and notes[order[j]].start - first <= window:
            j += 1
        members = order[i:j]
        out[members] = float(np.median([notes[k].start for k in members]))
        i = j
    return out


def _onset_envelope(onsets: np.ndarray, length: int) -> np.ndarray:
    """Onset strength over time: one bump per note, chords add up."""
    env = np.zeros(length + 8, dtype=np.float64)
    for t in onsets:
        i = int(round(t * RATE))
        if 0 <= i < length:
            env[i] += 1.0
    env = np.minimum(env, 4.0)                    # a big chord is not four beats' worth
    kernel = np.exp(-0.5 * (np.arange(-4, 5) / 1.6) ** 2)
    return np.convolve(env, kernel, mode="same")[:length]


def _tempo_period(env: np.ndarray) -> tuple[float, float]:
    """Most likely beat period in seconds, and how periodic the music is."""
    n = len(env)
    centred = env - env.mean()
    size = 1 << int(np.ceil(np.log2(2 * n)))
    spectrum = np.fft.rfft(centred, size)
    acf = np.fft.irfft(spectrum * np.conj(spectrum))[:n]
    if acf[0] <= 0:
        return PREFERRED_PERIOD, 0.0
    acf = acf / acf[0]

    lo = int(RATE * 60.0 / MAX_BPM)
    hi = min(int(RATE * 60.0 / MIN_BPM), n // 2 - 1)
    if hi <= lo:
        return PREFERRED_PERIOD, 0.0
    lags = np.arange(lo, hi + 1)

    def at(lag: np.ndarray) -> np.ndarray:
        return np.where(lag < n, acf[np.minimum(lag, n - 1)], 0.0)

    # A true beat period is also periodic at its multiples.
    comb = at(lags) + 0.5 * at(2 * lags) + 0.33 * at(3 * lags) + 0.25 * at(4 * lags)
    prior = np.exp(-0.5 * (np.log2(lags / (PREFERRED_PERIOD * RATE)) / 0.9) ** 2)
    score = comb * prior
    best = int(np.argmax(score))
    lag = float(lags[best])
    if 0 < best < len(lags) - 1:
        a, b, c = score[best - 1], score[best], score[best + 1]
        curve = a - 2 * b + c
        if curve < 0:
            lag += 0.5 * (a - c) / curve
    return lag / RATE, float(np.clip(at(lags)[best], 0.0, 1.0))


def _track_beats(env: np.ndarray, period: float, tightness: float = 12.0) -> np.ndarray:
    """Beat times (seconds) from the onset envelope, by dynamic programming."""
    n = len(env)
    scale = np.percentile(env[env > 0], 90) if (env > 0).any() else 1.0
    local = env / max(scale, 1e-9)
    p = period * RATE
    lo, hi = max(1, int(round(0.5 * p))), int(round(2.0 * p))
    steps = np.arange(lo, hi + 1)
    penalty = -tightness * np.log(steps / p) ** 2

    best = np.zeros(n)
    prev = np.full(n, -1, dtype=np.int64)
    for t in range(n):
        if t >= lo:
            usable = steps[steps <= t]
            cand = best[t - usable] + penalty[:len(usable)]
            k = int(np.argmax(cand))
            if cand[k] > 0:
                best[t] = local[t] + cand[k]
                prev[t] = t - usable[k]
                continue
        best[t] = local[t]

    # Start from the best-scoring beat near the end and walk back.
    tail = max(0, n - int(round(p)) - 1)
    t = tail + int(np.argmax(best[tail:]))
    beats = []
    while t >= 0:
        beats.append(t)
        t = prev[t]
    return np.array(beats[::-1], dtype=np.float64) / RATE


def _regular_beats(env: np.ndarray, period: float) -> np.ndarray:
    """Perfectly even beats at ``period``, phased to land on the onsets."""
    n = len(env)
    p = period * RATE
    best_phase, best_score = 0.0, -1.0
    for phase in np.arange(0.0, p, 1.0):
        idx = np.round(np.arange(phase, n - 1, p)).astype(int)
        score = float(env[idx].sum())
        if score > best_score:
            best_phase, best_score = phase, score
    return np.arange(best_phase, n - 1, p) / RATE


def _extend(beats: np.ndarray, start: float, end: float) -> np.ndarray:
    """Continue the beat grid outwards so it brackets ``[start, end]``."""
    if len(beats) < 2:
        period = PREFERRED_PERIOD
        beats = np.array([start, start + period])
    head = float(np.median(np.diff(beats[:8])))
    tail = float(np.median(np.diff(beats[-8:])))
    before = []
    t = beats[0] - head
    while t > start - 2.5 * head:
        before.append(t)
        t -= head
    after = []
    t = beats[-1] + tail
    while t < end + 2.5 * tail:
        after.append(t)
        t += tail
    return np.concatenate([before[::-1], beats, after])


TICKS = 12                      # analysis grid: ticks per tracked pulse


def _smooth(x: np.ndarray) -> np.ndarray:
    """Spread each value a little onto its neighbours (timing is never exact)."""
    return np.convolve(x, [0.25, 0.5, 0.25], mode="same")


def _accents(notes: list[Note], onsets: np.ndarray, pulses: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Musical weight landing on each tick of a 12-per-pulse grid.

    Returns ``(weight, bass, positions)``: how much starts on each tick (long
    notes count a little more), how deep the lowest left-hand note starting
    there is, and every onset's exact position in ticks. Bass notes are where
    harmonies change, and so where bar lines fall.
    """
    n_ticks = (len(pulses) - 1) * TICKS + 1
    count = np.zeros(n_ticks)
    bass = np.zeros(n_ticks)
    held = np.zeros(n_ticks)
    period = float(np.median(np.diff(pulses)))
    idx = np.clip(np.searchsorted(pulses, onsets, side="right") - 1, 0, len(pulses) - 2)
    positions = (idx + (onsets - pulses[idx]) / (pulses[idx + 1] - pulses[idx])) * TICKS
    for n, position in zip(notes, positions):
        tick = int(round(position))
        if not 0 <= tick < n_ticks:
            continue
        count[tick] += 1.0
        if n.hand == "L":
            bass[tick] = max(bass[tick], float(np.clip((60 - n.midi) / 12.0, 0.0, 2.5)))
        if n.duration > 1.5 * period:
            held[tick] = 0.5
    return _smooth(np.minimum(count, 3.0) + held), _smooth(bass), positions


def _templates(bar_ticks: int, beat_ticks: int, bars: int, triple: bool) -> tuple[np.ndarray, np.ndarray]:
    """Expected strength of each tick of one bar: ``(onset pattern, bass pattern)``."""
    t = np.arange(bar_ticks)
    strength = np.zeros(bar_ticks)
    sub = beat_ticks // 3 if triple else beat_ticks // 2
    fine = sub // 2 if sub % 2 == 0 else 0
    if fine:
        strength[t % fine == 0] = 0.4
    if sub:
        strength[t % sub == 0] = 1.0
    strength[t % beat_ticks == 0] = 2.0
    bass = np.zeros(bar_ticks)
    if bars == 4:
        strength[t % (2 * beat_ticks) == 0] = 3.0
        bass[t % (2 * beat_ticks) == 0] = 0.4
    strength[0] = 4.0
    bass[0] = 1.0
    return strength, bass


def _correlate(signal: np.ndarray, pattern: np.ndarray, phase: int) -> float:
    """Pearson correlation of ``signal`` with ``pattern`` repeated from ``phase``."""
    n, period = len(signal), len(pattern)
    tiled = _smooth(np.tile(pattern, n // period + 3))[2 * period - phase:2 * period - phase + n]
    a = signal - signal.mean()
    b = tiled - tiled.mean()
    denom = float(np.sqrt((a * a).sum() * (b * b).sum()))
    return float((a * b).sum() / denom) if denom > 0 else 0.0


def _unwritable(positions: np.ndarray, step: float, phase: float) -> float:
    """How badly the onsets miss the positions a notation grid allows.

    0 when every onset sits exactly on the grid, 1 when they are scattered at
    random between its lines. Measured relative to the grid spacing, so a
    fine grid gets no credit merely for being fine.
    """
    d = np.mod(positions - phase, step) / step
    miss = np.minimum(d, 1.0 - d)                 # 0 .. 0.5
    return float(min(1.0, 12.0 * np.mean(miss * miss)))


def _metrical_grid(
    weight: np.ndarray, bass: np.ndarray, positions: np.ndarray, pulse_period: float,
    bars_allowed: tuple[int, ...], feels_allowed: tuple[bool, ...],
    beat_options: tuple[tuple[int, bool], ...],
) -> tuple[int, int, bool, int]:
    """Search for the metre that best explains where the weight falls.

    Each hypothesis says how many ticks make a beat, whether beats divide in
    two or three, and how many beats make a bar. It is judged on three things:
    does its ideal accent pattern match the real one, do the bass notes sit on
    its bar lines, and can the rhythm be written without anything finer than
    a sixteenth. A gentle prior favours tempos people actually count in.

    Returns ``(beat_ticks, beats_per_bar, triple, phase)``.
    """
    best = (-np.inf, TICKS, 4, False, 0)
    n = len(weight)
    if weight.sum() <= 0 or len(positions) == 0:
        return best[1:]
    has_bass = bool(bass.sum() > 0)
    for beat_ticks, triple in beat_options:
        if triple not in feels_allowed:
            continue
        beat_seconds = pulse_period * beat_ticks / TICKS
        # Dotted beats are counted slower than plain ones.
        centre = 0.75 if triple else 0.58
        prior = float(np.exp(-0.5 * (np.log2(beat_seconds / centre) / 0.75) ** 2))
        step = beat_ticks / (6.0 if triple else 4.0)    # finest written subdivision
        for bars in bars_allowed:
            bar_ticks = beat_ticks * bars
            if bar_ticks * 3 > n:
                continue
            pattern, bass_pattern = _templates(bar_ticks, beat_ticks, bars, triple)
            for phase in range(bar_ticks):
                score = _correlate(weight, pattern, phase)
                if has_bass:
                    score += 0.6 * _correlate(bass, bass_pattern, phase)
                score -= _unwritable(positions, step, phase)
                score *= 0.6 + 0.4 * prior
                if not triple or bars == 2:
                    score *= 1.03                       # the metres people expect
                if score > best[0]:
                    best = (score, beat_ticks, bars, triple, phase)
    return best[1:]


def analyse_meter(
    notes: list[Note],
    bpm: float | None = None,
    beats_per_bar: int | None = None,
    compound: bool | None = None,
    downbeat_shift: int = 0,
) -> Meter:
    """Work out beats, tempo and bar structure. Arguments override detection.

    ``bpm`` is the tempo of the notated beat (the dotted quarter in 6/8).
    ``downbeat_shift`` moves the bar lines by that many beats.
    """
    if not notes:
        beats = np.arange(0.0, 8.0, PREFERRED_PERIOD)
        return Meter(beats=beats, bpm=120.0, beats_per_bar=beats_per_bar or 4,
                     compound=bool(compound), downbeat=0, confidence=0.0)

    onset_times = chord_onsets(notes)
    first = float(onset_times.min())
    end = max(n.end for n in notes)
    env = _onset_envelope(onset_times, int(np.ceil(end * RATE)) + RATE)

    if bpm:
        period = 60.0 / float(np.clip(bpm, 20.0, 400.0))
        pulses = _regular_beats(env, period)
        confidence = 1.0
        # The given tempo *is* the beat: only bar length and feel are open.
        beat_options: tuple[tuple[int, bool], ...] = ((TICKS, False), (TICKS, True))
    else:
        period, confidence = _tempo_period(env)
        pulses = _track_beats(env, period)
        if len(pulses) < 4:
            pulses = _regular_beats(env, period)
        # The tracked pulse may be the beat, half of it, or a third of it.
        beat_options = ((TICKS, False), (TICKS, True), (2 * TICKS, False),
                        (3 * TICKS, True), (TICKS * 3 // 2, True), (TICKS // 2, False))

    pulses = _extend(pulses, first, end)
    pulse_period = float(np.median(np.diff(pulses)))
    weight, bass, positions = _accents(notes, onset_times, pulses)

    bars_allowed = (beats_per_bar,) if beats_per_bar else (4, 3, 2)
    feels_allowed = (compound,) if compound is not None else (False, True)
    beat_ticks, bars, triple, phase = _metrical_grid(
        weight, bass, positions, pulse_period, bars_allowed, feels_allowed, beat_options)

    # Two-beat bars are written as 4/4 unless the caller asked for them.
    if bars == 2 and not triple and not beats_per_bar:
        bars = 4

    # Beat times: every ``beat_ticks`` ticks, starting from the phase.
    position = np.arange(phase % beat_ticks, (len(pulses) - 1) * TICKS + 1, beat_ticks) / TICKS
    idx = np.clip(np.floor(position).astype(int), 0, len(pulses) - 2)
    beats = pulses[idx] + (position - idx) * (pulses[idx + 1] - pulses[idx])
    beats = _extend(beats, first, end)

    # First bar line: the last one at or before the first note.
    anchor = int(np.argmin(np.abs(beats - _tick_time(pulses, phase))))
    downbeat = anchor % bars
    first_beat = int(np.clip(np.searchsorted(beats, first + 1e-6, side="right") - 1, 0, len(beats) - 1))
    while downbeat + bars <= first_beat:
        downbeat += bars
    downbeat = (downbeat + downbeat_shift) % bars + (downbeat // bars) * bars if downbeat_shift else downbeat
    while downbeat > first_beat:
        downbeat -= bars
    while downbeat < 0:
        downbeat += bars

    measured = float(np.median(np.diff(beats)))
    return Meter(
        beats=beats,
        bpm=round(60.0 / measured, 1),
        beats_per_bar=bars,
        compound=triple,
        downbeat=int(downbeat),
        confidence=round(float(confidence), 3),
    )


def _tick_time(pulses: np.ndarray, tick: float) -> float:
    position = tick / TICKS
    i = int(np.clip(np.floor(position), 0, len(pulses) - 2))
    return float(pulses[i] + (position - i) * (pulses[i + 1] - pulses[i]))
