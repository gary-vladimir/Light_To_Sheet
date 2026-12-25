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
    works.stop("v1")
    go.set()
    list(one.listen())
    assert ended == ["stopped"]
    list(works.start("b", "ana", run, video="v2").listen())
    assert ended == ["stopped"]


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
