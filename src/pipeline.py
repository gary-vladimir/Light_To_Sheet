"""
End-to-end: video file in, transcription out.

    video ──survey──▶ background, keyboard, scroll speed
          ──roll────▶ one continuous piano-roll image
          ──notes───▶ pitches with start/end times and colours
          ──listen──▶ octave, pedal and loudness, from the sound      (vision)
          ─────────────────────────────────────────────────────────────────────
          ──hands───▶ left / right hand per note
          ──rhythm──▶ beats, tempo, metre
          ──harmony─▶ key and note spelling
          ──score───▶ bars of notation → MusicXML, MIDI               (music)

The vision half, listening included, is expensive and runs once per video
(``decode_video``). The music half is instant and can be re-run with different
settings — a tempo, time signature or key the user knows better — without
touching the video again (``interpret``). ``transcribe`` does both and returns
everything a caller needs to save or display.
"""

from __future__ import annotations

import json
import os
import time
from dataclasses import asdict, dataclass, field, replace
from functools import partial
from typing import Callable

import numpy as np

from . import FORMAT_VERSION, MAX_DURATION_SECONDS, one_line, score_version
from .corrections import FIRST_ADDED, Edits
from .edges import measure_look_offset
from .errors import TranscriptionError, VideoError
from .fingering import finger_notes, write_fingers
from .hands import Track, assign_hands
from .harmony import Key, detect_key, key_from_fifths, key_regions
from .keyboard import Alignment, KeyboardNotFound, alignment_of
from .listen import find_octave, follow_notes, load_audio, sound_lag
from .midi import notes_to_midi
from .musicxml import score_to_musicxml
from .notes import Note, detect_notes
from .pitch import midi_name
from .render import encode_jpeg, keyboard_image, roll_image
from .rhythm import Meter, analyse_meter, chord_onsets
from .roll import Roll, build_roll, realign_second_look
from .score import Score, build_score
from .steady import keep_bars
from .survey import NoFallingNotes, Survey, survey_video
from .video import VideoInfo, probe

TIME_SIGNATURES = {
    "4/4": (4, False), "3/4": (3, False), "2/4": (2, False),
    "6/8": (2, True), "9/8": (3, True), "12/8": (4, True),
}

ProgressFn = Callable[[str, float, str], None]


def _noop(stage: str, fraction: float, message: str) -> None:
    pass


# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------

@dataclass
class Settings:
    """Choices that override what the engine would work out by itself."""
    bpm: float | None = None                 # tempo of the notated beat
    time_signature: str | None = None        # one of TIME_SIGNATURES
    downbeat_shift: int = 0                  # move bar lines by this many beats
    key_fifths: int | None = None            # -7..7
    key_minor: bool | None = None
    transpose: int = 0                       # semitones (wrong-octave fix: ±12)
    split_point: int | None = None           # MIDI note: below = left hand
    chord_names: bool = True                 # write chord names above the staff
    fingering: bool = False                  # work out which finger plays which note
    dynamics: bool = False                   # write how loud, and where the pedal goes down

    @classmethod
    def from_dict(cls, data: dict | None) -> "Settings":
        if data in (None, ""):
            data = {}
        if not isinstance(data, dict):
            raise ValueError("The settings couldn't be read. Reload the page and try again.")

        def number(name: str, lo: float, hi: float, cast=float):
            value = data.get(name)
            if value in (None, "", "auto"):
                return None
            try:
                value = cast(value)
            except (TypeError, ValueError, OverflowError):
                raise ValueError(f"Invalid value for {name}")
            if not lo <= value <= hi:
                raise ValueError(f"{name} must be between {lo} and {hi}")
            return value

        signature = data.get("time_signature")
        if signature in (None, "", "auto"):
            signature = None
        elif not isinstance(signature, str) or signature not in TIME_SIGNATURES:
            raise ValueError("Unsupported time signature")
        minor = data.get("key_minor")
        no, yes = (False, 0, "false", "0"), (True, 1, "true", "1")
        return cls(
            bpm=number("bpm", 20, 400),
            time_signature=signature,
            downbeat_shift=number("downbeat_shift", -12, 12, int) or 0,
            key_fifths=number("key_fifths", -7, 7, int),
            key_minor=None if minor in (None, "", "auto") else bool(minor),
            transpose=number("transpose", -48, 48, int) or 0,
            split_point=number("split_point", 21, 108, int),
            chord_names=data.get("chord_names") not in no,
            fingering=data.get("fingering") in yes,
            dynamics=data.get("dynamics") in yes,
        )

    def to_dict(self) -> dict:
        return asdict(self)


# ---------------------------------------------------------------------------
# Vision
# ---------------------------------------------------------------------------

@dataclass
class Decoded:
    info: VideoInfo
    survey: Survey
    roll: Roll
    notes: list[Note]
    maybe: list[Note] = field(default_factory=list)     # left out, but they may well be notes
    stats: dict = field(default_factory=dict)
    start: float = 0.0
    duration: float = 0.0


def decode_video(
    path: str,
    trim_start: float | None = None,
    trim_end: float | None = None,
    progress: ProgressFn = _noop,
    alignment: Alignment | None = None,
) -> Decoded:
    """Run the vision stages and return raw notes (hands not yet assigned).

    ``alignment`` places the keyboard by hand; without it, it is looked for.
    """
    t0 = time.time()
    progress("probe", 0.0, "Opening the video")
    try:
        info = probe(path)
    except VideoError as e:
        raise TranscriptionError(str(e), "bad_video") from e
    if alignment is not None:
        info = replace(info, tilt=alignment.tilt)

    start = max(0.0, trim_start or 0.0)
    end = info.duration if trim_end is None else min(trim_end, info.duration)
    if end - start <= 1.0:
        raise TranscriptionError("The selected part of the video is too short.", "validation")
    if end - start > MAX_DURATION_SECONDS:
        raise TranscriptionError(
            f"That's {int((end - start) / 60)} minutes of video; the limit is "
            f"{MAX_DURATION_SECONDS // 60}. Use the trim fields to pick a section.",
            "too_long",
        )
    duration = end - start

    progress("survey", 0.0, "Looking for the keyboard")
    try:
        survey = _survey(info, start, end, alignment)
    except KeyboardNotFound as e:
        raise TranscriptionError(str(e), "no_keyboard") from e
    except NoFallingNotes as e:
        raise TranscriptionError(str(e), "no_notes") from e
    except VideoError as e:
        raise TranscriptionError(str(e), "bad_video") from e
    info = replace(info, tilt=survey.tilt)              # every later read is straightened alike
    progress("survey", 1.0, f"Found {survey.layout.describe()}")

    # When only a part is chosen, read a little beyond both of its ends: every
    # note is then seen crossing the scan line, not pieced together from one
    # frame, and the last ones are seen whole. What starts outside the part is
    # left out again below.
    lead = max(survey.layout.y_top - survey.scan_y, 0) / survey.speed
    read_from = max(0.0, start - lead - 0.8) if start > 0 else 0.0
    read_for = min(end + 1.0, info.duration) - read_from

    def on_roll(fraction: float) -> None:
        progress("roll", fraction, "Reading the falling notes")

    try:
        roll = build_roll(info, survey, start=read_from, duration=read_for, progress=on_roll)

        # Self-check. The roll was stitched assuming a scroll speed; the two
        # scan lines tell us what the speed really was. If the assumption was
        # off by more than a few percent, stitch again with the measured value.
        speed_corrected = False
        for _ in range(2):
            offset, strength = measure_look_offset(roll)
            if strength < 0.25 or roll.confirm_shift <= 0:
                break
            true_shift = roll.confirm_shift - offset
            if true_shift < 2:
                break
            if abs(offset) < 1.5 or abs(offset) / roll.confirm_shift <= 0.04:
                realign_second_look(roll, offset)
                break
            survey = replace(survey, speed=survey.speed * roll.confirm_shift / true_shift)
            speed_corrected = True
            progress("roll", 0.0, "Re-reading at the measured scroll speed")
            roll = build_roll(info, survey, start=read_from, duration=read_for, progress=on_roll)
    except VideoError as e:
        raise TranscriptionError(str(e), "bad_video") from e

    progress("notes", 0.0, "Separating notes")
    notes, maybe, stats, roll = detect_notes(roll, survey.layout)
    stats["speed_corrected"] = speed_corrected
    first = start - 0.05 if start > 0 else -np.inf
    last = end - 0.05 if end < info.duration else np.inf
    notes, maybe = ([n for n in found if first <= n.start < last] for found in (notes, maybe))
    if notes:
        progress("notes", 0.5, "Listening to the piano")
        samples = load_audio(info, read_from, read_for)
        if samples is not None:
            lag = sound_lag(samples, notes, read_from)
            if survey.layout.octave_source == "guessed":
                hearing = _hear_octave(samples, survey, notes, read_from - lag)
                if hearing is None and info.duration - duration > 5:
                    # Too little to go by in this part. It is the same keyboard
                    # in the rest of the video, so listen around it as well.
                    progress("notes", 0.7, "Listening for the octave")
                    hearing = _hear_octave_around(info, survey, start, end)
                if hearing is not None:
                    stats["octave"] = {"shift": hearing.shift, "confidence": hearing.confidence,
                                       "notes": hearing.notes}
                    for n in notes + maybe:
                        n.midi += hearing.shift
                    survey = replace(survey, layout=survey.layout.moved_by_octaves(hearing.shift // 12, "heard"))
            stats["sound"] = {**follow_notes(samples, notes, read_from - lag), "lag": round(lag, 3)}
    stats["seconds"] = round(time.time() - t0, 2)
    progress("notes", 1.0, f"{len(notes)} notes")

    if not notes:
        raise TranscriptionError(
            "The keyboard was found, but no notes were detected falling onto it.",
            "no_notes",
        )
    return Decoded(info=info, survey=survey, roll=roll, notes=notes, maybe=maybe, stats=stats,
                   start=start, duration=duration)


_ENOUGH = 30.0          # seconds of video that show the scene behind the notes reliably


def _survey(info: VideoInfo, start: float, end: float, alignment: Alignment | None) -> Survey:
    """Survey the chosen part, or more of the video around it when it is short.

    In a few seconds of music some lanes are busy almost all the time, and the
    notes in them would pass for the background. Around it the same scene is
    seen without them; should it be another scene, the part has to do.
    """
    missing = _ENOUGH - (end - start)
    if missing > 0 and (start > 0 or end < info.duration):
        first = max(0.0, min(start - missing / 2, info.duration - _ENOUGH))
        last = min(info.duration, first + _ENOUGH)
        try:
            return survey_video(info, start=first, duration=last - first, alignment=alignment)
        except (KeyboardNotFound, NoFallingNotes):
            pass
    return survey_video(info, start=start, duration=end - start, alignment=alignment)


def _hear_octave(samples, survey: Survey, notes: list[Note], start: float):
    """The octave of a keyboard shown only in part, from the sound; None when it does not say."""
    hearing = find_octave(samples, notes, start)
    layout = survey.layout
    if (hearing is None or hearing.confidence < 0.15 or hearing.shares[hearing.shift] < 0.4
            or layout.midi_low + hearing.shift < 12 or layout.midi_high + hearing.shift > 120):
        return None
    return hearing


_AROUND = 90.0          # seconds listened to on each side of a part that is too short to tell


def _hear_octave_around(info: VideoInfo, survey: Survey, start: float, end: float):
    """The octave, judged from what is played before and after the chosen part too."""
    first, last = max(0.0, start - _AROUND), min(info.duration, end + _AROUND)
    try:
        notes = detect_notes(build_roll(info, survey, start=first, duration=last - first), survey.layout)[0]
    except (VideoError, RuntimeError):
        return None
    samples = load_audio(info, first, last - first)
    if samples is None or not notes:
        return None
    return _hear_octave(samples, survey, notes, first - sound_lag(samples, notes, first))


# ---------------------------------------------------------------------------
# Music
# ---------------------------------------------------------------------------

@dataclass
class Interpretation:
    notes: list[Note]            # with hands, tracks and transposition applied
    tracks: list[Track]
    hands_method: str            # "colour" | "pitch" | "fixed"
    meter: Meter
    key: Key                     # the signature the piece opens with
    score: Score
    keys: list = field(default_factory=list)        # (first bar, key), one per signature
    #: For notes whose hand was set by hand: the hand the engine had chosen.
    auto_hands: dict = field(default_factory=dict)
    #: For notes whose pitch or time was set by hand: what the engine had read.
    was: dict = field(default_factory=dict)
    #: Which finger plays each note, when that is wanted.
    fingers: dict = field(default_factory=dict)

    def notes_list(self) -> list[dict]:
        """The notes as the document stores them, each with its written name."""
        accidental = {1: "♯", -1: "♭", 0: "", 2: "𝄪", -2: "𝄫"}
        out = []
        bars = _bars_of(self.notes, self.meter)
        for n, bar in zip(self.notes, bars):
            key = next((k for first, k in reversed(self.keys) if bar >= first), self.key)
            step, alter, octave = key.spell(n.midi)
            entry = {**n.to_dict(), "name": f"{step}{accidental[alter]}{octave}"}
            if n.id in self.auto_hands:
                entry["auto_hand"] = self.auto_hands[n.id]
            if n.id in self.was:
                entry.update(changed=True, was=self.was[n.id])
            if n.id >= FIRST_ADDED:
                entry["added"] = True
            if n.id in self.fingers:
                entry["finger"] = self.fingers[n.id]
            out.append(entry)
        return out

    def music_dict(self) -> dict:
        numerator, denominator = self.meter.time_signature
        return {
            "bpm": self.meter.bpm,
            "time_signature": [numerator, denominator],
            "time_signature_name": f"{numerator}/{denominator}",
            "compound": self.meter.compound,
            "beats_per_bar": self.meter.beats_per_bar,
            "key": self.key.to_dict(),
            # Every key signature on the page, with the bar (from 0) it begins in.
            "keys": [{"bar": bar, **key.to_dict()} for bar, key in self.keys],
            "hands_method": self.hands_method,
            "tempo_confidence": self.meter.confidence,
            "alternatives": self.meter.alternatives,
            "measures": len(self.score.measures),
            "measure_times": self.score.measure_times,
            # Which note each notehead of the engraved score stands for
            # (see Score.noteheads), so the page can be pointed at and corrected.
            "noteheads": self.score.noteheads(),
            "beats": [round(float(b), 4) for b in self.meter.beats[self.meter.downbeat:]],
        }


def _bars_of(notes: list[Note], meter: Meter) -> np.ndarray:
    """The bar (from 0) each note is written in."""
    beat = np.asarray(meter.position(np.array([n.start for n in notes]))) - meter.downbeat
    return np.maximum(np.floor((beat + 0.15) / meter.beats_per_bar).astype(int), 0)


def interpret(raw_notes: list[Note], settings: Settings | None = None, title: str = "Untitled",
              edits: Edits | None = None) -> Interpretation:
    """Turn detected notes into music. Cheap; safe to call again and again."""
    settings = settings or Settings()
    edits = edits or Edits()
    # Corrections come first, so that what isn't a note can't mislead the hand
    # split or the beat, and everything follows the notes that were put right.
    notes = edits.correct(raw_notes)
    tracks, method = assign_hands(notes, split_point=settings.split_point)
    auto_hands = {}
    for n in notes:
        if n.id in edits.hands:
            auto_hands[n.id] = n.hand
            n.hand = edits.hands[n.id]
    notes = edits.write_in(notes, tracks)
    if not notes:
        raise ValueError("Every note has been removed. Put at least one back.")
    was = {i: {name: value for name, value in raw_notes[i].to_dict().items() if name in ("midi", "start", "end")}
           for i in edits.changed}

    def transposed(them: list[Note]) -> list[Note]:
        for n in them:
            n.midi += settings.transpose
        return [n for n in them if 0 <= n.midi <= 127]

    notes = transposed(notes)
    if not notes:
        raise ValueError("That far up or down there is no note left. Choose an octave in between.")

    beats_per_bar = compound = None
    if settings.time_signature:
        beats_per_bar, compound = TIME_SIGNATURES[settings.time_signature]
    count = partial(analyse_meter, bpm=settings.bpm, beats_per_bar=beats_per_bar,
                    compound=compound, downbeat_shift=settings.downbeat_shift)
    meter = count(notes)
    if edits.deleted or edits.hands or edits.changed or edits.added:
        # A note put right here must not move the bars over there (see steady.py).
        as_detected = [replace(n, id=i) for i, n in enumerate(raw_notes)]
        assign_hands(as_detected, split_point=settings.split_point)
        as_detected = transposed(as_detected)
        meter = keep_bars(count(as_detected), meter, *edits.moments(as_detected, notes),
                          first=float(chord_onsets(notes).min()), end=max(n.end for n in notes))

    bars = _bars_of(notes, meter)
    keys = key_regions(notes, bars, int(bars.max()) + 1)
    key = keys[0][1]
    if settings.key_fifths is not None or settings.key_minor is not None:
        key = detect_key(notes)
        keys = []
    if settings.key_fifths is not None:
        minor = key.minor if settings.key_minor is None else settings.key_minor
        key = key_from_fifths(settings.key_fifths, minor)
    elif settings.key_minor is not None and settings.key_minor != key.minor:
        key = Key(key.fifths, settings.key_minor, key.confidence)

    keys = keys or [(0, key)]

    score = build_score(notes, meter, key, title=title, keys=keys, chord_names=settings.chord_names,
                        dynamics=settings.dynamics)
    fingers = finger_notes(notes, key, score) if settings.fingering else {}
    if fingers:
        write_fingers(score, fingers)
    return Interpretation(notes=notes, tracks=tracks, hands_method=method, meter=meter, key=key, score=score,
                          keys=keys, auto_hands=auto_hands, was=was, fingers=fingers)


# ---------------------------------------------------------------------------
# Everything together
# ---------------------------------------------------------------------------

@dataclass
class Transcription:
    title: str
    document: dict               # contents of transcription.json
    musicxml: str
    midi: bytes
    roll_jpeg: bytes | None = None
    keyboard_jpeg: bytes | None = None

    def save(self, directory: str) -> list[str]:
        """Write every output file into ``directory``; returns their names."""
        os.makedirs(directory, exist_ok=True)
        written = []

        def write(name: str, data: bytes | str | None) -> None:
            if data is None:
                return
            if isinstance(data, str):
                with open(os.path.join(directory, name), "w", encoding="utf-8") as f:
                    f.write(data)
            else:
                with open(os.path.join(directory, name), "wb") as f:
                    f.write(data)
            written.append(name)

        write("transcription.json", json.dumps(self.document, ensure_ascii=False, separators=(",", ":")))
        write("sheet.musicxml", self.musicxml)
        write("song.mid", self.midi)
        write("roll.jpg", self.roll_jpeg)
        write("keyboard.jpg", self.keyboard_jpeg)
        return written


def _summary(notes: list[Note]) -> dict:
    return {
        "notes": len(notes),
        "left_hand": sum(n.hand == "L" for n in notes),
        "right_hand": sum(n.hand == "R" for n in notes),
        "lowest": midi_name(min(n.midi for n in notes)) if notes else None,
        "highest": midi_name(max(n.midi for n in notes)) if notes else None,
        "first_note": round(min(n.start for n in notes), 3) if notes else None,
        "last_note": round(max(n.end for n in notes), 3) if notes else None,
    }


def _warnings(document: dict) -> list[str]:
    """What somebody should know about this song.

    Worked out from its document, so that it is true after every change, and
    gone once it has been dealt with.
    """
    keyboard, video, music = (document.get(part) or {} for part in ("keyboard", "video", "music"))
    settings = document.get("settings") or {}
    out: list[str] = []
    if keyboard.get("octave_inferred") and not settings.get("transpose"):
        out.append(
            f"The video shows only part of a keyboard ({keyboard.get('n_keys')} keys), and its sound didn't settle "
            "which octave that is. If everything sounds too high or too low, move it by an octave."
        )
    if music.get("hands_method") == "pitch":
        out.append(
            "The video shows both hands in one colour, so which hand plays what is a guess. "
            "To move a note to the other hand, pick it in the piano roll."
        )
    if music.get("tempo_confidence", 1.0) < 0.2:
        out.append(
            "The tempo isn't steady, so bar lines and note lengths are approximate. "
            "The MIDI file keeps the exact timing."
        )
    if video.get("height", 720) < 480:
        out.append(
            f"This video is small ({video['height']}p). From a sharper one, 720p or more, "
            "fast repeated notes are read better."
        )
    return out


def _doubts(decoded: Decoded, music: Interpretation, transpose: int) -> list[dict]:
    """The blocks that were left out but may be notes, each with the hand that would play it."""
    out = []
    for n in decoded.maybe:
        if music.hands_method == "colour":
            # Smoke dims a colour more than it changes it.
            def shade(color: tuple[int, int, int]) -> np.ndarray:
                return np.array(color, dtype=float) / max(max(color), 1)

            hand = min(music.tracks, key=lambda t: float(np.abs(shade(t.color) - shade(n.color)).sum())).hand
        else:
            around = sorted(music.notes, key=lambda m: abs(m.start - n.start))[:12]
            hand = min(around, key=lambda m: abs(m.midi - transpose - n.midi)).hand
        seen = n.to_dict()
        out.append({"midi": n.midi, "start": seen["start"], "end": seen["end"], "hand": hand, "why": n.why})
    return out


def _plain(value):
    """numpy scalars -> Python scalars, so the document is JSON-serialisable."""
    return value.item() if hasattr(value, "item") else value


def transcribe(
    path: str,
    title: str = "Untitled",
    settings: Settings | None = None,
    trim_start: float | None = None,
    trim_end: float | None = None,
    source: dict | None = None,
    progress: ProgressFn = _noop,
    images: bool = True,
    alignment: Alignment | None = None,
) -> Transcription:
    """Video file in, complete transcription out."""
    settings = settings or Settings()
    title = one_line(title) or "Untitled"
    decoded = decode_video(path, trim_start, trim_end, progress, alignment)

    progress("music", 0.0, "Finding the beat and the key")
    music = interpret(decoded.notes, settings, title)
    numerator, denominator = music.meter.time_signature
    progress("music", 1.0, f"{music.meter.bpm:.0f} BPM · {numerator}/{denominator} · {music.key.name}")

    roll_jpeg = keyboard_jpeg = None
    roll_meta = None
    if images:
        progress("render", 0.0, "Saving the decoder's view")
        image, rate = roll_image(decoded.roll)
        roll_jpeg = encode_jpeg(image)
        roll_meta = {
            "rows": int(image.shape[0]),
            "cols": int(image.shape[1]),
            "rows_per_second": round(float(rate), 4),
            "time_origin": round(float(decoded.roll.time_origin), 4),
            "cols_per_white": decoded.roll.cols_per_white,
        }
        gap = decoded.roll.confirm_shift * decoded.survey.speed / decoded.roll.rows_per_second
        keyboard_jpeg = encode_jpeg(keyboard_image(decoded.survey, gap))

    musicxml = score_to_musicxml(music.score)
    document = {
        "version": FORMAT_VERSION,
        "title": title,
        "source": source or {},
        "video": {
            "width": decoded.info.width,
            "height": decoded.info.height,
            "fps": round(decoded.info.fps, 3),
            "duration": round(decoded.info.duration, 3),
            "start": round(decoded.start, 3),
            "end": round(decoded.start + decoded.duration, 3),
        },
        "keyboard": decoded.survey.layout.to_dict(),
        # Where the keyboard was: as placed by hand, or as found.
        "alignment": (alignment or alignment_of(decoded.survey.layout, decoded.survey.tilt)).to_dict(),
        "aligned_by_hand": alignment is not None,
        "engine": {
            "scroll_speed": round(decoded.survey.speed, 2),
            "scroll_confidence": round(decoded.survey.speed_confidence, 3),
            "scan_y": decoded.survey.scan_y,
            "rows_per_second": round(decoded.roll.rows_per_second, 3),
            **{k: _plain(v) for k, v in decoded.stats.items()},
        },
        "roll": roll_meta,
        # Notes exactly as seen in the video; ``reinterpret`` starts from these.
        "detected": [n.to_dict() for n in decoded.notes],
        "settings": settings.to_dict(),
        "edits": Edits().to_dict(),
        "tracks": [t.to_dict() for t in music.tracks],
        "notes": music.notes_list(),
        # Blocks that were left out but may well be notes. Corrections refer to
        # them by their place in this list, so it never changes afterwards.
        "maybe": _doubts(decoded, music, settings.transpose),
        "music": music.music_dict(),
        "summary": _summary(music.notes),
        "score_version": score_version(musicxml.encode("utf-8")),
    }
    document["warnings"] = _warnings(document)
    progress("render", 1.0, "Done")
    return Transcription(
        title=title,
        document=document,
        musicxml=musicxml,
        midi=notes_to_midi(music.notes, music.meter, music.key, title, music.keys),
        roll_jpeg=roll_jpeg,
        keyboard_jpeg=keyboard_jpeg,
    )


def notes_from_document(document: dict) -> list[Note]:
    """The notes as originally detected, rebuilt from a saved transcription."""
    def rgb(text: str) -> tuple[int, int, int]:
        text = (text or "#ffffff").lstrip("#")
        try:
            return int(text[0:2], 16), int(text[2:4], 16), int(text[4:6], 16)
        except (ValueError, IndexError):
            return 255, 255, 255

    return [
        Note(midi=int(d["midi"]), start=float(d["start"]), end=float(d["end"]), color=rgb(d.get("color")),
             velocity=int(d.get("velocity", 80)), ring=float(d.get("ring", 0.0)),
             unsure=bool(d.get("unsure")), why=str(d.get("why") or ""))
        for d in document.get("detected", [])
    ]


def reinterpret(document: dict, settings: Settings | None = None, title: str | None = None,
                edits: Edits | None = None) -> Transcription:
    """Re-run the music half on a saved transcription.

    ``settings`` and ``edits`` default to the ones saved in the document, so
    calling this with neither simply brings an older file up to date.
    """
    raw = notes_from_document(document)
    if not raw:
        raise TranscriptionError("This transcription has no notes to work with.", "validation")
    if settings is None:
        settings = Settings.from_dict(document.get("settings"))
    if edits is None:
        edits = Edits.from_dict(document.get("edits"), document)
    title = one_line(title or document.get("title") or "") or "Untitled"
    music = interpret(raw, settings, title, edits)
    musicxml = score_to_musicxml(music.score)

    updated = dict(document)
    updated["version"] = FORMAT_VERSION
    updated["title"] = title
    updated["settings"] = settings.to_dict()
    updated["edits"] = edits.to_dict()
    updated["tracks"] = [t.to_dict() for t in music.tracks]
    updated["notes"] = music.notes_list()
    updated["music"] = music.music_dict()
    updated["summary"] = _summary(music.notes)
    updated["score_version"] = score_version(musicxml.encode("utf-8"))
    updated["warnings"] = _warnings(updated)
    return Transcription(
        title=title,
        document=updated,
        musicxml=musicxml,
        midi=notes_to_midi(music.notes, music.meter, music.key, title, music.keys),
    )
