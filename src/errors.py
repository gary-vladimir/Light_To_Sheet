"""
What can go wrong with a video, in words a person can act on.

These live apart from the modules that raise them, so that the web app can
catch them without loading the engine or yt-dlp first (see ``later``).
"""

from __future__ import annotations


class TranscriptionError(RuntimeError):
    """A problem the user can act on (the message is shown verbatim)."""

    def __init__(self, message: str, kind: str = "processing_failed") -> None:
        super().__init__(message)
        self.kind = kind


class VideoError(RuntimeError):
    """The file could not be read as a video."""


class NotPianoError(RuntimeError):
    """The video does not appear to be piano-related."""


class DownloadFailedError(RuntimeError):
    """The video download failed (network, proxy, yt-dlp)."""
