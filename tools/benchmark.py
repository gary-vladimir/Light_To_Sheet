"""
Read real songs and say whether the engine got better or worse at them.

The test suite draws its own clean videos. Real ones have smoke, glow, printed
names and second colours, and only they show what a change is worth:

    python tools/benchmark.py                       # every video in downloaded_videos/
    python tools/benchmark.py --save                # ... and remember the numbers
    python tools/benchmark.py --song spirit         # only videos with this in their name
    python tools/benchmark.py --pictures out/       # ... and draw the suspicious places

Every song is transcribed the way the app does it. Then the notes are held
against the stitched picture of the falling blocks, by other means than the
engine's own (see ``tools/blocks.py``), and three things are counted:

    missed      blocks anyone can see, without a note
    invented    notes where there is nothing to be seen
    off         notes that start or end elsewhere than their block

A song with a truth file next to it, ``<video name>.truth.json``, is also
compared with its printed sheet (see ``tools/truth.py``).

``--save`` writes ``benchmark.json`` into the folder of the videos. Later runs
compare with it, and the exit code is 1 when something got worse. Videos,
sheets and results stay in that folder, which git ignores: the music is other
people's and never belongs in the repository.
"""

from __future__ import annotations

import argparse
import glob
import json
import multiprocessing
import os
import re
import subprocess
import sys
import time
import traceback
from concurrent.futures import ProcessPoolExecutor, as_completed
from dataclasses import dataclass
from typing import Callable

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import cv2  # noqa: E402
import numpy as np  # noqa: E402

from src import pipeline  # noqa: E402
from src.pitch import midi_name  # noqa: E402
from tools import blocks, truth  # noqa: E402
from tools.blocks import Block  # noqa: E402

VIDEOS = (".mp4", ".mkv", ".webm", ".mov", ".m4v", ".avi")
SAVED = "benchmark.json"
#: Goes up when the way of counting changes: older results are then not compared.
VERSION = 1


# ---------------------------------------------------------------------------
# One song
# ---------------------------------------------------------------------------

def measure(path: str, pictures: str | None = None) -> dict:
    """Transcribe a video and count what is right and wrong about the result."""
    began = time.time()
    try:
        result, decoded = _transcribe(path)
    except Exception as e:
        if not isinstance(e, pipeline.TranscriptionError):
            traceback.print_exc()
        return {"error": f"{type(e).__name__}: {e}"}
    seconds = time.time() - began

    document, music = result.document, result.document["music"]
    picture = blocks.Picture(decoded.roll, decoded.survey.layout)
    notes = _as_blocks(document["detected"])
    found = blocks.compare(picture, notes)
    if pictures:
        draw(picture, notes, found, os.path.join(pictures, re.sub(r"[^\w-]+", "-", song_name(path)).strip("-")[:60]))

    maybe = _as_blocks(document.get("maybe") or [])
    unsure = _as_blocks([n for n in document["detected"] if n.get("unsure")])
    out = {
        "notes": len(document["notes"]),
        "blocks": found.blocks,
        "missed": [_place(b) for b in found.missed],
        "invented": [_place(n) for n in found.invented],
        "off": [_place(b) for b, _ in found.off],
        # What the engine asks about itself: notes it left out or put in without being sure.
        "doubts": len(maybe) + len(unsure),
        "asked": sum(any(_same_place(b, m) for m in maybe) for b in found.missed)
        + sum(n in unsure for n in found.invented),
        "bars": music["measures"],
        "tempo": music["bpm"],
        "steady": round(float(music["tempo_confidence"]), 3),
        "warnings": document["warnings"],
        "seconds": round(seconds, 1),
    }
    if os.path.exists(_truth_file(path)):
        out["sheet"] = truth.compare(truth.read_sheet(_truth_file(path)), document, result.musicxml)
    return out


def _truth_file(video: str) -> str:
    return os.path.splitext(video)[0] + ".truth.json"


def _transcribe(path: str):
    """What the app would make of the video, and what the engine saw on the way."""
    seen, decode = [], pipeline.decode_video

    def keep(*args, **kwargs):
        seen.append(decode(*args, **kwargs))
        return seen[-1]

    pipeline.decode_video = keep
    try:
        return pipeline.transcribe(path, images=False), seen[-1]
    finally:
        pipeline.decode_video = decode


def _as_blocks(notes: list[dict]) -> list[Block]:
    return [Block(n["midi"], n["start"], n["end"]) for n in notes]


def _same_place(a: Block, b: Block) -> bool:
    return a.midi == b.midi and min(a.end, b.end) - max(a.start, b.start) > 0.5 * min(a.length, b.length)


def _place(block: Block) -> list:
    """A place in the video: seconds, key, length."""
    return [round(float(block.start), 2), midi_name(block.midi), round(float(block.length), 2)]


def song_name(path: str) -> str:
    return os.path.splitext(os.path.basename(path))[0]


# ---------------------------------------------------------------------------
# Pictures
# ---------------------------------------------------------------------------

BESIDE = 3                      # white keys shown on each side
BEFORE, AFTER = 0.35, 0.85      # seconds shown around the start
ACROSS, UP = 3, 160             # pixels per column of the roll, per second
IN_A_ROW, ROWS = 5, 7
WHITE, GREEN, ORANGE, GREY = (255, 255, 255), (90, 200, 90), (60, 160, 255), (70, 70, 70)


def draw(picture: blocks.Picture, notes: list[Block], found: blocks.Findings, name: str) -> list[str]:
    """Write contact sheets of the suspicious places: ``<name>-missed-1.png`` and so on.

    Every place is shown twice, as in the video and with outlines: white is the
    block or note in question, green are the engine's other notes, orange is
    what it made of a block that is off.
    """
    os.makedirs(os.path.dirname(os.path.abspath(name)), exist_ok=True)
    kinds = {
        "missed": [(b, None) for b in found.missed],
        "invented": [(n, None) for n in found.invented],
        "off": found.off,
    }
    written = []
    for kind, places in kinds.items():
        for old in glob.glob(glob.escape(f"{name}-{kind}-") + "*.png"):     # an earlier run may have found more
            os.remove(old)
        cells = [_cell(picture, notes, place, instead) for place, instead in places]
        size = IN_A_ROW * ROWS
        for page in range(0, len(cells), size):
            some = cells[page:page + size]
            some += [np.full_like(some[0], GREY)] * (-len(some) % IN_A_ROW)
            sheet = np.vstack([np.hstack(some[i:i + IN_A_ROW]) for i in range(0, len(some), IN_A_ROW)])
            written.append(f"{name}-{kind}-{page // size + 1}.png")
            cv2.imwrite(written[-1], sheet)
    return written


def _cell(picture: blocks.Picture, notes: list[Block], place: Block, instead: Block | None) -> np.ndarray:
    """The strip of video around a place, plain and with outlines. Later is higher up, as in the video."""
    roll, scale = picture.roll, picture.scale
    first = int(round((place.start - BEFORE - roll.time_origin) * roll.rows_per_second))
    rows = int(round((BEFORE + AFTER) * roll.rows_per_second))
    left, cols = int(round((picture.keys[place.midi].center - BESIDE) * scale)), 2 * BESIDE * scale
    strip = np.zeros((rows, cols, 3), np.uint8)
    y0, y1 = max(first, 0), min(first + rows, len(roll.rgb))
    x0, x1 = max(left, 0), min(left + cols, roll.rgb.shape[1])
    if y1 > y0:
        strip[y0 - first:y1 - first, x0 - left:x1 - left] = roll.rgb[y0:y1, x0:x1]
    brighter = min(255 / max(float(np.percentile(strip.max(axis=2), 99)), 1.0), 4.0)     # some videos are dim
    height = int(round((BEFORE + AFTER) * UP))
    plain = cv2.resize(cv2.convertScaleAbs(strip[::-1], alpha=brighter), (cols * ACROSS, height),
                       interpolation=cv2.INTER_NEAREST)
    lined = plain.copy()

    def outline(block: Block, color) -> None:
        lit = np.flatnonzero(picture.outlines[block.midi] >= 0.5)
        if len(lit):
            low, high = (int(round((AFTER - (t - place.start)) * UP)) for t in (block.start, block.end))
            cv2.rectangle(lined, ((lit[0] - left) * ACROSS - 1, high), ((lit[-1] + 1 - left) * ACROSS, low), color, 1)

    for note in notes:
        if note.end > place.start - BEFORE and note.start < place.start + AFTER and note.midi in picture.outlines:
            outline(note, GREEN)
    if instead:
        outline(instead, ORANGE)
    outline(place, WHITE)
    title = np.full((18, 2 * cols * ACROSS + 4, 3), GREY, np.uint8)
    seconds, key, length = _place(place)
    cv2.putText(title, f"{key}  at {seconds:.2f} s  for {length:.2f} s", (4, 13),
                cv2.FONT_HERSHEY_SIMPLEX, 0.42, WHITE, 1, cv2.LINE_AA)
    cell = np.vstack([title, np.hstack([plain, np.full((height, 4, 3), GREY, np.uint8), lined])])
    return cv2.copyMakeBorder(cell, 0, 8, 0, 8, cv2.BORDER_CONSTANT, value=GREY)


# ---------------------------------------------------------------------------
# Before and now
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Number:
    """One number of a result, and what a change of it means."""
    title: str
    of: Callable[[dict], float | None]
    good: int = 0               # 1: the more the better, -1: the fewer the better, 0: just told
    slack: float = 0            # so much worse is tolerated
    form: str = "{:g}"
    out_of: Callable[[dict], float | None] = lambda result: None

    def show(self, result: dict, before: dict | None = None) -> str:
        """As it stands in the table: "3", "5->3 +", "638/645 ="."""
        value, was = self.of(result), self.of(before) if before else None
        if value is None:
            return "-  "
        text, total = self.form.format(value), self.out_of(result)
        if was is not None and was != value:
            text = f"{self.form.format(was)}->{text}"
        return f"{text}{'' if total is None else f'/{total}'} {self.mark(was, value) or ' '}"

    def mark(self, before: float | None, now: float | None) -> str:
        """A sign for the change: + better, ! worse, ~ a little worse, = the same; none where it isn't judged."""
        if not self.good or before is None or now is None:
            return ""
        gain = round((now - before) * self.good, 6)
        return "=" if gain == 0 else "+" if gain > 0 else "~" if -gain <= self.slack else "!"


def _sheet(key: str) -> Callable[[dict], float | None]:
    return lambda result: (result.get("sheet") or {}).get(key)


def _long(length: str, which: int) -> Callable[[dict], float | None]:
    return lambda result: ((result.get("sheet") or {}).get("long_enough") or {}).get(length, [None, None])[which]


NUMBERS = (
    Number("notes", lambda r: r["notes"]),
    Number("missed", lambda r: len(r["missed"]), -1, 1),
    Number("invented", lambda r: len(r["invented"]), -1, 1),
    Number("off", lambda r: len(r["off"]), -1, 1),
    Number("doubts", lambda r: r["doubts"]),
    Number("bars", lambda r: r["bars"]),
    Number("tempo", lambda r: r["tempo"]),
    Number("steady", lambda r: r["steady"], 1, 0.1, "{:.2f}"),
    Number("warnings", lambda r: len(r["warnings"])),
    Number("seconds", lambda r: r["seconds"], form="{:.0f}"),
)
SHEET_NUMBERS = (
    Number("found", _sheet("found"), 1, 1, out_of=_sheet("notes")),
    Number("extra", _sheet("extra"), -1, 1),
    Number("exact place", _sheet("exact"), 1, 2),
    Number("wrong staff", _sheet("wrong_staff"), -1, 2),
    Number("long halves", _long("2", 0), 1, 2, out_of=_long("2", 1)),
    Number("long wholes", _long("4", 0), 1, 2, out_of=_long("4", 1)),
)


def judge(before: dict | None, now: dict) -> dict[str, list[str]]:
    """What got better and what got worse about one song, in words."""
    out: dict[str, list[str]] = {"+": [], "!": []}
    if before is None:
        return out
    if "error" in now or "error" in before:
        if "error" not in before:
            out["!"].append("can't be read any more")
        elif "error" not in now:
            out["+"].append("can be read now")
        return out
    for number in NUMBERS + SHEET_NUMBERS:
        was, is_now = number.of(before), number.of(now)
        mark = number.mark(was, is_now)
        if mark in out:
            out[mark].append(f"{number.title} {number.form.format(was)} -> {number.form.format(is_now)}")
    return out


def _news(places: list[list], than: list[list]) -> list[list]:
    """The places that aren't among the others, a small shift in time aside."""
    return [p for p in places if not any(q[1] == p[1] and abs(q[0] - p[0]) < 0.15 for q in than)]


# ---------------------------------------------------------------------------
# On the terminal
# ---------------------------------------------------------------------------

LEGEND = "+ better   ! worse   ~ a little worse, tolerated   = the same"
AT_MOST = 12                    # places listed per song and kind; the pictures show them all


def table(numbers: tuple[Number, ...], results: dict[str, dict], saved: dict[str, dict]) -> str:
    """One line per song, each number with what became of it since it was saved."""
    lines = [["song"] + [number.title + "  " for number in numbers]]
    for name, now in results.items():
        line = [name if len(name) <= 26 else name[:25] + "…"]
        before = saved.get(name)
        if before and "error" in before:
            before = None
        lines.append(line + [number.show(now, before) for number in numbers])
    first, *others = [max(map(len, column)) for column in zip(*lines)]
    return "\n".join(" ".join([line[0].ljust(first)] + [cell.rjust(w) for cell, w in zip(line[1:], others)]).rstrip()
                     for line in lines)


def report(results: dict[str, dict], saved: dict[str, dict]) -> str:
    """Everything there is to say about these results, for a person."""
    read = {name: r for name, r in results.items() if "error" not in r}
    parts = []
    if read:
        parts.append(table(NUMBERS, read, saved))
    printed = {name: r for name, r in read.items() if r.get("sheet")}
    if printed:
        parts.append("Compared with the printed sheet:\n" + table(SHEET_NUMBERS, printed, saved))
    for name, now in results.items():
        lines = _details(now, saved.get(name))
        if lines:
            parts.append(name + "\n" + "\n".join("  " + line for line in lines))
    stamps = sorted({" at ".join(filter(None, (saved[name].get("saved"), saved[name].get("commit"))))
                     for name in results if name in saved})
    if stamps:
        parts.append(f"{LEGEND}\nCompared with what was saved on {', '.join(stamps)}")
    return "\n\n".join(parts)


def _details(now: dict, before: dict | None) -> list[str]:
    """The suspicious places of a song: those that are new when there is something to compare with, else all."""
    if "error" in now:
        return [now["error"]]
    if before is None or "error" in before:
        before = None
    lines = []

    def tell(kind: str, places: list[list], were: list[list] | None, say=lambda p: f"{p[1]} {p[0]:.2f}") -> None:
        new = places if were is None else _news(places, were)
        if new:
            more = f" and {len(new) - AT_MOST} more" if len(new) > AT_MOST else ""
            lines.append(f"{kind if were is None else 'now ' + kind}: {', '.join(map(say, new[:AT_MOST]))}{more}")
        if were and (gone := len(_news(were, places))):
            lines.append(f"no longer {kind}: {gone}")

    for kind in ("missed", "invented", "off"):
        tell(kind, now[kind], before and before[kind])
    if now["doubts"]:
        lines.append(f"{now['asked']} of its {now['doubts']} doubts are about these places")
    if sheet := now.get("sheet"):
        was = (before or {}).get("sheet")
        tell("printed but not found", sheet["not_found"], was and was["not_found"], lambda p: f"{p[1]} bar {p[0]}")
        tell("not printed", sheet["extras"], was and was["extras"])
        if sheet["octave"]:
            lines.append(f"printed {sheet['octave']:+d} semitones away")
    if before:
        lines += [f"new warning: {w}" for w in now["warnings"] if w not in before["warnings"]]
    return lines


def verdict(results: dict[str, dict], saved: dict[str, dict]) -> tuple[str, bool]:
    """One line that says how it went, and whether anything got worse."""
    compared = [name for name in results if name in saved]
    if not compared:
        return "Nothing to compare with yet: --save remembers these numbers.", False
    changes = {name: judge(saved[name], results[name]) for name in compared}

    def told(mark: str) -> str:
        return "; ".join(f"{name}: {', '.join(c[mark])}" for name, c in changes.items() if c[mark])

    better, worse = told("+"), told("!")
    if worse:
        return f"WORSE. {worse}." + (f" But better: {better}." if better else ""), True
    if better:
        return f"BETTER. {better}.", False
    return "THE SAME as what was saved.", False


# ---------------------------------------------------------------------------
# All songs
# ---------------------------------------------------------------------------

def load(path: str) -> dict[str, dict]:
    """Saved results by song name; nothing when they were counted in another way."""
    if not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if data.get("version") != VERSION:
        print(f"{path} was written by another version of this tool. Use --save again.", file=sys.stderr)
        return {}
    return data["songs"]


def save(path: str, results: dict[str, dict], saved: dict[str, dict]) -> None:
    """Remember these results; songs that weren't read this time keep theirs."""
    stamp = {"saved": time.strftime("%Y-%m-%d %H:%M"), "commit": _commit()}
    songs = {**saved, **{name: {**stamp, **result} for name, result in results.items()}}
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"version": VERSION, "songs": dict(sorted(songs.items()))}, f, ensure_ascii=False, indent=1)


def _commit() -> str | None:
    """Which state of the engine this is; a "+" says that files were changed since."""
    def git(*args: str) -> str:
        return subprocess.run(["git", "-C", ROOT, *args], capture_output=True, text=True, check=True).stdout.strip()

    try:
        return git("rev-parse", "--short", "HEAD") + ("+" if git("status", "--porcelain", "-uno") else "")
    except (OSError, subprocess.CalledProcessError):
        return None


def run(paths: list[str], jobs: int, pictures: str | None = None) -> dict[str, dict]:
    """Measure songs side by side, each in a process of its own."""
    results = {}
    context = multiprocessing.get_context("spawn")
    with ProcessPoolExecutor(jobs, mp_context=context, max_tasks_per_child=1) as pool:
        # The biggest first, so that none of them is left to run alone at the end.
        waiting = {pool.submit(measure, path, pictures): song_name(path)
                   for path in sorted(paths, key=os.path.getsize, reverse=True)}
        for done in as_completed(waiting):
            name = waiting[done]
            results[name] = done.result()
            print(f"  {name}: {results[name].get('error') or 'read'}", file=sys.stderr, flush=True)
    return {name: results[name] for name in map(song_name, paths)}


def main(arguments: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Read real songs and say whether the engine got better or worse.")
    parser.add_argument("folder", nargs="?", default=os.path.join(ROOT, "downloaded_videos"),
                        help="where the videos are (default: downloaded_videos/)")
    parser.add_argument("--song", action="append", metavar="NAME", help="only videos with this in their name")
    parser.add_argument("--jobs", type=int, default=max(1, (os.cpu_count() or 1) // 3), metavar="N",
                        help="songs read at once (default: %(default)s)")
    parser.add_argument("--save", action="store_true", help="remember the numbers to compare with later")
    parser.add_argument("--pictures", metavar="FOLDER", help="draw the suspicious places into this folder")
    options = parser.parse_args(arguments)

    if not os.path.isdir(options.folder):
        parser.error(f"there is no folder {options.folder}")
    paths = [os.path.join(options.folder, f) for f in sorted(os.listdir(options.folder), key=str.lower)
             if f.lower().endswith(VIDEOS)]
    if options.song:
        paths = [p for p in paths if any(part.lower() in song_name(p).lower() for part in options.song)]
    if not paths:
        parser.error(f"no video to read in {options.folder}")
    for file in filter(os.path.exists, map(_truth_file, paths)):
        try:
            truth.read_sheet(file)
        except ValueError as e:                 # better now than after a minute of reading videos
            parser.error(f"{file}: {e}")

    jobs = max(1, min(options.jobs, len(paths)))
    print(f"Reading {len(paths)} {'song' if len(paths) == 1 else 'songs'}, {jobs} at once ...", file=sys.stderr)
    began = time.time()
    results = run(paths, jobs, options.pictures)
    print(f"{time.time() - began:.0f} seconds\n", file=sys.stderr)

    file = os.path.join(options.folder, SAVED)
    saved = load(file)
    text, worse = verdict(results, saved)
    print(report(results, saved) + "\n\n" + text)
    if options.pictures:
        print(f"The pictures are in {options.pictures}")
    if options.save:
        save(file, results, saved)
        print(f"Saved to {file}")
    return 1 if worse else 0


if __name__ == "__main__":
    sys.exit(main())
