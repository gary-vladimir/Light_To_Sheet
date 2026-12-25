"""
Where finished transcriptions live.

Two interchangeable backends behind one small interface:

- ``CloudStore`` — metadata in Firestore (``users/{uid}/jobs/{job_id}``),
  files in Cloud Storage (``gs://<GCS_BUCKET>/users/{uid}/jobs/{job_id}/``).
  Used in production so a user's library survives restarts and deploys.
- ``LocalStore`` — the same thing on disk under the system temp directory.
  Used whenever the cloud is not configured (local development, the
  devcontainer), so the library works there too; it is simply not durable.

``get_store()`` picks the right one and keeps it. Google's libraries are slow to
load, so that only happens when somebody opens the library (see ``later``).
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import tempfile
import threading
import time
from datetime import datetime, timezone
from typing import Any, Protocol

from .later import Later

firestore = Later("firebase_admin.firestore")
buckets = Later("firebase_admin.storage")
retries = Later("google.api_core.retry")

log = logging.getLogger(__name__)

# What a transcription consists of (see pipeline.OUTPUT_FILES) …
JOB_FILES: tuple[str, ...] = (
    "transcription.json", "sheet.musicxml", "song.mid", "roll.jpg", "keyboard.jpg",
)
# … and what jobs made by the first version of the engine contain. They can
# still be listed, downloaded and deleted.
LEGACY_FILES: tuple[str, ...] = ("sheet_music.txt", "piano.csv", "output.txt")
ALL_FILES: tuple[str, ...] = JOB_FILES + LEGACY_FILES

CONTENT_TYPES = {
    "transcription.json": "application/json; charset=utf-8",
    "sheet.musicxml": "application/vnd.recordare.musicxml+xml; charset=utf-8",
    "song.mid": "audio/midi",
    "roll.jpg": "image/jpeg",
    "keyboard.jpg": "image/jpeg",
    "sheet_music.txt": "text/plain; charset=utf-8",
    "output.txt": "text/plain; charset=utf-8",
    "piano.csv": "text/csv; charset=utf-8",
}

LOCAL_ROOT = os.path.join(tempfile.gettempdir(), "light_to_sheet", "library")
LOCAL_MAX_AGE_SECONDS = 14 * 24 * 3600


# ---------- filename hygiene ----------

_UNSAFE_CHARS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_WS_RE = re.compile(r"\s+")


def sanitize_filename(s: str, max_len: int = 120) -> str:
    """Strip filesystem-unsafe characters and collapse whitespace."""
    if not s:
        return "untitled"
    cleaned = _WS_RE.sub(" ", _UNSAFE_CHARS_RE.sub("", s)).strip(" .")
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].rstrip()
    return cleaned or "untitled"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class JobStore(Protocol):
    persistent: bool

    def save(self, uid: str, job_id: str, meta: dict, files: dict[str, bytes]) -> dict: ...
    def list(self, uid: str, limit: int = 200) -> list[dict]: ...
    def get(self, uid: str, job_id: str) -> dict | None: ...
    def read(self, uid: str, job_id: str, filename: str) -> bytes | None: ...
    def write(self, uid: str, job_id: str, files: dict[str, bytes]) -> bool: ...
    def update(self, uid: str, job_id: str, fields: dict) -> bool: ...
    def delete(self, uid: str, job_id: str) -> bool: ...


# ---------------------------------------------------------------------------
# Local disk
# ---------------------------------------------------------------------------

class LocalStore:
    persistent = False

    def __init__(self, root: str = LOCAL_ROOT) -> None:
        self.root = root

    def _user_dir(self, uid: str) -> str:
        return os.path.join(self.root, re.sub(r"[^A-Za-z0-9_-]", "_", uid)[:128] or "_")

    def _job_dir(self, uid: str, job_id: str) -> str:
        return os.path.join(self._user_dir(uid), job_id)

    def _load(self, job_dir: str) -> dict | None:
        try:
            with open(os.path.join(job_dir, "meta.json"), encoding="utf-8") as f:
                return json.load(f)
        except (OSError, json.JSONDecodeError):
            return None

    def _store(self, job_dir: str, meta: dict) -> None:
        tmp = os.path.join(job_dir, "meta.json.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(meta, f, ensure_ascii=False)
        os.replace(tmp, os.path.join(job_dir, "meta.json"))

    def save(self, uid: str, job_id: str, meta: dict, files: dict[str, bytes]) -> dict:
        job_dir = self._job_dir(uid, job_id)
        os.makedirs(job_dir, exist_ok=True)
        sizes = {}
        for name, data in files.items():
            if name not in ALL_FILES:
                continue
            with open(os.path.join(job_dir, name), "wb") as f:
                f.write(data)
            sizes[name] = {"size": len(data)}
        doc = {**meta, "created_at": _now(), "files": sizes}
        self._store(job_dir, doc)
        self._prune()
        return {**doc, "job_id": job_id}

    def list(self, uid: str, limit: int = 200) -> list[dict]:
        user_dir = self._user_dir(uid)
        if not os.path.isdir(user_dir):
            return []
        jobs = []
        for job_id in os.listdir(user_dir):
            meta = self._load(os.path.join(user_dir, job_id))
            if meta:
                jobs.append({**meta, "job_id": job_id})
        jobs.sort(key=lambda j: j.get("created_at", ""), reverse=True)
        return jobs[:limit]

    def get(self, uid: str, job_id: str) -> dict | None:
        meta = self._load(self._job_dir(uid, job_id))
        return {**meta, "job_id": job_id} if meta else None

    def read(self, uid: str, job_id: str, filename: str) -> bytes | None:
        if filename not in ALL_FILES:
            return None
        try:
            with open(os.path.join(self._job_dir(uid, job_id), filename), "rb") as f:
                return f.read()
        except OSError:
            return None

    def write(self, uid: str, job_id: str, files: dict[str, bytes]) -> bool:
        job_dir = self._job_dir(uid, job_id)
        meta = self._load(job_dir)
        if meta is None:
            return False
        for name, data in files.items():
            if name not in ALL_FILES:
                continue
            with open(os.path.join(job_dir, name), "wb") as f:
                f.write(data)
            meta.setdefault("files", {})[name] = {"size": len(data)}
        self._store(job_dir, meta)
        return True

    def update(self, uid: str, job_id: str, fields: dict) -> bool:
        job_dir = self._job_dir(uid, job_id)
        meta = self._load(job_dir)
        if meta is None:
            return False
        meta.update(fields)
        self._store(job_dir, meta)
        return True

    def delete(self, uid: str, job_id: str) -> bool:
        job_dir = self._job_dir(uid, job_id)
        if not os.path.isdir(job_dir):
            return False
        shutil.rmtree(job_dir, ignore_errors=True)
        return True

    def _prune(self) -> None:
        """Drop jobs nobody has touched for two weeks. Best effort."""
        cutoff = time.time() - LOCAL_MAX_AGE_SECONDS
        try:
            for user in os.listdir(self.root):
                user_dir = os.path.join(self.root, user)
                for job in os.listdir(user_dir):
                    path = os.path.join(user_dir, job)
                    if os.path.isdir(path) and os.path.getmtime(path) < cutoff:
                        shutil.rmtree(path, ignore_errors=True)
        except OSError:
            pass


# ---------------------------------------------------------------------------
# Firestore + Cloud Storage
# ---------------------------------------------------------------------------

# How long somebody waits for Google when it doesn't answer. Its libraries would
# try for up to five minutes, and each such request takes one of the few threads
# that the page needs too.
PATIENCE_SECONDS = 20


class CloudStore:
    persistent = True

    def __init__(self, db: Any, bucket: Any) -> None:
        self._db = db
        self._bucket = bucket
        # For whatever is read. Writing comes after that, and may take its time.
        self._soon = {"timeout": PATIENCE_SECONDS, "retry": retries.Retry(initial=0.1, timeout=PATIENCE_SECONDS)}

    def connect(self) -> None:
        """Open the connections, by asking for a song that does not exist. Raises if we are not let in."""
        self.get("nobody", "nothing")
        self._bucket.blob(self._path("nobody", "nothing", "song.mid")).exists(**self._soon)

    def _doc(self, uid: str, job_id: str):
        return self._db.collection("users").document(uid).collection("jobs").document(job_id)

    @staticmethod
    def _path(uid: str, job_id: str, filename: str) -> str:
        return f"users/{uid}/jobs/{job_id}/{filename}"

    @staticmethod
    def _plain(data: dict, job_id: str) -> dict:
        created = data.get("created_at")
        if created is not None and hasattr(created, "isoformat"):
            data["created_at"] = created.isoformat()
        data["job_id"] = job_id
        return data

    def _upload(self, uid: str, job_id: str, files: dict[str, bytes]) -> dict:
        sizes = {}
        for name, data in files.items():
            if name not in ALL_FILES:
                continue
            path = self._path(uid, job_id, name)
            self._bucket.blob(path).upload_from_string(
                data, content_type=CONTENT_TYPES.get(name, "application/octet-stream"))
            sizes[name] = {"size": len(data), "path": path}
        return sizes

    def save(self, uid: str, job_id: str, meta: dict, files: dict[str, bytes]) -> dict:
        doc = {**meta, "created_at": datetime.now(timezone.utc), "files": self._upload(uid, job_id, files)}
        self._doc(uid, job_id).set(doc)
        log.info("Saved job %s for uid=%s (%d files)", job_id, uid, len(doc["files"]))
        return self._plain(dict(doc), job_id)

    def list(self, uid: str, limit: int = 200) -> list[dict]:
        query = (
            self._db.collection("users").document(uid).collection("jobs")
            .order_by("created_at", direction="DESCENDING").limit(limit)
        )
        return [self._plain(snap.to_dict() or {}, snap.id) for snap in query.stream(**self._soon)]

    def get(self, uid: str, job_id: str) -> dict | None:
        snap = self._doc(uid, job_id).get(**self._soon)
        if not snap.exists:
            return None
        return self._plain(snap.to_dict() or {}, snap.id)

    def read(self, uid: str, job_id: str, filename: str) -> bytes | None:
        if filename not in ALL_FILES:
            return None
        blob = self._bucket.blob(self._path(uid, job_id, filename))
        try:
            return blob.download_as_bytes(**self._soon)
        except Exception:            # NotFound, or a transient storage error
            return None

    def write(self, uid: str, job_id: str, files: dict[str, bytes]) -> bool:
        ref = self._doc(uid, job_id)
        snap = ref.get(**self._soon)
        if not snap.exists:
            return False
        sizes = self._upload(uid, job_id, files)
        # The whole map is written back. Updating "files.<name>" would not do:
        # Firestore reads the dot in "sheet.musicxml" as a path separator.
        current = (snap.to_dict() or {}).get("files") or {}
        ref.update({"files": {**current, **sizes}})
        return True

    def update(self, uid: str, job_id: str, fields: dict) -> bool:
        ref = self._doc(uid, job_id)
        if not ref.get(**self._soon).exists:
            return False
        ref.update(fields)
        return True

    def delete(self, uid: str, job_id: str) -> bool:
        ref = self._doc(uid, job_id)
        if not ref.get(**self._soon).exists:
            return False
        for name in ALL_FILES:
            try:
                self._bucket.blob(self._path(uid, job_id, name)).delete()
            except Exception:
                pass                 # a file this job never had
        ref.delete()
        log.info("Deleted job %s for uid=%s", job_id, uid)
        return True


# ---------------------------------------------------------------------------

_store: JobStore | None = None
_opening = threading.Lock()
_try_again_at = 0.0
RETRY_SECONDS = 60


def configured() -> bool:
    """Whether songs are kept in the cloud, told without opening it."""
    return bool(os.environ.get("GCS_BUCKET"))


def load() -> None:
    """Import what ``get_store()`` is going to need."""
    if configured():
        firestore.load()
        buckets.load()


def connect() -> None:
    """Open the library ahead of its first use. Raises if it can't be reached."""
    store = get_store()
    if isinstance(store, CloudStore):
        store.connect()
    elif configured():
        raise ConnectionError("The library in the cloud could not be opened")


def get_store() -> JobStore:
    """The store for this process: cloud if configured, otherwise local disk."""
    global _store, _try_again_at
    with _opening:                   # two early requests must not both open it
        if _store is not None:
            return _store
        if not configured():
            log.info("GCS_BUCKET not set — library is kept on local disk only")
            _store = LocalStore()
            return _store
        if time.monotonic() >= _try_again_at:
            try:
                name = os.environ["GCS_BUCKET"]
                _store = CloudStore(firestore.client(), buckets.bucket(name))
                log.info("Library: Firestore + gs://%s", name)
                return _store
            except Exception:
                log.exception("Cloud storage unavailable — using local disk for the next %d s", RETRY_SECONDS)
                _try_again_at = time.monotonic() + RETRY_SECONDS
        # Not kept: this disk goes away with the instance, so the cloud is
        # tried again rather than given up for good.
        return LocalStore()
