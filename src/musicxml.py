"""
Write a :class:`~src.score.Score` as MusicXML.

MusicXML is the interchange format every notation program reads (MuseScore,
Sibelius, Dorico, Finale, flat.io…), and what the web app renders on screen.
The file is a single piano part on a grand staff: right hand on the treble
staff, left hand on the bass staff.
"""

from __future__ import annotations

from datetime import date
from xml.sax.saxutils import escape

from .harmony import ChordName, Key
from .score import BASS, DIVISIONS, MIDDLE_LINE, TREBLE, Measure, Score, Segment

_ACCIDENTAL = {1: "sharp", -1: "flat", 0: "natural", 2: "double-sharp", -2: "flat-flat"}
#: Voice numbers: (moving line, held line) of each staff.
_VOICE = {TREBLE: (1, 2), BASS: (5, 6)}


def _rest_xml(seg: Segment, clef: str) -> str:
    """What says that a note is a rest, and where on the staff it stands."""
    if seg.full_bar_rest:
        return '<rest measure="yes"/>'
    if seg.line is None:
        return "<rest/>"
    # The place is given as the note that would be written there in this clef.
    octave, step = divmod(MIDDLE_LINE[clef] + seg.line, 7)
    return (f"<rest><display-step>{'CDEFGAB'[step]}</display-step>"
            f"<display-octave>{octave}</display-octave></rest>")


def _tuplet_xml(seg: Segment) -> str:
    """The figure over a triplet; under a beam it needs no bracket."""
    if seg.tuplet == "stop":
        return '<tuplet type="stop"/>'
    return f'<tuplet type="start" bracket="{"yes" if seg.bracket else "no"}"/>'


def _note_xml(seg: Segment, staff: int, voice: int, key: Key, printed: dict,
              clef: str, stem: str = "") -> list[str]:
    """XML for one segment (all pitches of a chord, or one rest).

    ``printed`` says which notes of the bar show an accidental; ``stem`` is "up" or "down" where two voices share the
    staff.
    """
    out: list[str] = []

    if seg.is_rest:
        out.append('<note print-object="no">' if seg.hidden else "<note>")
        out.append(_rest_xml(seg, clef))
        out.append(f"<duration>{seg.ticks}</duration>")
        out.append(f"<voice>{voice}</voice>")
        if not seg.full_bar_rest:
            out.append(f"<type>{seg.kind}</type>")
            out.extend("<dot/>" for _ in range(seg.dots))
            if seg.triplet:
                out.append("<time-modification><actual-notes>3</actual-notes>"
                           "<normal-notes>2</normal-notes></time-modification>")
        out.append(f"<staff>{staff}</staff>")
        if seg.tuplet:
            out.append("<notations>" + _tuplet_xml(seg) + "</notations>")
        out.append("</note>")
        return out

    for index, midi in enumerate(seg.pitches):
        step, alter, octave = key.spell(midi)
        out.append("<note>")
        if index:
            out.append("<chord/>")
        pitch = f"<pitch><step>{step}</step>"
        if alter:
            pitch += f"<alter>{alter}</alter>"
        pitch += f"<octave>{octave}</octave></pitch>"
        out.append(pitch)
        out.append(f"<duration>{seg.ticks}</duration>")
        tie_out = midi in seg.tied_out              # in a chord, only some notes may carry on
        if seg.tie_in:
            out.append('<tie type="stop"/>')
        if tie_out:
            out.append('<tie type="start"/>')
        out.append(f"<voice>{voice}</voice>")
        out.append(f"<type>{seg.kind}</type>")
        out.extend("<dot/>" for _ in range(seg.dots))

        # An accidental is printed when the note differs from what the key
        # signature (or an earlier accidental in this bar) already says.
        if printed.get((voice, seg.start, midi)):
            out.append(f"<accidental>{_ACCIDENTAL[alter]}</accidental>")

        if seg.triplet:
            out.append("<time-modification><actual-notes>3</actual-notes>"
                       "<normal-notes>2</normal-notes></time-modification>")
        if stem and seg.kind != "whole":
            out.append(f"<stem>{stem}</stem>")
        out.append(f"<staff>{staff}</staff>")
        if index == 0:
            for level, mark in enumerate(seg.beams, start=1):
                out.append(f'<beam number="{level}">{mark}</beam>')
        notations = []
        if seg.tie_in:
            notations.append('<tied type="stop"/>')
        if tie_out:
            notations.append('<tied type="start"/>')
        if seg.tuplet and index == 0:
            notations.append(_tuplet_xml(seg))
        if seg.fermata and index == 0:
            notations.append("<fermata/>")
        if seg.rolled:
            notations.append("<arpeggiate/>")
        if seg.fingers and seg.fingers[index]:
            notations.append(f'<technical><fingering placement="{"above" if staff == TREBLE else "below"}">'
                             f"{seg.fingers[index]}</fingering></technical>")
        if notations:
            out.append("<notations>" + "".join(notations) + "</notations>")
        out.append("</note>")
    return out


def _accidentals(voices: list[tuple[int, list[Segment]]], key: Key) -> dict:
    """Which notes on a staff print an accidental: ``{(voice, start, midi): True}``.

    One is printed when the note differs from what the key signature, or an
    earlier accidental in the bar, already says. Two voices on a staff share
    their accidentals, so they are gone through together, in the order they
    are read.
    """
    printed: dict = {}
    state: dict = {}
    for start, voice, seg in sorted(((seg.start, voice, seg) for voice, segs in voices for seg in segs),
                                    key=lambda e: e[:2]):
        for midi in seg.pitches:
            step, alter, octave = key.spell(midi)
            in_force = state.get((step, octave), key.signature_alter(step))
            if not seg.tie_in and alter != in_force:
                printed[(voice, start, midi)] = True
            if not seg.tie_in or alter == in_force:
                state[(step, octave)] = alter
    return printed


def _stems(measure: Measure, staff: int) -> tuple[str, str]:
    """Stem directions for the voices on a staff: of two, the higher one points up."""
    return {None: ("", ""), True: ("up", "down"), False: ("down", "up")}[measure.moving_on_top(staff)]


def _harmony_xml(chord: ChordName, key: Key) -> str:
    """A chord name above the staff."""
    def named(tag: str, pitch_class: int) -> str:
        step, alter, _ = key.spell(60 + pitch_class)
        return (f"<{tag}><{tag}-step>{step}</{tag}-step>"
                + (f"<{tag}-alter>{alter}</{tag}-alter>" if alter else "") + f"</{tag}>")

    return ('<harmony print-frame="no">' + named("root", chord.root)
            + f'<kind text="{chord.suffix}">{chord.kind}</kind>'
            + (named("bass", chord.bass) if chord.bass != chord.root else "")
            + "<staff>1</staff></harmony>")


def _key_xml(key: Key) -> str:
    return f"<key><fifths>{key.fifths}</fifths><mode>{'minor' if key.minor else 'major'}</mode></key>"


def _direction_xml(mark: str, staff: int, placement: str = "below", sound: str = "") -> str:
    """A mark above or below a staff, and what it means to a program that plays."""
    return (f'<direction placement="{placement}"><direction-type>{mark}</direction-type>'
            f"<staff>{staff}</staff>{sound}</direction>")


def _octave_xml(staff: int, shift: int, stop: bool = False) -> str:
    """An 8va (shift +1) or 8vb (shift -1) line starting or stopping on a staff.

    MusicXML names the direction the *notes* are moved on the page: "down"
    for 8va (printed an octave lower than they sound). Pitches in the file
    stay as they sound.
    """
    kind = "stop" if stop else ("down" if shift > 0 else "up")
    return _direction_xml(f'<octave-shift type="{kind}" size="8" number="{staff}"/>', staff,
                          "above" if shift > 0 else "below")


#: How loud programs play each mark, in percent of their usual forte.
_LOUDNESS = {"p": 54, "mp": 71, "mf": 89, "f": 107}


def _marks_by_bar(score: Score) -> dict[tuple[int, int], list[tuple[int, str]]]:
    """Loudness (between the staves) and pedal (below them): ``{(bar, staff): [(tick, xml), …]}``.

    What ends with a bar belongs to that bar, not to the next.
    """
    out: dict[tuple[int, int], list[tuple[int, str]]] = {}

    def add(tick: int, staff: int, mark: str, ends: bool = False, sound: str = "") -> None:
        bar = (tick - ends) // score.measure_ticks
        out.setdefault((bar, staff), []).append(
            (tick - bar * score.measure_ticks, _direction_xml(mark, staff, sound=sound)))

    for start, end, kind in score.marks.hairpins:
        add(start, TREBLE, f'<wedge type="{kind}"/>')
        add(end, TREBLE, '<wedge type="stop"/>', ends=True)
    for tick, name in score.marks.levels:
        add(tick, TREBLE, f"<dynamics><{name}/></dynamics>", sound=f'<sound dynamics="{_LOUDNESS[name]}"/>')
    up = None
    for (down, until), following in zip(score.marks.pedals, score.marks.pedals[1:] + [(None, None)]):
        add(down, BASS, f'<pedal type="{"change" if down == up else "start"}" line="yes" sign="no"/>')
        up = until
        if following[0] != up:
            add(up, BASS, '<pedal type="stop" line="yes" sign="no"/>', ends=True)
    return out


def _forward_xml(ticks: int, staff: int) -> str:
    """Silence in the second voice, which is left blank rather than written as rests."""
    return (f"<forward><duration>{ticks}</duration><voice>{_VOICE[staff][1]}</voice>"
            f"<staff>{staff}</staff></forward>")


def _go_back(ticks: int, mark: str) -> list[str]:
    """Write something that many ticks before the point that has been reached."""
    if not ticks:
        return [mark]
    return [f"<backup><duration>{ticks}</duration></backup>", mark,
            f"<forward><duration>{ticks}</duration></forward>"]


def _clef_xml(staff: int, sign: str) -> str:
    line = 2 if sign == "G" else 4
    return f'<clef number="{staff}"><sign>{sign}</sign><line>{line}</line></clef>'


def score_to_musicxml(score: Score) -> str:
    """Serialise the score as a MusicXML 3.1 document."""
    beats, beat_type = score.time_signature
    lines: list[str] = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" '
        '"http://www.musicxml.org/dtds/partwise.dtd">',
        '<score-partwise version="3.1">',
        f"<work><work-title>{escape(score.title)}</work-title></work>",
        "<identification>",
        "<encoding><software>Light to Sheet (video2notes)</software>"
        f"<encoding-date>{date.today().isoformat()}</encoding-date></encoding>",
        "</identification>",
        "<part-list>",
        '<score-part id="P1"><part-name>Piano</part-name>'
        '<score-instrument id="P1-I1"><instrument-name>Piano</instrument-name></score-instrument>'
        '<midi-instrument id="P1-I1"><midi-channel>1</midi-channel><midi-program>1</midi-program>'
        "</midi-instrument></score-part>",
        "</part-list>",
        '<part id="P1">',
    ]

    # The metronome mark counts the beat; <sound tempo> is always in quarters.
    quarter_bpm = score.bpm * 1.5 if score.compound else score.bpm
    marks = _marks_by_bar(score)
    previous = None
    for measure in score.measures:
        key = measure.key or score.key
        new_key = previous is not None and key.fifths != (previous.key or score.key).fifths
        if new_key:
            # A double bar before a new key signature, as engravers do.
            lines.insert(len(lines) - 1, '<barline location="right"><bar-style>light-light</bar-style></barline>')
        lines.append(f'<measure number="{measure.number}">')
        if measure.number == 1:
            lines += [
                "<attributes>",
                f"<divisions>{DIVISIONS}</divisions>",
                _key_xml(key),
                f"<time><beats>{beats}</beats><beat-type>{beat_type}</beat-type></time>",
                "<staves>2</staves>",
                _clef_xml(TREBLE, measure.clefs[TREBLE]),
                _clef_xml(BASS, measure.clefs[BASS]),
                "</attributes>",
                _direction_xml("<metronome><beat-unit>quarter</beat-unit>"
                               + ("<beat-unit-dot/>" if score.compound else "")
                               + f"<per-minute>{round(score.bpm)}</per-minute></metronome>",
                               TREBLE, "above", sound=f'<sound tempo="{quarter_bpm:.1f}"/>'),
            ]
        elif previous is not None:
            changed = [staff for staff in (TREBLE, BASS) if measure.clefs[staff] != previous.clefs[staff]]
            if changed or new_key:
                lines.append("<attributes>" + (_key_xml(key) if new_key else "") + "".join(_clef_xml(staff, measure.clefs[staff])
                                                      for staff in changed) + "</attributes>")
        before = previous.octaves if previous is not None else {TREBLE: 0, BASS: 0}
        following = score.measures[measure.number].octaves if measure.number < len(score.measures) \
            else {TREBLE: 0, BASS: 0}
        previous = measure
        for staff in (TREBLE, BASS):
            moving, held = measure.staves[staff], measure.held[staff]
            stems, clef = _stems(measure, staff), measure.clefs[staff]
            printed = _accidentals(list(zip(_VOICE[staff], (moving, held))), key)
            shift = measure.octaves[staff]
            if shift and before[staff] != shift:
                lines.append(_octave_xml(staff, shift))                 # the line begins with this bar
            # ... and ends with it. The end is written behind the voice that strikes
            # last: OSMD takes what it has read last for the last note under the line.
            ends = shift and following[staff] != shift
            held_last = bool(held) and held[-1].start > moving[-1].start
            # Chord names and marks stand before the note they belong to.
            beside = [(tick, _harmony_xml(chord, key)) for tick, chord in measure.chords] if staff == TREBLE else []
            beside += marks.get((measure.number - 1, staff), [])
            for seg in moving:
                lines += [mark for tick, mark in beside if tick == seg.start]
                lines += _note_xml(seg, staff, _VOICE[staff][0], key, printed, clef, stems[0])
            if ends and not held_last:
                lines.append(_octave_xml(staff, shift, stop=True))
            # ... or where no note of this line begins, or at its very end.
            starts = {seg.start for seg in moving}
            for tick, mark in beside:
                if tick not in starts:
                    lines += _go_back(score.measure_ticks - tick, mark)
            if held:
                lines.append(f"<backup><duration>{score.measure_ticks}</duration></backup>")
                cursor = 0
                for seg in held:
                    if seg.start > cursor:
                        lines.append(_forward_xml(seg.start - cursor, staff))
                    lines += _note_xml(seg, staff, _VOICE[staff][1], key, printed, clef, stems[1])
                    cursor = seg.start + seg.ticks
                if cursor < score.measure_ticks:
                    lines.append(_forward_xml(score.measure_ticks - cursor, staff))
            if ends and held_last:
                lines.append(_octave_xml(staff, shift, stop=True))
            if staff == TREBLE:
                lines.append(f"<backup><duration>{score.measure_ticks}</duration></backup>")
        if measure.number == len(score.measures):
            lines.append('<barline location="right"><bar-style>light-heavy</bar-style></barline>')
        lines.append("</measure>")

    lines += ["</part>", "</score-partwise>"]
    return "\n".join(lines) + "\n"
