"""Handling the files themselves: at what size they are looked at, how long that may take, and how links are fetched."""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import threading
import time
import tracemalloc
from unittest.mock import Mock

import numpy as np
import pytest

from src import survey, video, video_downloader
from src.errors import DownloadFailedError, NotPianoError
from src.turns import Turns
from src.video import VideoInfo
from tests.conftest import needs_ffmpeg


@pytest.mark.parametrize("size, looked_at", [
    ((1280, 720), (1280, 720)), ((1920, 1080), (1280, 720)), ((3840, 2160), (1280, 720)), ((640, 360), (640, 360)),
    ((2560, 1080), (1280, 540)), ((1080, 1920), (720, 1280)), ((1180, 2556), (652, 1412)), ((406, 720), (406, 720)),
])
def test_a_video_is_looked_at_in_as_many_pixels_whichever_way_it_is_held(size, looked_at):
    assert VideoInfo("", *size, fps=30, duration=10).analysis_size() == looked_at


# ---------------------------------------------------------------------------
# Frames from all over a video
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("size, at_once, threads, reading", [
    ((640, 360), 4, 1, 4), ((1280, 720), 4, 1, 4), ((1920, 1080), 2, 1, 4), ((1080, 1920), 2, 1, 4),
    ((1180, 2556), 1, 2, 2), ((3840, 2160), 1, 2, 2),
])
def test_the_larger_the_picture_the_fewer_decoders(monkeypatch, size, at_once, threads, reading):
    """However many processors there seem to be: in a container that is often the number of the whole machine."""
    monkeypatch.setattr(survey, "_WORKERS", 4)
    info = VideoInfo("", *size, fps=30, duration=10)
    assert (survey.decoders(info), info.threads) == ((at_once, threads), reading)


@pytest.mark.parametrize("still", [False, True])
def test_a_burst_gives_its_frames_back_as_they_were(still):
    frames = np.random.default_rng(1).integers(0, 256, (13, 36, 64, 3), dtype=np.uint8)
    as_they_were = frames.copy()
    burst = survey.Burst(frames, still)
    assert (burst.ends == as_they_were[[0, -1]]).all() and not burst.frozen
    if not still:
        assert (burst.frames() == as_they_were).all()
        assert (burst.frames() == as_they_were).all()           # and as often as somebody asks


@pytest.mark.parametrize("still, share", [(False, 0.5), (True, 0.3)])
def test_the_frames_from_all_over_a_video_are_never_all_in_memory(monkeypatch, still, share):
    """Those of a recording in full size would take 700 MB, a third of what the server has for everybody."""
    picture = np.random.default_rng(2).integers(0, 200, (360, 640, 3), dtype=np.uint8)
    taken = []

    def grab(path, start, count, *_):
        frames = np.repeat(picture[None], count, axis=0)
        for i in range(count):
            frames[i, 100 + 4 * i:160 + 4 * i, 200:240] = 250    # a block falls over a still picture
        taken.append(frames.nbytes)
        return frames

    monkeypatch.setattr(survey, "grab_burst", grab)
    monkeypatch.setattr(survey, "_WORKERS", 2)
    tracemalloc.start()
    samples = survey.sample_video(VideoInfo("", 640, 360, fps=30, duration=100), still=still)
    most = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert len(samples.bursts) == len(taken) == survey.BURST_COUNT
    assert most < share * sum(taken)


# ---------------------------------------------------------------------------
# Time limits
# ---------------------------------------------------------------------------

def test_a_program_that_takes_too_long_is_ended():
    began = time.monotonic()
    with pytest.raises(subprocess.TimeoutExpired):
        video.run(["sleep", "30"], 1)
    assert time.monotonic() - began < 10


@pytest.mark.skipif(not hasattr(signal, "SIGSTOP"), reason="needs to stop a process for a while")
def test_a_server_that_stands_still_does_not_run_out_of_time():
    """Cloud Run freezes it while nobody is connected. Here a program that waits for another one is stopped."""
    waits = ("import sys; from src import video; print('ready', flush=True); "
             "sys.exit(video.run(['sleep', '1.5'], 3).returncode)")
    process = subprocess.Popen([sys.executable, "-c", waits], stdout=subprocess.PIPE)
    process.stdout.readline()
    time.sleep(0.5)
    process.send_signal(signal.SIGSTOP)
    time.sleep(4)
    process.send_signal(signal.SIGCONT)
    assert process.wait(20) == 0
    process.stdout.close()


def test_a_program_that_gives_nothing_any_more_is_ended():
    process = subprocess.Popen(["sleep", "30"])
    watch = video.Watch(process, 1)
    assert process.wait(10) != 0 and watch.lost


def test_a_program_that_goes_on_giving_is_left_alone():
    process = subprocess.Popen(["sleep", "30"])
    watch = video.Watch(process, 2)
    for _ in range(35):
        watch.fed()
        time.sleep(0.1)
    assert process.poll() is None and not watch.lost
    watch.end()
    process.kill()
    process.wait()


# ---------------------------------------------------------------------------
# Links
# ---------------------------------------------------------------------------

class Proxy:
    """Stands in for the download proxy's answer: that many megabytes, after it has announced so many (None: it doesn't say)."""

    status_code = 200

    def __init__(self, megabytes: int, announced: int | None):
        self.megabytes, self.given = megabytes, 0
        self.headers = {"X-Video-Title": "A%20song"}
        if announced is not None:
            self.headers["Content-Length"] = str(announced << 20)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.closed = True

    def iter_content(self, chunk_size):
        for _ in range(self.megabytes):
            self.given += 1
            yield b"\0" * chunk_size


@pytest.fixture()
def fetch(tmp_path, monkeypatch):
    """Fetch what the proxy gives."""
    monkeypatch.setattr(video_downloader, "_PROXY_URL", "https://proxy.example")

    def fetch(answer, **how):
        monkeypatch.setattr(video_downloader.requests, "post", lambda *_, **__: answer)
        return video_downloader.download_youtube_video("https://youtu.be/abcdefghijk", str(tmp_path), **how)
    return fetch


def test_a_link_is_fetched_and_tells_how_far_it_is(fetch):
    said = []
    path, title, video_id = fetch(Proxy(3, announced=3), arriving=lambda got, size: said.append((got >> 20, size >> 20)))
    assert (title, video_id, os.path.getsize(path)) == ("A song", "abcdefghijk", 3 << 20)
    assert said == [(0, 3), (1, 3), (2, 3), (3, 3)]


def test_there_is_no_limit_but_that_of_whoever_fetches(fetch):
    """The web app has one (tests/test_api.py). On the command line people read videos on their own computer."""
    path, *_ = fetch(Proxy(1, announced=5000))
    assert os.path.getsize(path) == 1 << 20


def test_fetching_a_link_can_be_called_off(fetch):
    def stop(got, size):
        if got >= 2 << 20:
            raise InterruptedError
    answer = Proxy(50, announced=50)
    with pytest.raises(InterruptedError):
        fetch(answer, arriving=stop)
    assert answer.given == 2 and answer.closed


def test_the_same_goes_for_fetching_without_a_proxy(tmp_path, monkeypatch):
    """yt-dlp makes errors of its own of whatever is raised while it works. People should hear ours."""
    class Dlp:
        def __init__(self, options):
            self.hooks = options["progress_hooks"]

        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

        def extract_info(self, url, download):
            try:
                for hook in self.hooks:
                    hook({"status": "downloading", "downloaded_bytes": 1, "total_bytes": 1 << 20})
            except Exception as e:
                raise RuntimeError("yt-dlp's own") from e

    class Module:
        YoutubeDL = Dlp

    def stop(got, size):
        raise InterruptedError

    monkeypatch.setattr(video_downloader, "_PROXY_URL", "")
    monkeypatch.setattr(video_downloader, "yt_dlp", Module)
    with pytest.raises(InterruptedError):
        video_downloader.download_youtube_video("https://youtu.be/abcdefghijk", str(tmp_path), stop)


def test_what_is_no_link_to_a_video_is_refused(tmp_path):
    with pytest.raises(DownloadFailedError):
        video_downloader.download_youtube_video("https://example.com/watch?v=abcdefghijk", str(tmp_path))


@pytest.mark.parametrize("error, says", [
    (DownloadFailedError("no answer"), "error: couldn't download the video (no answer).\n"),
    (NotPianoError(), "error: that doesn't look like a piano video.\n")])
def test_the_command_line_says_what_is_wrong_with_a_link(monkeypatch, capsys, error, says):
    from main import main

    monkeypatch.setattr(video_downloader, "download_youtube_video", Mock(side_effect=error))
    assert main(["https://youtu.be/abcdefghijk", "-q"]) == 2
    assert capsys.readouterr().err == says


@needs_ffmpeg
def test_the_command_line_says_when_a_file_is_no_video(tmp_path, capsys):
    from main import main

    (tmp_path / "x.mp4").write_text("nothing of the kind")
    for more in ([], ["--keys", "C3-C6"]):              # the keys are looked for before anything else
        assert main([str(tmp_path / "x.mp4"), "-q", *more]) == 1
        assert capsys.readouterr().err == "error: This file could not be read as a video.\n"


def test_the_command_line_says_when_the_result_cannot_be_saved(tmp_path, monkeypatch, capsys):
    import main as command_line

    video = tmp_path / "Song"                           # without an ending, the folder would be called the same
    video.write_text("a video")
    work = Mock()
    monkeypatch.setattr(command_line, "transcribe", work)
    monkeypatch.chdir(tmp_path)
    for more, name in (([], "Song"), (["-o", str(video)], video)):
        assert command_line.main([str(video), "-q", *more]) == 2
        assert capsys.readouterr().err == f"error: {name} is a file, not a folder. Choose another one with --out.\n"
    work.assert_not_called()                            # nobody has to wait for that

    work.return_value.save.side_effect = PermissionError(13, "Permission denied", "out")
    assert command_line.main([str(video), "-q", "-o", "out"]) == 1
    assert capsys.readouterr().err == "error: [Errno 13] Permission denied: 'out'\n"


# ---------------------------------------------------------------------------
# Taking turns
# ---------------------------------------------------------------------------

def test_turns_come_in_the_order_of_arrival_and_people_hear_how_many_are_ahead():
    turns, order, said = Turns(2), [], {name: [] for name in "abcde"}
    finish = {name: threading.Event() for name in "abcde"}

    def take(name):
        with turns.turn(lambda: None, said[name].append):
            order.append(name)
            finish[name].wait(10)

    threads = []
    for name in "abcde":
        threads.append(threading.Thread(target=take, args=name))
        threads[-1].start()
        _until(lambda: len(turns._line) == len(threads))
        _until(lambda: name in order or said[name])
    assert sorted(order) == ["a", "b"]
    assert said == {"a": [], "b": [], "c": [1], "d": [2], "e": [3]}
    finish["b"].set()                               # it doesn't matter which of the two is done first
    _until(lambda: "c" in order and said["e"][-1] == 2)
    for name in "acde":
        finish[name].set()
        _until(lambda: len(turns._line) == 4 - "acde".index(name) - 1)
    for thread in threads:
        thread.join(10)
    assert order[2:] == ["c", "d", "e"] and not turns._line
    assert said["c"] == [1, 0] and said["d"] == [2, 1, 0]


def test_how_many_have_their_turn_at_once_may_change():
    places, said = [2], []
    turns = Turns(lambda: places[0])
    with turns.turn(lambda: None, lambda ahead: pytest.fail("Nobody is ahead")):
        places[0] = 1                               # whoever comes now has to wait, until there is room for two again

        def tell(ahead):
            said.append(ahead)
            places[0] = 2

        with turns.turn(lambda: None, tell):
            assert said == [1, 0]


def test_whoever_gives_up_waiting_leaves_the_line():
    turns, calls = Turns(1), []

    def check():
        calls.append(1)
        if len(calls) > 1:
            raise InterruptedError

    with turns.turn(lambda: None):
        with pytest.raises(InterruptedError):
            with turns.turn(check):
                pytest.fail("It wasn't its turn")
        assert len(turns._line) == 1
    assert not turns._line


def test_a_turn_is_over_even_if_the_work_fails():
    turns = Turns(1)
    with pytest.raises(ValueError):
        with turns.turn(lambda: None):
            raise ValueError
    with turns.turn(lambda: None, lambda ahead: pytest.fail("Nobody is ahead")):
        pass


def _until(true, seconds: float = 10) -> None:
    began = time.monotonic()
    while not true():
        assert time.monotonic() - began < seconds
        time.sleep(0.01)
