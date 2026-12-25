"""The web API, driven in-process: upload, transcribe, library, re-notate."""

from __future__ import annotations

import io
import json
import os

import pytest

os.environ["DEBUG"] = "1"           # no sign-in, local library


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
    import io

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


def test_work_stops_when_nobody_is_listening(client, monkeypatch):
    import threading
    import time

    import app as web

    seen = []

    def endless(path, progress=None, **_):
        try:
            for i in range(1000):
                progress("roll", i / 1000, "Reading the falling notes")
                time.sleep(0.005)
            seen.append("ran to the end")
        except BaseException as e:
            seen.append(type(e).__name__)
            raise

    monkeypatch.setattr(web.pipeline, "transcribe", endless)
    data = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64
    upload = client.post("/api/uploads", json={"filename": "a.mp4", "size": len(data)}).get_json()
    client.put(f"/api/uploads/{upload['upload_id']}?offset=0", data=data)

    response = client.post("/api/process", json={"upload_id": upload["upload_id"]}, buffered=False)
    assert json.loads(next(iter(response.response)))["event"] == "started"
    response.close()                                           # the browser goes away
    for thread in threading.enumerate():
        if thread.name.startswith("job-"):
            thread.join(10)
    assert seen == ["_Abandoned"]
    assert client.get("/api/jobs").get_json()["jobs"] == []
    assert not os.path.exists(os.path.join(web.WORK_DIR, upload["upload_id"]))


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
    data = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64

    def send(name):
        upload = client.post("/api/uploads", json={"filename": "a.mp4", "size": len(data)}, headers=_as(name)).get_json()
        client.put(f"/api/uploads/{upload['upload_id']}?offset=0", data=data, headers=_as(name))
        return client.post("/api/process", json={"upload_id": upload["upload_id"]}, headers=_as(name))

    client = signed_in
    assert send("ana").status_code == 200
    again = send("ana")
    assert again.status_code == 429 and again.get_json()["error_type"] == "rate_limited"
    assert send("ben").status_code == 200                       # the limit is per person
