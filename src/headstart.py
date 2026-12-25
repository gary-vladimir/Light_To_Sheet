"""
A head start for the container: which files will the app need?

On Cloud Run a file of the container is fetched over the network when it is
first read, and Python reads its modules one after the other. ``start.sh`` has
them read beforehand, many at a time. The list for it is made here, while the
container is built:

    python -m src.headstart > files.txt

That loads everything there is to load, so it is a check as well: with a
library missing or broken there is no container, rather than one that fails
when somebody needs it.
"""

from __future__ import annotations

import os
import sys

opened: dict[str, None] = {}            # a dict, because it keeps the order


def _watch(event: str, args: tuple) -> None:
    """Python tells about every file it opens, and about the compiled extensions it loads."""
    if event == "open" and isinstance(args[0], str):
        opened.setdefault(args[0])
    elif event == "import" and args[1]:
        opened.setdefault(args[1])


def _add_libraries() -> None:
    """The system libraries that extensions need are opened without Python; Linux knows which there are."""
    if os.path.exists("/proc/self/maps"):
        with open("/proc/self/maps", encoding="utf-8") as maps:
            opened.update(dict.fromkeys(fields[5].strip() for line in maps if len(fields := line.split(None, 5)) == 6))


def files() -> list[str]:
    """Load the app piece by piece, what the page needs first. Returns what was read, in that order."""
    sys.addaudithook(_watch)
    import gunicorn.app.wsgiapp
    import gunicorn.workers.gthread

    import app
    from src.later import stand_ins

    _add_libraries()
    for part in stand_ins:                              # grows on the way: one part may name others
        part.load()
        _add_libraries()
    return [path for path in opened if os.path.isfile(path)]


if __name__ == "__main__":
    print(*files(), sep="\n")
