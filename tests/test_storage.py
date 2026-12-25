"""Both library backends, held to the same behaviour.

The cloud backend runs against small in-memory stand-ins for Firestore and
Cloud Storage. They copy the two behaviours that are easy to trip over: a dot
in an ``update()`` key is a path separator, and reading a blob that does not
exist raises. And they insist on being told how long to try whatever is read.
"""

from __future__ import annotations

import copy
import threading
import time
import uuid

import pytest

from src import storage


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

    def set(self, data: dict):
        self._table[self.id] = copy.deepcopy(data)

    def update(self, fields: dict):
        if self.id not in self._table:
            raise KeyError("No document to update")
        for path, value in fields.items():
            node = self._table[self.id]
            *parents, leaf = path.split(".")          # as Firestore does
            for part in parents:
                node = node.setdefault(part, {})
            node[leaf] = copy.deepcopy(value)

    def delete(self):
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

    def upload_from_string(self, data, content_type=None):
        self._objects[self._path] = (bytes(data), content_type)

    def download_as_bytes(self, *, timeout, retry):
        return self._objects[self._path][0]            # KeyError stands in for NotFound

    def exists(self, *, timeout, retry):
        return self._path in self._objects

    def delete(self):
        del self._objects[self._path]


class FakeBucket:
    def __init__(self):
        self.objects: dict = {}

    def blob(self, path: str) -> _Blob:
        return _Blob(self.objects, path)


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
    monkeypatch.setattr(storage, "_try_again_at", 0.0)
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


def test_a_failure_to_open_the_library_is_not_for_good(google, monkeypatch, caplog):
    google.reachable = False
    with pytest.raises(ConnectionError):
        storage.connect()                               # the warm-up says so …
    assert "can't be reached" in caplog.text
    assert not storage.get_store().persistent           # … and people make do with the disk
    google.reachable = True
    assert not storage.get_store().persistent           # doesn't ask again with every request
    assert google.asked == 1
    monkeypatch.setattr(storage, "_try_again_at", time.monotonic())
    storage.connect()
    assert storage.get_store().persistent
    assert storage.get_store().list("nobody") == []     # connecting leaves nothing behind
