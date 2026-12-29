"""
Light to Sheet — web application.

Paste a YouTube link or upload a Synthesia-style piano video and get sheet
music, MIDI and a playable piano roll back. This module is the thin HTTP
layer; all the work happens in ``src.pipeline``.

Run locally:  DEBUG=1 python app.py        (no sign-in required)
Production:   sh start.sh                  (gunicorn, Firebase sign-in; see DEPLOYMENT.md)
"""

from __future__ import annotations

import gzip
import hashlib
import json
import logging
import os
import re
import shutil
import tempfile
import threading
import time
import uuid
from contextlib import suppress
from dataclasses import dataclass, field
from functools import lru_cache
from urllib.parse import quote

from flask import Flask, Request, Response, abort, g, jsonify, request, send_from_directory
from werkzeug.exceptions import ClientDisconnected
from werkzeug.security import safe_join

from src import CHUNK_BYTES, MAX_UPLOAD_BYTES, is_outdated, one_line, score_version, storage
from src.errors import (AuthError, DownloadFailedError, LibraryUnavailable, NotPianoError, TranscriptionError,
                        VideoError)
from src.later import Later, WarmUp
from src.page import VERSION_LENGTH, Page, page_settings
from src.patience import Patience
from src.turns import Turns
from src.work import Work, Works

# The slow parts. Naming them here loads nothing: each is imported when it is
# first used, or by the warm-up below. See ``src.later``.
signin = Later("src.signin")
pipeline = Later("src.pipeline")
inspection = Later("src.inspection")
keyboard = Later("src.keyboard")
render = Later("src.render")
video = Later("src.video")
cv2 = Later("cv2")
downloader = Later("src.video_downloader")

logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
log = logging.getLogger("light_to_sheet")

app = Flask(__name__, static_folder=None)        # "Pages" below serves the files
app.wsgi_app = Patience(app.wsgi_app)

DEBUG = os.environ.get("DEBUG", "").lower() in ("1", "true", "yes")

app.config["MAX_CONTENT_LENGTH"] = 32 * 1024 * 1024
MAX_JSON_BYTES = 2 * 1024 * 1024        # as many corrections as a song may have are 1.5 MB


class _Request(Request):
    """Only pieces of a video may be large: 32 MB of JSON could fill 800 MB of memory once they are read."""

    @property
    def max_content_length(self) -> int | None:
        return MAX_JSON_BYTES if self.is_json else super().max_content_length


app.request_class = _Request

WORK_DIR = os.path.join(tempfile.gettempdir(), "light_to_sheet", "work")
WORK_MAX_AGE_SECONDS = 3600
# All videos together. On Cloud Run this folder is in memory, and reading them needs the rest of it:
# up to 800 MB for each. So while they take more than the second number, one is read at a time.
ROOM_FOR_VIDEOS_BYTES = 600 * 1024 * 1024
TWO_AT_ONCE_BYTES = 300 * 1024 * 1024
ROOM_AHEAD_BYTES = 50 * 1024 * 1024     # made each time when nobody says how much of a video there is to come
LEFT_ALONE_SECONDS = 120                # after that, a video that nobody is busy with makes room for others
UPLOAD_BLOCK_BYTES = 256 * 1024
RATE_LIMIT_SECONDS = 15
MAX_TITLE_LEN = 200

# Two videos at a time is what a 2-CPU instance decodes comfortably, if it has the memory for it.
_decoding = Turns(lambda: 2 if sum(size for _, _, size in _videos_there()) <= TWO_AT_ONCE_BYTES else 1)
works = Works()
# Single frames for the alignment screen: quick, but a scrubbing finger asks for many.
_peeking = threading.BoundedSemaphore(3)
_last_request: dict[str, float] = {}
_uploads_lock = threading.Lock()

# ---------------------------------------------------------------------------
# Authentication
# ---------------------------------------------------------------------------
# Production verifies Firebase ID tokens. With DEBUG=1 there is no sign-in at
# all, so the app can be run and tested without any Google credentials.

AUTH_ENABLED = not DEBUG
if not AUTH_ENABLED:
    log.warning("DEBUG is on: sign-in is disabled and everyone shares one local library")


class UploadGone(ValueError):
    """The uploaded video is no longer on this server; the browser may send it again."""

    def __init__(self):
        super().__init__("That video is no longer on the server. Please send it again.")


def current_user() -> dict:
    """Decoded claims of the caller. Raises ``AuthError`` if not signed in, and others if that can't be checked."""
    if not AUTH_ENABLED:
        return {"uid": "local-dev", "email": "dev@localhost"}
    kind, _, token = request.headers.get("Authorization", "").partition(" ")
    if kind != "Bearer" or not token.strip():
        raise AuthError("Please sign in first.")
    return signin.check(token.strip())


def api(handler):
    """Decorator: authenticate, and turn common failures into JSON errors."""
    def wrapper(*args, **kwargs):
        try:
            user = current_user()
        except AuthError as e:
            return jsonify({"error_type": "auth", "error": str(e)}), 401
        except Exception:
            # Google's keys can't be fetched, say, or the library for it can't be loaded.
            # That isn't the person's fault, and signing in again wouldn't help.
            log.exception("A sign-in could not be checked")
            return jsonify({"error_type": "unavailable", "error": "Your sign-in can't be checked at the moment. "
                                                                  "Please try again in a minute."}), 503
        try:
            return handler(user, *args, **kwargs)
        except UploadGone as e:
            return jsonify({"error_type": "upload_gone", "error": str(e)}), 400
        except ValueError as e:
            return jsonify({"error_type": "validation", "error": str(e)}), 400
        except LibraryUnavailable as e:
            return jsonify({"error_type": "unavailable", "error": str(e)}), 503
        except TranscriptionError as e:             # there is no room for a video
            return jsonify({"error_type": e.kind, "error": str(e)}), 503
    wrapper.__name__ = handler.__name__
    return wrapper


def valid_id(value: str) -> str:
    try:
        return str(uuid.UUID(value))
    except (ValueError, AttributeError, TypeError):
        raise ValueError("Invalid ID")


@dataclass
class _Line:
    """Those who want something of the same song: one has the lock, the others wait for it."""
    lock: threading.Lock = field(default_factory=threading.Lock)
    length: int = 0


_lines: dict[tuple[str, str], _Line] = {}       # by song, for as long as anybody is there
_joining = threading.Lock()
PATIENCE_SECONDS = 20
LONGEST_LINE = 3                # one at work and two waiting: each of them keeps a thread


def in_turn(handler):
    """Decorator: whoever wants something of a song waits until the one before is done with it.

    A song is read, worked on for a moment and written back as a whole. If two
    changes overlapped, such as a correction and a setting made within the
    same second, each would write back the song without the other. That is
    a matter of a second or two. Whatever takes much longer is stuck, and must
    not lock everybody else out: then they go ahead, and ``g.in_turn`` is false.
    And because everyone who waits keeps a thread from doing something else, only
    a few may.
    """
    def wrapper(user, job_id: str, *args):
        song = user["uid"], valid_id(job_id)
        with _joining:
            line = _lines.setdefault(song, _Line())
            if line.length >= LONGEST_LINE:
                return jsonify({
                    "error_type": "busy",
                    "error": "Several changes to this song are still under way. Try again in a moment.",
                }), 429
            line.length += 1
        g.in_turn = mine = line.lock.acquire(timeout=PATIENCE_SECONDS)
        try:
            return handler(user, song[1], *args)
        finally:
            if mine:
                line.lock.release()
            with _joining:
                line.length -= 1
                if not line.length:
                    del _lines[song]
    wrapper.__name__ = handler.__name__
    return wrapper


@app.after_request
def _security_headers(response):
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    if request.path.startswith("/api/"):
        response.headers.setdefault("Cache-Control", "no-store")
    return response


@app.after_request
def _compress(response):
    """Songs travel compressed: a score is about thirty times smaller that way. Cloud Run doesn't do it by itself."""
    if (response.mimetype in ("application/json", "application/vnd.recordare.musicxml+xml")
            and not response.is_streamed and "Content-Encoding" not in response.headers
            and len(response.get_data()) > 2000 and request.accept_encodings.quality("gzip") > 0):
        response.set_data(gzip.compress(response.get_data(), 6))
        response.content_encoding = "gzip"
        response.vary.add("Accept-Encoding")
    return response


@app.errorhandler(413)
def _too_large(_):
    return jsonify({"error_type": "validation", "error": "That request is too large."}), 413


@app.errorhandler(ClientDisconnected)
def _broken_off(_):
    # Its own number, 400, blames what was asked for, and the page would take a correction back
    # because of it. But only the connection was bad: if this gets through, it asks again.
    return jsonify({"error_type": "network", "error": "The connection was interrupted. Please try again."}), 503


@app.errorhandler(500)
def _broken(_):
    # JSON like every answer of ours: a web page with this number is Google's, sent
    # while the server isn't there, and the browser then asks again (server.js).
    return jsonify({"error_type": "unknown", "error": "Something went wrong on the server. Please try again."}), 500


# ---------------------------------------------------------------------------
# Pages
# ---------------------------------------------------------------------------

page = Page(page_settings(auth=AUTH_ENABLED), watch=DEBUG)

_VERSIONED = re.compile(rf"([0-9a-f]{{{VERSION_LENGTH}}})/(.+)")
_TEXT = {".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
         ".webmanifest": "application/manifest+json", ".json": "application/json", ".txt": "text/plain"}


@lru_cache(maxsize=128)
def _packed(text: bytes) -> bytes:
    return gzip.compress(text, 6, mtime=0)


def _text(text: bytes, mimetype: str, keep: str) -> Response:
    """One of the page's texts, compressed for browsers that take it: Cloud Run doesn't do that."""
    response = Response(text, mimetype=mimetype, headers={"Cache-Control": keep, "Vary": "Accept-Encoding"})
    if request.accept_encodings.quality("gzip") > 0:
        response.set_data(_packed(text))
        response.content_encoding = "gzip"
    response.add_etag()
    return response.make_conditional(request)


@app.route("/")
def index():
    return _text(page.html.encode(), "text/html", "no-cache")


@app.route("/sw.js")
def service_worker():
    return _text(page.worker.encode(), "text/javascript", "no-cache")


@app.route("/manifest.webmanifest")
def manifest():
    """What an installed app is called and looks like. Its address belongs to the installation, so it never changes."""
    return static_file("manifest.webmanifest")


@app.route("/robots.txt")
def robots():
    return static_file("robots.txt")


@app.route("/static/<path:name>")
def static_file(name: str):
    """A file of the page, under its plain address or the lasting one with a version in it."""
    keep = "no-cache"
    versioned = _VERSIONED.fullmatch(name)
    if versioned:
        version, name = versioned.groups()
        if not page.watch:
            if version != page.version:
                # From before the last deploy. The file of today under that address
                # would mix two versions of the page; without it, the page starts anew.
                return Response("This version is gone.", 404, {"Cache-Control": "no-store"}, "text/plain")
            keep = "public, max-age=31536000, immutable"
    mimetype = _TEXT.get(os.path.splitext(name)[1])
    if mimetype is None:
        response = send_from_directory(page.static, name)
        response.headers["Cache-Control"] = keep
        return response
    path = safe_join(page.static, name)
    if path is None or not os.path.isfile(path):
        abort(404)
    with open(path, "rb") as f:
        return _text(f.read(), mimetype, keep)


@app.route("/api/config")
def api_config():
    """What the page was told from the start. It asks this to hear whether the server is awake."""
    return jsonify(page_settings(auth=AUTH_ENABLED))


# ---------------------------------------------------------------------------
# Waking up
# ---------------------------------------------------------------------------

# In the order in which people need it: first their songs, then the engine.
# (A lambda where naming the function alone would already load its module.)
warm_up = WarmUp(
    loading=[
        *([("sign-in", signin.load)] if AUTH_ENABLED else []),
        ("library", storage.load),
        ("engine", lambda: (pipeline.load(), inspection.load())),       # and with them OpenCV and NumPy
        ("downloads", lambda: downloader.prepare()),
    ],
    meanwhile=[
        *([("keys for sign-in", lambda: signin.fetch_keys())] if AUTH_ENABLED else []),
        ("connection to the library", storage.connect),
        ("FFmpeg", lambda: video.check_ffmpeg()),
    ])


@app.after_request
def _then_warm_up(response):
    """Get the slow parts ready once somebody has the page. (Not for robots, which ask for all kinds of things.)"""
    if request.endpoint in ("index", "api_config"):
        response.call_on_close(warm_up.start)           # that is, after the last byte is out
    return response


# Every page that is opened asks the question below. If Google's side didn't
# answer, all threads would soon be waiting for it, and none be left for the page.
_waiting_for_warm_up = threading.BoundedSemaphore(2)


@app.route("/api/ready")
def api_ready():
    """Answers when the slow parts are loaded, and names those that aren't.

    The page asks this right away and doesn't wait for it. What counts is that
    a request is open: Cloud Run hardly gives the app any processor time
    otherwise, and the warm-up would stand still until somebody needs it. One
    such request is enough, so while two are waiting, the others hear at once
    what is missing so far.
    """
    warm_up.start()
    may_wait = _waiting_for_warm_up.acquire(blocking=False)
    try:
        missing = warm_up.wait(60 if may_wait else 0)
    finally:
        if may_wait:
            _waiting_for_warm_up.release()
    if missing:
        return jsonify({"ready": False, "missing": missing}), 503
    return jsonify({"ready": True})


# ---------------------------------------------------------------------------
# Uploads (chunked)
# ---------------------------------------------------------------------------

def _clean_work_dir() -> None:
    """Remove abandoned uploads and downloads. Best effort."""
    cutoff = time.time() - WORK_MAX_AGE_SECONDS
    try:
        for name in os.listdir(WORK_DIR):
            path = os.path.join(WORK_DIR, name)
            if os.path.isdir(path) and os.path.getmtime(path) < cutoff and not works.busy_with(name):
                shutil.rmtree(path, ignore_errors=True)
    except OSError:
        pass


def _upload_dir(upload_id: str) -> str:
    return os.path.join(WORK_DIR, upload_id)


def _read_upload_meta(upload_id: str, uid: str) -> dict:
    try:
        with open(os.path.join(_upload_dir(upload_id), "upload.json"), encoding="utf-8") as f:
            meta = json.load(f)
    except (OSError, json.JSONDecodeError):
        raise UploadGone()
    if meta.get("uid") != uid:
        raise UploadGone()
    return meta


def _received(upload_id: str) -> int:
    """How many bytes of a video have arrived so far."""
    try:
        return os.path.getsize(os.path.join(_upload_dir(upload_id), "video"))
    except OSError:
        raise UploadGone()


def _still_needed(upload_id: str) -> None:
    """Keep a video from being cleaned up for another while."""
    try:
        os.utime(_upload_dir(upload_id))
    except OSError:
        pass


def _uploaded_video(upload_id: str, uid: str) -> tuple[str, dict]:
    """Path and details of a completely uploaded video belonging to ``uid``."""
    meta = _read_upload_meta(upload_id, uid)
    path = os.path.join(_upload_dir(upload_id), "video")
    if not os.path.exists(path) or os.path.getsize(path) != meta["size"]:
        raise ValueError("The upload did not finish. Please try again.")
    if not _looks_like_video(path):
        raise ValueError("That file doesn't look like a video. MP4, MOV, WebM, MKV and AVI work.")
    _still_needed(upload_id)
    return path, meta


def _videos_there() -> list[tuple[float, str, int]]:
    """Every video in the work folder: when it was last touched, its id, and its size, whether all of it is there or not."""
    there = []
    for name in os.listdir(WORK_DIR) if os.path.isdir(WORK_DIR) else ():
        try:
            with open(os.path.join(WORK_DIR, name, "upload.json"), encoding="utf-8") as f:
                there.append((os.path.getmtime(_upload_dir(name)), name, int(json.load(f)["size"])))
        except (OSError, ValueError, KeyError):
            continue                                # it is being deleted at this moment
    return there


def _make_room(size: int, upload_id: str) -> None:
    """Make sure that there is room for a video. (Call it with ``_uploads_lock``, and announce the video at once.)

    Those that were left behind go if need be and if it helps, the longest forgotten ones first.
    Should somebody come back to one of them after all, their page sends it once more.
    """
    there = [video for video in _videos_there() if video[1] != upload_id]
    room = ROOM_FOR_VIDEOS_BYTES - sum(taken for _, _, taken in there)
    left_behind = [(name, taken) for touched, name, taken in sorted(there)
                   if time.time() - touched > LEFT_ALONE_SECONDS and not works.busy_with(name)]
    if room + sum(taken for _, taken in left_behind) < size:
        shutil.rmtree(_upload_dir(upload_id), ignore_errors=True)       # at once: another one may need just that
        raise TranscriptionError("Several large videos are being read at the moment. Please try again in a few minutes.",
                                 "busy")
    for name, taken in left_behind:
        if room >= size:
            break
        shutil.rmtree(_upload_dir(name), ignore_errors=True)
        room += taken


def _new_upload(meta: dict) -> str:
    """Make room for a video; returns its id."""
    _clean_work_dir()
    upload_id = str(uuid.uuid4())
    with _uploads_lock:
        _make_room(meta["size"], upload_id)
        os.makedirs(_upload_dir(upload_id), exist_ok=True)
        _write_upload_meta(upload_id, meta)
    return upload_id


def _write_upload_meta(upload_id: str, meta: dict) -> None:
    with open(os.path.join(_upload_dir(upload_id), "upload.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f)


@app.route("/api/uploads", methods=["POST"])
@api
def api_upload_start(user):
    """Announce a file; returns an id to send its chunks to."""
    body = request.get_json(silent=True) or {}
    try:
        size = int(body.get("size", 0))
    except (TypeError, ValueError):
        raise ValueError("Invalid file size")
    if size <= 0:
        raise ValueError("The file is empty.")
    if size > MAX_UPLOAD_BYTES:
        raise ValueError(f"The file is larger than {MAX_UPLOAD_BYTES // (1024 * 1024)} MB.")

    upload_id = _new_upload({"uid": user["uid"], "size": size,
                             "filename": str(body.get("filename") or "video")[:255]})
    open(os.path.join(_upload_dir(upload_id), "video"), "wb").close()        # nothing of it has arrived yet
    return jsonify({"upload_id": upload_id, "chunk_bytes": CHUNK_BYTES})


@app.route("/api/uploads/<upload_id>", methods=["GET"])
@api
def api_upload_state(user, upload_id: str):
    """How much of a file has arrived: where to go on after the connection broke."""
    upload_id = valid_id(upload_id)
    _read_upload_meta(upload_id, user["uid"])
    return jsonify({"received": _received(upload_id)})


@app.route("/api/uploads/<upload_id>", methods=["PUT"])
@api
def api_upload_chunk(user, upload_id: str):
    """Append one chunk. ``?offset=`` must equal the bytes received so far.

    It is written while it comes in: if the connection breaks in the middle of a
    chunk, what has arrived doesn't have to be sent again.
    """
    upload_id = valid_id(upload_id)
    meta = _read_upload_meta(upload_id, user["uid"])
    _still_needed(upload_id)
    offset = request.args.get("offset", -1, type=int)
    while True:
        data = request.stream.read(UPLOAD_BLOCK_BYTES)
        with _uploads_lock:
            received = _received(upload_id)
            if offset != received:
                # Tell the client where to resume from instead of failing. (Or this is the
                # rest of a chunk whose client has gone on with another one meanwhile.)
                return jsonify({"received": received}), 409
            if received + len(data) > meta["size"]:
                raise ValueError("More data was sent than announced.")
            with open(os.path.join(_upload_dir(upload_id), "video"), "ab") as f:
                f.write(data)
            _still_needed(upload_id)                # on a slow line a chunk may take minutes
        offset += len(data)
        if not data:
            return jsonify({"received": offset, "complete": offset == meta["size"]})


def _taken_in(file, uid: str) -> str:
    """Keep a video that came along with a request, which may have 32 MB, like one that was uploaded; returns its id."""
    about = {"uid": uid, "filename": file.filename[:255]}
    upload_id = _new_upload({**about, "size": request.content_length or 0})
    try:
        file.save(os.path.join(_upload_dir(upload_id), "video"))
        _write_upload_meta(upload_id, {**about, "size": _received(upload_id)})
        _uploaded_video(upload_id, uid)
    except Exception:
        shutil.rmtree(_upload_dir(upload_id), ignore_errors=True)
        raise
    return upload_id


# Magic bytes of the containers FFmpeg will be asked to open.
_VIDEO_SIGNATURES = [
    (4, b"ftyp"),                 # MP4 / M4V / MOV
    (0, b"\x1a\x45\xdf\xa3"),     # WebM / MKV
    (0, b"RIFF"),                 # AVI
    (0, b"\x00\x00\x01\xba"),     # MPEG-PS
    (0, b"\x00\x00\x01\xb3"),     # MPEG-1/2
    (0, b"FLV"),                  # FLV
    (0, b"\x47"),                 # MPEG-TS
]


def _looks_like_video(path: str) -> bool:
    with open(path, "rb") as f:
        header = f.read(12)
    return len(header) >= 8 and any(
        header[offset:offset + len(sig)] == sig for offset, sig in _VIDEO_SIGNATURES)


@app.route("/api/uploads/<upload_id>", methods=["DELETE"])
@api
def api_upload_delete(user, upload_id: str):
    """Forget a video that will not be transcribed after all, and stop what is being done with it.

    If its song was finished a moment before, that is in the library, and the answer names it.
    """
    upload_id = valid_id(upload_id)
    song = works.stop(upload_id, user["uid"])
    if song:
        return jsonify({"ok": False, "job_id": song})
    _read_upload_meta(upload_id, user["uid"])
    with _uploads_lock:                             # some of it may be coming in at this moment
        shutil.rmtree(_upload_dir(upload_id), ignore_errors=True)
    return jsonify({"ok": True})


# ---------------------------------------------------------------------------
# Long work, reported as it goes
# ---------------------------------------------------------------------------

# The page gives its work an id of its own. When the connection breaks, it asks for
# the same work again and says how many events it has heard:
#
#     {"work_id": …, "upload_id": …}                 begin
#     {"work_id": …, "upload_id": …, "after": 12}    go on listening
#
# The work has gone on in the meantime (src/work.py), and nothing is done twice.
# Should the server have been started anew, it simply begins again. A page that had to
# make room for others says so when it asks again ("crowded": true), and leaves them theirs.

def _work_asked_for(uid: str, form) -> tuple[str, Response | None]:
    """The id of the work, and what there is still to hear of it if it is known already."""
    work_id = valid_id(form.get("work_id") or str(uuid.uuid4()))
    work = works.find(work_id, uid)
    try:
        after = max(0, int(form.get("after") or 0))
    except (TypeError, ValueError):
        raise ValueError("Invalid number of events")
    return work_id, _stream(work.listen(after, crowded=bool(form.get("crowded")))) if work else None


def _too_soon(uid: str, what: str):
    """A 429 response when ``uid`` asked for the same kind of work a moment ago, else None."""
    now = time.time()
    slot = f"{what}:{uid}"
    wait = RATE_LIMIT_SECONDS - (now - _last_request.get(slot, 0))
    if wait > 0 and not DEBUG:
        seconds = int(wait) + 1
        return jsonify({
            "error_type": "rate_limited", "wait": seconds,
            "error": f"Give it {seconds} more seconds before sending another video.",
        }), 429
    _last_request[slot] = now
    if len(_last_request) > 5000:               # don't remember everyone forever
        for key in [k for k, t in _last_request.items() if now - t > RATE_LIMIT_SECONDS]:
            del _last_request[key]
    return None


def _explain(name: str, e: Exception) -> dict:
    """The ``error`` event for whatever went wrong. It says what to do about it."""
    if isinstance(e, NotPianoError):
        return {"error_type": "not_piano", "error": "This doesn't look like a piano video.",
                "detail": "The title, description and channel don't mention piano or Synthesia."}
    if isinstance(e, DownloadFailedError):
        log.warning("%s: download failed: %s", name, e)
        return {"error_type": "download_failed", "error": "Couldn't fetch that video from YouTube.",
                "detail": "YouTube sometimes blocks downloads. Download the video yourself and upload the file."}
    if isinstance(e, TranscriptionError):
        return {"error_type": e.kind, "error": str(e)}
    if isinstance(e, VideoError):
        return {"error_type": "bad_video", "error": str(e)}
    log.error("%s failed", name, exc_info=e)
    return {"error_type": "processing_failed", "error": "Something went wrong while reading this video.",
            "detail": "Try a shorter section, or a different copy of the video."}


def _follow(work_id: str, uid: str, work_fn, first: dict, video: str, cleanup) -> Response:
    """Run ``work_fn(work, on_progress)`` in a thread; answer with its events as JSON lines.

    ``started`` comes first, with the fields of ``first``, and ``done`` or one
    ``error`` last. ``video`` is the upload that it works on: the work stops at its
    next step when that is deleted. ``cleanup`` removes what this request has
    prepared, when the work is over or somebody else has begun it already.
    """
    name = f"Work {work_id[:8]}"

    def run(work: Work) -> None:
        def on_progress(stage: str, fraction: float, message: str) -> None:
            work.check()
            work.say("progress", stage=stage, fraction=round(float(fraction), 3), message=message)

        work.say("started", **first)
        try:
            work_fn(work, on_progress)
        except Exception as e:
            if work.stopped:                    # without its video anything may have gone wrong
                log.info("%s: called off", name)
                work.say("error", error_type="stopped", error="This was called off.")
            else:
                work.say("error", **_explain(name, e))
        finally:
            _still_needed(video)                # however long this took: people may want to try again
            cleanup()

    return _stream(works.start(work_id, uid, run, video, otherwise=cleanup).listen())


def _stream(lines) -> Response:
    return Response(lines, mimetype="application/x-ndjson", headers={
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
    })


def _its_turn(work: Work):
    """A place at the decoder: ``with _its_turn(work): …``. Until it is free, people hear how many come first."""
    return _decoding.turn(work.check, lambda ahead: work.say("waiting", ahead=ahead))


def _fetch(url: str, upload_id: str, uid: str, on_progress) -> None:
    """Get the video that a link leads to. From then on it is like one that was uploaded."""
    folder, doing = _upload_dir(upload_id), "Fetching the video from YouTube"
    about = {"uid": uid, "filename": "", "source_type": "youtube", "source_url": url}
    on_progress("download", 0.0, doing)
    counted = 0

    def arriving(got: int, size: int) -> None:
        nonlocal counted
        if max(got, size) > MAX_UPLOAD_BYTES:       # more may come than was announced, if anything was
            raise VideoError(f"That video is larger than {MAX_UPLOAD_BYTES // (1024 * 1024)} MB. "
                             "Download it yourself, cut out the part you need, and upload that.")
        if not counted or got > counted:            # without an announcement, it is counted as it comes
            counted = size if size > got else got + ROOM_AHEAD_BYTES
            with _uploads_lock:
                _make_room(counted, upload_id)
                _write_upload_meta(upload_id, {**about, "size": counted})
        on_progress("download", got / size if size else 0.0, doing)

    path, title, video_id = downloader.download_youtube_video(url, folder, arriving)
    os.replace(path, os.path.join(folder, "video"))
    _write_upload_meta(upload_id, {**about, "size": _received(upload_id), "title": title, "video_id": video_id})
    on_progress("download", 1.0, "Video downloaded")


# Seconds between the tries to save a song. Each may take 20 itself, so it is given up after four to
# eight minutes. (They are counted rather than timed: without a visitor, the app may stand still.)
SAVING_AGAIN = (5, 10, 20, 30, 30, 30, 30, 30, 30, 30)


def _save(work: Work, on_progress, uid: str, job_id: str, meta: dict, files: dict[str, bytes]) -> dict:
    """Put a finished song into the library. It took minutes to make, so it isn't lost as soon as that is out of reach."""
    message = ""
    try:
        for pause in (0, *SAVING_AGAIN):
            on_progress("save", 0.0, message)
            for _ in range(pause):
                time.sleep(1)
                work.check()
            try:
                job = storage.get_store().save(uid, job_id, meta, files)
                work.finish()                       # unless it was called off while it was being saved
                return job
            except LibraryUnavailable:
                message = "Your library can't be reached just now. Trying again."
        raise TranscriptionError("The song is finished, but it couldn't be saved, because your library can't be reached. "
                                 "Please try again in a few minutes.", "unavailable")
    except Exception:
        # Given up or called off. Some of its files may have arrived.
        with suppress(LibraryUnavailable):
            storage.get_store().delete(uid, job_id)
        raise


# ---------------------------------------------------------------------------
# A look before transcribing: where is the keyboard?
# ---------------------------------------------------------------------------

@app.route("/api/inspect", methods=["POST"])
@api
def api_inspect(user):
    """Fetch a video (if it is a link) and look for its keyboard.

    Body: ``{"upload_id": …}`` or ``{"youtube_url": …}``. Streams JSON lines
    like ``/api/process``; the ``done`` event carries ``inspection``, whose
    ``upload_id`` is what to transcribe, look at and align from here on.
    ``inspection.found`` is null when no keyboard was recognised.
    """
    uid = user["uid"]
    form = request.get_json(silent=True) or {}
    work_id, known = _work_asked_for(uid, form)
    if known:
        return known
    youtube_url = str(form.get("youtube_url") or "").strip()
    upload_id = str(form.get("upload_id") or "").strip()
    if upload_id:
        upload_id = valid_id(upload_id)
        _uploaded_video(upload_id, uid)
    elif not youtube_url:
        raise ValueError("Paste a YouTube link or choose a video file.")
    refused = _too_soon(uid, "inspect")
    if refused:
        return refused
    fetched = not upload_id
    if fetched:
        upload_id = _new_upload({"uid": uid, "size": 0, "filename": ""})
    finished = threading.Event()

    def look(work, on_progress) -> None:
        if fetched:
            _fetch(youtube_url, upload_id, uid, on_progress)
        path, meta = _uploaded_video(upload_id, uid)
        on_progress("survey", 0.0, "Looking for the keyboard")
        with _its_turn(work):
            about, plate = inspection.inspect_video(path)
        if plate is not None:
            cv2.imwrite(os.path.join(_upload_dir(upload_id), "plate.png"), plate)
        title = meta.get("title") or os.path.splitext(os.path.basename(meta["filename"]))[0]
        on_progress("survey", 1.0, f"Found {about['found']['keys']}" if about["found"] else "")
        finished.set()
        work.say("done", inspection={"upload_id": upload_id, "title": title, "has_plate": plate is not None, **about})

    def cleanup() -> None:
        if fetched and not finished.is_set():
            shutil.rmtree(_upload_dir(upload_id), ignore_errors=True)

    return _follow(work_id, uid, look, {"upload_id": upload_id}, upload_id, cleanup)


@app.route("/api/uploads/<upload_id>/frame", methods=["GET"])
@api
def api_upload_frame(user, upload_id: str):
    """A picture from an uploaded video: ``?t=`` seconds, or ``?plate=1`` for the still background."""
    upload_id = valid_id(upload_id)
    path, _ = _uploaded_video(upload_id, user["uid"])
    data = None
    if request.args.get("plate"):
        plate = cv2.imread(os.path.join(_upload_dir(upload_id), "plate.png"))
        data = render.encode_jpeg(plate, 88) if plate is not None else None
    else:
        try:
            at = float(request.args.get("t", "0"))
        except ValueError:
            raise ValueError("Invalid time")
        if not 0 <= at < 1e6:                       # also refuses NaN
            raise ValueError("Invalid time")
        with _peeking:
            try:
                data = inspection.frame_jpeg(video.probe(path), at)
            except VideoError as e:
                raise ValueError(str(e))
    if data is None:
        return jsonify({"error_type": "not_found", "error": "There is no picture at that time."}), 404
    return Response(data, mimetype="image/jpeg", headers={"Cache-Control": "private, max-age=600"})


@app.route("/api/uploads/<upload_id>/detect", methods=["POST"])
@api
def api_upload_detect(user, upload_id: str):
    """Look for the keyboard again with the picture turned by ``{"tilt": degrees}``."""
    upload_id = valid_id(upload_id)
    _uploaded_video(upload_id, user["uid"])
    tilt = (request.get_json(silent=True) or {}).get("tilt")
    if tilt is not None and (isinstance(tilt, bool) or not isinstance(tilt, (int, float))
                             or not abs(tilt) <= keyboard.MAX_TILT):
        raise ValueError("Invalid tilt")
    plate = cv2.imread(os.path.join(_upload_dir(upload_id), "plate.png"))
    if plate is None:
        return jsonify({"found": None})
    with _peeking:
        return jsonify({"found": inspection.find_in(plate, tilt)})


# ---------------------------------------------------------------------------
# Processing
# ---------------------------------------------------------------------------


def _version_of(edits: dict | None) -> str:
    """A short text that differs whenever the corrections do. With it a device notices that another was faster."""
    said = {part: what for part, what in (edits or {}).items() if what}
    return hashlib.sha256(json.dumps(said, sort_keys=True).encode()).hexdigest()[:16]


def _job_payload(job: dict, document: dict | None) -> dict:
    """What the frontend receives for one job."""
    files = list((job.get("files") or {}).keys())
    if document is not None:
        document = {**document, "edits_version": _version_of(document.get("edits"))}
    return {
        "job_id": job["job_id"],
        "title": job.get("title", ""),
        "created_at": job.get("created_at"),
        "source_type": job.get("source_type"),
        "source_url": job.get("source_url"),
        "source_filename": job.get("source_filename"),
        "video_id": job.get("video_id"),
        "files": files,
        "legacy": "transcription.json" not in files,
        "persistent": storage.get_store().persistent,
        "transcription": document,
    }


def _card(job: dict) -> dict:
    """The little a library row needs."""
    return {
        "job_id": job["job_id"],
        "title": job.get("title", ""),
        "created_at": job.get("created_at"),
        "source_type": job.get("source_type"),
        "source_url": job.get("source_url"),
        "legacy": "transcription.json" not in (job.get("files") or {}),
        "summary": job.get("summary") or {},
    }


def _summary_for_card(document: dict) -> dict:
    music = document.get("music", {})
    summary = document.get("summary", {})
    first, last = summary.get("first_note"), summary.get("last_note")
    seconds = None
    if first is not None and last is not None:
        # What the player's clock says at the end, or else the list and the open song would disagree. It sets off a
        # moment before the first bar line or note, and lets the last one fade (spanOf in studio.js).
        begins = max(0.0, min(first, *(music.get("measure_times") or [first])[:1]) - 0.4)
        seconds = int(last + 0.8 - begins)
    return {
        "notes": summary.get("notes"),
        "seconds": seconds,
        "bpm": music.get("bpm"),
        "key": (music.get("key") or {}).get("name"),
        "time_signature": music.get("time_signature_name"),
    }


@app.route("/api/process", methods=["POST"])
@api
def api_process(user):
    """Transcribe a video. The response is a stream of JSON lines.

    Each line is an event: ``progress`` while working, then exactly one of
    ``done`` (with the finished job) or ``error``. Keeping the request open
    for the duration is deliberate — on Cloud Run, CPU is only guaranteed
    while a request is in flight. The song gets the id of the work.
    """
    uid = user["uid"]
    form = request.get_json(silent=True) or request.form
    job_id, known = _work_asked_for(uid, form)
    if known:
        return known
    if form.get("after") is not None:           # asked for again: it may have been finished long ago
        store = storage.get_store()
        job = store.get(uid, job_id)
        if job:
            finished = {"event": "done", "job": _job_payload(job, _load_document(store, uid, job_id))}
            return _stream([json.dumps(finished, ensure_ascii=False) + "\n"])

    youtube_url = str(form.get("youtube_url") or "").strip()
    upload_id = str(form.get("upload_id") or "").strip()
    direct_file = request.files.get("video_file")
    if not (youtube_url or upload_id or (direct_file and direct_file.filename)):
        raise ValueError("Paste a YouTube link or choose a video file.")

    trim_start = video.parse_timecode(form.get("trim_start"))
    trim_end = video.parse_timecode(form.get("trim_end"))
    if trim_start is not None and trim_end is not None and trim_end <= trim_start:
        raise ValueError("The trim end must be after the trim start.")

    alignment = keyboard.Alignment.from_dict(form.get("alignment"))

    if upload_id:
        upload_id = valid_id(upload_id)
        _uploaded_video(upload_id, uid)

    refused = _too_soon(uid, "process")
    if refused:
        return refused

    known_to_them = bool(upload_id)
    link = "" if upload_id else youtube_url
    if link:
        upload_id = _new_upload({"uid": uid, "size": 0, "filename": ""})
    elif not upload_id:
        upload_id = _taken_in(direct_file, uid)

    def transcribe_it(work, on_progress) -> None:
        if link:
            _fetch(link, upload_id, uid, on_progress)
        path, about = _uploaded_video(upload_id, uid)
        title = about.get("title") or os.path.splitext(os.path.basename(about["filename"]))[0]
        source = {"source_type": about.get("source_type", "upload"), "source_url": about.get("source_url"),
                  "source_filename": about["filename"] or None, "video_id": about.get("video_id")}
        with _its_turn(work):
            result = pipeline.transcribe(
                path,
                title=title.strip()[:MAX_TITLE_LEN] or f"Untitled · {job_id[:8]}",
                trim_start=trim_start, trim_end=trim_end, alignment=alignment,
                source={k: v for k, v in source.items() if v},
                progress=on_progress,
            )

        files = {
            "transcription.json": _as_stored(result.document),
            "sheet.musicxml": result.musicxml.encode("utf-8"),
            "song.mid": result.midi,
        }
        if result.roll_jpeg:
            files["roll.jpg"] = result.roll_jpeg
        if result.keyboard_jpeg:
            files["keyboard.jpg"] = result.keyboard_jpeg
        meta = {
            "title": result.title, "original_title": result.title, **source,
            "summary": _summary_for_card(result.document),
        }
        job = _save(work, on_progress, uid, job_id, meta, files)
        work.say("done", job=_job_payload(job, result.document))
        log.info("Job %s: %d notes in %.1fs", job_id, result.document["summary"]["notes"],
                 result.document["engine"].get("seconds", 0))
        # The video has served its purpose. (After an error it stays a while,
        # so that it can be aligned differently without being sent again.)
        shutil.rmtree(_upload_dir(upload_id), ignore_errors=True)

    def cleanup() -> None:
        if not known_to_them:
            shutil.rmtree(_upload_dir(upload_id), ignore_errors=True)

    return _follow(job_id, uid, transcribe_it, {"job_id": job_id}, upload_id, cleanup)


# ---------------------------------------------------------------------------
# Library
# ---------------------------------------------------------------------------

@app.route("/api/jobs", methods=["GET"])
@api
def api_jobs(user):
    store = storage.get_store()
    return jsonify({
        "persistent": store.persistent,
        "jobs": [_card(job) for job in store.list(user["uid"])],
    })


def _as_stored(document: dict) -> bytes:
    """A song's document as text that every browser can read."""
    try:
        text = json.dumps(document, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    except ValueError as e:
        # Python would write NaN and never complain, and the song could not be opened
        # any more. That is a mistake of the engine: don't blame what was asked for.
        raise RuntimeError(f"This song can't be stored: {e}") from e
    return text.encode("utf-8")


def _save_notation(store, uid: str, job_id: str, result: pipeline.Transcription) -> dict:
    """Store a re-notated transcription; returns its document."""
    store.write(uid, job_id, {
        "sheet.musicxml": result.musicxml.encode("utf-8"),
        "song.mid": result.midi,
        # Last, because it says what the others were made from. If one of them can't be
        # written, this is still the old one, and the others are made again from it: see _make_whole.
        "transcription.json": _as_stored(result.document),
    })
    store.update(uid, job_id, {"summary": _summary_for_card(result.document)})
    return result.document


def _notate_again(store, uid: str, job_id: str, document: dict) -> dict:
    """Make the score, MIDI and document of a song anew, from its notes. If that doesn't work, they stay as they are.

    Nobody has asked for it. So it is only stored in turn, or it would undo a change that is taking long.
    """
    try:
        result = pipeline.reinterpret(document)
        return _save_notation(store, uid, job_id, result) if g.in_turn else result.document
    except LibraryUnavailable:
        raise
    except Exception:
        log.exception("Job %s could not be notated again", job_id)
        return document


def _load_document(store, uid: str, job_id: str) -> dict | None:
    raw = store.read(uid, job_id, "transcription.json")
    if raw is None:
        return None
    try:
        # A few songs were stored with NaN where it says how sure their key is.
        document = json.loads(raw, parse_constant=lambda _: 0.0)
    except json.JSONDecodeError:
        return None
    if is_outdated(document):
        # Written by an earlier version of the music half. The detected notes
        # are all it needs, so bring the score, MIDI and document up to date
        # together rather than showing a new document against an old score.
        document = _notate_again(store, uid, job_id, document)
    return document


@in_turn
def _make_whole(user, job_id: str, version: str) -> None:
    """Make a song's score anew if it isn't the ``version`` that the song says it has.

    That is so when storage gave up in the middle of saving a change: the score
    is the new one already, but the song is still the old one. If the song
    says something else by now, it has been changed, and nothing is wrong. Out
    of turn there is a change that takes long, and that looks just the same.
    """
    if not g.in_turn:
        return
    store = storage.get_store()
    document = _load_document(store, user["uid"], job_id)
    if document and document.get("score_version") == version:
        log.warning("Job %s was saved only half, so its score is made again", job_id)
        _notate_again(store, user["uid"], job_id, document)


@app.route("/api/jobs/<job_id>", methods=["GET"])
@api
@in_turn
def api_job(user, job_id: str):
    store = storage.get_store()
    job = store.get(user["uid"], job_id)
    if not job:
        return jsonify({"error_type": "not_found", "error": "That song is no longer in your library."}), 404
    return jsonify(_job_payload(job, _load_document(store, user["uid"], job_id)))


@app.route("/api/jobs/<job_id>", methods=["PATCH"])
@api
def api_job_update(user, job_id: str):
    """Rename a job, re-notate it with different settings, or correct its notes.

    Body: ``{"title": "...", "settings": {...}, "edits": {...}}`` — all
    optional. ``settings`` and ``edits`` each replace what was there before.
    So that nobody wipes out what somebody did on another device, ``edits``
    may come with the ``edits_version`` it is based on. When the corrections
    are others by now, the answer is 409 with the song as it is. A page that
    is closed can't wait for the answer to the change before: it sends that
    one's corrections along as ``edits_sent``, and those are fine as well.

    The page forgets what it hasn't saved yet when the answer is
    ``validation`` (what was asked for makes no sense) or ``not_found`` (the
    song was deleted). Whatever else goes wrong must not be called that.
    """
    body = request.get_json(silent=True)        # before its turn comes: a connection that is stuck holds up nobody
    if not isinstance(body, dict):
        return jsonify({"error_type": "unreadable", "error": "That request couldn't be read. Please try again."}), 400
    return _update(user, job_id, body)


def _changed_elsewhere(body: dict, edits: pipeline.Edits, document: dict) -> bool:
    """Whether the stored corrections are none that the sender of these knows about."""
    if body.get("edits_version") is None:
        return False
    # The same ones once more are fine: then only the answer had got lost.
    known = [body["edits_version"], _version_of(edits.to_dict())]
    if body.get("edits_sent") is not None:
        try:
            known.append(_version_of(pipeline.Edits.from_dict(body["edits_sent"], document).to_dict()))
        except ValueError:
            pass                                # those were refused, so they aren't what is stored
    return _version_of(document.get("edits")) not in known


@in_turn
def _update(user, job_id: str, body: dict):
    uid = user["uid"]
    store = storage.get_store()
    job = store.get(uid, job_id)
    if not job:
        return jsonify({"error_type": "not_found", "error": "That song is no longer in your library."}), 404

    title = body.get("title")
    if title is not None:
        title = one_line(str(title))
        if not title:
            raise ValueError("The title can't be empty.")
        if len(title) > MAX_TITLE_LEN:
            raise ValueError(f"The title is too long (max {MAX_TITLE_LEN} characters).")

    document = _load_document(store, uid, job_id)
    renotate = "settings" in body or "edits" in body
    if renotate and document is None:
        return jsonify({"error_type": "no_score", "error": "This song was made with an older version and can't be "
                                                           "re-notated. Run the video again to get sheet music."}), 409
    if document is not None and (renotate or title is not None):
        # A new title alone also goes through here: it is printed on the score.
        settings = pipeline.Settings.from_dict(body["settings"]) if "settings" in body else None
        edits = pipeline.Edits.from_dict(body["edits"], document) if "edits" in body else None
        if edits is not None and _changed_elsewhere(body, edits, document):
            return jsonify({
                "error_type": "changed_elsewhere",
                "error": "This song has been corrected on another device in the meantime. "
                         "Reload the page to see it as it is now.",
                "job": _job_payload(job, document),
            }), 409
        try:
            result = pipeline.reinterpret(document, settings, title or job.get("title"), edits)
        except TranscriptionError as e:
            raise ValueError(str(e))
        document = _save_notation(store, uid, job_id, result)

    if title is not None:
        store.update(uid, job_id, {"title": title})
    job = store.get(uid, job_id) or job
    return jsonify(_job_payload(job, document))


@app.route("/api/jobs/<job_id>", methods=["DELETE"])
@api
@in_turn
def api_job_delete(user, job_id: str):
    if not storage.get_store().delete(user["uid"], job_id):
        return jsonify({"error_type": "not_found", "error": "That song is no longer in your library."}), 404
    return jsonify({"ok": True})


# Names people see when they save a file.
_DOWNLOAD_NAMES = {
    "sheet.musicxml": "{title}.musicxml",
    "song.mid": "{title}.mid",
    "transcription.json": "{title}.json",
    "roll.jpg": "{title} - piano roll.jpg",
    "keyboard.jpg": "{title} - keyboard.jpg",
    "sheet_music.txt": "{title} - sheet_music.txt",
    "piano.csv": "{title} - keys.csv",
    "output.txt": "{title} - raw.txt",
}


@app.route("/api/jobs/<job_id>/files/<filename>", methods=["GET"])
@api
def api_job_file(user, job_id: str, filename: str):
    job_id = valid_id(job_id)
    if filename not in storage.ALL_FILES:
        raise ValueError("Unknown file")
    store = storage.get_store()
    job = store.get(user["uid"], job_id)
    data = store.read(user["uid"], job_id, filename) if job else None
    if data and filename == "sheet.musicxml" and request.args.get("version") not in (None, score_version(data)):
        busy = _make_whole(user, job_id, request.args["version"])
        if busy:
            return busy
        data = store.read(user["uid"], job_id, filename)
    if data is None:
        return jsonify({"error_type": "not_found", "error": "File not found."}), 404

    response = Response(data, mimetype=storage.CONTENT_TYPES.get(filename, "application/octet-stream"))
    # The pictures never change; the score and MIDI do whenever it is re-notated.
    # What a browser keeps is for this sign-in only, not for whoever uses it next.
    if filename.endswith(".jpg"):
        response.headers["Cache-Control"] = "private, max-age=86400"
        response.headers["Vary"] = "Authorization"
    if filename == "sheet.musicxml":
        response.headers["Score-Version"] = score_version(data)
    if request.args.get("download"):
        name = _DOWNLOAD_NAMES[filename].format(title=storage.sanitize_filename(job.get("title") or "song"))
        ascii_name = name.encode("ascii", "ignore").decode() or "download"
        response.headers["Content-Disposition"] = (
            f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}")
    return response


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    app.run(debug=DEBUG, host="0.0.0.0", port=port, threaded=True)
