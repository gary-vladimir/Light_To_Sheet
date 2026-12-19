"""
From timed notes to written music.

``build_score`` turns notes (in seconds) plus a metre into bars of notation:

1. **Quantise** — every onset and release is moved to the nearest position a
   musician could write: sixteenths, or eighth-note triplets where a beat is
   clearly divided in three.
2. **Voice** — each hand becomes one line of chords. A chord lasts until the
   hand plays something else (what a pianist reads), with short gaps closed
   up rather than littered with tiny rests. Notes struck together but let go
   at clearly different times are written as they are played: the chord,
   tied on to the notes that keep sounding.
3. **Engrave** — chords and rests are cut at bar lines and beats into values
   that exist (a note five sixteenths long is a quarter tied to a sixteenth),
   then beamed.

Everything is counted in ticks: 12 per quarter note, so sixteenths (3 ticks)
and triplet eighths (4 ticks) are both whole numbers.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from .harmony import Key
from .notes import Note
from .rhythm import Meter, chord_onsets

DIVISIONS = 12                  # ticks per quarter note
EIGHTH = DIVISIONS // 2

TREBLE, BASS = 1, 2             # staff numbers


@dataclass
class Segment:
    """One written symbol: a chord (or rest) of a single notated value."""
    start: int                              # ticks from the start of the bar
    ticks: int
    pitches: tuple[int, ...] = ()           # MIDI numbers; empty = rest
    #: The detected note behind each pitch (``Note.id``), so that a notehead
    #: on the page can be traced back to the note it was written from.
    ids: tuple[int, ...] = ()
    kind: str = "quarter"                   # whole | half | quarter | eighth | 16th
    dots: int = 0
    triplet: bool = False
    tie_in: bool = False                    # every pitch continues from the symbol before
    tied_out: tuple[int, ...] = ()          # the pitches that continue into the next symbol
    tuplet: str = ""                        # "start" | "stop" | ""
    beams: tuple[str, ...] = ()             # one entry per beam level
    full_bar_rest: bool = False

    @property
    def is_rest(self) -> bool:
        return not self.pitches

    @property
    def tie_out(self) -> bool:
        return bool(self.tied_out)


@dataclass
class Measure:
    number: int
    staves: dict[int, list[Segment]] = field(default_factory=lambda: {TREBLE: [], BASS: []})
    #: Clef in force on each staff: "G" (treble) or "F" (bass).
    clefs: dict[int, str] = field(default_factory=lambda: {TREBLE: "G", BASS: "F"})
    #: Octave line over (+1, "8va") or under (-1, "8vb") each staff: the bar
    #: is printed an octave nearer the staff than it sounds. 0 = as written.
    octaves: dict[int, int] = field(default_factory=lambda: {TREBLE: 0, BASS: 0})


@dataclass
class Score:
    title: str
    measures: list[Measure]
    time_signature: tuple[int, int]
    key: Key
    bpm: float
    compound: bool
    measure_ticks: int
    beat_ticks: int
    #: Seconds at which each bar starts, for syncing playback with the page.
    measure_times: list[float] = field(default_factory=list)

    def noteheads(self) -> list[list[int]]:
        """Every notehead on the page and the note it stands for.

        One ``[note id, bar (from 0), staff, tick in the bar, MIDI pitch,
        tied-from-the-left]`` per head. A long note written as several tied
        symbols appears once per symbol, so any of them leads back to it.
        """
        heads: list[list[int]] = []
        for index, measure in enumerate(self.measures):
            for staff in (TREBLE, BASS):
                for seg in measure.staves[staff]:
                    for midi, note_id in zip(seg.pitches, seg.ids):
                        heads.append([note_id, index, staff, seg.start, midi, int(seg.tie_in)])
        return heads


@dataclass
class _Quantised:
    midi: int
    hand: str
    on: int             # ticks from the first bar line
    off: int
    id: int = -1        # the note it came from


#: One hand's chord: ``(start, end, pitches, ids, held)`` in ticks from the
#: first bar line. ``held`` marks what is left of a chord after some of its
#: notes were let go: nothing is struck, the pitches carry on.
_Chord = tuple[int, int, tuple[int, ...], tuple[int, ...], bool]


# ---------------------------------------------------------------------------
# 1. Quantise
# ---------------------------------------------------------------------------

def _quantise(notes: list[Note], meter: Meter) -> tuple[list[_Quantised], dict[str, set[int]]]:
    """Snap notes to the notation grid.

    Returns the quantised notes and, per hand, the set of beats (counted from
    the first bar line) that are written as triplets.
    """
    beat_ticks = 18 if meter.compound else 12
    onsets = chord_onsets(notes)
    on_pos = np.asarray(meter.position(onsets)) - meter.downbeat
    off_pos = np.asarray(meter.position(np.array([n.end for n in notes]))) - meter.downbeat

    triplet_beats: dict[str, set[int]] = {"L": set(), "R": set()}
    if not meter.compound:
        for hand in ("L", "R"):
            idx = [i for i, n in enumerate(notes) if n.hand == hand]
            if not idx:
                continue
            pos = on_pos[idx]
            duple = np.round(pos * 4) / 4
            triple = np.round(pos * 3) / 3
            beat_of = np.floor(duple + 1e-9).astype(int)
            for beat in np.unique(beat_of):
                sel = beat_of == beat
                e2 = np.abs(pos[sel] - duple[sel])
                e3 = np.abs(pos[sel] - triple[sel])
                frac = triple[sel] - np.floor(triple[sel] + 1e-9)
                on_third = (frac > 0.2) & (frac < 0.8) & (e3 < 0.06) & (e2 > 0.05)
                if on_third.any() and float((e2 ** 2).sum() - (e3 ** 2).sum()) > 0.004 * sel.sum():
                    triplet_beats[hand].add(int(beat))

    def snap(position: float, hand: str) -> int:
        if meter.compound:
            return int(round(position * 6)) * 3
        beat = int(np.floor(position + 1e-9))
        if beat in triplet_beats[hand]:
            return int(round(position * 3)) * 4
        # A position just short of a triplet beat belongs to the duple beat before it.
        return int(round(position * 4)) * 3

    out: list[_Quantised] = []
    for n, a, b in zip(notes, on_pos, off_pos):
        on = max(snap(float(a), n.hand), 0)
        off = snap(float(b), n.hand)
        smallest = 4 if (not meter.compound and on // beat_ticks in triplet_beats[n.hand]) else 3
        if on % smallest:
            on -= on % smallest
        off = max(off, on + smallest)
        # When exactly a long note is let go is the loosest thing in anyone's
        # playing, and the least a reader needs: to the eighth is plenty.
        # Finer than that only litters the page with sixteenth rests and ties.
        in_triplet = not meter.compound and off // beat_ticks in triplet_beats[n.hand]
        if off - on >= beat_ticks and not in_triplet:
            off = max(int(round(off / EIGHTH)) * EIGHTH, on + beat_ticks)
        out.append(_Quantised(midi=n.midi, hand=n.hand, on=on, off=off, id=n.id))
    return out, triplet_beats


# ---------------------------------------------------------------------------
# 2. Voice
# ---------------------------------------------------------------------------

def _voice(quantised: list[_Quantised], beat_ticks: int, triplets: set[int] = frozenset()) -> list[_Chord]:
    """One hand as a line of ``(start, end, pitches, ids, held)`` chords, in tick order."""
    chords: dict[int, list[_Quantised]] = {}
    for q in quantised:
        chords.setdefault(q.on, []).append(q)
    starts = sorted(chords)
    line: list[_Chord] = []
    for i, start in enumerate(starts):
        members = chords[start]
        end = max(q.off for q in members)
        if i + 1 < len(starts):
            nxt = starts[i + 1]
            if end > nxt:
                end = nxt                       # the hand moves on
            elif nxt - end < beat_ticks:
                end = nxt                       # close small gaps: read as legato
        if end <= start:
            continue
        # One head per pitch; of two notes snapped onto the same pitch the longer speaks.
        by_pitch: dict[int, _Quantised] = {}
        for q in members:
            if q.midi not in by_pitch or q.off > by_pitch[q.midi].off:
                by_pitch[q.midi] = q

        # When is each note let go? Fingers never leave a chord at quite the
        # same moment, so small differences are read as "together". A note
        # that stops well before the rest (a third of the chord's length, and
        # at least a beat) is written as short as it is. Releases are read to
        # the eighth, or to the beat where the beat is a triplet.
        length = end - start
        unit = beat_ticks if (start % EIGHTH or (start // beat_ticks) in triplets) else EIGHTH
        release: dict[int, int] = {}
        for midi, q in by_pitch.items():
            off = min(q.off, end)
            off = int(round(off / unit)) * unit
            if off <= start or end - off < max(beat_ticks, length / 3):
                off = end
            release[midi] = off

        piece = start
        for cut in sorted(set(release.values())):
            pitches = tuple(sorted(m for m, off in release.items() if off >= cut))
            line.append((piece, cut, pitches, tuple(by_pitch[m].id for m in pitches), piece > start))
            piece = cut
    return line


# ---------------------------------------------------------------------------
# 3. Engrave
# ---------------------------------------------------------------------------

def _values(
    pos: int, ticks: int, measure_ticks: int, beat_ticks: int, compound: bool, triplet_beat,
) -> list[tuple[int, str, int, bool]]:
    """Cut a span inside one bar into writable values.

    ``pos`` is ticks from the bar's start. Returns ``(ticks, kind, dots,
    triplet)`` tuples that add up to ``ticks``. Long values are only used
    where they do not hide the beat.
    """
    out: list[tuple[int, str, int, bool]] = []
    end = pos + ticks
    beats = measure_ticks // beat_ticks
    while pos < end:
        beat, offset = divmod(pos, beat_ticks)
        remaining = end - pos
        if offset == 0 and remaining >= beat_ticks:
            whole_beats = min(remaining // beat_ticks, beats - beat)
            if compound:
                if whole_beats >= 4 and beat == 0 and beats == 4:
                    take = (72, "whole", 1, False)
                elif whole_beats >= 2 and beat % 2 == 0:
                    take = (36, "half", 1, False)
                else:
                    take = (18, "quarter", 1, False)
            else:
                strong = (beats == 4 and beat in (0, 2)) or (beats == 3 and beat in (0, 1)) or \
                         (beats == 2 and beat == 0)
                if whole_beats >= 4 and beat == 0 and beats == 4:
                    take = (48, "whole", 0, False)
                elif whole_beats >= 3 and beat == 0 and beats in (3, 4):
                    take = (36, "half", 1, False)
                elif whole_beats >= 2 and strong:
                    take = (24, "half", 0, False)
                elif remaining == 18 and strong and pos + 18 <= measure_ticks:
                    take = (18, "quarter", 1, False)
                else:
                    take = (12, "quarter", 0, False)
        else:
            within = min(remaining, beat_ticks - offset)
            if compound:
                if within >= 12 and offset in (0, 6):
                    take = (12, "quarter", 0, False)
                elif within >= 9 and offset in (0, 9):
                    take = (9, "eighth", 1, False)
                elif within >= 6:
                    take = (6, "eighth", 0, False)
                else:
                    take = (3, "16th", 0, False)
            elif triplet_beat(beat) and within % 4 == 0 and offset % 4 == 0:
                if within >= 8:
                    take = (8, "quarter", 0, True)
                else:
                    take = (4, "eighth", 0, True)
            else:
                if within >= 9 and offset in (0, 3):
                    take = (9, "eighth", 1, False)
                elif within >= 6:
                    take = (6, "eighth", 0, False)
                else:
                    take = (min(3, within), "16th", 0, False)
        out.append(take)
        pos += take[0]
    return out


def _beam(segments: list[Segment], beat_ticks: int) -> None:
    """Join eighths and sixteenths within each beat with beams."""
    def levels(seg: Segment) -> int:
        if seg.is_rest:
            return 0
        return {"eighth": 1, "16th": 2}.get(seg.kind, 0)

    groups: list[list[Segment]] = []
    current: list[Segment] = []
    current_beat = -1
    for seg in segments:
        beat = seg.start // beat_ticks
        if levels(seg) and (beat == current_beat or not current):
            if not current:
                current_beat = beat
            current.append(seg)
        else:
            if len(current) > 1:
                groups.append(current)
            current = [seg] if levels(seg) else []
            current_beat = beat
    if len(current) > 1:
        groups.append(current)

    for group in groups:
        n = len(group)
        for i, seg in enumerate(group):
            marks = ["begin" if i == 0 else "end" if i == n - 1 else "continue"]
            if levels(seg) >= 2:
                before = i > 0 and levels(group[i - 1]) >= 2
                after = i < n - 1 and levels(group[i + 1]) >= 2
                if before and after:
                    marks.append("continue")
                elif after:
                    marks.append("begin")
                elif before:
                    marks.append("end")
                else:
                    marks.append("forward hook" if i == 0 else "backward hook")
            seg.beams = tuple(marks)


def _engrave_staff(
    line: list[_Chord], n_measures: int, measure_ticks: int,
    beat_ticks: int, compound: bool, triplets: set[int],
) -> list[list[Segment]]:
    """Lay one hand's chords out bar by bar, with rests and ties."""
    bars: list[list[Segment]] = [[] for _ in range(n_measures)]
    beats_per_bar = measure_ticks // beat_ticks
    previous: list[Segment | None] = [None]         # the symbol written last

    def place(start: int, end: int, pitches: tuple[int, ...] = (), ids: tuple[int, ...] = (),
              held: bool = False) -> None:
        cursor = start
        struck = not held                           # is the next symbol a fresh attack?
        while cursor < end:
            bar = cursor // measure_ticks
            if bar >= n_measures:
                break
            bar_start = bar * measure_ticks
            piece_end = min(end, bar_start + measure_ticks)

            def is_triplet(beat: int, bar: int = bar) -> bool:
                return (bar * beats_per_bar + beat) in triplets

            if not pitches and cursor == bar_start and piece_end == bar_start + measure_ticks:
                seg = Segment(start=0, ticks=measure_ticks, kind="whole", full_bar_rest=True)
                bars[bar].append(seg)
                previous[0] = seg
                cursor = piece_end
                continue
            pos = cursor - bar_start
            for ticks, kind, dots, triplet in _values(pos, piece_end - cursor, measure_ticks,
                                                      beat_ticks, compound, is_triplet):
                seg = Segment(start=pos, ticks=ticks, pitches=pitches, ids=ids, kind=kind, dots=dots,
                              triplet=triplet)
                if pitches and not struck:
                    # Carried over from the symbol before: tie every pitch
                    # that is still sounding.
                    seg.tie_in = True
                    before = previous[0]
                    if before is not None:
                        before.tied_out = tuple(p for p in before.pitches if p in pitches)
                bars[bar].append(seg)
                previous[0] = seg
                struck = False
                pos += ticks
            cursor = piece_end

    cursor = 0
    for start, end, pitches, ids, held in line:
        if start > cursor:
            place(cursor, start)
        place(start, end, pitches, ids, held)
        cursor = max(cursor, end)
    total = n_measures * measure_ticks
    if cursor < total:
        place(cursor, total)

    for segments in bars:
        # Triplet brackets, one per beat.
        by_beat: dict[int, list[Segment]] = {}
        for seg in segments:
            if seg.triplet:
                by_beat.setdefault(seg.start // beat_ticks, []).append(seg)
        for group in by_beat.values():
            if len(group) >= 2:
                group[0].tuplet = "start"
                group[-1].tuplet = "stop"
        _beam(segments, beat_ticks)
    return bars


def _choose_clefs(bars: list[list[Segment]], home: str) -> list[str]:
    """Pick a clef for every bar of one staff.

    Each hand keeps its own staff, but hands wander: a left hand that climbs
    above middle C for a few bars is far easier to read in treble clef than
    on a ladder of ledger lines. The clef changes only when the music has
    clearly moved, and stays put for at least two bars.
    """
    clefs: list[str] = []
    current = home
    for bar in bars:
        pitches = [p for seg in bar for p in seg.pitches]
        if pitches:
            centre = sum(pitches) / len(pitches)
            if current == "F" and centre >= 65:          # around F above middle C
                current = "G"
            elif current == "G" and centre <= 53:        # around F below middle C
                current = "F"
        clefs.append(current)
    # Undo one-bar excursions: they cost two clef changes to save a few ledger lines.
    for i in range(1, len(clefs) - 1):
        if clefs[i] != clefs[i - 1] and clefs[i + 1] == clefs[i - 1]:
            clefs[i] = clefs[i - 1]
    return clefs


# Pitches at which reading turns into counting ledger lines.
_HIGH = {"enter": 91, "stay": 84, "floor": 72}      # G6 (4 lines above the treble staff), C6, C5
_LOW = {"enter": 31, "stay": 36, "ceiling": 50}     # G1 (4 lines below the bass staff), C2, D3


def _choose_octaves(bars: list[list[Segment]], clefs: list[str], staff: int) -> list[int]:
    """Decide where a staff gets an 8va (or 8vb) line.

    A passage far above the treble staff is printed an octave lower under an
    "8va" bracket, as publishers do: nobody reads six ledger lines at sight.
    The line starts where the music climbs that high, carries on while it
    stays up there, and ends as soon as a bar would be pushed below the staff
    by it. The bass staff gets the mirror image for the very low octaves.
    """
    out: list[int] = []
    current = 0
    for bar, clef in zip(bars, clefs):
        pitches = [p for seg in bar for p in seg.pitches]
        if not pitches:
            current = 0                                   # a line does not span an empty bar
        elif staff == TREBLE and clef == "G":
            top, bottom = max(pitches), min(pitches)
            if bottom < _HIGH["floor"]:
                current = 0
            elif top >= _HIGH["enter"]:
                current = 1
            elif top < _HIGH["stay"]:
                current = 0
        elif staff == BASS and clef == "F":
            top, bottom = max(pitches), min(pitches)
            if top > _LOW["ceiling"]:
                current = 0
            elif bottom <= _LOW["enter"]:
                current = -1
            elif bottom > _LOW["stay"]:
                current = 0
        else:
            current = 0
        out.append(current)

    # A page that flickers between 8va and loco is harder to read than
    # either. Join two lines that are one bar apart when that bar can live an
    # octave lower too, and drop a one-bar line unless the bar is extreme.
    def fits(i: int, shift: int) -> bool:
        pitches = [p for seg in bars[i] for p in seg.pitches]
        if not pitches:
            return False
        return min(pitches) >= _HIGH["floor"] if shift > 0 else max(pitches) <= _LOW["ceiling"]

    for i in range(1, len(out) - 1):
        if not out[i] and out[i - 1] and out[i - 1] == out[i + 1] and fits(i, out[i - 1]):
            out[i] = out[i - 1]
    for i, shift in enumerate(out):
        alone = shift and (i == 0 or out[i - 1] != shift) and (i == len(out) - 1 or out[i + 1] != shift)
        if alone:
            pitches = [p for seg in bars[i] for p in seg.pitches]
            extreme = max(pitches) >= 96 if shift > 0 else min(pitches) <= 26      # C7 / D1
            if not extreme:
                out[i] = 0
    return out


def build_score(notes: list[Note], meter: Meter, key: Key, title: str = "Untitled") -> Score:
    """Notate ``notes`` (which must already have hands assigned)."""
    beat_ticks = 18 if meter.compound else 12
    measure_ticks = beat_ticks * meter.beats_per_bar

    quantised, triplet_beats = _quantise(notes, meter)
    last = max((q.off for q in quantised), default=measure_ticks)
    n_measures = max(1, int(np.ceil(last / measure_ticks)))

    staves = {}
    for staff, hand in ((TREBLE, "R"), (BASS, "L")):
        line = _voice([q for q in quantised if q.hand == hand], beat_ticks, triplet_beats[hand])
        staves[staff] = _engrave_staff(line, n_measures, measure_ticks, beat_ticks,
                                       meter.compound, triplet_beats[hand])

    clefs = {TREBLE: _choose_clefs(staves[TREBLE], "G"), BASS: _choose_clefs(staves[BASS], "F")}
    octaves = {staff: _choose_octaves(staves[staff], clefs[staff], staff) for staff in (TREBLE, BASS)}
    measures = [
        Measure(number=i + 1,
                staves={TREBLE: staves[TREBLE][i], BASS: staves[BASS][i]},
                clefs={TREBLE: clefs[TREBLE][i], BASS: clefs[BASS][i]},
                octaves={TREBLE: octaves[TREBLE][i], BASS: octaves[BASS][i]})
        for i in range(n_measures)
    ]
    bar_positions = meter.downbeat + np.arange(n_measures + 1) * meter.beats_per_bar
    measure_times = [round(float(t), 4) for t in np.asarray(meter.time(bar_positions.astype(float)))]

    return Score(
        title=title,
        measures=measures,
        time_signature=meter.time_signature,
        key=key,
        bpm=meter.bpm,
        compound=meter.compound,
        measure_ticks=measure_ticks,
        beat_ticks=beat_ticks,
        measure_times=measure_times,
    )
