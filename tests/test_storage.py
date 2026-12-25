"""Both library backends, held to the same behaviour.

The cloud backend runs against small in-memory stand-ins for Firestore and
Cloud Storage. They copy the two behaviours that are easy to trip over: a dot
in an ``update()`` key is a path separator, and reading a blob that does not
exist raises. And they insist on being told how long to go on trying.
"""

from __future__ import annotations

import copy
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from google.api_core.exceptions import NotFound, ServiceUnavailable

from src import storage
from src.errors import LibraryUnavailable


class _Snapshot:
    def __init__(self, doc_id, data):
        self.id = doc_id
        self.exists = data is not None
        self._data = data

    def to_dict(self):
        return copy.deepcopy(self._data)


class _Document:
    def __init__(self, table: dict, doc_id: str):
        self._table = table
        self.id = doc_id

    def collection(self, name: str) -> "_Collection":
        return _Collection(self._table.setdefault(("sub", self.id, name), {}))

    def get(self, *, timeout, retry):
        return _Snapshot(self.id, self._table.get(self.id))

    def set(self, data: dict, *, timeout, retry):
        self._table[self.id] = copy.deepcopy(data)

    def update(self, fields: dict, *, timeout, retry):
        if self.id not in self._table:
            raise KeyError("No document to update")
        for path, value in fields.items():
            node = self._table[self.id]
            *parents, leaf = path.split(".")          # as Firestore does
            for part in parents:
                node = node.setdefault(part, {})
            node[leaf] = copy.deepcopy(value)

    def delete(self, *, timeout, retry):
        self._table.pop(self.id, None)


class _Query:
    def __init__(self, table: dict, field: str, descending: bool, limit: int | None = None):
        self._table, self._field, self._descending, self._limit = table, field, descending, limit

    def limit(self, n: int) -> "_Query":
        return _Query(self._table, self._field, self._descending, n)

    def stream(self, *, timeout, retry):
        docs = [(k, v) for k, v in self._table.items() if isinstance(k, str)]
        docs.sort(key=lambda kv: kv[1][self._field], reverse=self._descending)
        return [_Snapshot(k, v) for k, v in docs[:self._limit]]


class _Collection:
    def __init__(self, table: dict):
        self._table = table

    def document(self, doc_id: str) -> _Document:
        return _Document(self._table, doc_id)

    def order_by(self, field: str, direction: str = "ASCENDING") -> _Query:
        return _Query(self._table, field, direction == "DESCENDING")


class FakeFirestore:
    def __init__(self):
        self._root: dict = {}

    def collection(self, name: str) -> _Collection:
        return _Collection(self._root.setdefault(name, {}))


class _Blob:
    def __init__(self, objects: dict, path: str):
        self._objects, self._path = objects, path

    def upload_from_string(self, data, content_type=None, *, timeout, retry):
        self._objects[self._path] = (bytes(data), content_type)

    def download_as_bytes(self, *, timeout, retry):
        if self._path not in self._objects:
            raise NotFound(self._path)
        return self._objects[self._path][0]

    def exists(self, *, timeout, retry):
        return self._path in self._objects

    def delete(self, *, timeout, retry):
        if self._path not in self._objects:
            raise NotFound(self._path)
        del self._objects[self._path]


class FakeBucket:
    def __init__(self):
        self.objects: dict = {}

    def blob(self, path: str) -> _Blob:
        return _Blob(self.objects, path)


class OutOfReach:
    """Stands in for either of the two while Google has trouble."""

    def __getattr__(self, name):
        raise ServiceUnavailable("Try again later")


@pytest.fixture(params=["local", "cloud"])
def store(request, tmp_path):
    if request.param == "local":
        return storage.LocalStore(str(tmp_path / "library"))
    return storage.CloudStore(FakeFirestore(), FakeBucket())


FILES = {
    "transcription.json": b'{"version":3}',
    "sheet.musicxml": b"<score-partwise/>",
    "song.mid": b"MThd",
    "roll.jpg": b"\xff\xd8roll",
}


def test_a_job_can_be_saved_read_changed_and_deleted(store):
    job_id = str(uuid.uuid4())
    saved = store.save("ana", job_id, {"title": "Nocturne", "source_type": "upload"}, FILES)
    assert saved["job_id"] == job_id and saved["title"] == "Nocturne"
    assert isinstance(saved["created_at"], str)                     # ready for JSON
    assert set(saved["files"]) == set(FILES)

    assert store.read("ana", job_id, "song.mid") == b"MThd"
    assert store.read("ana", job_id, "keyboard.jpg") is None        # never written
    assert store.read("ana", job_id, "../secrets") is None          # not a job file

    # Re-notating replaces some files and leaves the rest alone.
    assert store.write("ana", job_id, {"sheet.musicxml": b"<new/>", "song.mid": b"MThd2"})
    assert store.update("ana", job_id, {"title": "Nocturne in E♭", "summary": {"notes": 12}})
    job = store.get("ana", job_id)
    assert job["title"] == "Nocturne in E♭" and job["summary"] == {"notes": 12}
    assert set(job["files"]) == set(FILES)                          # no stray keys
    assert store.read("ana", job_id, "sheet.musicxml") == b"<new/>"
    assert store.read("ana", job_id, "roll.jpg") == b"\xff\xd8roll"

    assert store.delete("ana", job_id) is True
    assert store.get("ana", job_id) is None
    assert store.read("ana", job_id, "song.mid") is None
    assert store.delete("ana", job_id) is False


def test_libraries_are_private_and_newest_first(store):
    first, second, other = (str(uuid.uuid4()) for _ in range(3))
    store.save("ana", first, {"title": "One"}, FILES)
    store.save("ana", second, {"title": "Two"}, FILES)
    store.save("ben", other, {"title": "Ben's"}, FILES)

    assert {j["title"] for j in store.list("ana")} == {"One", "Two"}
    assert [j["title"] for j in store.list("ben")] == ["Ben's"]
    assert store.list("nobody") == []
    assert len(store.list("ana", limit=1)) == 1
    # One person's ids open nothing in another's library.
    assert store.get("ben", first) is None
    assert store.read("ben", first, "song.mid") is None
    assert store.write("ben", first, {"song.mid": b"x"}) is False
    assert store.update("ben", first, {"title": "Mine now"}) is False
    assert store.delete("ben", first) is False
    assert store.get("ana", first)["title"] == "One"


def test_unknown_file_names_are_never_stored(store):
    job_id = str(uuid.uuid4())
    saved = store.save("ana", job_id, {"title": "x"}, {**FILES, "evil.sh": b"rm -rf /"})
    assert "evil.sh" not in saved["files"]
    assert store.read("ana", job_id, "evil.sh") is None


# ---------------------------------------------------------------------------
# When Google has trouble
# ---------------------------------------------------------------------------

ASKS = {
    "save": lambda store: store.save("ana", "2", {"title": "Another"}, FILES),
    "list": lambda store: store.list("ana"),
    "get": lambda store: store.get("ana", "1"),
    "read": lambda store: store.read("ana", "1", "song.mid"),
    "write": lambda store: store.write("ana", "1", {"song.mid": b"MThd2"}),
    "update": lambda store: store.update("ana", "1", {"title": "x"}),
    "delete": lambda store: store.delete("ana", "1"),
    "connect": lambda store: store.connect(),
}


@pytest.mark.parametrize("part, asks", [
    ("_db", ["save", "list", "get", "write", "update", "delete", "connect"]),
    ("_bucket", ["save", "read", "write", "delete", "connect"])], ids=["Firestore", "the bucket"])
def test_trouble_is_said_and_never_taken_for_an_empty_library(monkeypatch, part, asks):
    store = storage.CloudStore(FakeFirestore(), FakeBucket())
    store.save("ana", "1", {"title": "Nocturne"}, FILES)
    with monkeypatch.context() as patch:
        patch.setattr(store, part, OutOfReach())
        for name in asks:
            with pytest.raises(LibraryUnavailable, match="try again in a minute"):
                ASKS[name](store)
    # Even one that was to be deleted is still in the list, so that it can be tried again.
    assert [job["title"] for job in store.list("ana")] == ["Nocturne"]
    assert store.delete("ana", "1") is True
    assert store.list("ana") == []


def test_what_was_only_half_saved_can_be_taken_out(monkeypatch):
    store = storage.CloudStore(FakeFirestore(), FakeBucket())
    with monkeypatch.context() as patch:
        patch.setattr(store, "_db", OutOfReach())
        with pytest.raises(LibraryUnavailable):
            store.save("ana", "1", {"title": "Nocturne"}, FILES)
    assert store.list("ana") == [] and store._bucket.objects
    assert store.delete("ana", "1") is False
    assert store._bucket.objects == {}


@pytest.fixture()
def bucket(monkeypatch):
    """Google's own client with a bucket on this computer: ``trouble`` is what it says before it does as it is told."""
    from google.auth.credentials import AnonymousCredentials
    from google.cloud import storage as files

    class Bucket(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        trouble, asked = [], []

        def do_GET(self):
            self.asked.append(self.path)
            trouble = self.trouble.pop(0) if self.trouble else None
            if trouble == "silence":
                time.sleep(1.5)
            if trouble in ("silence", "broken"):
                self.close_connection = True
                return
            there = "song.mid" in self.path
            self.send_response(trouble or (200 if there else 404))
            self.send_header("Content-Length", "4")
            self.end_headers()
            self.wfile.write(b"MThd")

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Bucket) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        client = files.Client(project="demo", credentials=AnonymousCredentials(),
                              client_options={"api_endpoint": f"http://127.0.0.1:{server.server_port}"})
        Bucket.songs = client.bucket("songs")
        yield Bucket
        server.shutdown()


@pytest.mark.parametrize("trouble", [429, 500, 502, 503, 504, "broken", "silence"])
def test_one_bad_answer_does_not_make_a_song_look_old(bucket, monkeypatch, trouble):
    """The bucket's client has errors of its own, so this takes the real one: they have to be known to be tried again."""
    monkeypatch.setattr(storage, "PATIENCE_SECONDS", 1)
    store = storage.CloudStore(FakeFirestore(), bucket.songs)
    bucket.trouble[:] = [trouble]
    if trouble != "silence":                            # after that, the time is up
        assert store.read("ana", "1", "song.mid") == b"MThd"
        assert len(bucket.asked) == 2
    bucket.trouble[:] = [trouble] * 100
    with pytest.raises(LibraryUnavailable):
        store.read("ana", "1", "song.mid")
    bucket.trouble.clear()
    assert store.read("ana", "1", "transcription.json") is None         # the bucket says so, and only then


def test_file_names_are_made_safe():
    assert storage.sanitize_filename('  a/b\\c:d*e?"f<g>h|i  ') == "abcdefghi"
    assert storage.sanitize_filename("") != ""
    assert len(storage.sanitize_filename("x" * 500)) <= 120


# ---------------------------------------------------------------------------
# Opening it
# ---------------------------------------------------------------------------

class _Google:
    """Stands in for the two modules of Firebase that open the cloud."""

    def __init__(self):
        self.reachable = True
        self.asked = 0

    def client(self):
        self.asked += 1
        time.sleep(0.05)                                # long enough for a second request to come along
        if not self.reachable:
            raise ConnectionError("Google can't be reached")
        return FakeFirestore()

    def bucket(self, name):
        return FakeBucket()


@pytest.fixture()
def google(monkeypatch):
    google = _Google()
    monkeypatch.setenv("GCS_BUCKET", "songs")
    monkeypatch.setattr(storage, "firestore", google)
    monkeypatch.setattr(storage, "buckets", google)
    monkeypatch.setattr(storage, "_store", None)
    return google


def test_requests_that_come_together_open_the_library_once(google):
    stores = []
    requests = [threading.Thread(target=lambda: stores.append(storage.get_store())) for _ in range(4)]
    for request in requests:
        request.start()
    for request in requests:
        request.join()
    assert google.asked == 1
    assert len(stores) == 4 and len(set(map(id, stores))) == 1
    assert stores[0].persistent


def test_the_disk_of_an_instance_is_no_substitute_for_the_cloud(google, caplog):
    """The library would look empty, and what is put there is gone with the instance."""
    google.reachable = False
    with pytest.raises(LibraryUnavailable):
        storage.connect()                               # the warm-up hears it …
    with pytest.raises(LibraryUnavailable, match="can't be reached at the moment"):
        storage.get_store()                             # … and so do people
    assert "Google can't be reached" in caplog.text     # and the log says why
    google.reachable = True
    assert storage.get_store().persistent               # it is tried again right away
    storage.connect()
    assert storage.get_store().list("nobody") == []     # connecting leaves nothing behind


def test_who_waits_for_a_failure_does_not_try_once_more(google, monkeypatch):
    """Each try may take a while. If everybody in the line had to see for themselves, the last one would wait very long."""
    together = threading.Semaphore(0)

    class Line:
        lock = threading.Lock()

        def __enter__(self):
            together.release()
            self.lock.acquire()

        def __exit__(self, *_):
            self.lock.release()

    def client():
        google.asked += 1
        for _ in range(4):
            assert together.acquire(timeout=60)
        raise ConnectionError("Google can't be reached")

    def ask():
        with pytest.raises(LibraryUnavailable):
            storage.get_store()
        told.append(True)

    told = []
    monkeypatch.setattr(storage, "_opening", Line())
    monkeypatch.setattr(google, "client", client)
    requests = [threading.Thread(target=ask) for _ in range(4)]
    for request in requests:
        request.start()
    for request in requests:
        request.join()
    assert (len(told), google.asked) == (4, 1)
