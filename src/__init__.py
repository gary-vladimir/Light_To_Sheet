"""
Light to Sheet — the engine behind video2notes.

Reads a Synthesia-style piano video and writes it down: notes, hands, tempo,
key, a score (MusicXML) and a performance (MIDI). See ``pipeline`` for the
whole journey and the README for how each step works.
"""

__version__ = "2.0.0"

# These are here rather than in ``pipeline`` because the page and the library need
# them, and must not have to wait until the engine is loaded.

MAX_DURATION_SECONDS = 30 * 60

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
