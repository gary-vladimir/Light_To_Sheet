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

from .score import BASS, DIVISIONS, TREBLE, Score, Segment

_ACCIDENTAL = {1: "sharp", -1: "flat", 0: "natural", 2: "double-sharp", -2: "flat-flat"}
_VOICE = {TREBLE: 1, BASS: 5}


def _note_xml(seg: Segment, staff: int, score: Score, state: dict) -> list[str]:
    """XML for one segment (all pitches of a chord, or one rest)."""
    out: list[str] = []
    voice = _VOICE[staff]

    if seg.is_rest:
        out.append("<note>")
        out.append('<rest measure="yes"/>' if seg.full_bar_rest else "<rest/>")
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
            out.append(f'<notations><tuplet type="{seg.tuplet}"'
                       + (' bracket="yes"' if seg.tuplet == "start" else "") + "/></notations>")
        out.append("</note>")
        return out

    for index, midi in enumerate(seg.pitches):
        step, alter, octave = score.key.spell(midi)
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
        slot = (step, octave)
        in_force = state.get(slot, score.key.signature_alter(step))
        if not seg.tie_in and alter != in_force:
            out.append(f"<accidental>{_ACCIDENTAL[alter]}</accidental>")
        state[slot] = alter

        if seg.triplet:
            out.append("<time-modification><actual-notes>3</actual-notes>"
                       "<normal-notes>2</normal-notes></time-modification>")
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
            notations.append(f'<tuplet type="{seg.tuplet}"'
                             + (' bracket="yes"' if seg.tuplet == "start" else "") + "/>")
        if notations:
            out.append("<notations>" + "".join(notations) + "</notations>")
        out.append("</note>")
    return out


def _octave_xml(staff: int, shift: int, stop: bool = False) -> str:
    """An 8va (shift +1) or 8vb (shift -1) line starting or stopping on a staff.

    MusicXML names the direction the *notes* are moved on the page: "down"
    for 8va (printed an octave lower than they sound). Pitches in the file
    stay as they sound.
    """
    kind = "stop" if stop else ("down" if shift > 0 else "up")
    placement = "above" if shift > 0 else "below"
    return (f'<direction placement="{placement}"><direction-type>'
            f'<octave-shift type="{kind}" size="8" number="{staff}"/>'
            f"</direction-type><staff>{staff}</staff></direction>")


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
    previous = None
    for measure in score.measures:
        lines.append(f'<measure number="{measure.number}">')
        if measure.number == 1:
            lines += [
                "<attributes>",
                f"<divisions>{DIVISIONS}</divisions>",
                f"<key><fifths>{score.key.fifths}</fifths>"
                f"<mode>{'minor' if score.key.minor else 'major'}</mode></key>",
                f"<time><beats>{beats}</beats><beat-type>{beat_type}</beat-type></time>",
                "<staves>2</staves>",
                _clef_xml(TREBLE, measure.clefs[TREBLE]),
                _clef_xml(BASS, measure.clefs[BASS]),
                "</attributes>",
                '<direction placement="above"><direction-type><metronome>'
                "<beat-unit>quarter</beat-unit>"
                + ("<beat-unit-dot/>" if score.compound else "")
                + f"<per-minute>{round(score.bpm)}</per-minute></metronome></direction-type>"
                f'<staff>1</staff><sound tempo="{quarter_bpm:.1f}"/></direction>',
            ]
        elif previous is not None:
            changed = [staff for staff in (TREBLE, BASS) if measure.clefs[staff] != previous.clefs[staff]]
            if changed:
                lines.append("<attributes>" + "".join(_clef_xml(staff, measure.clefs[staff])
                                                      for staff in changed) + "</attributes>")
        before = previous.octaves if previous is not None else {TREBLE: 0, BASS: 0}
        following = score.measures[measure.number].octaves if measure.number < len(score.measures) \
            else {TREBLE: 0, BASS: 0}
        previous = measure
        for staff in (TREBLE, BASS):
            state: dict = {}
            shift = measure.octaves[staff]
            if shift and before[staff] != shift:
                lines.append(_octave_xml(staff, shift))                 # the line begins with this bar
            for seg in measure.staves[staff]:
                lines += _note_xml(seg, staff, score, state)
            if shift and following[staff] != shift:
                lines.append(_octave_xml(staff, shift, stop=True))      # ... and ends with it
            if staff == TREBLE:
                lines.append(f"<backup><duration>{score.measure_ticks}</duration></backup>")
        if measure.number == len(score.measures):
            lines.append('<barline location="right"><bar-style>light-heavy</bar-style></barline>')
        lines.append("</measure>")

    lines += ["</part>", "</score-partwise>"]
    return "\n".join(lines) + "\n"
