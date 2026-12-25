"""
Light to Sheet — the engine behind video2notes.

Reads a Synthesia-style piano video and writes it down: notes, hands, tempo,
key, a score (MusicXML) and a performance (MIDI). See ``pipeline`` for the
whole journey and the README for how each step works.
"""

__version__ = "2.0.0"

# Here rather than in ``pipeline``, because the web page mentions it and must not
# have to wait for the engine to be loaded.
MAX_DURATION_SECONDS = 30 * 60
