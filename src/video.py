"""
Video access through FFmpeg.

Everything the engine needs from a video file goes through here:

- ``probe``        — dimensions, frame rate, duration
- ``grab_burst``   — a few consecutive frames starting at a timestamp

(The main decoding pass streams cropped bands directly; see ``roll.py``.)

Frames are piped out of FFmpeg as raw BGR bytes, so there is no intermediate
re-encode and no OpenCV ``VideoCapture`` (which mis-seeks on H.264).
"""

from __future__ import annotations

import json
import math
import subprocess
import threading
from dataclasses import dataclass

import numpy as np

from .errors import VideoError

# Frames are analysed at this width at most. Synthesia-style videos carry no
# useful detail beyond it, and 4K sources would only cost decode time. Upright
# ones (a phone's recording of its own screen) get no more pixels than one of
# 1280x720, because the first look has 256 frames in memory at once.
MAX_ANALYSIS_WIDTH = 1280

FULL_HD = 1920 * 1088      # pixels; what is larger has fewer decoders at work, for the sake of the memory


@dataclass(frozen=True)
class VideoInfo:
    path: str
    width: int          # display width (rotation applied)
    height: int         # display height
    fps: float
    duration: float     # seconds
    tilt: float = 0.0   # degrees clockwise every frame is turned by, to level the keyboard

    @property
    def straighten(self) -> str:
        """FFmpeg filter that levels the picture, with a trailing comma; empty when level."""
        if abs(self.tilt) < 0.01:
            return ""
        return f"rotate=a={math.radians(self.tilt):.6f}:ow=iw:oh=ih:c=black:bilinear=1,"

    @property
    def threads(self) -> int:
        """How many threads read it from end to end. More of them would gain little for the memory they take."""
        return 4 if self.width * self.height <= FULL_HD else 2

    def analysis_size(self) -> tuple[int, int]:
        """Frame size used for analysis."""
        return self.size_at(min(MAX_ANALYSIS_WIDTH, int(MAX_ANALYSIS_WIDTH * (9 / 16 * self.width / self.height) ** 0.5)))

    def size_at(self, max_width: int) -> tuple[int, int]:
        """Frame size for a width: never upscaled, even dimensions."""
        width = min(self.width, max_width)
        width -= width % 2
        height = int(round(self.height * width / self.width))
        height -= height % 2
        return max(width, 2), max(height, 2)


def _ratio(text: str | None) -> float:
    if not text or text in ("0/0", "N/A"):
        return 0.0
    if "/" in text:
        num, den = text.split("/", 1)
        try:
            return float(num) / float(den) if float(den) else 0.0
        except ValueError:
            return 0.0
    try:
        return float(text)
    except ValueError:
        return 0.0


def check_ffmpeg() -> None:
    """See that both programs are there and run. The first run of each is slow: its libraries are large."""
    for program in ("ffprobe", "ffmpeg"):
        subprocess.run([program, "-version"], stdout=subprocess.DEVNULL, check=True)


def run(cmd: list[str], seconds: int, text: bool = False) -> subprocess.CompletedProcess:
    """Run a program and collect its output. Raises ``subprocess.TimeoutExpired`` if it takes longer.

    Only the seconds count in which we are awake. Cloud Run freezes the app while
    nobody is connected, for as long as a phone stays locked, and by the clock
    the time would be up the moment it goes on.
    """
    process = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=text)
    for _ in range(seconds):
        try:
            out, err = process.communicate(timeout=1)       # what has arrived isn't lost if there is more to come
            return subprocess.CompletedProcess(cmd, process.returncode, out, err)
        except subprocess.TimeoutExpired:
            continue
    process.kill()
    process.communicate()
    raise subprocess.TimeoutExpired(cmd, seconds)


class Watch:
    """Ends a program that has given nothing for so many seconds, counted as in ``run``."""

    def __init__(self, process: subprocess.Popen, seconds: int) -> None:
        self._process, self._patience, self._left = process, seconds, seconds
        self._over = threading.Event()
        self.lost = False                       # whether it had to be ended
        threading.Thread(target=self._wait, daemon=True).start()

    def _wait(self) -> None:
        while not self._over.wait(1):
            self._left -= 1
            if self._left <= 0:
                self.lost = True
                self._process.kill()
                return

    def fed(self) -> None:
        """Something has arrived."""
        self._left = self._patience

    def end(self) -> None:
        self._over.set()


def probe(path: str) -> VideoInfo:
    """Read basic stream facts with ffprobe."""
    cmd = [
        "ffprobe", "-v", "error", "-select_streams", "v:0",
        "-show_entries",
        "stream=width,height,avg_frame_rate,r_frame_rate,duration,nb_frames"
        ":stream_side_data=rotation:stream_tags=rotate:format=duration",
        "-of", "json", path,
    ]
    try:
        out = run(cmd, 60, text=True)
    except FileNotFoundError as e:
        raise VideoError("FFmpeg is not installed (ffprobe not found).") from e
    except subprocess.TimeoutExpired as e:
        raise VideoError("Timed out while reading the video header.") from e
    if out.returncode != 0:
        raise VideoError("This file could not be read as a video.")

    try:
        data = json.loads(out.stdout or "{}")
        stream = data["streams"][0]
        width, height = int(stream["width"]), int(stream["height"])
    except (KeyError, IndexError, ValueError, json.JSONDecodeError) as e:
        raise VideoError("This file has no video stream.") from e

    fps = _ratio(stream.get("avg_frame_rate")) or _ratio(stream.get("r_frame_rate"))
    if not 1.0 <= fps <= 240.0:
        fps = _ratio(stream.get("r_frame_rate"))
    if not 1.0 <= fps <= 240.0:
        fps = 30.0

    duration = 0.0
    for candidate in (data.get("format", {}).get("duration"), stream.get("duration")):
        try:
            duration = float(candidate)
            if duration > 0:
                break
        except (TypeError, ValueError):
            continue
    if duration <= 0:
        frames = _ratio(stream.get("nb_frames"))
        duration = frames / fps if frames else 0.0
    if duration <= 0:
        raise VideoError("Could not determine the video's duration.")

    # Phone recordings store rotation as metadata; FFmpeg applies it on decode.
    rotation = 0
    for side in stream.get("side_data_list", []) or []:
        if "rotation" in side:
            try:
                rotation = int(round(float(side["rotation"])))
            except (TypeError, ValueError):
                pass
    if not rotation:
        try:
            rotation = int(stream.get("tags", {}).get("rotate", 0))
        except (TypeError, ValueError):
            rotation = 0
    if abs(rotation) % 180 == 90:
        width, height = height, width

    return VideoInfo(path=path, width=width, height=height, fps=fps, duration=duration)


def _base_cmd(path: str, start: float | None, duration: float | None, run_up: float, threads: int) -> list[str]:
    """Common FFmpeg prefix: seek to ``start`` and read ``duration`` seconds.

    Some files (intra-refresh encodes, sloppy remuxes) return frozen or broken
    frames right after a seek. ``run_up`` starts decoding that many seconds
    early and throws the extra frames away, so the decoder has recovered by
    the time the wanted frames arrive.

    Every one of the decoder's ``threads`` keeps some pictures of its own, which
    are 25 MB each in a phone's 4K recording. FFmpeg would take one for each of
    the machine's processors, even where only two of them are for us.
    """
    cmd = ["ffmpeg", "-threads", str(threads), "-nostdin", "-loglevel", "error"]
    start = max(start or 0.0, 0.0)
    seek = max(start - max(run_up, 0.0), 0.0)
    if seek > 0:
        cmd += ["-ss", f"{seek:.4f}"]
    cmd += ["-i", path]
    if start - seek > 1e-6:
        cmd += ["-ss", f"{start - seek:.4f}"]
    if duration is not None:
        cmd += ["-t", f"{max(duration, 0.0):.4f}"]
    return cmd


def grab_burst(
    path: str,
    start: float,
    count: int,
    size: tuple[int, int],
    fps: float,
    run_up: float = 0.0,
    straighten: str = "",
    threads: int = 1,
) -> np.ndarray:
    """Return up to ``count`` consecutive frames starting at ``start`` seconds.

    Shape ``(n, H, W, 3)``; ``n`` may be smaller than ``count`` (or zero) near
    the end of the file.
    """
    width, height = size
    cmd = _base_cmd(path, start, None, run_up, threads) + [
        "-an", "-sn", "-frames:v", str(count),
        "-vf", f"fps={fps:.6f},{straighten}scale={width}:{height}:flags=area",
        "-f", "rawvideo", "-pix_fmt", "bgr24", "-",
    ]
    # Straight into the array: pictures are big, and collecting them first would take twice the memory.
    frames = np.empty((count, height, width, 3), dtype=np.uint8)
    try:
        process = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
    except FileNotFoundError as e:
        raise VideoError("FFmpeg is not installed.") from e
    watch = Watch(process, 180)
    try:
        got = process.stdout.readinto(memoryview(frames).cast("B"))
    finally:
        watch.end()
        process.kill()
        process.stdout.close()
        process.wait()
    return frames[:got // (width * height * 3)]


def parse_timecode(text: str | None) -> float | None:
    """Parse ``"90"``, ``"1:30"`` or ``"0:01:30.5"`` into seconds. ``None`` if blank."""
    if text is None:
        return None
    text = str(text).strip()
    if not text:
        return None
    parts = text.split(":")
    if len(parts) > 3:
        raise ValueError(f"Invalid time: {text!r}")
    try:
        values = [float(p) for p in parts]
    except ValueError as e:
        raise ValueError(f"Invalid time: {text!r}") from e
    if any(v < 0 for v in values):
        raise ValueError(f"Invalid time: {text!r}")
    seconds = 0.0
    for value in values:
        seconds = seconds * 60 + value
    return seconds
