"""
Light to Sheet — the engine behind video2notes.

Reads a Synthesia-style piano video and writes it down: notes, hands, tempo,
key, a score (MusicXML) and a performance (MIDI). See ``pipeline`` for the
whole journey and the README for how each step works.
"""

import hashlib
import re

__version__ = "2.0.0"

# These are here rather than in ``pipeline`` because the page and the library need
# them, and must not have to wait until the engine is loaded.

MAX_DURATION_SECONDS = 30 * 60

# For one video in the web app, sent in or fetched from a link: its disk is memory.
MAX_UPLOAD_BYTES = 500 * 1024 * 1024
# Uploads arrive in pieces: Cloud Run rejects request bodies over 32 MB, and
# pieces give the browser honest progress and a way to resume.
CHUNK_BYTES = 8 * 1024 * 1024

# Written into every saved transcription.
FORMAT_VERSION = 7


def is_outdated(document: dict) -> bool:
    """Whether a saved transcription predates this version of the music half."""
    try:
        return int(document.get("version", 0)) < FORMAT_VERSION and bool(document.get("detected"))
    except (TypeError, ValueError):
        return False


def score_version(musicxml: bytes) -> str:
    """A short text that differs whenever the score does. A song's document has the one of its own score: the page, which
    fetches one after the other, notices by it when somebody has changed both in between."""
    return hashlib.sha256(musicxml).hexdigest()[:16]


_UNPRINTABLE = re.compile("[\x00-\x1f\x7f-\x9f\u2028\u2029\ud800-\udfff\ufffe\uffff]+")


def one_line(title: str) -> str:
    """A title without what can't be printed. (With some of these characters in it, no program could open the score.)"""
    return _UNPRINTABLE.sub(" ", title).strip()
