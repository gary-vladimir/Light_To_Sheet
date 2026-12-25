"""
Loading the slow parts later.

On Cloud Run the app sleeps while nobody uses it, and whoever comes next waits
until it has started. Most of that wait was Python reading files: OpenCV,
NumPy, Google's libraries and yt-dlp are over a thousand of them, and in a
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
import sys
import threading
import time
from collections.abc import Callable, Sequence

log = logging.getLogger(__name__)

# One thread imports at a time. Two of them importing packages whose modules
# need each other can end up with one that is only half loaded.
_importing = threading.RLock()


class Later:
    """Stands in for a module, and imports it when something of it is first used.

    Safe to use from any thread: whoever needs a module that is being imported
    waits until it is complete.
    """

    def __init__(self, name: str) -> None:
        self._name = name
        self._module = None

    def load(self):
        """The module itself, imported now if it was not yet."""
        if self._module is None:
            with _importing:
                self._module = importlib.import_module(self._name)
        return self._module

    def __getattr__(self, name: str):           # only asked for what is not defined above
        return getattr(self.load(), name)


class WarmUp:
    """Runs slow steps in the background: once, in order, each a name and a function.

    A step that fails is logged and the others go on. Nothing is lost by it:
    whoever needs that part loads it then, or is told what is wrong with it.
    """

    def __init__(self, steps: Sequence[tuple[str, Callable[[], object]]]) -> None:
        self._steps = steps
        self._first = threading.Lock()
        self._finished = threading.Event()
        self.failed: list[str] = []

    def start(self) -> None:
        """Begin, unless it already has. Does not wait."""
        if self._first.acquire(blocking=False):             # and never released
            threading.Thread(target=self._run, name="warm-up", daemon=True).start()

    def wait(self, seconds: float) -> bool:
        """Wait for the end, and say whether it was reached."""
        return self._finished.wait(seconds)

    def _run(self) -> None:
        began = time.monotonic()
        # Importing keeps Python busy. Requests that arrive meanwhile should
        # get their turn after half a millisecond rather than the usual five.
        usual = sys.getswitchinterval()
        sys.setswitchinterval(0.0005)
        try:
            for name, step in self._steps:
                try:
                    step()
                except Exception:
                    self.failed.append(name)
                    log.exception("Warming up: %s could not be loaded", name)
                time.sleep(0.001)               # lets a request go first that waits for the lock
        finally:
            sys.setswitchinterval(usual)
            self._finished.set()
        log.info("Awake: %d of %d parts loaded in %.1f s", len(self._steps) - len(self.failed),
                 len(self._steps), time.monotonic() - began)
