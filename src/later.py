"""
Loading the slow parts later.

On Cloud Run the app sleeps while nobody uses it, and whoever comes next waits
until it has started. Most of that wait would be Python reading files: OpenCV,
NumPy, Google's libraries and yt-dlp are about a thousand of them, and in a
fresh container every single one is fetched over the network. The page needs
none of them. So they are not imported at the top of ``app.py``, but named:

    cv2 = Later("cv2")              # reads nothing
    cv2.imread("plate.png")         # imports OpenCV if this is its first use

and a ``WarmUp`` imports them in the background once the page has its answer,
so that they are there by the time somebody has chosen a video.
"""

from __future__ import annotations

import importlib
import logging
import threading
import time
from collections.abc import Callable, Sequence

log = logging.getLogger(__name__)

Step = tuple[str, Callable[[], object]]

# One thread imports at a time. Two of them importing packages whose modules
# need each other can end up with one that is only half loaded.
_importing = threading.RLock()

# All there are, for the tests and the container's build: they load every one.
stand_ins: list[Later] = []


class Later:
    """Stands in for a module, and imports it when something of it is first used.

    Safe to use from any thread: whoever needs a module that is being imported
    waits until it is complete.
    """

    def __init__(self, name: str) -> None:
        self._name = name
        self._module = None
        stand_ins.append(self)

    def load(self):
        """The module itself, imported now if it was not yet."""
        if self._module is None:
            with _importing:
                self._module = importlib.import_module(self._name)
        return self._module

    def __getattr__(self, name: str):           # only asked for what is not defined above
        return getattr(self.load(), name)


class WarmUp:
    """Gets slow steps done in the background. Each is a name and a function.

    Importing keeps Python busy, so the ``loading`` is done one after the
    other. What only waits for others, for the network above all, goes on
    ``meanwhile``; if it needs something that isn't loaded yet, it waits for it.

    Nothing is lost if a step fails. That is logged, the others go on, and
    whoever needs that part tries again then, or is told what is wrong with it.
    """

    def __init__(self, loading: Sequence[Step], meanwhile: Sequence[Step] = ()) -> None:
        self._to_do = [list(loading), list(meanwhile)]
        self._threads: list[threading.Thread] = []
        self._starting = threading.Lock()

    def start(self) -> None:
        """Do what is still to do, unless that is going on already. Returns at once."""
        with self._starting:
            if not any(thread.is_alive() for thread in self._threads):
                # Not daemons: a program that ends while it is loading a library may crash.
                threads = [threading.Thread(target=self._run, args=(steps,), name="warm-up")
                           for steps in self._to_do if steps]
                for thread in threads:
                    thread.start()
                self._threads = threads         # not before: nobody can wait for a thread that isn't running yet

    def wait(self, seconds: float) -> list[str]:
        """Wait until it is over, but not longer than this. Returns what is not done by then."""
        until = time.monotonic() + seconds
        for thread in self._threads:
            thread.join(max(until - time.monotonic(), 0))
        return [name for steps in self._to_do for name, _ in steps]

    def _run(self, steps: list[Step]) -> None:
        took = []
        for step in list(steps):
            name, do = step
            began = time.monotonic()
            try:
                do()
                steps.remove(step)
                took.append(f"{name} {time.monotonic() - began:.2f} s")
            except Exception:
                log.exception("Warming up: %s failed; it is tried again when somebody needs it", name)
            time.sleep(0.001)               # lets a request go first that is waiting to load something
        log.info("Warmed up: %s", ", ".join(took) or "nothing")
