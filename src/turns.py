"""Only so many at a time, in the order in which they came.

Reading a video needs a processor and hundreds of megabytes, so there is only
room for a few at once. The others wait in line, and can tell people how many
come first.

    decoding = Turns(2)
    with decoding.turn(work.check, lambda ahead: …):
        …
"""

from __future__ import annotations

import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager


class Turns:
    def __init__(self, at_once: int | Callable[[], int]) -> None:
        """How many have their turn ``at_once``, at least one. If that depends on something, whoever comes next looks."""
        self._at_once = at_once if callable(at_once) else lambda: at_once
        self._line: list[object] = []           # as they came; the first ones have their turn
        self._moved = threading.Condition()

    @contextmanager
    def turn(self, check: Callable[[], None], tell: Callable[[int], None] = lambda ahead: None) -> Iterator[None]:
        """Wait for a turn, and keep it until the end of the ``with`` block.

        ``tell(ahead)`` hears how many others have to finish first whenever that
        changes, at last 0. ``check()`` is called every second while waiting; what it
        raises ends that.
        """
        me, told = object(), 0
        with self._moved:
            self._line.append(me)
        try:
            while True:
                check()
                ahead = self._ahead_of(me)
                if ahead != told:
                    tell(ahead)
                    told = ahead
                if not ahead:
                    break
                with self._moved:
                    if self._ahead_of(me) == ahead:
                        self._moved.wait(1)
            yield
        finally:
            with self._moved:
                self._line.remove(me)
                self._moved.notify_all()

    def _ahead_of(self, one: object) -> int:
        """How many have to finish before it is this one's turn."""
        with self._moved:
            return max(0, self._line.index(one) - self._at_once() + 1)
