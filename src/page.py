"""
The page and its files: ``templates/index.html``, ``static/`` and the service worker.

Whatever the page refers to is served under an address with the version of the
page in it, ``/static/<version>/js/main.js``, so a browser may keep it for good:
when anything changes, every address does. Modules and stylesheets refer to each
other relatively. A page therefore gets one consistent set of files, never new
and old ones mixed, and only the page itself has to be asked for every time.

The version is a short hash over the files, the template and the settings that
are written into the page. ``python -m src.page`` works it out while the
container is built, so that a server that is just waking up doesn't have to read
every file first.

Only the standard library is needed here: the page should be out of the door
before the heavy parts of the app are loaded, and ``edge/build.py`` puts the
same page together without them.
"""

from __future__ import annotations

import hashlib
import json
import os

from . import CHUNK_BYTES, MAX_DURATION_SECONDS, MAX_UPLOAD_BYTES

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STAMP = "page.json"
VERSION_LENGTH = 10

# What the service worker keeps from the start. Not the sample video: that one
# is only fetched when somebody asks for it.
_KEPT_FOLDERS = ("css/", "js/", "icons/")


def page_settings(auth: bool = True) -> dict:
    """What the page knows from its first moment, without having to ask: a server
    that is still waking up would keep it waiting. ``auth``: people sign in.
    """
    # Whether browsers keep the page (static/sw.js). SERVICE_WORKER=off is the
    # emergency exit. While developing, which is without sign-in, a kept page
    # would only confuse: there it takes /?sw=1.
    off = os.environ.get("SERVICE_WORKER", "").lower() == "off"
    return {
        "auth": auth,
        "max_upload_bytes": MAX_UPLOAD_BYTES,
        "chunk_bytes": CHUNK_BYTES,
        "max_minutes": MAX_DURATION_SECONDS // 60,
        "worker": "off" if off else "on" if auth else "ask",
    }


def _files(root: str) -> list[str]:
    """Everything in ``static/``, by the name the page uses for it: "js/main.js"."""
    static = os.path.join(root, "static")
    return sorted(os.path.relpath(os.path.join(folder, name), static).replace(os.sep, "/")
                  for folder, _, names in os.walk(static) for name in names if not name.startswith("."))


def _template(root: str) -> str:
    return os.path.join(root, "templates", "index.html")


def _paths(root: str) -> list[str]:
    return [_template(root), *(os.path.join(root, "static", name) for name in _files(root))]


def stamp(root: str = ROOT) -> dict:
    """What the files are, and a hash over all of them."""
    total = hashlib.sha256()
    for path in _paths(root):
        with open(path, "rb") as f:
            total.update(f"{os.path.relpath(path, root)}\0".encode() + hashlib.sha256(f.read()).digest())
    return {"hash": total.hexdigest(), "files": _files(root)}


class Page:
    """The page as this server gives it out. Nothing is read before it is needed.

    ``settings`` is what the page should know from the start. With ``watch`` the
    files may change while the app runs (development), so they are looked at each time.
    """

    def __init__(self, settings: dict, root: str = ROOT, watch: bool = False) -> None:
        self.settings = settings
        self.root = root
        self.static = os.path.join(root, "static")
        self.watch = watch
        self._known: tuple | None = None        # (state of the files, version, files, html)

    @property
    def version(self) -> str:
        return self._now()[1]

    @property
    def files(self) -> list[str]:
        return self._now()[2]

    @property
    def html(self) -> str:
        return self._now()[3]

    @property
    def worker(self) -> str:
        """The service worker, which is told what version it keeps and which files belong to it."""
        # The other one takes itself, and everything it kept, out of the browser again.
        source = "sw-off.js" if self.settings.get("worker") == "off" else "sw.js"
        with open(os.path.join(self.static, source), encoding="utf-8") as f:
            script = f.read()
        kept = [name for name in self.files if name.startswith(_KEPT_FOLDERS)]
        return f"self.PAGE = {json.dumps({'version': self.version, 'files': kept})};\n{script}"

    def _now(self) -> tuple:
        state = None
        if self.watch:
            state = [(path, (seen := os.stat(path)).st_mtime_ns, seen.st_size) for path in _paths(self.root)]
        if self._known is None or self._known[0] != state:
            about = self._stamped() or stamp(self.root)
            settings = json.dumps(self.settings, sort_keys=True)
            version = hashlib.sha256(f"{about['hash']} {settings}".encode()).hexdigest()[:VERSION_LENGTH]
            self._known = (state, version, about["files"], self._put_together(version, about["files"]))
        return self._known

    def _stamped(self) -> dict | None:
        """What was worked out when the container was built."""
        if self.watch:
            return None
        try:
            with open(os.path.join(self.root, STAMP), encoding="utf-8") as f:
                return json.load(f)
        except OSError:
            return None

    def _put_together(self, version: str, files: list[str]) -> str:
        with open(_template(self.root), encoding="utf-8") as f:
            html = f.read()
        # A browser finds out about modules one level at a time, with a round trip
        # for each. Named at the top, they all come at once, and with them the file of
        # the piano's worker: when a song is opened, this version may be gone from here.
        ahead = "".join(f'  <link rel="modulepreload" href="/static/{name}">\n'
                        for name in files if name.startswith("js/"))
        html = html.replace("</head>", f"{ahead}</head>", 1)
        told = json.dumps(self.settings).replace("<", "\\u003c")
        html = html.replace('id="settings">{}<', f'id="settings">{told}<', 1)
        return html.replace('"/static/', f'"/static/{version}/')


if __name__ == "__main__":
    with open(os.path.join(ROOT, STAMP), "w", encoding="utf-8") as out:
        json.dump(stamp(), out)
