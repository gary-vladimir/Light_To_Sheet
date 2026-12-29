"""Long work that nobody has to listen to all the time."""

from __future__ import annotations

import json
import threading

import pytest

from src import work as working
from src.work import Stopped, Works


def _events(lines):
    return [json.loads(line) for part in lines for line in part.splitlines()]


def test_everybody_hears_everything_also_afterwards():
    works, go = Works(), threading.Event()

    def run(work):
        work.say("started")
        go.wait(5)
        work.say("done", notes=["é"])

    first = works.start("a", "ana", run).listen()
    assert _events([next(first)]) == [{"event": "started"}]
    first.close()                                    # the connection breaks
    go.set()
    assert _events(works.find("a", "ana").listen(after=1)) == [{"event": "done", "notes": ["é"]}]
    assert len(_events(works.find("a", "ana").listen())) == 2
    assert _events(works.find("a", "ana").listen(after=2)) == []
    assert works.find("a", "ben") is None and works.find("b", "ana") is None
    works.start("a", "ben", lambda work: None)
    assert len(_events(works.find("a", "ana").listen())) == 2, "nobody gets in another's way"


def test_a_stream_in_which_nothing_happens_stays_open(monkeypatch):
    monkeypatch.setattr(working, "PING_SECONDS", 0.01)
    works, go = Works(), threading.Event()
    stream = works.start("a", "ana", lambda work: go.wait(5)).listen()
    assert _events([next(stream), next(stream)]) == [{"event": "ping"}] * 2
    go.set()
    assert all(event == {"event": "ping"} for event in _events(stream))         # and then it ends


def test_connections_that_broke_make_room_for_the_next_ones(monkeypatch):
    """A phone may lose its connection again and again, and for us the old ones look alive. Each keeps a thread."""
    monkeypatch.setattr(working, "PING_SECONDS", 0.01)
    works, go, crowded = Works(), threading.Event(), {"event": "ping", "crowded": True}
    work = works.start("a", "ana", lambda work: go.wait(5))
    streams = [work.listen() for _ in range(5)]
    assert _events(next(stream) for stream in streams) == [{"event": "ping"}] * 5
    assert _events(streams[0]) == _events(streams[1]) == [crowded]

    # Whoever had to go may ask again, and hears what there is. But nobody has to go because of that.
    work.say("progress")
    assert _events(work.listen(crowded=True)) == [{"event": "progress"}, crowded]
    assert _events(work.listen(after=1, crowded=True)) == [crowded]
    assert _events(next(stream) for stream in streams[2:]) == [{"event": "progress"}] * 3
    streams[3].close()                               # until there is room again
    back = work.listen(after=1, crowded=True)
    assert _events(next(stream) for stream in (streams[2], streams[4], back)) == [{"event": "ping"}] * 3
    go.set()


def test_the_same_work_asked_for_twice_at_once_is_done_once():
    works, go, runs, spare = Works(), threading.Event(), [], []

    def run(work):
        runs.append(work)
        go.wait(5)
        work.say("done")

    first = works.start("a", "ana", run, otherwise=lambda: spare.append("first"))
    second = works.start("a", "ana", run, otherwise=lambda: spare.append("second"))
    go.set()
    assert _events(first.listen()) == _events(second.listen()) == [{"event": "done"}]
    assert len(runs) == 1 and spare == ["second"]


def test_work_is_called_off_by_its_video():
    works, ready, go = Works(), threading.Event(), threading.Event()
    ended = []

    def run(work):
        work.check()
        ready.set()
        go.wait(5)
        try:
            work.check()
        except Stopped:
            ended.append("stopped")

    one = works.start("a", "ana", run, video="v1")
    ready.wait(5)
    works.stop("v1", "ben")
    assert not one.stopped, "that is Ana's"
    works.stop("v1", "ana")
    go.set()
    list(one.listen())
    assert ended == ["stopped"]
    list(works.start("b", "ana", run, video="v2").listen())
    assert ended == ["stopped"]


def test_what_is_finished_cannot_be_called_off_any_more():
    works, late = Works(), []

    def run(work):
        if late:
            work.finish()
        assert works.stop("v", "ana") == (late[0] if late else None)
        try:
            work.finish()
            work.say("done")
        except Stopped:
            work.say("stopped")

    assert _events(works.start("a", "ana", run, video="v").listen()) == [{"event": "stopped"}]
    late.append("b")
    assert _events(works.start("b", "ana", run, video="v").listen()) == [{"event": "done"}]
    assert works.stop("v", "ana") == "b" and works.stop("v", "ben") is None


def test_work_that_breaks_off_is_over(monkeypatch):
    monkeypatch.setattr(threading, "excepthook", lambda _: None)

    def run(work):
        raise RuntimeError("a mistake")

    assert _events(Works().start("a", "ana", run).listen()) == []


@pytest.mark.parametrize("seconds, kept", [(600, 3), (0, 0)])
def test_finished_work_is_forgotten_in_time(monkeypatch, seconds, kept):
    monkeypatch.setattr(working, "KEEP_FINISHED", 3)
    monkeypatch.setattr(working, "KEEP_SECONDS", seconds)
    works, go = Works(), threading.Event()
    works.start("going on", "ana", lambda work: go.wait(5))
    for name in "abcde":
        list(works.start(name, "ana", lambda work: work.say("done")).listen())
    works.start("next", "ana", lambda work: None)
    assert [name for name in "abcde" if works.find(name, "ana")] == list("abcde")[5 - kept:]
    assert works.find("going on", "ana")
    go.set()
