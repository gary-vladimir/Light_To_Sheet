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
