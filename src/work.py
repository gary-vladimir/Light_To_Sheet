"""Long work that goes on when nobody is listening.

Reading a video takes minutes. A phone that is locked meanwhile, or a train in a
tunnel, loses its connection. The work doesn't stop for that: whoever asks for it
again hears what they have missed, also for a while after it is done. It stops
when it is called off.

    work = works.start(work_id, uid, run, video=upload_id)     run(work) gets a thread of its own
    work.say("progress", fraction=0.5)                         in there: tell whoever listens
    work.check()                                               in there: raises Stopped once it was called off
    work.finish()                                              in there: from now on it is too late for that
    works.find(work_id, uid).listen(after=12)                  its events as JSON lines, from the 13th on
    works.stop(upload_id, uid)                                 call off whatever is being done with a video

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
MOST_LISTENERS = 3                      # to one piece of work: each of them keeps a thread


class Stopped(Exception):
    """Raised inside work that was called off."""


class Work:
    def __init__(self, video: str | None = None):
        self.video = video
        self.stopped = False
        self.finished = False
        self.ended: float | None = None
        self._said: list[str] = []
        self._listeners: list[object] = []                  # the oldest first
        self._news = threading.Condition()

    def say(self, event: str, **fields) -> None:
        """Tell whoever is listening, now or later."""
        with self._news:
            self._said.append(json.dumps({"event": event, **fields}, ensure_ascii=False) + "\n")
            self._news.notify_all()

    def check(self) -> None:
        if self.stopped:
            raise Stopped()

    def finish(self) -> None:
        """What came of it counts from now on. Raises Stopped if it was called off before."""
        with self._news:
            self.check()
            self.finished = True

    def stop(self) -> bool:
        """Call it off. False: it is too late, because it is finished."""
        with self._news:
            self.stopped = not self.finished
            return self.stopped

    def listen(self, after: int = 0, crowded: bool = False) -> Iterator[str]:
        """Everything it says beyond the first ``after`` events, until it is over.

        Connections that broke may look alive to us for long, so only the last few
        who asked can stay. Whoever has to go hears that it is ``crowded``, and says
        that when they ask again. Then they hear what there is to hear by now, and stay
        if there is room. If they drove out the next one instead, that would never end.
        """
        me = object()
        with self._news:
            if not crowded or len(self._listeners) < MOST_LISTENERS:
                self._listeners = [*self._listeners, me][-MOST_LISTENERS:]
                self._news.notify_all()
        try:
            while True:
                with self._news:
                    if len(self._said) <= after and self.ended is None and me in self._listeners:
                        self._news.wait(PING_SECONDS)
                    lines, over, stays = self._said[after:], self.ended is not None, me in self._listeners
                after += len(lines)
                if lines:
                    yield "".join(lines)
                elif over:
                    return
                elif stays:
                    yield '{"event":"ping"}\n'
                else:
                    yield '{"event":"ping","crowded":true}\n'
                    return
        finally:
            with self._news:
                self._listeners = [other for other in self._listeners if other is not me]

    def _end(self) -> None:
        with self._news:
            self.ended = time.monotonic()
            self._news.notify_all()


class Works:
    """The work that is going on, and what was finished lately."""

    def __init__(self):
        self._all: dict[tuple[str, str], Work] = {}         # by person and id
        self._lock = threading.Lock()

    def start(self, work_id: str, uid: str, run: Callable[[Work], None], video: str | None = None,
              otherwise: Callable[[], None] = lambda: None) -> Work:
        """Begin it in a thread of its own.

        If the same was asked for twice at the same moment, it is done once: the second
        time returns what the first has begun, and calls ``otherwise``.
        """
        work = Work(video)
        with self._lock:
            self._forget()
            begun = self._all.setdefault((uid, work_id), work)
        if begun is not work:
            otherwise()
            return begun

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

    def stop(self, video: str, uid: str) -> str | None:
        """Call off what is being done with a video. Returns the id of what was finished before that, if anything."""
        with self._lock:
            late = [work_id for (owner, work_id), work in self._all.items()
                    if (work.video, owner) == (video, uid) and not work.stop()]
        return late[0] if late else None

    def busy_with(self, video: str) -> bool:
        """Whether something is being done with a video."""
        with self._lock:
            return any(work.video == video and work.ended is None for work in self._all.values())

    def _forget(self) -> None:
        finished = sorted((w.ended, key) for key, w in self._all.items() if w.ended is not None)
        for n, (ended, key) in enumerate(reversed(finished)):
            if n >= KEEP_FINISHED or time.monotonic() - ended > KEEP_SECONDS:
                del self._all[key]
