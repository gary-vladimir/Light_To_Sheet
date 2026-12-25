"""The web API, driven in-process: upload, transcribe, library, re-notate."""

from __future__ import annotations

import io
import json
import os
import shlex
import threading
import time
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

os.environ["DEBUG"] = "1"           # no sign-in, local library
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VIDEO = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64        # looks like one from outside


@pytest.fixture()
def client(tmp_path, monkeypatch):
    import app as web
    from src import storage

    monkeypatch.setattr(storage, "_store", storage.LocalStore(str(tmp_path / "library")))
    monkeypatch.setattr(web, "WORK_DIR", str(tmp_path / "work"))
    os.makedirs(web.WORK_DIR, exist_ok=True)
    return web.app.test_client()


def _upload(client, path, chunk=256 * 1024):
    size = os.path.getsize(path)
    upload = client.post("/api/uploads", json={"filename": "My Song.mp4", "size": size}).get_json()
    offset = 0
    with open(path, "rb") as f:
        while data := f.read(chunk):
            r = client.put(f"/api/uploads/{upload['upload_id']}?offset={offset}", data=data)
            assert r.status_code == 200
            offset += len(data)
    assert r.get_json()["complete"]
    return upload["upload_id"]


def _events(response):
    return [json.loads(line) for line in response.get_data(as_text=True).splitlines() if line.strip()]


def test_config(client):
    config = client.get("/api/config").get_json()
    assert config["auth"] is False
    assert config["max_upload_bytes"] > config["chunk_bytes"] > 0


def test_whole_journey(client, videos):
    path, truth = videos["synthesia"]
    upload_id = _upload(client, path)

    response = client.post("/api/process", json={"upload_id": upload_id})
    assert response.status_code == 200
    events = _events(response)
    assert events[0]["event"] == "started"
    stages = [e["stage"] for e in events if e["event"] == "progress"]
    assert stages.index("survey") < stages.index("roll") < stages.index("notes") < stages.index("music")
    assert events[-1]["event"] == "done"

    job = events[-1]["job"]
    job_id = job["job_id"]
    assert job["title"] == "My Song"
    assert set(job["files"]) == {"transcription.json", "sheet.musicxml", "song.mid", "roll.jpg", "keyboard.jpg"}
    assert abs(job["transcription"]["summary"]["notes"] - len(truth)) <= 2
    assert client.get(f"/api/jobs/{job_id}").get_json()["transcription"] == job["transcription"]
    score = client.get(f"/api/jobs/{job_id}/files/sheet.musicxml")
    assert score.headers["Score-Version"] == job["transcription"]["score_version"]

    # It is in the library, with what a list row needs.
    listed = client.get("/api/jobs").get_json()["jobs"]
    assert [j["job_id"] for j in listed] == [job_id]
    assert listed[0]["summary"]["notes"] == job["transcription"]["summary"]["notes"]

    # Rename and re-notate in one go.
    patched = client.patch(f"/api/jobs/{job_id}", json={
        "title": "Étude & Co", "settings": {"time_signature": "3/4", "transpose": -12},
    }).get_json()
    assert patched["title"] == "Étude & Co"
    assert patched["transcription"]["music"]["time_signature_name"] == "3/4"
    assert patched["transcription"]["settings"]["transpose"] == -12
    xml = client.get(f"/api/jobs/{job_id}/files/sheet.musicxml").get_data(as_text=True)
    assert "<beats>3</beats>" in xml and "Étude &amp; Co" in xml

    # Files download under the song's name.
    midi = client.get(f"/api/jobs/{job_id}/files/song.mid?download=1")
    assert midi.data[:4] == b"MThd"
    assert "attachment" in midi.headers["Content-Disposition"]
    assert client.get(f"/api/jobs/{job_id}/files/roll.jpg").data[:2] == b"\xff\xd8"

    assert client.delete(f"/api/jobs/{job_id}").get_json() == {"ok": True}
    assert client.get(f"/api/jobs/{job_id}").status_code == 404
    assert client.get("/api/jobs").get_json()["jobs"] == []


def test_what_arrived_before_the_connection_broke_is_kept(client):
    upload = client.post("/api/uploads", json={"filename": "a.mp4", "size": 10}).get_json()
    url = f"/api/uploads/{upload['upload_id']}"
    assert client.get(url).get_json() == {"received": 0}
    client.put(f"{url}?offset=0", input_stream=io.BytesIO(b"1234567"), content_length=10)       # three are missing
    assert client.get(url).get_json() == {"received": 7}
    assert client.put(f"{url}?offset=7", data=b"890").get_json() == {"received": 10, "complete": True}


def _put_slowly(client, url, first, meanwhile, second):
    """Send a chunk whose second half comes only after something else has happened."""
    class Body:
        parts = [first, second, b""]

        def read(self, size):
            if len(self.parts) == 2:
                meanwhile()
            return self.parts.pop(0)

    return client.put(url, environ_overrides={"wsgi.input": Body(), "CONTENT_LENGTH": str(len(first + second))})


def test_only_one_request_at_a_time_adds_to_an_upload(client):
    """A connection may be dead for long before the server knows it. The next one doesn't wait for that."""
    upload = client.post("/api/uploads", json={"filename": "a.mp4", "size": 6}).get_json()
    url = f"/api/uploads/{upload['upload_id']}"

    def go_on():
        assert client.put(f"{url}?offset=2", data=b"cdef").get_json()["complete"] is True

    late = _put_slowly(client, f"{url}?offset=0", b"ab", go_on, b"cd")
    assert late.status_code == 409 and late.get_json() == {"received": 6}


def test_an_upload_called_off_halfway_leaves_nothing(client):
    import app as web

    upload = client.post("/api/uploads", json={"filename": "a.mp4", "size": 6}).get_json()
    url = f"/api/uploads/{upload['upload_id']}"

    def call_off():
        assert client.delete(url).status_code == 200

    assert _put_slowly(client, f"{url}?offset=0", b"ab", call_off, b"cd").get_json()["error_type"] == "upload_gone"
    assert client.get(url).get_json()["error_type"] == "upload_gone"
    assert os.listdir(web.WORK_DIR) == []


def test_upload_resumes_from_where_the_server_is(client):
    upload = client.post("/api/uploads", json={"filename": "a.mp4", "size": 10}).get_json()
    url = f"/api/uploads/{upload['upload_id']}"
    assert client.put(f"{url}?offset=0", data=b"12345").get_json()["received"] == 5
    wrong = client.put(f"{url}?offset=0", data=b"12345")          # sent twice
    assert wrong.status_code == 409 and wrong.get_json()["received"] == 5
    assert client.put(f"{url}?offset=5", data=b"678901").status_code == 400   # too much
    assert client.put(f"{url}?offset=5", data=b"67890").get_json()["complete"] is True


def test_requests_that_make_no_sense_are_refused(client):
    assert client.post("/api/process", json={}).status_code == 400
    assert client.post("/api/process", json={"upload_id": "nope"}).status_code == 400
    assert client.post("/api/uploads", json={"filename": "x", "size": 10 ** 12}).status_code == 400
    assert client.get("/api/jobs/not-a-uuid").status_code == 400
    assert client.get("/api/jobs/00000000-0000-0000-0000-000000000000").status_code == 404
    not_video = client.post("/api/process", data={"video_file": (io.BytesIO(b"plain text, not a video"), "x.mp4")})
    assert not_video.status_code == 400
    assert "video" in not_video.get_json()["error"]


def test_a_video_without_a_keyboard_ends_in_a_clear_error(client, tmp_path):
    import subprocess

    path = str(tmp_path / "noise.mp4")
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=4:size=320x240:rate=24",
         "-pix_fmt", "yuv420p", path], check=True)
    events = _events(client.post("/api/process", json={"upload_id": _upload(client, path)}))
    assert events[-1]["event"] == "error"
    assert events[-1]["error_type"] == "no_keyboard"
    assert client.get("/api/jobs").get_json()["jobs"] == []


# ---------------------------------------------------------------------------
# Checking the keyboard before transcribing
# ---------------------------------------------------------------------------

def test_a_video_is_looked_at_aligned_and_transcribed(client, videos):
    path, truth = videos["tilted"]
    upload_id = _upload(client, path)
    events = _events(client.post("/api/inspect", json={"upload_id": upload_id}))
    assert events[-1]["event"] == "done"
    seen = events[-1]["inspection"]
    assert seen["upload_id"] == upload_id and seen["title"] == "My Song" and seen["has_plate"]
    assert (seen["width"], seen["height"]) == (854, 480)
    alignment = seen["found"]["alignment"]
    assert abs(alignment["tilt"] + 3) <= 0.3

    url = f"/api/uploads/{upload_id}"
    for query in ("t=2.5", "t=9999", "plate=1"):
        picture = client.get(f"{url}/frame?{query}")
        assert picture.status_code == 200 and picture.data[:2] == b"\xff\xd8", query
    assert client.get(f"{url}/frame?t=soon").status_code == 400

    again = client.post(f"{url}/detect", json={"tilt": -3}).get_json()["found"]
    assert again["n_white"] == seen["found"]["n_white"]
    assert client.post(f"{url}/detect", json={"tilt": 90}).status_code == 400
    assert client.post(f"{url}/detect", json={"tilt": "a lot"}).status_code == 400

    # A mistake in the alignment is told at once, and the video stays for another try.
    wrong = client.post("/api/process", json={"upload_id": upload_id, "alignment": {**alignment, "low": 37}})
    assert wrong.status_code == 400
    events = _events(client.post("/api/process", json={
        "upload_id": upload_id, "alignment": alignment, "trim_start": "2", "trim_end": ""}))
    assert events[-1]["event"] == "done", events[-1]
    doc = events[-1]["job"]["transcription"]
    assert doc["aligned_by_hand"] and doc["alignment"]["low"] == alignment["low"]
    assert abs(doc["summary"]["notes"] - sum(n.start >= 2 for n in truth)) <= 3

    # Done with: the video is gone, and that is said in a way the page can act on.
    gone = client.post("/api/process", json={"upload_id": upload_id})
    assert gone.status_code == 400 and gone.get_json()["error_type"] == "upload_gone"
    assert client.get(f"{url}/frame?t=1").status_code == 400


def test_a_failed_video_can_be_tried_again_or_let_go(client, tmp_path):
    import subprocess

    import app as web

    path = str(tmp_path / "card.mp4")
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=6:size=640x360:rate=24",
         "-pix_fmt", "yuv420p", path], check=True)
    upload_id = _upload(client, path)
    seen = _events(client.post("/api/inspect", json={"upload_id": upload_id}))[-1]["inspection"]
    assert seen["found"] is None
    failed = _events(client.post("/api/process", json={"upload_id": upload_id}))[-1]
    assert failed["error_type"] == "no_keyboard"
    assert client.get(f"/api/uploads/{upload_id}/frame?t=1").status_code == 200
    assert client.delete(f"/api/uploads/{upload_id}").status_code == 200
    assert not os.path.exists(os.path.join(web.WORK_DIR, upload_id))


# ---------------------------------------------------------------------------
# Corrections, upgrades, cancelling
# ---------------------------------------------------------------------------

def _saved_song(uid="local-dev", version=None):
    """Put a small song straight into the library; returns its job id."""
    import uuid

    from src import storage
    from src.pipeline import reinterpret
    from tests.synth import as_notes, demo_song

    notes = as_notes(demo_song(seconds=16, bpm=100))
    document = {"title": "Demo", "detected": [n.to_dict() for n in notes], "settings": {}}
    result = reinterpret(document)
    document = result.document
    if version is not None:                      # as an earlier release would have left it
        document = {**document, "version": version, "notes": [
            {k: v for k, v in n.items() if k != "id"} for n in document["notes"]]}
        document.pop("edits", None)
    job_id = str(uuid.uuid4())
    storage.get_store().save(uid, job_id, {"title": "Demo"}, {
        "transcription.json": json.dumps(document).encode(),
        "sheet.musicxml": b"<stale/>" if version is not None else result.musicxml.encode(),
        "song.mid": result.midi,
    })
    return job_id


def test_notes_can_be_corrected(client):
    job_id = _saved_song()
    before = client.get(f"/api/jobs/{job_id}").get_json()["transcription"]
    notes = before["notes"]
    assert [n["id"] for n in notes] == list(range(len(notes)))
    victim, moved = notes[3], notes[5]
    other_hand = "L" if moved["hand"] == "R" else "R"

    after = client.patch(f"/api/jobs/{job_id}", json={"edits": {
        "deleted": [victim["id"]], "hands": {str(moved["id"]): other_hand},
    }}).get_json()["transcription"]
    by_id = {n["id"]: n for n in after["notes"]}
    assert victim["id"] not in by_id and len(by_id) == len(notes) - 1
    assert by_id[moved["id"]]["hand"] == other_hand
    assert {name: part for name, part in after["edits"].items() if part} == {
        "deleted": [victim["id"]], "hands": {str(moved["id"]): other_hand}}
    assert after["summary"]["notes"] == len(notes) - 1
    assert len(after["detected"]) == len(notes)              # the original reading is kept

    # Corrections survive a change of settings, and can be taken back.
    again = client.patch(f"/api/jobs/{job_id}", json={"settings": {"transpose": 12}}).get_json()["transcription"]
    assert again["edits"] == after["edits"] and len(again["notes"]) == len(notes) - 1
    undone = client.patch(f"/api/jobs/{job_id}", json={"edits": {}}).get_json()["transcription"]
    assert len(undone["notes"]) == len(notes) and undone["settings"]["transpose"] == 12

    listed = client.get("/api/jobs").get_json()["jobs"][0]
    assert listed["summary"]["notes"] == len(notes)


@pytest.mark.parametrize("first, last, lines, seconds", [
    (4.0, 60.0, [4.1, 6.1], 57),         # from 3.6 to 60.8: a moment before the first note until the last has faded
    (4.0, 60.0, [2.0, 4.0], 59),         # it begins with a rest: from 1.6
    (0.2, 60.0, [], 60),                 # not before the video
    (None, None, [], None),
])
def test_the_list_gives_a_song_the_length_that_the_player_shows(first, last, lines, seconds):
    import app as web

    document = {"music": {"measure_times": lines}, "summary": {"notes": 3, "first_note": first, "last_note": last}}
    assert web._summary_for_card(document)["seconds"] == seconds


@pytest.mark.parametrize("edits", [
    {"deleted": [10 ** 6]}, {"deleted": ["x"]}, {"hands": {"0": "both"}}, {"hands": [1]}, "nope",
])
def test_corrections_that_make_no_sense_are_refused(client, edits):
    job_id = _saved_song()
    assert client.patch(f"/api/jobs/{job_id}", json={"edits": edits}).status_code == 400


def test_every_note_cannot_be_removed(client):
    job_id = _saved_song()
    count = len(client.get(f"/api/jobs/{job_id}").get_json()["transcription"]["notes"])
    response = client.patch(f"/api/jobs/{job_id}", json={"edits": {"deleted": list(range(count))}})
    assert response.status_code == 400
    assert len(client.get(f"/api/jobs/{job_id}").get_json()["transcription"]["notes"]) == count


def test_songs_from_an_earlier_release_are_brought_up_to_date(client):
    from src.pipeline import FORMAT_VERSION

    job_id = _saved_song(version=2)
    document = client.get(f"/api/jobs/{job_id}").get_json()["transcription"]
    assert document["version"] == FORMAT_VERSION
    assert all("id" in n for n in document["notes"])
    assert "alternatives" in document["music"]
    # The score on disk was rewritten along with the document.
    xml = client.get(f"/api/jobs/{job_id}/files/sheet.musicxml").get_data(as_text=True)
    assert "<score-partwise" in xml


# ---------------------------------------------------------------------------
# When the library can't be reached
# ---------------------------------------------------------------------------

@pytest.fixture()
def cloud(client, monkeypatch):
    """The library in the cloud. ``cloud("_db", "_bucket")`` takes these parts of it out of reach, ``cloud()`` brings them back."""
    from src import storage
    from tests.test_storage import FakeBucket, FakeFirestore, OutOfReach

    store = storage.CloudStore(FakeFirestore(), FakeBucket())
    monkeypatch.setattr(storage, "_store", store)
    real = {part: getattr(store, part) for part in ("_db", "_bucket")}

    def out_of_reach(*parts):
        for part in real:
            setattr(store, part, OutOfReach() if part in parts else real[part])

    out_of_reach.files = real["_bucket"].objects
    return out_of_reach


@pytest.mark.parametrize("parts", [("_bucket",), ("_db", "_bucket"), ()], ids=["no bucket", "nothing at all", "can't be opened"])
def test_a_library_out_of_reach_is_not_an_empty_one(client, cloud, monkeypatch, parts):
    """If a song looked old or gone, the page would throw away the corrections that it hasn't saved yet."""
    from src import storage
    from src.errors import LibraryUnavailable

    job_id = _saved_song()
    song = f"/api/jobs/{job_id}"
    before = client.get(song).get_json()
    asks = [
        lambda: client.get(song),
        lambda: client.get(f"{song}/files/sheet.musicxml"),
        lambda: client.patch(song, json={"edits": {"deleted": [1]}}),
        lambda: client.patch(song, json={"title": "Another"}),
        lambda: client.delete(song),
    ]
    if parts != ("_bucket",):                           # those ask for no files
        asks += [lambda: client.get("/api/jobs"), lambda: client.post("/api/process", json={"work_id": job_id, "after": 3})]

    def cannot_be_opened():
        raise LibraryUnavailable()

    with monkeypatch.context() as patch:
        cloud(*parts)
        if not parts:
            patch.setattr(storage, "get_store", cannot_be_opened)
        for ask in asks:
            answer = ask()
            assert (answer.status_code, answer.get_json()) == (503, {
                "error_type": "unavailable",
                "error": "Your library can't be reached at the moment. Please try again in a minute."})
    cloud()
    assert client.get(song).get_json() == before
    assert client.patch(song, json={"edits": {"deleted": [1]}}).status_code == 200


@pytest.fixture()
def before_saving(monkeypatch):
    """``with before_saving(name, first)``: ``first()`` is called whenever this file is about to be saved in the cloud."""
    from tests.test_storage import _Blob

    upload = _Blob.upload_from_string

    @contextmanager
    def patched(name, first):
        def upload_from_string(blob, *args, **kwargs):
            if blob._path.endswith("/" + name):
                first()
            upload(blob, *args, **kwargs)

        with monkeypatch.context() as patch:
            patch.setattr(_Blob, "upload_from_string", upload_from_string)
            yield

    return patched


def _fail():
    from google.api_core.exceptions import ServiceUnavailable

    raise ServiceUnavailable("Try again later")


@pytest.mark.parametrize("name", ["transcription.json", "sheet.musicxml", "song.mid"])
def test_a_song_that_is_only_half_written_is_put_right_the_next_time(client, cloud, before_saving, name):
    from src.pipeline import FORMAT_VERSION

    job_id = _saved_song(version=2)                     # opening it brings it up to date
    cloud.files[f"users/local-dev/jobs/{job_id}/song.mid"] = b"stale", "audio/midi"
    with before_saving(name, _fail):
        assert client.get(f"/api/jobs/{job_id}").status_code == 503
    assert client.get(f"/api/jobs/{job_id}").get_json()["transcription"]["version"] == FORMAT_VERSION
    assert b"<score-partwise" in client.get(f"/api/jobs/{job_id}/files/sheet.musicxml").data
    assert client.get(f"/api/jobs/{job_id}/files/song.mid").data.startswith(b"MThd")


@pytest.mark.parametrize("name", ["transcription.json", "sheet.musicxml", "song.mid"])
def test_a_change_that_was_only_half_saved_does_not_stay_in_the_score(client, cloud, before_saving, name):
    song = f"/api/jobs/{_saved_song()}"
    files = [f"{song}/files/{name}" for name in ("sheet.musicxml", "song.mid")]
    before, as_they_were = client.get(song).get_json(), [client.get(file).data for file in files]
    with before_saving(name, _fail):
        assert client.patch(song, json={"settings": {"time_signature": "3/4", "transpose": 5}}).status_code == 503
    assert client.get(song).get_json() == before
    own = before["transcription"]["score_version"]
    assert client.get(f"{files[0]}?version={own}").headers["Score-Version"] == own
    assert [client.get(file).data for file in files] == as_they_were
    assert client.get(song).get_json() == before


def test_a_change_that_is_just_being_saved_is_not_taken_for_half_saved(client, cloud, before_saving):
    """The score is the new one already, the song isn't yet: whoever asks for the score then has to wait."""
    import app as web

    job_id = _saved_song()
    song, answers = f"/api/jobs/{job_id}", []
    own = client.get(song).get_json()["transcription"]["score_version"]
    asks = threading.Thread(target=lambda: answers.append(
        web.app.test_client().get(f"{song}/files/sheet.musicxml?version={own}")))

    def meanwhile():
        asks.start()
        _until(lambda: web._lines["local-dev", job_id].length == 2)

    with before_saving("transcription.json", meanwhile):
        changed = client.patch(song, json={"settings": {"time_signature": "3/4"}}).get_json()["transcription"]
        asks.join(10)
    assert changed["score_version"] != own
    assert [answer.headers["Score-Version"] for answer in answers] == [changed["score_version"]]
    assert client.get(song).get_json()["transcription"] == changed


@pytest.mark.parametrize("how", [{}, {"version": 2}])
def test_whoever_no_longer_waits_for_a_change_writes_nothing(client, cloud, before_saving, monkeypatch, how):
    """To them a change that takes long looks half saved, or not brought up to date. Putting that right would undo it."""
    import app as web
    from src.pipeline import FORMAT_VERSION

    monkeypatch.setattr(web, "PATIENCE_SECONDS", 0.1)
    song, answers, stored = f"/api/jobs/{_saved_song(**how)}", [], []

    def meanwhile():
        if not stored:
            stored.append(dict(cloud.files))
            answers.append(client.get(song))
            own = answers[0].get_json()["transcription"]["score_version"]
            answers.append(client.get(f"{song}/files/sheet.musicxml?version={own}"))
            stored.append(dict(cloud.files))

    with before_saving("transcription.json", meanwhile):
        changed = client.patch(song, json={"settings": {"time_signature": "3/4"}}).get_json()["transcription"]
    assert [answer.status_code for answer in answers] == [200, 200]
    assert answers[0].get_json()["transcription"]["version"] == FORMAT_VERSION
    assert stored[0] == stored[1]
    assert client.get(song).get_json()["transcription"] == changed


def test_a_song_without_a_score_does_not_blame_what_was_asked_for(client):
    """The page takes back what makes no sense, so that is only said when it is so."""
    from src import storage

    job_id = "12345678-1234-4123-8123-123456789abc"
    storage.get_store().save("local-dev", job_id, {"title": "From the first version"}, {"piano.csv": b"1,2"})
    for what in ({"edits": {}}, {"settings": {}}):
        answer = client.patch(f"/api/jobs/{job_id}", json=what)
        assert (answer.status_code, answer.get_json()["error_type"]) == (409, "no_score")
        assert "Run the video again" in answer.get_json()["error"]
    assert client.patch(f"/api/jobs/{job_id}", json={"title": "Renamed"}).get_json()["title"] == "Renamed"


# ---------------------------------------------------------------------------
# When the connection breaks in the middle of a transcription
# ---------------------------------------------------------------------------

@pytest.fixture()
def reading(client, monkeypatch):
    """A video that is being read until ``finish`` is set; ``steps`` is how often it got on, ``told`` what it was asked."""
    import app as web

    upload = client.post("/api/uploads", json={"filename": "Song.mp4", "size": len(VIDEO)}).get_json()["upload_id"]
    client.put(f"/api/uploads/{upload}?offset=0", data=VIDEO)
    song = SimpleNamespace(web=web, upload=upload, finish=threading.Event(), steps=0, runs=0,
                           ask={"upload_id": upload, "work_id": "12345678-1234-4123-8123-123456789abc"})

    def transcribe(path, progress=None, **told):
        song.told = told
        song.runs += 1
        finish = song.finish
        while not finish.wait(0.01):
            progress("roll", 0.5, "Reading the falling notes")
            song.steps += 1
        return SimpleNamespace(document={"summary": {"notes": 1}, "engine": {}}, musicxml="<score/>", midi=b"MThd",
                               roll_jpeg=None, keyboard_jpeg=None, title="Song")

    monkeypatch.setattr(web.pipeline, "transcribe", transcribe)
    monkeypatch.setattr(web, "works", web.Works())
    yield song
    song.finish.set()


def _some_events(response, number):
    """The first events of a stream, which then breaks off."""
    events = []
    for part in response.response:
        events += [json.loads(line) for line in part.splitlines()]
        if len(events) >= number:
            break
    response.close()
    return events


def _until(true):
    for _ in range(1000):
        if true():
            return
        time.sleep(0.01)
    raise AssertionError("waited in vain")


def test_work_goes_on_when_nobody_is_listening(client, reading):
    first = _some_events(client.post("/api/process", json=reading.ask, buffered=False), 3)
    assert first[0] == {"event": "started", "job_id": reading.ask["work_id"]}
    before = reading.steps
    _until(lambda: reading.steps > before + 5)
    reading.finish.set()
    # Asked for again it goes on where it broke off, and isn't done a second time.
    more = _events(client.post("/api/process", json={**reading.ask, "after": len(first)}))
    assert more[0]["event"] == "progress" and more[-1]["event"] == "done"
    assert more[-1]["job"]["job_id"] == reading.ask["work_id"] and more[-1]["job"]["title"] == "Song"
    assert reading.runs == 1


def test_a_song_that_was_finished_long_ago_is_found(client, reading):
    _some_events(client.post("/api/process", json=reading.ask, buffered=False), 1)
    reading.finish.set()
    _until(lambda: client.get("/api/jobs").get_json()["jobs"])
    reading.web.works = reading.web.Works()                      # by now the server has forgotten the work
    found = _events(client.post("/api/process", json={**reading.ask, "after": 1}))
    assert [event["event"] for event in found] == ["done"]
    assert found[0]["job"] == client.get(f"/api/jobs/{reading.ask['work_id']}").get_json()
    assert reading.runs == 1


def test_a_server_that_was_started_anew_begins_again(client, reading):
    _some_events(client.post("/api/process", json=reading.ask, buffered=False), 5)
    lost, reading.web.works = reading.web.works, reading.web.Works()
    lost.stop(reading.upload, "local-dev")                       # the first run never comes to an end
    _until(lambda: lost.find(reading.ask["work_id"], "local-dev").ended)
    reading.finish.set()
    again = _events(client.post("/api/process", json={**reading.ask, "after": 5}))
    assert again[0]["event"] == "started" and again[-1]["event"] == "done"
    assert reading.runs == 2
    # Now its video is gone, as it would be on a new machine. The page sends it again.
    assert client.post("/api/process", json={"upload_id": reading.upload}).get_json()["error_type"] == "upload_gone"


def test_work_stops_when_its_video_is_deleted(client, reading):
    _some_events(client.post("/api/process", json=reading.ask, buffered=False), 2)
    assert client.delete(f"/api/uploads/{reading.upload}").get_json() == {"ok": True}
    last = _events(client.post("/api/process", json={**reading.ask, "after": 2}))[-1]
    assert (last["event"], last["error_type"]) == ("error", "stopped")
    assert client.get("/api/jobs").get_json()["jobs"] == []
    _until(lambda: os.listdir(reading.web.WORK_DIR) == [])


def test_a_video_waits_for_its_turn_and_people_hear_for_how_many(client, reading, monkeypatch):
    monkeypatch.setattr(reading.web, "_decoding", reading.web.Turns(1))
    reading.finish.set()
    with reading.web._decoding.turn(lambda: None):
        heard = _some_events(client.post("/api/process", json=reading.ask, buffered=False), 2)
        assert heard[1] == {"event": "waiting", "ahead": 1} and reading.runs == 0
    rest = _events(client.post("/api/process", json={**reading.ask, "after": 2}))
    assert rest[0] == {"event": "waiting", "ahead": 0} and rest[-1]["event"] == "done"


def test_a_video_that_waits_for_its_turn_can_be_called_off(client, reading, monkeypatch):
    monkeypatch.setattr(reading.web, "_decoding", reading.web.Turns(1))
    with reading.web._decoding.turn(lambda: None):
        _some_events(client.post("/api/process", json=reading.ask, buffered=False), 2)
        client.delete(f"/api/uploads/{reading.upload}")
        last = _events(client.post("/api/process", json={**reading.ask, "after": 2}))[-1]
    assert last["error_type"] == "stopped" and reading.runs == 0


def test_a_song_called_off_while_it_is_being_saved_is_not_kept(client, reading, monkeypatch):
    from src import storage

    store = storage.get_store()
    save = store.save

    def and_cancel(*song):
        job = save(*song)
        assert client.delete(f"/api/uploads/{reading.upload}").get_json() == {"ok": True}
        return job

    monkeypatch.setattr(store, "save", and_cancel)
    reading.finish.set()
    last = _events(client.post("/api/process", json=reading.ask))[-1]
    assert (last["event"], last["error_type"]) == ("error", "stopped")
    assert client.get("/api/jobs").get_json()["jobs"] == []


def test_whoever_calls_a_song_off_too_late_is_told(client, reading):
    """It was finished while they pressed the button."""
    reading.finish.set()
    song = _events(client.post("/api/process", json=reading.ask))[-1]["job"]["job_id"]
    assert client.delete(f"/api/uploads/{reading.upload}").get_json() == {"ok": False, "job_id": song}
    assert [job["job_id"] for job in client.get("/api/jobs").get_json()["jobs"]] == [song]


def test_a_page_that_had_to_make_room_asks_without_driving_out_others(client, reading):
    crowded, ask = {"event": "ping", "crowded": True}, {**reading.ask, "after": 0}
    streams = [client.post("/api/process", json=ask, buffered=False) for _ in range(5)]
    for stream in streams:
        next(iter(stream.response))
    assert _some_events(streams[0], 2000)[-1] == crowded
    again = _some_events(client.post("/api/process", json={**ask, "crowded": True}, buffered=False), 2000)
    assert again[0]["event"] == "started" and again[-1] == crowded
    reading.finish.set()
    assert [_events(stream)[-1]["event"] for stream in streams[2:]] == ["done"] * 3, "the others hear it to the end"


def test_the_same_request_twice_at_once_is_done_once(client, reading, monkeypatch):
    """The connection breaks right at the start, and the page asks again while the first request is being prepared."""
    monkeypatch.setattr(reading.web.works, "find", lambda *_: None)             # neither knows of the other
    streams = [client.post("/api/process", json=reading.ask, buffered=False) for _ in range(2)]
    reading.finish.set()
    first, second = map(_events, streams)
    assert first == second and first[-1]["event"] == "done" and reading.runs == 1
    _until(lambda: os.listdir(reading.web.WORK_DIR) == [])


def test_a_link_sent_twice_at_once_is_fetched_once(client, monkeypatch):
    import app as web

    go, folders = threading.Event(), []

    def download(url, folder, *_):
        folders.append(folder)
        go.wait(10)
        path = os.path.join(folder, "download.mp4")
        with open(path, "wb") as f:
            f.write(VIDEO)
        return path, "A song", "abcdefghijk"

    monkeypatch.setattr(web, "works", web.Works())
    monkeypatch.setattr(web.works, "find", lambda *_: None)
    monkeypatch.setattr(web.downloader, "download_youtube_video", download)
    monkeypatch.setattr(web.inspection, "inspect_video", lambda path: ({"found": None}, None))
    ask = {"youtube_url": "https://youtu.be/abcdefghijk", "work_id": "12345678-1234-4123-8123-123456789abc"}
    streams = [client.post("/api/inspect", json=ask, buffered=False) for _ in range(2)]
    go.set()
    first, second = map(_events, streams)
    assert first == second and first[-1]["event"] == "done"
    video = first[-1]["inspection"]["upload_id"]
    assert folders == [os.path.join(web.WORK_DIR, video)] and os.listdir(web.WORK_DIR) == [video]


TROUBLE = "Your library can't be reached just now. Trying again."


def test_a_finished_song_waits_until_the_library_is_back(client, cloud, reading, monkeypatch):
    from src import storage

    store, tries = storage.get_store(), []
    save = store.save

    def unsteady(*args):
        tries.append(args)
        cloud(*[(), ("_bucket",), ("_db",), ("_db", "_bucket"), ()][len(tries)])
        return save(*args)

    monkeypatch.setattr(store, "save", unsteady)
    monkeypatch.setattr(reading.web, "SAVING_AGAIN", (0,) * 5)
    reading.finish.set()
    events = _events(client.post("/api/process", json=reading.ask))
    assert [e["message"] for e in events if e.get("stage") == "save"] == ["", TROUBLE, TROUBLE, TROUBLE]
    assert events[-1]["event"] == "done" and reading.runs == 1
    assert events[-1]["job"] == client.get(f"/api/jobs/{reading.ask['work_id']}").get_json()


def test_a_song_that_cannot_be_saved_is_given_up_with_a_word(client, cloud, reading, monkeypatch):
    monkeypatch.setattr(reading.web, "SAVING_AGAIN", (0, 0))
    cloud("_db")
    reading.finish.set()
    last = _events(client.post("/api/process", json=reading.ask))[-1]
    assert (last["event"], last["error_type"]) == ("error", "unavailable")
    assert last["error"].startswith("The song is finished, but it couldn't be saved")
    cloud()
    assert client.get("/api/jobs").get_json()["jobs"] == [] and cloud.files == {}, "nothing half-saved stays behind"
    # The video is still there, so it only takes another press of the button.
    again = _events(client.post("/api/process", json={"upload_id": reading.upload}))
    assert again[-1]["event"] == "done"


def test_a_song_that_waits_to_be_saved_can_be_called_off(client, cloud, reading, monkeypatch):
    monkeypatch.setattr(reading.web, "SAVING_AGAIN", (3600,))
    cloud("_db")
    reading.finish.set()
    heard = 0
    for part in client.post("/api/process", json=reading.ask, buffered=False).response:
        heard += len(part.splitlines())
        if TROUBLE in part.decode():
            break
    client.delete(f"/api/uploads/{reading.upload}")
    last = _events(client.post("/api/process", json={**reading.ask, "after": heard}))[-1]
    assert (last["event"], last["error_type"]) == ("error", "stopped")
    cloud()
    assert client.get("/api/jobs").get_json()["jobs"] == [] and cloud.files == {}


MEGABYTE = 1024 * 1024


@pytest.fixture()
def link(client, monkeypatch):
    """A link to a video that has as many bytes as ``size`` says, and is fetched as soon as it may ``go``."""
    import app as web

    link = SimpleNamespace(web=web, go=threading.Event(), fetched=[], size=len(VIDEO),
                           ask={"youtube_url": "https://youtu.be/abcdefghijk", "work_id": "12345678-1234-4123-8123-123456789abc"})

    def download(url, folder, arriving):
        link.go.wait(10)
        arriving(0, link.size)
        link.fetched.append(url)
        path = os.path.join(folder, "download.mp4")
        with open(path, "wb") as f:
            f.write(VIDEO)
        arriving(len(VIDEO), link.size)
        return path, "A song", "abcdefghijk"

    monkeypatch.setattr(web.downloader, "download_youtube_video", download)
    monkeypatch.setattr(web.inspection, "inspect_video", lambda path: ({"found": None}, None))
    monkeypatch.setattr(web, "works", web.Works())
    return link


def test_the_look_at_a_video_goes_on_too(client, link):
    """A link: the server fetches the video itself, which takes a while."""
    first = _some_events(client.post("/api/inspect", json=link.ask, buffered=False), 2)
    link.go.set()
    last = _events(client.post("/api/inspect", json={**link.ask, "after": len(first)}))[-1]
    assert last["inspection"]["upload_id"] == first[0]["upload_id"] and last["inspection"]["title"] == "A song"
    assert len(link.fetched) == 1


def test_a_link_can_be_transcribed_right_away(client, link, reading):
    link.go.set()
    reading.finish.set()
    events = _events(client.post("/api/process", json=link.ask))
    assert events[-1]["event"] == "done"
    assert (reading.told["title"], reading.told["source"]) == (
        "A song", {"source_type": "youtube", "source_url": "https://youtu.be/abcdefghijk", "video_id": "abcdefghijk"})
    _until(lambda: os.listdir(link.web.WORK_DIR) == [reading.upload])          # what was fetched is gone


def test_a_file_can_come_along_with_the_request(client, reading):
    reading.finish.set()
    events = _events(client.post("/api/process", data={"video_file": (io.BytesIO(VIDEO), "Für Elise.mp4")}))
    assert events[-1]["event"] == "done"
    assert (reading.told["title"], reading.told["source"]) == (
        "Für Elise", {"source_type": "upload", "source_filename": "Für Elise.mp4"})
    _until(lambda: os.listdir(reading.web.WORK_DIR) == [reading.upload])


# ---------------------------------------------------------------------------
# Room for videos
# ---------------------------------------------------------------------------

def _announce(client, megabytes):
    return client.post("/api/uploads", json={"filename": "x.mp4", "size": megabytes * MEGABYTE})


def _forget(web, upload_id, minutes):
    """Let a video lie there as if nobody had touched it for so long."""
    long_ago = time.time() - 60 * minutes
    os.utime(web._upload_dir(upload_id), (long_ago, long_ago))


def test_videos_that_were_left_behind_make_room_for_the_next_one(client):
    import app as web

    a, b, c = (_announce(client, 180).get_json()["upload_id"] for _ in range(3))
    for upload_id, minutes in ((a, 10), (b, 30), (c, 1)):
        _forget(web, upload_id, minutes)
    d = _announce(client, 200).get_json()["upload_id"]
    assert sorted(os.listdir(web.WORK_DIR)) == sorted([a, c, d]), "the longest forgotten one goes, and no more than needed"
    e = _announce(client, 150).get_json()["upload_id"]
    assert sorted(os.listdir(web.WORK_DIR)) == sorted([c, d, e])
    # The page of whoever comes back hears that, and sends the video once more.
    assert client.get(f"/api/uploads/{a}").get_json()["error_type"] == "upload_gone"


def test_when_there_is_no_room_people_are_told_to_come_back(client):
    import app as web

    kept = _announce(client, 400).get_json()["upload_id"]
    refused = _announce(client, 300)
    assert refused.status_code == 503 and refused.get_json()["error_type"] == "busy"
    assert "try again in a few minutes" in refused.get_json()["error"]
    assert os.listdir(web.WORK_DIR) == [kept]
    assert _announce(client, 200).status_code == 200


def test_two_are_read_at_once_only_if_the_videos_leave_memory_for_that(client, reading):
    with reading.web._decoding.turn(lambda: None):                                      # somebody else's is being read
        large = _announce(client, 320).get_json()["upload_id"]
        heard = _some_events(client.post("/api/process", json=reading.ask, buffered=False), 2)
        assert heard[1] == {"event": "waiting", "ahead": 1} and reading.runs == 0
        client.delete(f"/api/uploads/{large}")
        reading.finish.set()
        rest = _events(client.post("/api/process", json={**reading.ask, "after": 2}))
        assert rest[0] == {"event": "waiting", "ahead": 0} and rest[-1]["event"] == "done"


def test_a_video_on_a_slow_line_is_not_left_behind(client):
    """One piece of it may take minutes."""
    import app as web

    upload_id = _announce(client, 400).get_json()["upload_id"]
    _put_slowly(client, f"/api/uploads/{upload_id}?offset=0", b"1234", lambda: _forget(web, upload_id, 3), b"567")
    assert _announce(client, 300).get_json()["error_type"] == "busy"
    assert client.get(f"/api/uploads/{upload_id}").get_json() == {"received": 7}


def test_a_video_that_could_not_be_read_stays_for_another_try(client, reading, monkeypatch):
    """However long the first one took: people have only now heard how it went."""
    def in_vain(*_, **__):
        _forget(reading.web, reading.upload, 10)
        raise reading.web.TranscriptionError("No notes were found.")

    monkeypatch.setattr(reading.web.pipeline, "transcribe", in_vain)
    monkeypatch.setattr(reading.web, "ROOM_FOR_VIDEOS_BYTES", 500 * MEGABYTE)
    assert _events(client.post("/api/process", json=reading.ask))[-1]["error"] == "No notes were found."
    _until(lambda: not reading.web.works.busy_with(reading.upload))
    assert _announce(client, 500).get_json()["error_type"] == "busy"
    assert client.get(f"/api/uploads/{reading.upload}").get_json() == {"received": len(VIDEO)}


def test_no_video_is_deleted_in_vain(client):
    import app as web

    kept, left_behind = (_announce(client, size).get_json()["upload_id"] for size in (400, 100))
    _forget(web, left_behind, 30)
    assert _announce(client, 300).get_json()["error_type"] == "busy"
    assert sorted(os.listdir(web.WORK_DIR)) == sorted([kept, left_behind]), "without it there still isn't enough room"
    assert _announce(client, 200).status_code == 200 and not os.path.exists(web._upload_dir(left_behind))


def test_a_video_that_is_being_read_stays_however_long_it_takes(client, reading):
    """The server stands still while a phone is locked, and then hours have gone by."""
    _some_events(client.post("/api/process", json=reading.ask, buffered=False), 2)
    with open(os.path.join(reading.web._upload_dir(reading.upload), "upload.json"), encoding="utf-8") as f:
        about = json.load(f)
    reading.web._write_upload_meta(reading.upload, {**about, "size": 400 * MEGABYTE})
    _forget(reading.web, reading.upload, 600)
    assert _announce(client, 300).get_json()["error_type"] == "busy"
    assert os.path.isdir(reading.web._upload_dir(reading.upload))
    reading.finish.set()
    assert _events(client.post("/api/process", json={**reading.ask, "after": 2}))[-1]["event"] == "done"
    assert _announce(client, 300).status_code == 200


def test_a_link_that_is_too_large_takes_no_room(client, link):
    link.size = 501 * MEGABYTE
    link.go.set()
    left_behind = _announce(client, 400).get_json()["upload_id"]
    _forget(link.web, left_behind, 30)
    last = _events(client.post("/api/inspect", json=link.ask))[-1]
    assert (last["event"], last["error_type"]) == ("error", "bad_video") and "larger than 500 MB" in last["error"]
    assert not link.fetched
    _until(lambda: os.listdir(link.web.WORK_DIR) == [left_behind])


@pytest.mark.parametrize("announced, taken", [(50, 0), (3, 6), (None, 6)], ids=["said so", "said less", "didn't say"])
def test_a_link_is_dropped_as_soon_as_it_is_too_large(client, monkeypatch, announced, taken):
    import app as web
    from src import video_downloader
    from tests.test_video import Proxy

    answer = Proxy(50, announced)
    monkeypatch.setattr(web, "MAX_UPLOAD_BYTES", 5 * MEGABYTE)
    monkeypatch.setattr(video_downloader, "_PROXY_URL", "https://proxy.example")
    monkeypatch.setattr(video_downloader.requests, "post", lambda *_, **__: answer)
    last = _events(client.post("/api/process", json={"youtube_url": "https://youtu.be/abcdefghijk"}))[-1]
    assert (last["event"], last["error_type"]) == ("error", "bad_video") and "larger than 5 MB" in last["error"]
    assert answer.given == taken and answer.closed
    _until(lambda: os.listdir(web.WORK_DIR) == [])


def test_a_link_needs_room_too(client, link):
    link.size = 300 * MEGABYTE
    link.go.set()
    _announce(client, 400)
    last = _events(client.post("/api/inspect", json=link.ask))[-1]
    assert (last["event"], last["error_type"]) == ("error", "busy") and not link.fetched
    _until(lambda: len(os.listdir(link.web.WORK_DIR)) == 1)


def test_a_link_that_says_how_large_it_is_takes_no_more_than_that(client, link):
    link.size = 10 * MEGABYTE
    link.go.set()
    assert [_announce(client, other).status_code for other in (400, 190)] == [200, 200]
    assert _events(client.post("/api/inspect", json=link.ask))[-1]["event"] == "done"


@pytest.mark.parametrize("said", [0, 10], ids=["said nothing", "said less"])
def test_links_that_do_not_say_how_large_they_are_are_counted_as_they_come(client, link, monkeypatch, said):
    """Two of them, 400 MB each. Whoever needs more when there is no room left has to go, and the other one goes on."""
    far, go_on, left = threading.Event(), threading.Event(), []

    def download(url, folder, arriving):
        for got in range(0, 401, 10):
            if got == 250 and url.endswith("first"):
                far.set()
                go_on.wait(10)
            try:
                arriving(got * MEGABYTE, said * MEGABYTE)
            except link.web.TranscriptionError:
                left.append(os.path.exists(folder))
                raise
        path = os.path.join(folder, "download.mp4")
        with open(path, "wb") as f:
            f.write(VIDEO)
        return path, "A song", "abcdefghijk"

    monkeypatch.setattr(link.web.downloader, "download_youtube_video", download)
    first = client.post("/api/inspect", json={"youtube_url": "https://youtu.be/first"}, buffered=False)
    assert far.wait(10)
    last = _events(client.post("/api/inspect", json={"youtube_url": "https://youtu.be/second"}))[-1]
    assert (last["event"], last["error_type"]) == ("error", "busy")
    assert left == [False], "what had come of it goes at that moment: the other one may need just that"
    go_on.set()
    assert _events(first)[-1]["event"] == "done"


def test_a_small_link_finds_room_beside_others_without_saying_how_large_it_is(client, link):
    link.size = 0
    link.go.set()
    _announce(client, 150)
    assert _events(client.post("/api/inspect", json=link.ask))[-1]["event"] == "done"
    assert _announce(client, 440).status_code == 200, "once it is here, it takes no more than it has"


# ---------------------------------------------------------------------------
# Sign-in (production mode), with Firebase's token check stood in for
# ---------------------------------------------------------------------------

@pytest.fixture()
def signed_in(client, monkeypatch):
    """The app as deployed: sign-in required. Tokens "ana" and "ben" are valid."""
    import app as web

    def verify(token):
        if token not in ("ana", "ben"):
            raise web.AuthError("Your sign-in has expired.")
        return {"uid": f"uid-{token}", "email": f"{token}@example.com"}

    monkeypatch.setattr(web, "AUTH_ENABLED", True)
    monkeypatch.setattr(web, "DEBUG", False)
    monkeypatch.setattr(web, "page", web.Page(web.page_settings(auth=True)))
    monkeypatch.setattr(web.signin, "check", verify)
    monkeypatch.setattr(web, "_last_request", {})
    return client


def _as(name):
    return {"Authorization": f"Bearer {name}"}


def test_everything_but_the_page_needs_a_sign_in(signed_in):
    client = signed_in
    assert client.get("/").status_code == 200
    assert client.get("/api/config").get_json()["auth"] is True
    job = "00000000-0000-0000-0000-000000000000"
    calls = [
        ("get", "/api/jobs"), ("get", f"/api/jobs/{job}"), ("patch", f"/api/jobs/{job}"),
        ("delete", f"/api/jobs/{job}"), ("get", f"/api/jobs/{job}/files/song.mid"),
        ("post", "/api/uploads"), ("put", f"/api/uploads/{job}?offset=0"), ("post", "/api/process"),
    ]
    for method, url in calls:
        for headers in ({}, _as("mallory"), _as(""), {"Authorization": "ana"}):
            response = getattr(client, method)(url, headers=headers)
            assert response.status_code == 401, (method, url, headers)
            assert response.get_json()["error_type"] == "auth"
    assert client.get("/api/jobs", headers=_as("ana")).status_code == 200


def test_one_person_cannot_reach_anothers_songs(signed_in):
    client = signed_in
    job_id = _saved_song(uid="uid-ana")
    assert [j["job_id"] for j in client.get("/api/jobs", headers=_as("ana")).get_json()["jobs"]] == [job_id]
    assert client.get("/api/jobs", headers=_as("ben")).get_json()["jobs"] == []
    for method, url, body in [
        ("get", f"/api/jobs/{job_id}", None),
        ("patch", f"/api/jobs/{job_id}", {"title": "Ben's now"}),
        ("delete", f"/api/jobs/{job_id}", None),
        ("get", f"/api/jobs/{job_id}/files/song.mid", None),
    ]:
        assert getattr(client, method)(url, headers=_as("ben"), json=body).status_code == 404, (method, url)
    assert client.get(f"/api/jobs/{job_id}", headers=_as("ana")).get_json()["title"] == "Demo"


def test_one_person_cannot_look_at_anothers_video(signed_in):
    import app as web

    upload = signed_in.post("/api/uploads", json={"filename": "a.mp4", "size": 5}, headers=_as("ana")).get_json()
    url = f"/api/uploads/{upload['upload_id']}"
    assert signed_in.put(f"{url}?offset=0", data=b"12345", headers=_as("ana")).status_code == 200
    ben = _as("ben")
    assert signed_in.get(f"{url}/frame?t=0", headers=ben).status_code >= 400
    assert signed_in.post(f"{url}/detect", json={"tilt": 0}, headers=ben).status_code >= 400
    assert signed_in.post("/api/inspect", json={"upload_id": upload["upload_id"]}, headers=ben).status_code >= 400
    assert signed_in.get(url, headers=ben).get_json()["error_type"] == "upload_gone"
    signed_in.delete(url, headers=ben)
    assert os.path.exists(os.path.join(web.WORK_DIR, upload["upload_id"]))       # still Ana's
    assert signed_in.get(f"{url}/frame?t=0").status_code == 401


def test_one_person_cannot_add_to_anothers_upload(signed_in):
    client = signed_in
    upload = client.post("/api/uploads", json={"filename": "a.mp4", "size": 4}, headers=_as("ana")).get_json()
    url = f"/api/uploads/{upload['upload_id']}?offset=0"
    assert client.put(url, data=b"abcd", headers=_as("ben")).status_code == 400
    assert client.post("/api/process", json={"upload_id": upload["upload_id"]}, headers=_as("ben")).status_code == 400
    assert client.put(url, data=b"abcd", headers=_as("ana")).get_json()["complete"] is True


def test_videos_cannot_be_sent_back_to_back(signed_in, monkeypatch):
    import app as web

    monkeypatch.setattr(web.pipeline, "transcribe", lambda *a, **k: (_ for _ in ()).throw(web.TranscriptionError("x")))

    def send(name):
        upload = client.post("/api/uploads", json={"filename": "a.mp4", "size": len(VIDEO)}, headers=_as(name)).get_json()
        client.put(f"/api/uploads/{upload['upload_id']}?offset=0", data=VIDEO, headers=_as(name))
        return client.post("/api/process", json={"upload_id": upload["upload_id"]}, headers=_as(name))

    client = signed_in
    assert send("ana").status_code == 200
    again = send("ana")
    assert again.status_code == 429 and again.get_json()["error_type"] == "rate_limited"
    assert send("ben").status_code == 200                       # the limit is per person


# ---------------------------------------------------------------------------
# Connections that go dead, with gunicorn's own code and the options in start.sh
# ---------------------------------------------------------------------------

EVER = 1e9


class _Line:
    """A connection by script: bytes that come in, and between them seconds of silence. Nobody really waits."""

    def __init__(self, *script, speed=1e6):
        self.script, self.speed = [*script, EVER], speed            # speed: the bytes that get through to them in a second
        self.said, self.waited, self.patience = b"", 0, None

    def setblocking(self, waits):
        self.patience = None if waits else 0

    def settimeout(self, seconds):
        self.patience = seconds

    def _wait(self, seconds):
        patience = EVER if self.patience is None else self.patience
        self.waited += min(seconds, patience)
        if seconds >= min(patience, EVER):
            raise TimeoutError("timed out")

    def recv(self, size):
        while not isinstance(self.script[0], bytes):
            self._wait(self.script[0])
            self.script.pop(0)
        part = self.script.pop(0)
        if part[size:]:
            self.script.insert(0, part[size:])
        return part[:size]

    def sendall(self, data):                    # Python's limit is for all of it, however well it is getting on
        self._wait(len(data) / self.speed)
        self.said += data

    def shutdown(self, how):
        pass


def _answered(line):
    """Let gunicorn deal with what comes in on a connection. Returns the status and body of the answer."""
    import app as web

    gthread = pytest.importorskip("gunicorn.workers.gthread")
    from gunicorn.config import Config

    with open(os.path.join(ROOT, "start.sh"), encoding="utf-8") as f:
        options = shlex.split(f.read().split("exec gunicorn")[1].replace("\\\n", ""))
    config = Config()
    for name, value in vars(config.parser().parse_args(options)).items():
        if value is not None and name != "args":
            config.set(name, value)
    worker = gthread.ThreadWorker(1, os.getppid(), [], None, 0, config, Mock())
    worker.wsgi = web.app
    assert not worker.handle(gthread.TConn(config, line, ("127.0.0.1", 1), ("127.0.0.1", 2))), "it is closed after that"
    head, _, body = line.said.partition(b"\r\n\r\n")
    return int(head.split()[1]), body


def _put(url, length):
    return f"PUT {url} HTTP/1.1\r\nHost: x\r\nContent-Length: {length}\r\n\r\n".encode()


def test_a_request_that_is_refused_is_not_waited_for(signed_in):
    line = _Line(_put("/api/uploads/x?offset=0", 8_000_000), b"\0" * 300_000)
    status, answer = _answered(line)
    assert status == 401 and json.loads(answer)["error_type"] == "auth"
    assert line.waited < 3


def test_an_upload_that_goes_silent_is_given_up(client):
    upload = client.post("/api/uploads", json={"filename": "a.mp4", "size": 10 ** 6}).get_json()["upload_id"]
    url = f"/api/uploads/{upload}"
    line = _Line(_put(f"{url}?offset=0", 10 ** 6), b"\0" * 600_000)
    status, answer = _answered(line)
    assert status == 503 and json.loads(answer)["error_type"] == "network", "what the page repeats by itself"
    assert line.waited < 40
    arrived = client.get(url).get_json()["received"]
    assert 300_000 < arrived <= 600_000, "and it goes on from there"

    # However slow it is: as long as something arrives, it may go on.
    rest = b"\0" * (10 ** 6 - arrived)
    line = _Line(_put(f"{url}?offset={arrived}", len(rest)), *(part for at in range(0, len(rest), 9000) for part in (25, rest[at:at + 9000])))
    status, answer = _answered(line)
    assert (status, json.loads(answer)) == (200, {"received": 10 ** 6, "complete": True}) and line.waited > 1000


def test_a_large_answer_may_take_long_if_somebody_is_there(client):
    from src import storage

    job = "00000000-0000-0000-0000-000000000001"
    storage.get_store().save("local-dev", job, {"title": "Long"}, {"roll.jpg": bytes(10 ** 6)})
    ask = f"GET /api/jobs/{job}/files/roll.jpg HTTP/1.1\r\nHost: x\r\n\r\n".encode()
    slow, gone = _Line(ask, speed=5000), _Line(ask, speed=100)
    assert _answered(slow) == (200, bytes(10 ** 6)) and slow.waited > 190
    assert _answered(gone) == (200, b"") and gone.waited < 40
