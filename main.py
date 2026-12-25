#!/usr/bin/env python3
"""
Light to Sheet — command line.

    python main.py video.mp4
    python main.py "https://youtu.be/…" -o out/ --from 0:12 --to 2:40
    python main.py video.mp4 --time 3/4 --bpm 104 --transpose -12
    python main.py cropped.mp4 --keys C3-C6 --edges 2,97.5 --tilt -1.5

Writes sheet.musicxml, song.mid, transcription.json and two pictures of what
the decoder saw (roll.jpg, keyboard.jpg) into the output folder.
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import sys
import tempfile

from src.errors import DownloadFailedError, NotPianoError, TranscriptionError, VideoError
from src.inspection import inspect_video
from src.keyboard import Alignment
from src.pipeline import TIME_SIGNATURES, Settings, transcribe
from src.pitch import midi_name, midi_of
from src.video import parse_timecode


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="main.py",
        description="Turn a Synthesia-style piano video into sheet music and MIDI.",
    )
    p.add_argument("source", help="a video file, or a YouTube URL")
    p.add_argument("-o", "--out", help="output folder (default: a folder named after the video)")
    p.add_argument("--title", help="title printed on the score (default: the file or video name)")
    p.add_argument("--from", dest="start", metavar="TIME", help="start here, e.g. 0:12")
    p.add_argument("--to", dest="end", metavar="TIME", help="stop here, e.g. 2:40")

    music = p.add_argument_group("notation (each one overrides what would be detected)")
    music.add_argument("--bpm", type=float, help="tempo of the beat")
    music.add_argument("--time", choices=sorted(TIME_SIGNATURES), help="time signature")
    music.add_argument("--shift", type=int, default=0, metavar="BEATS", help="move the bar lines by this many beats")
    music.add_argument("--key", type=int, metavar="FIFTHS",
                       help="key signature as sharps (+) or flats (-), e.g. 3 for A major, -2 for B flat major")
    music.add_argument("--transpose", type=int, default=0, metavar="SEMITONES",
                       help="shift every note, e.g. -12 if the octave was guessed too high")
    music.add_argument("--split", type=int, metavar="MIDI",
                       help="put notes below this MIDI note (60 = middle C) in the left hand")

    music.add_argument("--no-chords", action="store_true", help="leave out the chord names above the staff")

    place = p.add_argument_group("where the keyboard is (whatever is left out is looked for)")
    place.add_argument("--keys", metavar="LOW-HIGH", help="the first and last white key in view, e.g. C2-C7")
    place.add_argument("--edges", metavar="LEFT,RIGHT",
                       help="where those keys begin and end, in percent of the picture's width, e.g. 2,97.5")
    place.add_argument("--land", type=float, metavar="PERCENT",
                       help="where the notes land, in percent of the picture's height from the top")
    place.add_argument("--tilt", type=float, metavar="DEGREES",
                       help="turn the picture this much clockwise to level the keyboard")

    p.add_argument("--no-images", action="store_true", help="skip roll.jpg and keyboard.jpg")
    p.add_argument("-q", "--quiet", action="store_true", help="only print errors")
    return p


def _safe_name(text: str) -> str:
    return re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", text).strip(" .")[:100] or "transcription"


def _alignment(args: argparse.Namespace, path: str) -> Alignment | None:
    """The keyboard as given on the command line, completed with what is found in the video."""
    if args.keys is None and args.edges is None and args.land is None and args.tilt is None:
        return None
    found = inspect_video(path, args.tilt)[0]["found"]
    place = dict(found["alignment"]) if found else {"tilt": args.tilt or 0.0}
    if args.keys is not None:
        ends = [midi_of(name) for name in args.keys.split("-")] if args.keys.count("-") == 1 else [None]
        if None in ends:
            raise ValueError("--keys needs two white keys, e.g. C2-C7")
        place.update(low=ends[0], high=ends[1], octave_known=True)
    if args.edges is not None:
        try:
            left, right = (float(x) / 100 for x in args.edges.split(","))
        except ValueError:
            raise ValueError("--edges needs two numbers, e.g. 2,97.5") from None
        place.update(x_left=left, x_right=right)
    if args.land is not None:
        place["y_top"] = args.land / 100
    missing = [flag for flag, name in (("--keys", "low"), ("--edges", "x_left"), ("--land", "y_top")) if name not in place]
    if missing:
        raise ValueError(f"The keyboard wasn't recognised by itself; please also give {' and '.join(missing)}")
    return Alignment.from_dict(place)


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)

    def say(message: str) -> None:
        if not args.quiet:
            print(message, file=sys.stderr, flush=True)

    last_stage = None

    def progress(stage: str, fraction: float, message: str) -> None:
        nonlocal last_stage
        if args.quiet:
            return
        if stage == "roll" and 0 < fraction < 1:
            print(f"\r  {message} {fraction * 100:3.0f}%", end="", file=sys.stderr, flush=True)
            last_stage = "roll-running"
            return
        if last_stage == "roll-running":
            print(file=sys.stderr)
        if stage != last_stage or fraction >= 1:
            print(f"  {message}", file=sys.stderr, flush=True)
        last_stage = stage

    workdir = None
    try:
        settings = Settings.from_dict({
            "bpm": args.bpm, "time_signature": args.time, "downbeat_shift": args.shift,
            "key_fifths": args.key, "transpose": args.transpose, "split_point": args.split,
            "chord_names": not args.no_chords,
        })
        start, end = parse_timecode(args.start), parse_timecode(args.end)

        source = {"source_type": "upload", "source_filename": os.path.basename(args.source)}
        title = args.title
        if re.match(r"^https?://", args.source):
            from src.video_downloader import download_youtube_video

            workdir = tempfile.mkdtemp(prefix="light_to_sheet_")
            say("Fetching the video from YouTube")
            try:
                path, yt_title, video_id = download_youtube_video(args.source, workdir)
            except NotPianoError:
                print("error: that doesn't look like a piano video.", file=sys.stderr)
                return 2
            except DownloadFailedError as e:
                print(f"error: couldn't download the video ({e}).", file=sys.stderr)
                return 2
            title = title or yt_title
            source = {"source_type": "youtube", "source_url": args.source, "video_id": video_id}
        else:
            path = args.source
            if not os.path.isfile(path):
                print(f"error: no such file: {path}", file=sys.stderr)
                return 2
            title = title or os.path.splitext(os.path.basename(path))[0]

        title = title or "Untitled"
        out = args.out or _safe_name(title)
        if os.path.exists(out) and not os.path.isdir(out):      # better said now than after all the work
            print(f"error: {out} is a file, not a folder. Choose another one with --out.", file=sys.stderr)
            return 2
        say(f"Transcribing “{title}”")
        alignment = _alignment(args, path)
        result = transcribe(path, title=title, settings=settings, trim_start=start, trim_end=end,
                            source=source, progress=progress, images=not args.no_images,
                            alignment=alignment)

        written = result.save(out)
        doc = result.document
        music, summary = doc["music"], doc["summary"]
        say("")
        say(f"{summary['notes']} notes ({summary['left_hand']} left hand, {summary['right_hand']} right hand), "
            f"{summary['lowest']} to {summary['highest']}")
        keys = [k["name"] + (f" from bar {k['bar'] + 1}" if k["bar"] else "") for k in music["keys"]]
        say(f"{music['time_signature_name']} at {music['bpm']:.0f} BPM in {', then '.join(keys)}, "
            f"{music['measures']} bars")
        for alt in music.get("alternatives") or []:
            say(f"also fits: {alt['time_signature']} at {alt['bpm']:.0f} BPM "
                f"(--time {alt['time_signature']} --bpm {alt['bpm']:.0f})")
        for warning in doc["warnings"]:
            say(f"note: {warning}")
        maybe = [{**n, "midi": n["midi"] + settings.transpose} for n in doc["maybe"]]      # they are as detected
        doubtful = sorted([n for n in doc["notes"] if n.get("unsure")] + maybe, key=lambda n: n["start"])
        if doubtful:
            places = [f"{midi_name(n['midi'])} at {int(n['start'] // 60)}:{n['start'] % 60:04.1f}" for n in doubtful[:8]]
            say(f"note: Hard to see in the video, so worth checking: {', '.join(places)}{', …' if len(doubtful) > 8 else ''}")
        say("")
        for name in written:
            print(os.path.join(out, name))
        return 0
    except (TranscriptionError, VideoError, ValueError, OSError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\ninterrupted", file=sys.stderr)
        return 130
    finally:
        if workdir:
            shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
