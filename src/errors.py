"""
What can go wrong, in words a person can act on.

These live apart from the modules that raise them, so that the web app can
catch them without loading the engine or yt-dlp first (see ``later``).
"""

from __future__ import annotations


class AuthError(RuntimeError):
    """Nobody is signed in, or the sign-in isn't valid (any more)."""


class LibraryUnavailable(RuntimeError):
    """The songs can't be reached just now, which says nothing about what is there."""

    def __init__(self) -> None:
        super().__init__("Your library can't be reached at the moment. Please try again in a minute.")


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
