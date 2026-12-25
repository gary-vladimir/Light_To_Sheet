"""Connections that have gone dead, and the threads they would keep.

Every open request has one of the server's threads (start.sh), and when all of
them are taken, nobody gets as much as the page. A phone that loses its network
in the middle of an upload doesn't say goodbye: its thread would wait for the
next byte until Cloud Run ends the request, a quarter of an hour later.

    app.wsgi_app = Patience(app.wsgi_app)

So a request is over when nothing has moved on its connection for half a minute.
It may be as slow as it likes: what counts is that something gets through. And if
the answer is out before all of the request has come in, because nobody is signed
in for example, the rest of it isn't waited for.

This takes the socket, which only gunicorn hands over. Flask's own server has as
many threads as it needs. (The head of a request is read before we are asked.
Google passes a request on once that is complete.)
"""

from __future__ import annotations

import socket
import time
from collections.abc import Iterable, Iterator

from werkzeug.wsgi import ClosingIterator

SILENCE_SECONDS = 30
PIECE_BYTES = 64 * 1024                 # an answer goes out in pieces, and each of them may take that long
GOODBYE_SECONDS = 2


class Patience:
    """Stands between gunicorn and the app."""

    def __init__(self, app):
        self.app = app

    def __call__(self, environ: dict, start_response) -> Iterable[bytes]:
        line = environ.get("gunicorn.socket")
        if line is None:
            return self.app(environ, start_response)
        line.settimeout(SILENCE_SECONDS)
        answer = self.app(environ, start_response)
        if isinstance(answer, environ["wsgi.file_wrapper"]):
            return answer               # a file, which goes out bit by bit anyway
        return ClosingIterator(_pieces(answer), [answer.close, lambda: _goodbye(line, environ["wsgi.input"])])


def _pieces(answer: Iterable[bytes]) -> Iterator[bytes]:
    for part in answer:
        for at in range(0, len(part), PIECE_BYTES):
            yield part[at:at + PIECE_BYTES]


def _goodbye(line: socket.socket, body) -> None:
    """The answer is out. Give what is still coming of the request a moment, but don't wait for all of it.

    The connection is closed after this (``--keep-alive 0`` in start.sh). To do that
    while something comes in would tear it off, and the answer might get lost.
    """
    try:
        line.settimeout(0)
        if not body.read(1):
            return                      # nothing more to come
    except Exception:
        pass                            # it isn't here yet, or makes no sense
    try:
        line.shutdown(socket.SHUT_WR)
        until = time.monotonic() + GOODBYE_SECONDS
        while (left := until - time.monotonic()) > 0:
            line.settimeout(left)
            if not line.recv(PIECE_BYTES):
                return
    except OSError:
        pass                            # silent, or gone
