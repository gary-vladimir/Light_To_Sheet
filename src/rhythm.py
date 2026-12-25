"""
Find the beat, the bar and the feel of a list of notes.

The video gives exact onset times but says nothing about tempo or metre, and
sheet music needs both. Three steps:

1. **Beat tracking** — an onset-strength curve is built from the notes, its
   autocorrelation proposes a tempo, and a dynamic program (after Ellis, 2007)
   picks the sequence of beat times that best lands on onsets while keeping a
   steady pulse. Because the pulse may drift, this follows human rubato as
   well as it locks onto machine-perfect MIDI.
2. **Metre** — every plausible reading (how long the beat is, how many
   beats make a bar, where the bar lines fall) is tried against the notes.
   A reading is good when its strong positions are where the music is heavy
   (both hands together, long notes, the left hand's bass note), when each of
   its bars holds one chord, and when the rhythm can be written down in it.
3. **Feel** — whether beats divide in two (4/4, 3/4) or three (6/8, 12/8).
   Compound time needs evidence: notes on the thirds of the beat.

On a freely played piece two readings often fit almost equally well. The
runner-up is reported alongside the winner (``Meter.alternatives``) rather
than hidden.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace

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
    #: Other readings that fit almost as well, best first:
    #: ``{"time_signature": "3/4", "bpm": 103.4, "closeness": 0.97}``.
    alternatives: list = field(default_factory=list)
    #: Indices into ``beats`` where the music stands still (a fermata): the
    #: beat is written once but lasts longer than its neighbours.
    holds: list = field(default_factory=list)

    def long_holds(self) -> list[int]:
        """The held beats that last long enough to deserve a fermata."""
        if not self.holds:
            return []
        length = np.diff(self.beats)
        usual = float(np.median(length))
        return [h for h in self.holds if h < len(length) and length[h] > 1.5 * usual]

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

    def covering(self, first: float, end: float) -> Meter:
        """The same beats for other notes: from the bar that ``first`` falls in to well after ``end``."""
        beats = _extend(self.beats, first, end)
        ahead = int(np.searchsorted(beats, self.beats[0]))
        beats, downbeat, holds = _from_first_note(
            beats, self.downbeat + ahead, [h + ahead for h in self.holds], self.beats_per_bar, first)
        return replace(self, beats=beats, downbeat=downbeat, holds=holds)


ROLL_GAP = 0.09                 # the longest step within a rolled chord, in seconds
ROLL_SPREAD = 0.30              # ... and the longest roll


def rolled_chords(notes: list[Note]) -> list[list[int]]:
    """Find chords that are rolled (arpeggiated) rather than struck at once.

    A roll is a quick run up through the notes of a chord **that are all still
    held when the last of them arrives**: that is what tells it from a fast
    passage, where the fingers let go as they move on. The two hands may be
    rolled side by side. It also stands on its own, with
    clear space before and after compared with the steps inside it.

    Returns the indices of each roll's notes, in the order they are struck.
    """
    order = sorted(range(len(notes)), key=lambda i: (notes[i].start, notes[i].midi))
    rolls: list[list[int]] = []
    i = 0
    while i < len(order):
        first = notes[order[i]].start
        j = i + 1
        while (j < len(order) and notes[order[j]].start - notes[order[j - 1]].start <= ROLL_GAP
               and notes[order[j]].start - first <= ROLL_SPREAD):
            j += 1
        members = [notes[k] for k in order[i:j]]
        spread = members[-1].start - first
        good = len(members) >= 3 and spread > 0.055
        if good:
            before = first - notes[order[i - 1]].start if i else np.inf
            after = notes[order[j]].start - members[-1].start if j < len(order) else np.inf
            step = spread / (len(members) - 1)
            good = (min(before, after) > max(1.6 * step, 0.08)
                    and all(m.end >= members[-1].start - 0.005 for m in members)
                    and len({m.midi for m in members}) == len(members))
        if good:
            # One hand climbing, or two side by side: at most two rising lines.
            # (Notes a hair apart are struck together; their order says nothing.)
            tops: list[Note] = []
            for m in members:
                below = [x for x in tops if m.midi > x.midi or m.start - x.start < 0.02]
                if below:
                    tops.remove(max(below, key=lambda x: x.midi))
                tops.append(m)
            good = len(tops) <= 2 and members[-1].midi > members[0].midi
        if good:
            rolls.append(list(order[i:j]))
        i = j
    return rolls


def chord_onsets(notes: list[Note], window: float = 0.045) -> np.ndarray:
    """Nominal onset time of every note, with chords pulled together.

    A pianist never strikes the notes of a chord at exactly the same instant,
    and rolled chords are spread on purpose. Notes that start within a few
    hundredths of a second of each other are one musical event; they all get
    that event's time. A rolled chord straddles its beat, starting before and
    ending after, and goes in the middle. Returned in the order of
    ``notes``.
    """
    out = np.full(len(notes), np.nan)
    for roll in rolled_chords(notes):
        out[roll] = float(np.mean([notes[k].start for k in roll]))
    order = [k for k in np.argsort([n.start for n in notes], kind="stable") if np.isnan(out[k])]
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


def _tempo_periods(env: np.ndarray, limit: int = 6) -> tuple[list[float], float]:
    """Likely beat periods in seconds, best first, and how periodic the music is."""
    n = len(env)
    centred = env - env.mean()
    size = 1 << int(np.ceil(np.log2(2 * n)))
    spectrum = np.fft.rfft(centred, size)
    acf = np.fft.irfft(spectrum * np.conj(spectrum))[:n]
    if acf[0] <= 0:
        return [PREFERRED_PERIOD], 0.0
    acf = acf / acf[0]

    lo = int(RATE * 60.0 / MAX_BPM)
    hi = min(int(RATE * 60.0 / MIN_BPM), n // 2 - 1)
    if hi <= lo:
        return [PREFERRED_PERIOD], 0.0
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
    smooth = np.convolve(score, [0.1, 0.2, 0.4, 0.2, 0.1], mode="same")
    peaks = [i for i in range(1, len(smooth) - 1)
             if smooth[i] >= smooth[i - 1] and smooth[i] > smooth[i + 1] and abs(i - best) > 3]
    peaks.sort(key=lambda i: -smooth[i])
    periods = [lag / RATE] + [float(lags[i]) / RATE for i in peaks[:limit - 1]]
    return periods, float(np.clip(at(lags)[best], 0.0, 1.0))


def _track_beats(env: np.ndarray, period: float, tightness: float = 12.0) -> np.ndarray:
    """Beat times (seconds) from the onset envelope, by dynamic programming."""
    n = len(env)
    scale = np.percentile(env[env > 0], 90) if (env > 0).any() else 1.0
    local = env / max(scale, 1e-9)
    p = period * RATE
    lo, hi = max(1, int(round(0.5 * p))), int(round(2.0 * p))
    steps = np.arange(lo, hi + 1)
    penalty = -tightness * np.log(steps / p) ** 2

    # best[t] is the most that beats up to moment t can score when one falls on
    # t. The beat before it is at least ``lo`` moments away, so that many can be
    # worked out in one go. (In front stand ``hi`` moments no beat can fall on.)
    padded = np.concatenate([np.full(hi, -np.inf), local])
    best = padded[hi:]
    before = np.lib.stride_tricks.sliding_window_view(padded, len(steps))[:n, ::-1]     # best[t - steps]
    prev = np.full(n, -1, dtype=np.int64)
    for a in range(0, n, lo):
        cand = before[a:a + lo] + penalty
        k = cand.argmax(axis=1)
        gain = cand[np.arange(len(k)), k]
        follows = np.flatnonzero(gain > 0)
        best[a + follows] += gain[follows]
        prev[a + follows] = a + follows - steps[k[follows]]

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


# How much each kind of evidence counts when bars are searched for.
EXTRA_NOTE = 0.15         # each further note a hand strikes with its first (up to two)
LONG_NOTE = 0.5           # a note held well beyond the pulse
BASS_ACCENT = 1.0         # a bass note, as an accent in its own right
BASS_WEIGHT = 0.6         # bass notes on the bar line
HARMONY_WEIGHT = 2.5      # each bar holding one chord
FEEL_WEIGHT = 0.5         # notes between the beats sitting where the other feel puts them
UNSUPPORTED_COMPOUND = -1.5   # ... and a compound reading with no such notes at all
EMPTY_BEAT = 1.0          # beats of the bar on which nothing ever starts
TEMPO_PULL = 0.4          # how much a reading loses for a beat nobody would tap
TEMPO_SPREAD = 0.75       # ... in octaves either side of a comfortable tempo
MUCH_BETTER = 0.35        # by how much another pulse must beat the first guess


@dataclass
class _Evidence:
    """What the notes say about metre, laid out on a 12-ticks-per-pulse grid."""
    weight: np.ndarray        # how strongly something starts on each tick
    bass: np.ndarray          # how much a left-hand note there is "the bass"
    positions: np.ndarray     # every onset's exact position, in ticks
    chroma: np.ndarray        # running total of pitch-class weight, shape (ticks + 1, 12)


def _accents(notes: list[Note], onsets: np.ndarray, pulses: np.ndarray) -> _Evidence:
    """Gather the evidence for where beats and bar lines fall.

    Three things mark a strong beat, and none of them is "many notes at
    once" (an accompaniment's off-beat chords have more notes than the bass
    note they answer):

    * something starts there — most of all when both hands strike together
      or the note is held;
    * the left hand plays its **bass** note there — the low note that the
      notes around it sit above;
    * the **harmony** changes there. That one is judged per hypothesis from
      ``chroma``: with the bar lines in the right place every bar holds one
      chord, with them shifted every bar straddles two.
    """
    n_ticks = (len(pulses) - 1) * TICKS + 1
    period = float(np.median(np.diff(pulses)))
    idx = np.clip(np.searchsorted(pulses, onsets, side="right") - 1, 0, len(pulses) - 2)
    positions = (idx + (onsets - pulses[idx]) / (pulses[idx + 1] - pulses[idx])) * TICKS
    tick = np.round(positions).astype(int)
    on_grid = (tick >= 0) & (tick < n_ticks)
    tick = tick[on_grid]
    midi, length, left = (np.array(column)[on_grid] for column in zip(*((n.midi, n.duration, n.hand == "L") for n in notes)))

    held = np.zeros(n_ticks)
    held[tick[length > 1.5 * period]] = LONG_NOTE
    lowest = np.full(n_ticks, np.inf)                 # lowest left-hand note starting per tick
    np.minimum.at(lowest, tick[left], midi[left])
    # Longer notes say more about the harmony; the left hand carries it.
    chroma = np.zeros((n_ticks + 1, 12))
    np.add.at(chroma, (tick + 1, midi % 12), (0.25 + np.minimum(length / period, 2.0)) * np.where(left, 1.5, 1.0))

    # Bass: a left-hand note counts by how far it sits below the two things
    # the hand plays before it and the two after.
    bass = np.zeros(n_ticks)
    ticks = np.flatnonzero(np.isfinite(lowest))
    if len(ticks):
        # Two empty places in front and behind, so that everyone has four neighbours.
        at, low = np.pad(ticks.astype(float), 2, constant_values=np.inf), np.pad(lowest[ticks], 2)
        others = np.arange(len(ticks))[:, None] + [0, 1, 3, 4]
        near = np.abs(at[others] - ticks[:, None]) <= 2.5 * TICKS
        around = (low[others] * near).sum(axis=1) / np.maximum(near.sum(axis=1), 1)
        bass[ticks] = np.where(near.any(axis=1), np.clip((around - lowest[ticks]) / 12.0, 0.0, 1.5),
                               0.75)                # alone in its neighbourhood: a held bass note
    # Each hand striking is one accent, so both together are a strong one; a
    # chord within a hand is only a little more than a single note; and the
    # bass note of a pattern is felt as a beat even when it is played alone.
    weight = held + BASS_ACCENT * bass
    for hand in (left, ~left):
        struck = np.bincount(tick[hand], minlength=n_ticks)
        weight = weight + np.where(struck > 0, 1.0 + EXTRA_NOTE * np.minimum(struck - 1.0, 2.0), 0.0)
    return _Evidence(_smooth(weight), _smooth(bass), positions, np.cumsum(chroma, axis=0))


_TRIADS = np.zeros((24, 12))
for _root in range(12):
    _TRIADS[_root, [_root, (_root + 4) % 12, (_root + 7) % 12]] = 1.0            # major
    _TRIADS[12 + _root, [_root, (_root + 3) % 12, (_root + 7) % 12]] = 1.0       # minor
_TRIADS /= np.sqrt(3.0)


def _harmony(chroma: np.ndarray, bar_ticks: int) -> np.ndarray:
    """For every phase, how well each bar is explained by a single chord.

    Returned centred on its mean over the phases, so that it says "this
    placement of the bar lines is better than the others" and cannot favour
    one bar length over another.
    """
    # What sounds in the bar that begins at each tick, and how much of it the best chord explains.
    bars = chroma[bar_ticks:] - chroma[:-bar_ticks]
    total, explained = np.linalg.norm(bars, axis=1), (bars @ _TRIADS.T).max(axis=1)
    # Bars start one tick early: a note struck a hair before the bar line belongs to the bar.
    phase = (np.arange(len(bars)) + 1) % bar_ticks
    count, total, explained = (np.bincount(phase, weights, bar_ticks) for weights in (None, total, explained))
    purity = np.divide(explained, total, out=np.zeros(bar_ticks), where=(count >= 2) & (total > 0))
    return purity - purity.mean()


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
    if bars % 2 == 0:
        # The middle of an even bar is its second-strongest point.
        half = bar_ticks // 2
        strength[t % half == 0] = 3.0
        bass[t % half == 0] = 0.4
    strength[0] = 4.0
    bass[0] = 1.0
    return strength, bass


def _fold(signal: np.ndarray, bar_ticks: int) -> np.ndarray:
    """Average ``signal`` over all bars of ``bar_ticks``: one value per tick of the bar."""
    whole = (len(signal) // bar_ticks) * bar_ticks
    return signal[:whole].reshape(-1, bar_ticks).mean(axis=0)


def _pattern_fit(folded: np.ndarray, pattern: np.ndarray, at: np.ndarray, busy: np.ndarray) -> np.ndarray:
    """How well the average bar has the pattern's accents, from every phase.

    ``at`` has a row per phase: the ticks of the bar this metre counts, read
    from there. Of those only the ``busy`` ones, where notes actually fall,
    are compared. That the notes sit on a grid is common to many metres and
    to every finer grid; *which* of them are heavy is what tells metres
    apart. Empty positions are left out for that reason — matching the
    pattern's weak spots with silence would reward counting twice as fast as
    the music moves. A bar that is almost evenly weighted says little, and
    scores accordingly.
    """
    used = busy.sum(axis=1)
    some = np.maximum(used, 1)

    def around_mean(x: np.ndarray) -> np.ndarray:
        return (x - ((x * busy).sum(axis=1) / some)[:, None]) * busy

    a, b = around_mean(folded[at]), around_mean(pattern)
    # What well-placed positions carry on average, as the yardstick for "even".
    typical = np.cumsum(np.sort(folded)[::-1])[some - 1] / some
    spread = np.maximum(np.sqrt((a * a).sum(axis=1)), 0.25 * typical * np.sqrt(used))
    denom = spread * np.sqrt((b * b).sum(axis=1))
    return np.divide((a * b).sum(axis=1), denom, out=np.zeros(len(at)), where=(used >= 3) & (denom > 0))


def _unwritable(positions: np.ndarray, step: float, phases: np.ndarray) -> np.ndarray:
    """How badly the onsets miss the positions a notation grid allows, for every phase.

    0 when every onset sits exactly on the grid, 1 when they are scattered at
    random between its lines. Measured relative to the grid spacing, so a
    fine grid gets no credit merely for being fine.
    """
    d = np.mod(positions - phases[:, None], step) / step
    miss = np.minimum(d, 1.0 - d)                 # 0 .. 0.5
    return np.minimum(1.0, 12.0 * np.mean(miss * miss, axis=1))


def _feel(positions: np.ndarray, beat_ticks: int, phases: np.ndarray, triple: bool) -> np.ndarray:
    """Mark a reading down when the notes between its beats contradict its feel, for every phase.

    A simple beat divides in halves and quarters, a compound one in thirds.
    0 when the notes between the beats sit where the feel puts them, down to
    -1 when they all sit where the other feel would. Agreement earns nothing:
    it would only reward counting slowly, since half of a long beat is always
    busy. Compound time is made of its thirds — they run all through such
    music — so when few notes or none sit on them a compound reading is
    marked down hard: plain time is the default.
    """
    frac = np.mod(positions - phases[:, None], beat_ticks) / beat_ticks
    near = lambda target: np.abs(frac - target) < 0.07          # noqa: E731
    halves = np.sum(near(0.5) | near(0.25) | near(0.75), axis=1)
    thirds = np.sum(near(1 / 3) | near(2 / 3), axis=1)
    lean = (thirds - halves) / np.maximum(halves + thirds, 1)       # +1 all thirds, -1 all halves
    if not triple:
        return np.minimum(0.0, -lean)
    # Too few notes on the thirds, or no more than loose playing scatters
    # there anyway (it scatters as many on the halves).
    unsupported = (thirds < 0.15 * len(positions)) | (thirds < halves)
    return np.where(unsupported, UNSUPPORTED_COMPOUND, np.minimum(0.0, lean))


def _metrical_grid(
    evidence: _Evidence, pulse_period: float,
    bars_allowed: tuple[int, ...], feels_allowed: tuple[bool, ...],
    beat_options: tuple[tuple[int, bool], ...],
) -> tuple[tuple[int, int, bool, int], list[tuple[float, int, int, bool]]]:
    """Search for the metre that best explains where the weight falls.

    Each hypothesis says how many ticks make a beat, whether beats divide in
    two or three, and how many beats make a bar. It is judged on four things:
    does its ideal accent pattern match the real one, do the bass notes sit on
    its bar lines, does each of its bars hold one chord, and can the rhythm be
    written without anything finer than a sixteenth. A gentle prior favours
    tempos people actually count in.

    Returns the winner as ``(beat_ticks, beats_per_bar, triple, phase)`` and
    every hypothesis's best score as ``(score, beat_ticks, beats_per_bar,
    triple)``, highest first — the runners-up are worth offering when they
    are close.
    """
    # A song of less than three bars can't be judged. Then it is what was asked for, or
    # else the pulse that was heard, in 4/4.
    beat_ticks, triple = next(option for option in beat_options if option[1] in feels_allowed)
    best = (-np.inf, beat_ticks, bars_allowed[0], triple, 0)
    ranking: list[tuple[float, int, int, bool]] = []
    weight, bass, positions = evidence.weight, evidence.bass, evidence.positions
    n = len(weight)
    if weight.sum() <= 0 or len(positions) == 0:
        return best[1:], ranking
    has_bass = bool(bass.sum() > 0)
    harmony: dict[int, np.ndarray] = {}
    for beat_ticks, triple in beat_options:
        if triple not in feels_allowed:
            continue
        beat_seconds = pulse_period * beat_ticks / TICKS
        # Dotted beats are counted slower than plain ones.
        centre = 0.75 if triple else 0.58
        prior = float(np.exp(-0.5 * (np.log2(beat_seconds / centre) / TEMPO_SPREAD) ** 2))
        # Judged against the grid every beat is like the next, so one beat's phases will do.
        phases = np.arange(beat_ticks)
        on_grid = (FEEL_WEIGHT * _feel(positions, beat_ticks, phases, triple)
                   - _unwritable(positions, beat_ticks / (6.0 if triple else 4.0), phases))   # finest written subdivision
        for bars in bars_allowed:
            if bars == 2 and not triple and len(bars_allowed) > 1:
                # Two plain beats to the bar is only for those who ask for it:
                # such music is written in 4/4, and "which of its two-beat
                # groups starts the bar" must be decided, not left to chance.
                continue
            bar_ticks = beat_ticks * bars
            if bar_ticks * 3 > n:
                continue
            pattern, bass_pattern = _templates(bar_ticks, beat_ticks, bars, triple)
            if bar_ticks not in harmony:
                harmony[bar_ticks] = _harmony(evidence.chroma, bar_ticks)
            slots = np.arange(0, bar_ticks, beat_ticks // 3 if triple else beat_ticks // 2)
            folded_weight, folded_bass = _fold(weight, bar_ticks), _fold(bass, bar_ticks)
            at = (np.arange(bar_ticks)[:, None] + slots) % bar_ticks            # a row for every phase
            idle = folded_weight[at] < 0.15 * folded_weight.max()
            score = _pattern_fit(folded_weight, pattern[slots], at, ~idle)
            # A beat on which nothing ever starts is not a beat: the
            # music is slower than this reading counts it.
            score -= EMPTY_BEAT * idle[:, slots % beat_ticks == 0].mean(axis=1)
            if has_bass:
                score += BASS_WEIGHT * _pattern_fit(folded_bass, bass_pattern[slots], at, ~idle)
            score += HARMONY_WEIGHT * harmony[bar_ticks] + np.tile(on_grid, bars)
            score *= (1.0 - TEMPO_PULL) + TEMPO_PULL * prior
            if not triple or bars == 2:
                score *= 1.03                           # the metres people expect
            phase = int(score.argmax())
            ranking.append((float(score[phase]), beat_ticks, bars, triple))
            if score[phase] > best[0]:
                best = (float(score[phase]), beat_ticks, bars, triple, phase)
    ranking.sort(key=lambda r: -r[0])
    return best[1:], ranking


def _signature_name(bars: int, triple: bool) -> str:
    if triple:
        return f"{3 * bars}/8"
    return f"{bars}/4"


def _alternatives(ranking: list[tuple[float, int, int, bool]], chosen: tuple[int, int, bool],
                  pulse_period: float, limit: int = 2, within: float = 0.9) -> list[dict]:
    """Readings that scored within a whisker of the chosen one.

    On a steady recording the winner is far ahead and this is empty. On a
    freely played one two or three readings are a toss-up, and saying so is
    more useful than pretending to know.
    """
    if not ranking or ranking[0][0] <= 0:
        return []
    top = ranking[0][0]

    def reading(beat_ticks: int, bars: int, triple: bool) -> tuple[str, float]:
        return _signature_name(bars, triple), 60.0 / (pulse_period * beat_ticks / TICKS)

    chosen_name, chosen_bpm = reading(*chosen)
    seen = [(chosen_name, chosen_bpm)]
    out: list[dict] = []
    for score, beat_ticks, bars, triple in ranking:
        if score < within * top or len(out) >= limit:
            break
        name, bpm = reading(beat_ticks, bars, triple)
        if any(name == other and abs(bpm / other_bpm - 1.0) < 0.06 for other, other_bpm in seen):
            continue
        seen.append((name, bpm))
        out.append({"time_signature": name, "bpm": round(bpm, 1), "closeness": round(score / top, 3)})
    return out


# Beat lengths, in ticks of the tracked pulse, that a hand-set tempo may mean:
# a third, half, two-thirds of the pulse, the pulse itself, and its multiples.
_BEAT_TICK_CHOICES = (4, 6, 8, 12, 18, 24, 36, 48)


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

    periods, confidence = _tempo_periods(env)
    period = periods[0]
    pulses = _track_beats(env, period)
    if len(pulses) < 4:
        pulses = _regular_beats(env, period)
    # The tracked pulse may be the beat, half of it, or a third of it.
    beat_options: tuple[tuple[int, bool], ...] = (
        (TICKS, False), (TICKS, True), (2 * TICKS, False),
        (3 * TICKS, True), (TICKS * 3 // 2, True), (TICKS // 2, False))

    if bpm:
        wanted = 60.0 / float(np.clip(bpm, 20.0, 400.0))
        tracked = float(np.median(np.diff(pulses))) if len(pulses) > 1 else period
        ticks = min(_BEAT_TICK_CHOICES, key=lambda c: abs(np.log(wanted / (tracked * c / TICKS))))
        following: tuple[tuple[int, bool], ...] = ()
        if abs(wanted / (tracked * ticks / TICKS) - 1.0) <= 0.08:
            # The asked-for tempo is the music's own pulse, or a simple
            # multiple of it ("twice as fast"): keep following the player,
            # and only change how many pulses make a beat.
            following = tuple((ticks, triple) for triple in (False, True)
                              if ticks % (3 if triple else 2) == 0
                              and compound in (None, triple))
        if following:
            beat_options = following
        else:
            # A tempo unrelated to anything we heard (or a feel that beat
            # can't be divided into): take the number literally.
            pulses = _regular_beats(env, wanted)
            beat_options = ((TICKS, False), (TICKS, True))

    bars_allowed = (beats_per_bar,) if beats_per_bar else (4, 3, 2)
    feels_allowed = (compound,) if compound is not None else (False, True)

    def read(pulses: np.ndarray):
        pulses = _extend(pulses, first, end)
        pulse_period = float(np.median(np.diff(pulses)))
        evidence = _accents(notes, onset_times, pulses)
        found, ranking = _metrical_grid(evidence, pulse_period, bars_allowed, feels_allowed, beat_options)
        return pulses, pulse_period, evidence, found, ranking

    reading = read(pulses)
    if not bpm and reading[4]:
        # Freely played music has no clear period, and the first guess can be
        # a pulse nobody would count. When some other pulse makes *much* more
        # sense of the accents, the bass and the harmony, that is the one.
        def merit(r) -> float:
            eighths = np.mod(r[2].positions / (TICKS / 2), 1.0)
            return r[4][0][0] + float(np.mean(np.minimum(eighths, 1.0 - eighths) < 0.12))

        best = reading
        for other in periods[1:]:
            tried = _track_beats(env, other)
            if len(tried) < 8:
                continue
            candidate = read(tried)
            if (candidate[4] and candidate[4][0][0] > reading[4][0][0] + MUCH_BETTER
                    and merit(candidate) > merit(best)):
                best = candidate
        reading = best
    pulses, pulse_period, evidence, (beat_ticks, bars, triple, phase), ranking = reading
    alternatives = _alternatives(ranking, (beat_ticks, bars, triple), pulse_period)

    # Beat times: every ``beat_ticks`` ticks, starting from the phase.
    position = np.arange(phase % beat_ticks, (len(pulses) - 1) * TICKS + 1, beat_ticks) / TICKS
    idx = np.clip(np.floor(position).astype(int), 0, len(pulses) - 2)
    beats = pulses[idx] + (position - idx) * (pulses[idx + 1] - pulses[idx])
    beats = _extend(beats, first, end)

    # Where the bar lines fall, as a beat number modulo the bar.
    anchor = int(np.argmin(np.abs(beats - _tick_time(pulses, phase))))
    downbeat = anchor % bars
    # How heavy each beat is, for finding pauses that throw the bars off.
    ticks = np.clip(np.round(np.interp(beats, pulses, np.arange(len(pulses)) * TICKS)).astype(int),
                    0, len(evidence.weight) - 1)
    inside = (beats >= pulses[0]) & (beats <= pulses[-1])
    beats, downbeat, holds = _straighten_holds(
        beats, bars, downbeat, evidence.weight[ticks] * inside, evidence.bass[ticks] * inside, onset_times)
    beats, downbeat, holds = _from_first_note(beats, downbeat, holds, bars, first, downbeat_shift)

    measured = float(np.median(np.diff(beats)))
    return Meter(
        beats=beats,
        bpm=round(60.0 / measured, 1),
        beats_per_bar=bars,
        compound=triple,
        downbeat=downbeat,
        confidence=round(float(confidence), 3),
        alternatives=alternatives,
        holds=holds,
    )


def _from_first_note(
    beats: np.ndarray, downbeat: int, holds: list[int], bars: int, first: float, shift: int = 0,
) -> tuple[np.ndarray, int, list[int]]:
    """Let the first bar line be the last one at or before the first note.

    A pickup may begin well inside a bar that starts before anything is heard,
    so there is a bar's worth of beats put in front. But a note that opens a
    bar a hair early is no pickup: that bar's worth would stay empty. ``shift``
    moves all bar lines by that many beats. Returns the beats, the index of
    the first bar line, and the held beats.
    """
    ahead = bars + 1
    lead = float(np.median(np.diff(beats[:8])))
    beats = np.concatenate([beats[0] - lead * np.arange(ahead, 0, -1), beats])
    downbeat = (downbeat + ahead) % bars
    first_beat = int(np.clip(np.searchsorted(beats, first + 0.08 * lead, side="right") - 1, 0, len(beats) - 1))
    while downbeat + bars <= first_beat:
        downbeat += bars
    downbeat = (downbeat + shift) % bars + (downbeat // bars) * bars
    while downbeat > first_beat:
        downbeat -= bars
    while downbeat < 0:
        downbeat += bars
    return beats, int(downbeat), [h + ahead for h in holds]


def _straighten_holds(
    beats: np.ndarray, bars: int, phase: int, weight: np.ndarray, bass: np.ndarray, onsets: np.ndarray,
) -> tuple[np.ndarray, int, list[int]]:
    """Put the bar lines right again after the music has stood still.

    A pianist lingers on a chord before the next phrase. The beat tracker
    counts straight through, so if the pause is not a whole number of bars
    every bar line after it is off (or, when most of the piece comes after,
    every bar line before it). Pauses are the only places where this can
    happen, so between them the bar lines stay as regular as they were, and
    each stretch may choose for itself on which beat its bars begin. It must
    be clearly better, over several bars, to be allowed to differ.

    ``weight`` and ``bass`` are the accents on each beat. Returns the beats
    with each such pause written as the few beats it stands for, the phase
    (index of a downbeat modulo ``bars``), and the held beats.
    """
    n = len(beats)
    if n < 4 * bars:
        return beats, phase, []
    period = float(np.median(np.diff(beats)))
    at = np.unique(np.round(onsets, 3))
    gaps = [(x, y) for x, y in zip(at, at[1:]) if y - x > 2.4 * period]
    if not gaps:
        return beats, phase, []
    # Slow chords one after another (a last, broadened bar) are one pause.
    stills: list[list[float]] = []
    for x, y in gaps:
        if stills and stills[-1][-1] == x:
            stills[-1].append(y)
        else:
            stills.append([x, y])
    # Each pause: the beat of the last thing played, and the beat of the next.
    spots = [(int(np.argmin(np.abs(beats - s[0]))), int(np.argmin(np.abs(beats - s[-1])))) for s in stills]
    edges = [0] + [b for _, b in spots] + [n]

    pattern = np.full(bars, -1.0 / max(bars - 1, 1))
    pattern[0] = 1.0
    if bars == 4:
        pattern[:] = (1.0, -0.6, 0.2, -0.6)
    scale = float(np.mean(weight[weight > 0])) if (weight > 0).any() else 1.0
    accent = weight / scale + 1.2 * bass
    # gain[s][p]: how well stretch s fits bars that start on beats of phase p.
    gain = np.zeros((len(edges) - 1, bars))
    for s, (a, b) in enumerate(zip(edges, edges[1:])):
        for p in range(bars):
            gain[s, p] = float((accent[a:b] * pattern[(np.arange(a, b) - p) % bars]).sum())

    change = 4.0                                    # what a change of phase must earn
    cost = gain[0].copy()
    back = np.zeros_like(gain, dtype=int)
    for s in range(1, len(gain)):
        options = cost[:, None] - change * (1 - np.eye(bars))
        back[s] = options.argmax(axis=0)
        cost = options.max(axis=0) + gain[s]
    # The reading found for the piece as a whole wins ties.
    cost[phase % bars] += 1e-6
    path = [int(cost.argmax())]
    for s in range(len(gain) - 1, 0, -1):
        path.append(int(back[s, path[-1]]))
    path.reverse()
    if all(p == phase % bars for p in path):
        return beats, phase, []

    out = list(beats[:spots[0][0] + 1])
    holds: list[int] = []
    for s, (last, following) in enumerate(spots):
        here, there = (last - path[s]) % bars, (following - path[s + 1]) % bars
        written = following - last
        if path[s] != path[s + 1]:
            # Finish the bar the pause is in, and no more.
            written = (there - here) % bars or bars
            # What is struck during the pause falls on the beat nearest to its
            # share of the time.
            struck = {0: beats[last], written: beats[following]}
            for x in stills[s][1:-1]:
                k = int(round(written * (x - beats[last]) / (beats[following] - beats[last])))
                if 0 < k < written:
                    struck.setdefault(k, x)
            holds += [len(out) - 1 + k for k in sorted(struck) if k < written]
            at_beats = sorted(struck)
            out.extend(np.interp(np.arange(1, written + 1), at_beats, [struck[k] for k in at_beats]))
        else:
            out.extend(beats[last + 1:following + 1])
        stop = spots[s + 1][0] if s + 1 < len(spots) else n - 1
        out.extend(beats[following + 1:stop + 1])
    return np.array(out), path[0], holds


def _tick_time(pulses: np.ndarray, tick: float) -> float:
    position = tick / TICKS
    i = int(np.clip(np.floor(position), 0, len(pulses) - 2))
    return float(pulses[i] + (position - i) * (pulses[i + 1] - pulses[i]))
