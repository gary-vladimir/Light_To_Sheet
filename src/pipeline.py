"""
End-to-end: video file in, transcription out.

    video ──survey──▶ background, keyboard, scroll speed
          ──roll────▶ one continuous piano-roll image
          ──notes───▶ pitches with start/end times and colours        (vision)
          ─────────────────────────────────────────────────────────────────────
          ──hands───▶ left / right hand per note
          ──rhythm──▶ beats, tempo, metre
          ──harmony─▶ key and note spelling
          ──score───▶ bars of notation → MusicXML, MIDI               (music)

The vision half is expensive and runs once per video (``decode_video``). The
music half is instant and can be re-run with different settings — a tempo,
time signature or key the user knows better — without touching the video
again (``interpret``). ``transcribe`` does both and returns everything a
caller needs to save or display.
"""

from __future__ import annotations

import json
import os
import time
from dataclasses import asdict, dataclass, field, replace
from typing import Callable

from .hands import Track, assign_hands
from .harmony import Key, detect_key, key_from_fifths
from .keyboard import KeyboardNotFound
from .midi import notes_to_midi
from .musicxml import score_to_musicxml
from .notes import Note, detect_notes
from .pitch import midi_name
from .render import encode_jpeg, keyboard_image, roll_image
from .rhythm import Meter, analyse_meter
from .roll import Roll, build_roll, measure_look_offset, realign_second_look
from .score import Score, build_score
from .survey import NoFallingNotes, Survey, survey_video
from .video import VideoError, VideoInfo, probe

FORMAT_VERSION = 5
MAX_DURATION_SECONDS = 30 * 60

#: Files written for every transcription, in the order the UI lists them.
OUTPUT_FILES = ("transcription.json", "sheet.musicxml", "song.mid", "roll.jpg", "keyboard.jpg")

TIME_SIGNATURES = {
    "4/4": (4, False), "3/4": (3, False), "2/4": (2, False),
    "6/8": (2, True), "9/8": (3, True), "12/8": (4, True),
}

ProgressFn = Callable[[str, float, str], None]


class TranscriptionError(RuntimeError):
    """A problem the user can act on (the message is shown verbatim)."""

    def __init__(self, message: str, kind: str = "processing_failed") -> None:
        super().__init__(message)
        self.kind = kind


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

    @classmethod
    def from_dict(cls, data: dict | None) -> "Settings":
        data = data or {}

        def number(name: str, lo: float, hi: float, cast=float):
            value = data.get(name)
            if value in (None, "", "auto"):
                return None
            try:
                value = cast(value)
            except (TypeError, ValueError):
                raise ValueError(f"Invalid value for {name}")
            if not lo <= value <= hi:
                raise ValueError(f"{name} must be between {lo} and {hi}")
            return value

        signature = data.get("time_signature")
        if signature in (None, "", "auto"):
            signature = None
        elif signature not in TIME_SIGNATURES:
            raise ValueError("Unsupported time signature")
        minor = data.get("key_minor")
        return cls(
            bpm=number("bpm", 20, 400),
            time_signature=signature,
            downbeat_shift=number("downbeat_shift", -12, 12, int) or 0,
            key_fifths=number("key_fifths", -7, 7, int),
            key_minor=None if minor in (None, "", "auto") else bool(minor),
            transpose=number("transpose", -48, 48, int) or 0,
            split_point=number("split_point", 21, 108, int),
        )

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class Edits:
    """Corrections made by hand to what the engine detected.

    A detector is never perfect: a logo can pass for a note, and a one-colour
    video gives no hint which hand plays what. Corrections are keyed by a
    note's position in the detected list, which never changes for a
    transcription, so they survive every re-notation.
    """
    deleted: frozenset = frozenset()                 # notes that are not notes
    hands: dict = field(default_factory=dict)        # note -> "L" or "R"

    MAX_EDITS = 20_000

    @classmethod
    def from_dict(cls, data: dict | None, n_notes: int) -> "Edits":
        if data in (None, ""):
            return cls()
        if not isinstance(data, dict):
            raise ValueError("Invalid corrections")

        def index(value) -> int:
            try:
                i = int(value)
            except (TypeError, ValueError):
                raise ValueError("Invalid corrections")
            if not 0 <= i < n_notes:
                raise ValueError("A correction points at a note that doesn't exist")
            return i

        raw_deleted = data.get("deleted") or []
        raw_hands = data.get("hands") or {}
        if not isinstance(raw_deleted, (list, tuple)) or not isinstance(raw_hands, dict):
            raise ValueError("Invalid corrections")
        if len(raw_deleted) + len(raw_hands) > cls.MAX_EDITS:
            raise ValueError("Too many corrections")
        deleted = frozenset(index(v) for v in raw_deleted)
        hands = {}
        for key, hand in raw_hands.items():
            if hand not in ("L", "R"):
                raise ValueError("A hand must be L or R")
            i = index(key)
            if i not in deleted:
                hands[i] = hand
        return cls(deleted=deleted, hands=hands)

    def to_dict(self) -> dict:
        return {
            "deleted": sorted(self.deleted),
            "hands": {str(i): hand for i, hand in sorted(self.hands.items())},
        }

    def __len__(self) -> int:
        return len(self.deleted) + len(self.hands)


# ---------------------------------------------------------------------------
# Vision
# ---------------------------------------------------------------------------

@dataclass
class Decoded:
    info: VideoInfo
    survey: Survey
    roll: Roll
    notes: list[Note]
    stats: dict = field(default_factory=dict)
    start: float = 0.0
    duration: float = 0.0


def decode_video(
    path: str,
    trim_start: float | None = None,
    trim_end: float | None = None,
    progress: ProgressFn = _noop,
) -> Decoded:
    """Run the vision stages and return raw notes (hands not yet assigned)."""
    t0 = time.time()
    progress("probe", 0.0, "Opening the video")
    try:
        info = probe(path)
    except VideoError as e:
        raise TranscriptionError(str(e), "bad_video") from e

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
        survey = survey_video(info, start=start, duration=duration)
    except KeyboardNotFound as e:
        raise TranscriptionError(str(e), "no_keyboard") from e
    except NoFallingNotes as e:
        raise TranscriptionError(str(e), "no_notes") from e
    except VideoError as e:
        raise TranscriptionError(str(e), "bad_video") from e
    progress("survey", 1.0, f"Found {survey.layout.describe()}")

    def on_roll(fraction: float) -> None:
        progress("roll", fraction, "Reading the falling notes")

    try:
        roll = build_roll(info, survey, start=start, duration=duration, progress=on_roll)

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
            roll = build_roll(info, survey, start=start, duration=duration, progress=on_roll)
    except VideoError as e:
        raise TranscriptionError(str(e), "bad_video") from e

    progress("notes", 0.0, "Separating notes")
    notes, stats = detect_notes(roll, survey.layout)
    stats["speed_corrected"] = speed_corrected
    stats["seconds"] = round(time.time() - t0, 2)
    progress("notes", 1.0, f"{len(notes)} notes")

    if not notes:
        raise TranscriptionError(
            "The keyboard was found, but no notes were detected falling onto it.",
            "no_notes",
        )
    return Decoded(info=info, survey=survey, roll=roll, notes=notes, stats=stats,
                   start=start, duration=duration)


# ---------------------------------------------------------------------------
# Music
# ---------------------------------------------------------------------------

@dataclass
class Interpretation:
    notes: list[Note]            # with hands, tracks and transposition applied
    tracks: list[Track]
    hands_method: str            # "colour" | "pitch" | "fixed"
    meter: Meter
    key: Key
    score: Score
    #: For notes whose hand was set by hand: the hand the engine had chosen.
    auto_hands: dict = field(default_factory=dict)

    def notes_list(self) -> list[dict]:
        """The notes as the document stores them, each with its written name."""
        accidental = {1: "♯", -1: "♭", 0: "", 2: "𝄪", -2: "𝄫"}
        out = []
        for n in self.notes:
            step, alter, octave = self.key.spell(n.midi)
            entry = {**n.to_dict(), "name": f"{step}{accidental[alter]}{octave}"}
            if n.id in self.auto_hands:
                entry["auto_hand"] = self.auto_hands[n.id]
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


def interpret(raw_notes: list[Note], settings: Settings | None = None, title: str = "Untitled",
              edits: Edits | None = None) -> Interpretation:
    """Turn detected notes into music. Cheap; safe to call again and again."""
    settings = settings or Settings()
    edits = edits or Edits()
    # Removed notes go first, so they can't mislead the hand split or the beat.
    notes = [replace(n, id=i) for i, n in enumerate(raw_notes) if i not in edits.deleted]
    if not notes:
        raise ValueError("Every note has been removed. Put at least one back.")

    tracks, method = assign_hands(notes, split_point=settings.split_point)
    auto_hands = {}
    for n in notes:
        if n.id in edits.hands:
            auto_hands[n.id] = n.hand
            n.hand = edits.hands[n.id]

    if settings.transpose:
        for n in notes:
            n.midi += settings.transpose
        notes = [n for n in notes if 0 <= n.midi <= 127]

    beats_per_bar = compound = None
    if settings.time_signature:
        beats_per_bar, compound = TIME_SIGNATURES[settings.time_signature]
    meter = analyse_meter(notes, bpm=settings.bpm, beats_per_bar=beats_per_bar,
                          compound=compound, downbeat_shift=settings.downbeat_shift)

    key = detect_key(notes)
    if settings.key_fifths is not None:
        minor = key.minor if settings.key_minor is None else settings.key_minor
        key = key_from_fifths(settings.key_fifths, minor)
    elif settings.key_minor is not None and settings.key_minor != key.minor:
        key = Key(key.fifths, settings.key_minor, key.confidence)

    score = build_score(notes, meter, key, title=title)
    return Interpretation(notes=notes, tracks=tracks, hands_method=method,
                          meter=meter, key=key, score=score, auto_hands=auto_hands)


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


def _warnings(decoded: Decoded, music: Interpretation) -> list[str]:
    out: list[str] = []
    layout = decoded.survey.layout
    if layout.octave_inferred:
        out.append(
            f"The video shows only part of a keyboard ({layout.describe()}), so the octave "
            "is a best guess. If everything sounds too high or low, shift it by an octave."
        )
    if decoded.info.height < 480:
        out.append(
            f"This video is only {decoded.info.height}p. It decoded fine, but a 720p copy "
            "will separate fast repeated notes more reliably."
        )
    if music.hands_method == "pitch":
        out.append(
            "All notes are drawn in one colour, so the hands were split by pitch. "
            "Where a note is on the wrong staff, switch on Correct notes and click it; "
            "or set a split point to move many at once."
        )
    if music.meter.confidence < 0.2:
        out.append(
            "The tempo is not steady (it sounds like a live performance), so bar lines "
            "and note values are approximate. The MIDI file keeps the exact timing."
        )
    if decoded.stats.get("not_scrolling", 0) > 0.25 * max(len(decoded.notes), 1):
        out.append(
            "A lot of on-screen graphics were ignored. If notes are missing, trim the "
            "intro or outro and try again."
        )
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
) -> Transcription:
    """Video file in, complete transcription out."""
    settings = settings or Settings()
    decoded = decode_video(path, trim_start, trim_end, progress)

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
        "music": music.music_dict(),
        "summary": _summary(music.notes),
        "warnings": _warnings(decoded, music),
    }
    progress("render", 1.0, "Done")
    return Transcription(
        title=title,
        document=document,
        musicxml=score_to_musicxml(music.score),
        midi=notes_to_midi(music.notes, music.meter, music.key, title),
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
        Note(midi=int(d["midi"]), start=float(d["start"]), end=float(d["end"]), color=rgb(d.get("color")))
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
        edits = Edits.from_dict(document.get("edits"), len(raw))
    title = title or document.get("title") or "Untitled"
    music = interpret(raw, settings, title, edits)

    updated = dict(document)
    updated["version"] = FORMAT_VERSION
    updated["title"] = title
    updated["settings"] = settings.to_dict()
    updated["edits"] = edits.to_dict()
    updated["tracks"] = [t.to_dict() for t in music.tracks]
    updated["notes"] = music.notes_list()
    updated["music"] = music.music_dict()
    updated["summary"] = _summary(music.notes)
    return Transcription(
        title=title,
        document=updated,
        musicxml=score_to_musicxml(music.score),
        midi=notes_to_midi(music.notes, music.meter, music.key, title),
    )


def is_outdated(document: dict) -> bool:
    """Whether a saved transcription predates this version of the music half."""
    try:
        return int(document.get("version", 0)) < FORMAT_VERSION and bool(document.get("detected"))
    except (TypeError, ValueError):
        return False
