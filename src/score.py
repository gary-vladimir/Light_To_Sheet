"""
From timed notes to written music.

``build_score`` turns notes (in seconds) plus a metre into bars of notation:

1. **Quantise** — every onset and release is moved to the nearest position a
   musician could write: sixteenths, or eighth-note triplets where a beat is
   clearly divided in three.
2. **Voice** — each hand becomes a line of chords. A chord lasts until the
   hand plays something else (what a pianist reads), with short gaps closed
   up rather than littered with tiny rests, and with longer ones closed when
   the pedal carries the sound across. Notes struck together but let go at
   clearly different times are written as they are played: the chord, tied on
   to the notes that keep sounding. Where a hand holds something *while* it
   moves on — a bass note under an arpeggio, a chord under a tune — what is
   held becomes a second voice on the same staff.
3. **Engrave** — chords and rests are cut at bar lines and beats into values
   that exist (a note five sixteenths long is a quarter tied to a sixteenth),
   then beamed.

Everything is counted in ticks: 12 per quarter note, so sixteenths (3 ticks)
and triplet eighths (4 ticks) are both whole numbers.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from .harmony import ChordName, Key, name_chord
from .notes import Note
from .rhythm import Meter, chord_onsets, rolled_chords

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
    bracket: bool = False                   # on the first note of a triplet no beam holds together
    beams: tuple[str, ...] = ()             # one entry per beam level
    full_bar_rest: bool = False
    covered: bool = False                   # a rest while the staff's other voice sounds
    hidden: bool = False                    # a rest no reader needs: left blank
    #: Where a rest stands beside another voice: steps (line, space, line, …)
    #: above the middle line. None = the usual place.
    line: int | None = None
    rolled: bool = False                    # an arpeggio sign: spread from the bottom up
    fermata: bool = False
    fingers: tuple[int, ...] = ()           # the finger printed at each pitch, 0 for none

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
    #: What each hand holds while it plays on: a second voice, without rests.
    held: dict[int, list[Segment]] = field(default_factory=lambda: {TREBLE: [], BASS: []})
    #: Clef in force on each staff: "G" (treble) or "F" (bass).
    clefs: dict[int, str] = field(default_factory=lambda: {TREBLE: "G", BASS: "F"})
    #: Octave line over (+1, "8va") or under (-1, "8vb") each staff: the bar
    #: is printed an octave nearer the staff than it sounds. 0 = as written.
    octaves: dict[int, int] = field(default_factory=lambda: {TREBLE: 0, BASS: 0})
    #: Key signature in force.
    key: Key | None = None
    #: Chord names over the bar: ``(tick, chord)``.
    chords: list[tuple[int, ChordName]] = field(default_factory=list)

    def voices(self, staff: int) -> list[list[Segment]]:
        return [self.staves[staff]] + ([self.held[staff]] if self.held[staff] else [])

    def moving_on_top(self, staff: int) -> bool | None:
        """Is the moving line the upper one of two voices? None when a voice has the staff to itself."""
        moving, held = ([p for seg in voice[staff] for p in seg.pitches] for voice in (self.staves, self.held))
        if not moving or not held:
            return None
        return sum(moving) / len(moving) >= sum(held) / len(held)


@dataclass
class Score:
    title: str
    measures: list[Measure]
    time_signature: tuple[int, int]
    key: Key                    # the signature the piece opens with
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
                for seg in (s for voice in measure.voices(staff) for s in voice):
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
    sound: float = 0.0  # when it stops sounding, which with the pedal is later than ``off``
    rolled: bool = False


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
    sound_pos = np.asarray(meter.position(np.array([n.end + n.ring for n in notes]))) - meter.downbeat
    rolled = {i for roll in rolled_chords(notes) for i in roll}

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
                # The first third alone is an eighth played early, not a triplet:
                # those have something on the last third, too.
                if (on_third & (frac > 0.5)).any() and float((e2 ** 2).sum() - (e3 ** 2).sum()) > 0.004 * sel.sum():
                    triplet_beats[hand].add(int(beat))

    def snap(position: float, hand: str) -> int:
        if meter.compound:
            return int(round(position * 6)) * 3
        beat = int(np.floor(position + 1e-9))
        if beat in triplet_beats[hand]:
            return int(round(position * 3)) * 4
        # A position just short of a triplet beat belongs to the duple beat before it.
        # Eighths are far more common than lone sixteenths, so they get the
        # benefit of the doubt when a note falls between the two.
        options = [k + (0.16 if k % 2 else 0.0) * 1j for k in range(int(position * 4) - 1, int(position * 4) + 3)]
        return int(min(options, key=lambda o: abs(position * 4 - o.real) + o.imag).real) * 3

    out: list[_Quantised] = []
    for i, (n, a, b) in enumerate(zip(notes, on_pos, off_pos)):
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
        out.append(_Quantised(midi=n.midi, hand=n.hand, on=on, off=off, id=n.id,
                              sound=max(float(sound_pos[i]) * beat_ticks, off) if n.ring > 0 else off,
                              rolled=i in rolled))
    return out, triplet_beats


# ---------------------------------------------------------------------------
# 2. Voice
# ---------------------------------------------------------------------------

_CARRIED = 0.6          # share of a gap the sound must fill for the gap to be written as held


def _separate(
    quantised: list[_Quantised], beat_ticks: int, measure_ticks: int,
) -> tuple[list[_Quantised], list[_Chord]]:
    """Take out of one hand what it holds while it plays on.

    Two things count as held. A **key kept down** at least a beat into what
    the hand plays next. And a **chord caught in the pedal**: struck on a
    beat, let go so that the hand can play a tune above it, and still heard
    until the next chord. (A single note in the pedal is not enough: broken
    chords would all turn into two voices.)

    Returns the notes of the moving line, and the held chords; the held line
    never overlaps itself.
    """
    groups: dict[int, list[_Quantised]] = {}
    for q in quantised:
        groups.setdefault(q.on, []).append(q)
    starts = sorted(groups)
    onsets_of: dict[int, list[int]] = {}
    for q in quantised:
        onsets_of.setdefault(q.midi, []).append(q.on)

    moving: list[_Quantised] = []
    held: list[_Chord] = []
    busy = 0                                            # the held line is taken until here
    for i, start in enumerate(starts):
        members = groups[start]
        if i + 1 == len(starts) or start % beat_ticks or start < busy:
            moving += members
            continue
        after = starts[i + 1]
        bar_end = (start // measure_ticks + 1) * measure_ticks

        keys = [q for q in members if q.off >= after + beat_ticks]
        end = 0
        chosen: list[_Quantised] = []
        if len({q.midi for q in members}) >= 2:
            # How far does the pedal carry this chord? At most to the next one.
            stop = min(next((s for s in starts[i + 1:] if len(groups[s]) >= 2), bar_end), bar_end)
            reach = max(q.sound for q in members)
            if reach >= start + _CARRIED * (stop - start) + 1e-6:
                end = stop
            else:
                end = int(reach // beat_ticks) * beat_ticks
            continues = bool(held) and held[-1][1] == start
            if end >= after + (EIGHTH if continues else beat_ticks) and end % EIGHTH == 0:
                # Without any pedal, what the fingers let go belongs to the moving
                # line. With it a chord goes together: one note of several is
                # too hard to hear out to say that it alone stopped.
                pedal = any(q.sound > q.off for q in members)
                chosen = members if pedal else keys
            else:
                end = 0
        if keys and not chosen:
            chosen = keys
            end = max(q.off for q in keys)
            end = int(round(end / beat_ticks)) * beat_ticks
            sound = max(q.sound for q in keys)
            if end < bar_end and sound >= end + _CARRIED * (bar_end - end):
                end = bar_end
        # A pitch struck again before the end: let the whole chord go there if
        # that still leaves it long enough, else that pitch joins the moving line.
        while chosen:
            again = min((s for q in chosen for s in onsets_of[q.midi] if start < s < end), default=end)
            if again == end:
                break
            whole = again // beat_ticks * beat_ticks    # a held chord is one clean value
            if whole >= after + beat_ticks:
                end = whole
            else:
                chosen = [q for q in chosen if again not in onsets_of[q.midi]]
        if len({q.midi for q in chosen}) == 1 and chosen[0].off < after + beat_ticks:
            chosen = []                                 # one note left in the pedal is not a chord
        if not chosen or end < after + EIGHTH:
            moving += members
            continue
        by_pitch = {q.midi: q for q in chosen}
        pitches = tuple(sorted(by_pitch))
        held.append((start, end, pitches, tuple(by_pitch[m].id for m in pitches), False))
        ids = {id(q) for q in chosen}
        moving += [q for q in members if id(q) not in ids]
        busy = end
    return moving, held


def _voice(quantised: list[_Quantised], beat_ticks: int, measure_ticks: int,
           triplets: set[int] = frozenset(), beside: list[_Chord] = ()) -> list[_Chord]:
    """One hand as a line of ``(start, end, pitches, ids, held)`` chords, in tick order.

    ``beside`` are the chords the same hand holds meanwhile. Where it strikes
    one, this line ends as well, unless its key stays down.
    """
    chords: dict[int, list[_Quantised]] = {}
    for q in quantised:
        chords.setdefault(q.on, []).append(q)
    starts = sorted(chords)
    strikes = [chord[0] for chord in beside]
    line: list[_Chord] = []
    for i, start in enumerate(starts):
        members = chords[start]
        end = max(q.off for q in members)
        nxt = starts[i + 1] if i + 1 < len(starts) else None
        strike = next((s for s in strikes if s > start), None)
        if strike is not None and end <= strike and (nxt is None or strike < nxt):
            nxt = strike
        if nxt is not None:
            if end > nxt:
                end = nxt                       # the hand moves on
            elif nxt - end < beat_ticks:
                end = nxt                       # close small gaps: read as legato
        # The pedal holds what the fingers have let go.
        limit = nxt if nxt is not None else (start // measure_ticks + 1) * measure_ticks
        limit = min(limit, (end // measure_ticks + 1) * measure_ticks)
        sound = max(q.sound for q in members)
        if end < limit:
            if sound >= end + _CARRIED * (limit - end):
                end = limit
            else:
                end = max(end, int(sound // beat_ticks) * beat_ticks)
        if end < limit:
            # Before a rest nobody writes how short a note was to the sixteenth.
            tail = end % beat_ticks
            if start % EIGHTH == 0 and end - start < EIGHTH:
                end = start + EIGHTH
            elif 0 < tail < EIGHTH and end - tail > start:
                end -= tail
            end = min(end, limit)
        pedalled = sound > max(q.off for q in members) and sound >= end - EIGHTH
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
            if pedalled or off <= start or end - off < max(beat_ticks, length / 3):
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
                elif beats == 4 and beat == 1 and remaining in (24, 36) and pos + remaining <= measure_ticks:
                    take = (remaining, "half", int(remaining == 36), False)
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
            elif (offset == EIGHTH and remaining in (12, 18) and beats in (2, 4) and beat % 2 == 0
                  and pos + remaining <= measure_ticks and not triplet_beat(beat + 1)):
                # Off the beat but inside half a bar: everyone reads eighth-quarter-eighth.
                take = (remaining, "quarter", int(remaining == 18), False)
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


def _rest_values(
    pos: int, ticks: int, measure_ticks: int, beat_ticks: int, compound: bool, triplet_beat,
) -> list[tuple[int, str, int, bool]]:
    """Cut a silence inside one bar into rests (the same tuples as :func:`_values`).

    A note may run across the beat, a rest shows it: it completes a beat that
    has begun, then stands for whole ones, two at a time only where they are
    half of the bar. In simple time none is dotted but the one that opens a
    beat.
    """
    out: list[tuple[int, str, int, bool]] = []
    end = pos + ticks
    halves = measure_ticks == 4 * beat_ticks
    while pos < end:
        beat, offset = divmod(pos, beat_ticks)
        within = min(end - pos, beat_ticks - offset)
        if within == beat_ticks:
            if halves and beat % 2 == 0 and end - pos >= 2 * beat_ticks:
                take = (2 * beat_ticks, "half", int(compound), False)
            else:
                take = (beat_ticks, "quarter", int(compound), False)
        elif compound:
            if within >= 12 and offset == 0:
                take = (12, "quarter", 0, False)
            elif within >= EIGHTH and offset % EIGHTH == 0:
                take = (EIGHTH, "eighth", 0, False)
            else:
                take = (3, "16th", 0, False)
        elif triplet_beat(beat) and within % 4 == 0 and offset % 4 == 0:
            take = (8, "quarter", 0, True) if within == 8 else (4, "eighth", 0, True)
        elif within == 9 and offset == 0:
            take = (9, "eighth", 1, False)
        elif within >= EIGHTH and offset % EIGHTH == 0:
            take = (EIGHTH, "eighth", 0, False)
        else:
            take = (min(3, within), "16th", 0, False)
        out.append(take)
        pos += take[0]
    return out


def _rests(
    start: int, end: int, held: list[tuple[int, int]], measure_ticks: int, beat_ticks: int, compound: bool, triplet_beat,
) -> list[Segment]:
    """The rests of one voice for a silence inside a bar, in ticks from the bar's start.

    ``held`` says when the other voice on the staff sounds. While it does, a
    reader misses nothing in the whole beats before this voice comes in or
    after it has ended, nor in those the other voice takes over with a chord
    of its own: such rests are left blank, as publishers do. What is written
    is the rest that completes a beat, and the one between two notes.
    """
    if start == 0 and end == measure_ticks and not held:
        return [Segment(start=0, ticks=measure_ticks, kind="whole", full_bar_rest=True)]
    # Where the other voice begins or stops, a new rest begins.
    cuts = sorted({start, end} | {t for span in held for t in span if start < t < end
                                  and not (t % beat_ticks and triplet_beat(t // beat_ticks))})
    out: list[Segment] = []
    for a, b in zip(cuts, cuts[1:]):
        beside = next((span for span in held if span[0] <= a and b <= span[1]), None)
        blank = beside is not None and (start == 0 or end == measure_ticks or beside[0] == a)
        pos = a
        for ticks, kind, dots, triplet in _rest_values(a, b - a, measure_ticks, beat_ticks, compound, triplet_beat):
            whole = pos % beat_ticks == 0 and ticks % beat_ticks == 0
            out.append(Segment(start=pos, ticks=ticks, kind=kind, dots=dots, triplet=triplet,
                               covered=beside is not None, hidden=blank and whole))
            pos += ticks
    return out


def _beam(segments: list[Segment], beat_ticks: int, measure_ticks: int) -> None:
    """Join eighths and sixteenths with beams: by the beat, and plain eighths by the half bar."""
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

    if beat_ticks == DIVISIONS and measure_ticks in (2 * beat_ticks, 4 * beat_ticks):
        joined: list[list[Segment]] = []
        for group in groups:
            def plain(g: list[Segment]) -> bool:
                return len(g) == 2 and all(s.kind == "eighth" and not s.dots and not s.triplet for s in g)
            if (joined and plain(joined[-1]) and plain(group) and joined[-1][0].start % (2 * beat_ticks) == 0
                    and group[0].start == joined[-1][0].start + beat_ticks):
                joined[-1] = joined[-1] + group
            else:
                joined.append(group)
        groups = joined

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
    beat_ticks: int, compound: bool, triplets: set[int], beside: list[_Chord] | None = None,
) -> list[list[Segment]]:
    """Lay one hand's chords out bar by bar, with rests and ties.

    ``beside`` is the other voice on the same staff, which decides what rests
    are needed.
    """
    bars: list[list[Segment]] = [[] for _ in range(n_measures)]
    beats_per_bar = measure_ticks // beat_ticks
    previous: list[Segment | None] = [None]         # the symbol written last

    def silence(start: int, end: int) -> None:
        for bar in range(start // measure_ticks, min((end - 1) // measure_ticks + 1, n_measures)):
            zero = bar * measure_ticks
            held = [(a - zero, b - zero) for a, b, *_ in beside or [] if a < zero + measure_ticks and b > zero]
            bars[bar] += _rests(max(start - zero, 0), min(end - zero, measure_ticks), held, measure_ticks, beat_ticks,
                                compound, lambda beat, bar=bar: (bar * beats_per_bar + beat) in triplets)

    def place(start: int, end: int, pitches: tuple[int, ...], ids: tuple[int, ...], held: bool) -> None:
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

            pos = cursor - bar_start
            for ticks, kind, dots, triplet in _values(pos, piece_end - cursor, measure_ticks,
                                                      beat_ticks, compound, is_triplet):
                seg = Segment(start=pos, ticks=ticks, pitches=pitches, ids=ids, kind=kind, dots=dots,
                              triplet=triplet)
                if not struck:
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
            silence(cursor, start)
        place(start, end, pitches, ids, held)
        cursor = max(cursor, end)
    if cursor < n_measures * measure_ticks:
        silence(cursor, n_measures * measure_ticks)

    for segments in bars:
        _beam(segments, beat_ticks, measure_ticks)
        # Triplets, one per beat.
        by_beat: dict[int, list[Segment]] = {}
        for seg in segments:
            if seg.triplet:
                by_beat.setdefault(seg.start // beat_ticks, []).append(seg)
        for group in by_beat.values():
            if len(group) >= 2:
                group[0].tuplet = "start"
                group[-1].tuplet = "stop"
                group[0].bracket = not all(seg.beams for seg in group)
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


#: The middle line of the staff in each clef (B4, D3), in steps of the scale.
MIDDLE_LINE = {"G": 7 * 4 + 6, "F": 7 * 3 + 1}
#: How far each rest reaches above and below the line it stands on, in steps.
_REST_REACH = {"half": (1, 0), "quarter": (3, 3), "eighth": (2, 2), "16th": (2, 4)}


def _place_rests(measure: Measure) -> None:
    """Move the rests of two voices on a staff apart.

    The upper voice's rests go into the upper half of the staff, the lower
    one's into the lower half, and from there outwards by whole spaces, no
    farther than it takes to keep clear of the other voice's notes. A rest
    where the other voice is silent stands for both and stays in the middle.
    """
    for staff in (TREBLE, BASS):
        on_top = measure.moving_on_top(staff)
        if on_top is None:
            continue
        away = 1 if on_top else -1
        zero = MIDDLE_LINE[measure.clefs[staff]] + 7 * measure.octaves[staff]

        def height(midi: int) -> int:
            """How far a notehead lies from the middle line, counted towards this voice's side."""
            step, _, octave = measure.key.spell(midi)
            return away * (7 * octave + "CDEFGAB".index(step) - zero)

        for rest in measure.staves[staff]:
            if not rest.is_rest or not rest.covered or rest.hidden:
                continue
            up, down = _REST_REACH[rest.kind]
            inwards = down if on_top else up
            line = 2
            for seg in measure.held[staff]:
                if seg.start <= rest.start < seg.start + seg.ticks:
                    nearest = max(height(midi) for midi in seg.pitches)
                    # Right above a notehead there must be some air between the two.
                    clear = nearest + inwards + 2 if seg.start == rest.start else nearest
                    line = max(line, clear + clear % 2)
            rest.line = away * line


def _name_chords(quantised: list[_Quantised], n_measures: int, measure_ticks: int,
                 beat_ticks: int) -> list[list[tuple[int, ChordName]]]:
    """Name the harmony over every bar: once, or twice where it changes half-way.

    A name is only written where the notes spell a chord out plainly, and
    only when it differs from the one before.
    """
    out: list[list[tuple[int, ChordName]]] = [[] for _ in range(n_measures)]
    beats = measure_ticks // beat_ticks
    half = measure_ticks // 2 if beats % 2 == 0 else measure_ticks
    begins = np.array([q.on for q in quantised])
    silent = np.array([max(q.off, q.sound) for q in quantised])

    def hear(a: int, b: int) -> ChordName | None:
        weight = np.zeros(12)
        lowest = None
        for i in np.flatnonzero((begins < b) & (silent > a)):
            q = quantised[i]
            length = min(max(q.off, q.sound), b) - max(q.on, a)
            # Struck here counts for more than ringing on from before.
            weight[q.midi % 12] += min(length, 2 * beat_ticks) * (1.0 if q.on >= a else 0.4)
            if q.on >= a and (lowest is None or q.midi < lowest):
                lowest = q.midi
        if lowest is None or np.count_nonzero(weight) < 2:
            return None
        return name_chord(weight, lowest % 12)

    last: tuple[int, str, int] | None = None
    for bar in range(n_measures):
        a = bar * measure_ticks
        whole = hear(a, a + measure_ticks)
        parts = [(0, hear(a, a + half)), (half, hear(a + half, a + measure_ticks))] if half < measure_ticks else []
        if parts and parts[0][1] and parts[1][1]:
            one, two = parts[0][1], parts[1][1]
            split = one.root != two.root and min(one.fit, two.fit) >= (whole.fit if whole else 0) - 0.02
            found = parts if split else [(0, whole or one)]
        else:
            found = [(0, whole)] if whole else [p for p in parts if p[1]]
        for tick, chord in found:
            this = (chord.root, chord.kind, chord.bass)
            if this != last:
                out[bar].append((tick, chord))
            last = this
    return out


def build_score(notes: list[Note], meter: Meter, key: Key, title: str = "Untitled",
                keys: list[tuple[int, Key]] | None = None, chord_names: bool = False) -> Score:
    """Notate ``notes`` (which must already have hands assigned).

    ``keys`` lists changes of key signature as ``(first bar, key)``; without
    it ``key`` holds throughout.
    """
    beat_ticks = 18 if meter.compound else 12
    measure_ticks = beat_ticks * meter.beats_per_bar

    quantised, triplet_beats = _quantise(notes, meter)
    last = max((q.off for q in quantised), default=measure_ticks)
    n_measures = max(1, int(np.ceil(last / measure_ticks)))

    staves, held = {}, {}
    rolled = {q.id for q in quantised if q.rolled}
    pauses = {(h - meter.downbeat) * beat_ticks for h in meter.long_holds()}
    for staff, hand in ((TREBLE, "R"), (BASS, "L")):
        moving, kept = _separate([q for q in quantised if q.hand == hand], beat_ticks, measure_ticks)
        line = _voice(moving, beat_ticks, measure_ticks, triplet_beats[hand], kept)
        layout = (n_measures, measure_ticks, beat_ticks, meter.compound, triplet_beats[hand])
        staves[staff] = _engrave_staff(line, *layout, beside=kept)
        held[staff] = [[seg for seg in bar if not seg.is_rest] for bar in _engrave_staff(kept, *layout)] \
            if kept else [[] for _ in range(n_measures)]
        for voice in (staves[staff], held[staff]):
            for i, bar in enumerate(voice):
                for seg in bar:
                    if seg.is_rest or seg.tie_in:
                        continue
                    seg.rolled = len(seg.pitches) > 1 and sum(n in rolled for n in seg.ids) > 1
                    seg.fermata = i * measure_ticks + seg.start in pauses

    # Clefs and octave lines are chosen for everything on the staff.
    both = {staff: [a + b for a, b in zip(staves[staff], held[staff])] for staff in (TREBLE, BASS)}
    regions = keys or [(0, key)]
    key_of = [next(k for first, k in reversed(regions) if i >= first or first == regions[0][0])
              for i in range(n_measures)]
    names = _name_chords(quantised, n_measures, measure_ticks, beat_ticks) if chord_names \
        else [[] for _ in range(n_measures)]
    clefs = {TREBLE: _choose_clefs(both[TREBLE], "G"), BASS: _choose_clefs(both[BASS], "F")}
    octaves = {staff: _choose_octaves(both[staff], clefs[staff], staff) for staff in (TREBLE, BASS)}
    measures = [
        Measure(number=i + 1,
                staves={TREBLE: staves[TREBLE][i], BASS: staves[BASS][i]},
                clefs={TREBLE: clefs[TREBLE][i], BASS: clefs[BASS][i]},
                octaves={TREBLE: octaves[TREBLE][i], BASS: octaves[BASS][i]},
                held={TREBLE: held[TREBLE][i], BASS: held[BASS][i]},
                key=key_of[i], chords=names[i])
        for i in range(n_measures)
    ]
    for measure in measures:
        _place_rests(measure)
    bar_positions = meter.downbeat + np.arange(n_measures + 1) * meter.beats_per_bar
    measure_times = [round(float(t), 4) for t in np.asarray(meter.time(bar_positions.astype(float)))]

    return Score(
        title=title,
        measures=measures,
        time_signature=meter.time_signature,
        key=key_of[0],
        bpm=meter.bpm,
        compound=meter.compound,
        measure_ticks=measure_ticks,
        beat_ticks=beat_ticks,
        measure_times=measure_times,
    )
