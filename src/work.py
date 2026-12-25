"""Long work that goes on when nobody is listening.

Reading a video takes minutes. A phone that is locked meanwhile, or a train in a
tunnel, loses its connection. The work doesn't stop for that: whoever asks for it
again hears what they have missed, also for a while after it is done. It stops
when it is called off.

    work = works.start(work_id, uid, run, video=upload_id)     run(work) gets a thread of its own
    work.say("progress", fraction=0.5)                         in there: tell whoever listens
    work.check()                                               in there: raises Stopped once it was called off
    works.find(work_id, uid).listen(after=12)                  its events as JSON lines, from the 13th on
    works.stop(upload_id)                                      call off whatever is being done with a video

(Cloud Run hardly gives the app any processor time while no request is open. Work
that nobody listens to rests there, and gets on as soon as somebody asks again.)
"""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Callable, Iterator

PING_SECONDS = 10                       # keeps proxies from closing a stream in which nothing happens
KEEP_SECONDS = 600                      # how long finished work can still be asked for
KEEP_FINISHED = 10                      # and how much of it: the last event has a whole song in it


class Stopped(Exception):
    """Raised inside work that was called off."""


class Work:
    def __init__(self, video: str | None = None):
        self.video = video
        self.stopped = False
        self.ended: float | None = None
        self._said: list[str] = []
        self._news = threading.Condition()

    def say(self, event: str, **fields) -> None:
        """Tell whoever is listening, now or later."""
        with self._news:
            self._said.append(json.dumps({"event": event, **fields}, ensure_ascii=False) + "\n")
            self._news.notify_all()

    def check(self) -> None:
        if self.stopped:
            raise Stopped()

    def listen(self, after: int = 0) -> Iterator[str]:
        """Everything it says beyond the first ``after`` events, until it is over."""
        while True:
            with self._news:
                if len(self._said) <= after and self.ended is None:
                    self._news.wait(PING_SECONDS)
                lines, over = self._said[after:], self.ended is not None
            after += len(lines)
            if lines:
                yield "".join(lines)
            elif over:
                return
            else:
                yield '{"event":"ping"}\n'

    def _end(self) -> None:
        with self._news:
            self.ended = time.monotonic()
            self._news.notify_all()


class Works:
    """The work that is going on, and what was finished lately."""

    def __init__(self):
        self._all: dict[tuple[str, str], Work] = {}         # by person and id
        self._lock = threading.Lock()

    def start(self, work_id: str, uid: str, run: Callable[[Work], None], video: str | None = None) -> Work:
        work = Work(video)
        with self._lock:
            self._forget()
            self._all[uid, work_id] = work

        def do() -> None:
            try:
                run(work)
            finally:
                work._end()

        threading.Thread(target=do, name=f"work-{work_id[:8]}", daemon=True).start()
        return work

    def find(self, work_id: str, uid: str) -> Work | None:
        with self._lock:
            return self._all.get((uid, work_id))

    def stop(self, video: str) -> None:
        with self._lock:
            for work in self._all.values():
                if work.video == video:
                    work.stopped = True

    def busy_with(self, video: str) -> bool:
        """Whether something is being done with a video."""
        with self._lock:
            return any(work.video == video and work.ended is None for work in self._all.values())

    def _forget(self) -> None:
        finished = sorted((w.ended, key) for key, w in self._all.items() if w.ended is not None)
        for n, (ended, key) in enumerate(reversed(finished)):
            if n >= KEEP_FINISHED or time.monotonic() - ended > KEEP_SECONDS:
                del self._all[key]
