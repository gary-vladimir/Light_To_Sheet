"""Starting up: little before the page is out, the rest right afterwards, and nothing broken on the way.

Most of this can only be seen in a Python that has loaded nothing yet, so these
tests start one each.
"""

from __future__ import annotations

import ast
import base64
import importlib.util
import json
import os
import signal
import socket
import subprocess
import sys
import textwrap
import threading
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest

os.environ["DEBUG"] = "1"           # no sign-in, local library

from src import later, storage  # noqa: E402
from tests.conftest import needs_ffmpeg  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

NO_SIGN_IN = {"DEBUG": "1"}
# As deployed, but with Firebase in the state its emulator wants: it then takes
# tokens that nobody signed, and has no need to ask Google about anything.
SIGN_IN = {"GOOGLE_CLOUD_PROJECT": "demo", "FIREBASE_AUTH_EMULATOR_HOST": "127.0.0.1:9", "NO_GCE_CHECK": "true"}


def _environment(tmp_path, **more) -> dict:
    """Ours, without anything that could lead to a real Google account."""
    mine = {name: value for name, value in os.environ.items()
            if name not in ("DEBUG", "GCS_BUCKET", "DOWNLOAD_PROXY_URL", "GOOGLE_APPLICATION_CREDENTIALS",
                            "FIREBASE_AUTH_EMULATOR_HOST")}
    return {**mine, "CLOUDSDK_CONFIG": str(tmp_path / "no-account"), **more}


@pytest.fixture()
def fresh(tmp_path):
    """Runs a script in a Python of its own and returns what it printed last, as JSON."""
    def run(script: str, **env):
        done = subprocess.run([sys.executable, "-W", "ignore", "-c", textwrap.dedent(script)], cwd=ROOT,
                              env=_environment(tmp_path, **env), capture_output=True, text=True, timeout=240)
        assert done.returncode == 0, done.stderr
        return json.loads(done.stdout.splitlines()[-1])
    return run


# Firebase as deployed, but without an account, and with ``internet`` in Google's place:
# the keys that sign-ins are signed with, or nothing while it can't be reached.
FIREBASE = """
import json
import firebase_admin, requests
from firebase_admin import credentials
from google.auth.credentials import AnonymousCredentials

class Nobody(credentials.Base):
    def get_credential(self):
        return AnonymousCredentials()

begin = firebase_admin.initialize_app
firebase_admin.initialize_app = lambda options: begin(Nobody(), {**options, "projectId": "demo"})
asked, internet = [], {"keys": {}}

def request(session, method, url, timeout=None, **how):
    asked.append([url, timeout])
    if "keys" not in internet:
        raise requests.ConnectionError("Google can't be reached")
    answer = requests.Response()
    answer.status_code, answer._content = 200, json.dumps(internet["keys"]).encode()
    return answer

requests.Session.request = request
"""


def _token(uid: str, project: str = "demo") -> str:
    """A sign-in as Firebase's emulator hands them out."""
    now = int(time.time())
    claims = {"iss": f"https://securetoken.google.com/{project}", "aud": project, "sub": uid,
              "iat": now, "auth_time": now, "exp": now + 3600}
    parts = [base64.urlsafe_b64encode(json.dumps(part).encode()).decode().rstrip("=")
             for part in ({"alg": "none", "typ": "JWT"}, claims)]
    return ".".join([*parts, ""])


# ---------------------------------------------------------------------------
# Before the page is out
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("env", [NO_SIGN_IN, SIGN_IN], ids=["no sign-in", "sign-in"])
def test_the_page_needs_little(fresh, env):
    """Everything on these lists is waited for by whoever wakes the server up. Think twice before adding to them."""
    found = fresh("""
        import json, sys
        before = set(sys.modules)
        import app
        app.warm_up.start = lambda: None            # that is for later
        client = app.app.test_client()
        paths = "/", "/api/config", "/static/css/app.css", "/static/icons/icon-192.png", "/robots.txt", "/xmlrpc.php"
        print(json.dumps([[client.get(path).status_code for path in paths], sorted(set(sys.modules) - before)]))
    """, **env)
    codes, modules = found
    assert codes == [200, 200, 200, 200, 200, 404]
    packages = {name.split(".")[0] for name in modules} - set(sys.stdlib_module_names)
    assert packages <= {"app", "src", "flask", "werkzeug", "jinja2", "markupsafe", "itsdangerous", "blinker", "click"}
    assert {name for name in modules if name.startswith("src.")} == {
        "src.errors", "src.later", "src.page", "src.patience", "src.storage", "src.turns", "src.work"}


@pytest.mark.parametrize("path, begins", [
    ("/", True), ("/api/config", True),
    ("/static/css/app.css", False), ("/robots.txt", False), ("/xmlrpc.php", False), ("/api/jobs", False)])
def test_the_rest_is_loaded_for_people_not_for_robots(monkeypatch, path, begins):
    import app as web

    begun = []
    monkeypatch.setattr(web.warm_up, "start", lambda: begun.append(path))
    answer = web.app.test_client().get(path)
    assert not begun                                # the answer goes out first
    answer.close()
    assert bool(begun) == begins


# ---------------------------------------------------------------------------
# Afterwards
# ---------------------------------------------------------------------------

@needs_ffmpeg
def test_everything_is_loaded_soon_after(fresh):
    ready, missing = fresh("""
        import json, sys, app
        client = app.app.test_client()
        client.get("/").close()
        ready = client.get("/api/ready")
        parts = "cv2", "numpy", "yt_dlp", "src.pipeline", "src.inspection", "src.video_downloader"
        print(json.dumps([[ready.status_code, ready.get_json()], [p for p in parts if p not in sys.modules]]))
    """, **NO_SIGN_IN)
    assert ready == [200, {"ready": True}]
    assert missing == []


def test_what_is_put_off_exists():
    """An import at the top of a file fails at once if something is missing or misspelt. Here, that is up to us."""
    import app as web
    from src import video_downloader

    checked = 0
    for module in (web, storage, video_downloader):
        with open(module.__file__, encoding="utf-8") as f:
            tree = ast.parse(f.read())
        for node in ast.walk(tree):
            if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
                part = getattr(module, node.value.id, None)
                if isinstance(part, later.Later):
                    assert hasattr(part, node.attr), f"{module.__name__} uses {node.value.id}.{node.attr}"
                    checked += 1
    assert checked > 20


def test_a_part_that_is_broken_is_reported_and_holds_nothing_up(monkeypatch, caplog):
    import app as web

    monkeypatch.setattr(later, "stand_ins", [])
    done, reachable = [], []

    def connect():
        if not reachable:
            raise ConnectionError("nobody there")

    monkeypatch.setattr(web, "warm_up", later.WarmUp(
        loading=[("engine", later.Later("no_such_module").load), ("downloads", lambda: done.append("downloads"))],
        meanwhile=[("library", connect), ("FFmpeg", lambda: done.append("FFmpeg"))]))
    answer = web.app.test_client().get("/api/ready")
    assert answer.status_code == 503
    assert answer.get_json() == {"ready": False, "missing": ["engine", "library"]}
    assert sorted(done) == ["FFmpeg", "downloads"]
    assert len([r for r in caplog.records if r.levelname == "ERROR"]) == 2
    assert "no_such_module" in caplog.text and "nobody there" in caplog.text

    reachable.append(True)                          # a failure is not for good, and what is done stays done
    assert web.app.test_client().get("/api/ready").get_json()["missing"] == ["engine"]
    assert sorted(done) == ["FFmpeg", "downloads"]


def test_a_library_that_does_not_answer_keeps_nobody_from_the_page(monkeypatch):
    """Every open request keeps a thread. Two may wait for the library, the others are for everybody else."""
    import app as web

    waiting, answers = threading.Semaphore(0), threading.Event()

    class WarmUp(later.WarmUp):
        def wait(self, seconds):
            if seconds:
                waiting.release()
            return super().wait(seconds)

    def ask():
        return web.app.test_client().get("/api/ready")

    monkeypatch.setattr(web, "warm_up", WarmUp([("engine", lambda: None)], [("library", lambda: answers.wait(120))]))
    with ThreadPoolExecutor(2) as pool:
        first = [pool.submit(ask) for _ in range(2)]
        try:
            assert waiting.acquire(timeout=60) and waiting.acquire(timeout=60)
            for _ in range(3):
                third = ask()
                assert third.status_code == 503 and "library" in third.get_json()["missing"]
            assert not any(person.done() for person in first)
        finally:
            answers.set()
        assert [person.result().get_json() for person in first] == [{"ready": True}] * 2
    assert ask().get_json() == {"ready": True}
    assert waiting.acquire(timeout=0), "and whoever comes later may wait again"


def test_nobody_waits_five_minutes_for_a_silent_library(fresh):
    """That is what Google's libraries would do, and keep a thread each time."""
    took = fresh("""
        import json, os, socket, time
        silent = socket.socket()                    # takes connections and never says a word
        silent.bind(("127.0.0.1", 0))
        silent.listen(16)
        address = "127.0.0.1:%d" % silent.getsockname()[1]
        os.environ.update(FIRESTORE_EMULATOR_HOST=address, STORAGE_EMULATOR_HOST="http://" + address)

        from google.auth.credentials import AnonymousCredentials
        from google.cloud import firestore, storage as files
        from src import storage

        storage.PATIENCE_SECONDS = 1
        google = {"project": "demo", "credentials": AnonymousCredentials()}
        store = storage.CloudStore(firestore.Client(**google), files.Client(**google).bucket("songs"))
        took = []
        for ask in (lambda: store.list("ana"), lambda: store.get("ana", "1"), lambda: store.read("ana", "1", "song.mid")):
            began, found = time.monotonic(), None
            try:
                found = ask()
            except Exception as e:
                print(type(e).__name__, e)
            assert found is None
            took.append(time.monotonic() - began)
        print(json.dumps(took))
    """)
    assert max(took) < 30, took


def test_somebody_may_ask_at_the_very_moment_it_begins(monkeypatch):
    warm_up = later.WarmUp(loading=[("engine", lambda: None)], meanwhile=[("library", lambda: None)])

    class Thread(threading.Thread):
        def start(self):
            warm_up.wait(0)
            super().start()

    monkeypatch.setattr(threading, "Thread", Thread)
    warm_up.start()
    assert warm_up.wait(60) == []


def test_who_needs_the_engine_meanwhile_waits_for_it(fresh, tmp_path, monkeypatch):
    from tests.test_api import _saved_song

    monkeypatch.setattr(storage, "_store", storage.LocalStore(str(tmp_path / "library")))
    song = _saved_song()
    codes, notes = fresh(f"""
        import importlib, json, threading, time
        import app
        from src import storage

        storage._store = storage.LocalStore({str(tmp_path / "library")!r})
        load, loading = importlib.import_module, threading.Event()

        def slowly(name):
            if name == "src.pipeline":
                loading.set()
                time.sleep(0.5)
            return load(name)

        importlib.import_module = slowly
        app.app.test_client().get("/").close()
        assert loading.wait(60)
        answers = []

        def transpose(by):
            answers.append(app.app.test_client().patch("/api/jobs/{song}", json={{"settings": {{"transpose": by}}}}))

        people = [threading.Thread(target=transpose, args=(by,)) for by in (1, 2, 3)]
        for person in people: person.start()
        for person in people: person.join()
        print(json.dumps([[a.status_code for a in answers],
                          [len(a.get_json()["transcription"]["notes"]) for a in answers]]))
    """, **NO_SIGN_IN)
    assert codes == [200, 200, 200]
    assert notes[0] > 20 and notes == [notes[0]] * 3


def test_googles_keys_are_there_before_the_first_sign_in(fresh):
    """They come with the check of a token that is bound to fail, so this depends on how Firebase goes about it."""
    asked = fresh(FIREBASE + textwrap.dedent("""
        from src import signin
        signin.fetch_keys()
        print(json.dumps(asked))
    """))
    assert asked == [["https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com", 10]]


def test_only_who_is_not_signed_in_is_told_to_sign_in(fresh, tmp_path):
    """If Google can't be reached, or a library can't be loaded, that says nothing about the person."""
    answers = fresh(FIREBASE + textwrap.dedent(f"""
        import importlib, time
        from cryptography.hazmat.primitives import serialization as pem
        from cryptography.hazmat.primitives.asymmetric import rsa
        from google.auth import crypt, jwt
        import app
        from src import storage

        storage._store = storage.LocalStore({str(tmp_path / "library")!r})

        def new_key():
            key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
            internet["keys"]["ours"] = key.public_key().public_bytes(
                pem.Encoding.PEM, pem.PublicFormat.SubjectPublicKeyInfo).decode()
            return crypt.RSASigner.from_string(key.private_bytes(
                pem.Encoding.PEM, pem.PrivateFormat.TraditionalOpenSSL, pem.NoEncryption()), key_id="ours")

        def songs(key, age=60):
            made = int(time.time()) - age
            token = jwt.encode(key, {{"iss": "https://securetoken.google.com/demo", "aud": "demo", "sub": "ana",
                                     "iat": made, "exp": made + 3600}}).decode()
            answer = app.app.test_client().get("/api/jobs", headers={{"Authorization": "Bearer " + token}})
            return [answer.status_code, answer.get_json().get("error_type")]

        load, answers = importlib.import_module, {{}}
        forged, key = new_key(), new_key()

        def broken(name):
            raise MemoryError if name == "src.signin" else ImportError(name)

        importlib.import_module = broken
        answers["cannot be loaded"] = songs(key)
        importlib.import_module = load
        answers["signed in"] = songs(key)
        answers["just now, by a clock ahead of ours"] = songs(key, age=-5)
        answers["from the future"] = songs(key, age=-120)
        answers["expired"] = songs(key, age=7200)
        answers["forged"] = songs(forged)
        keys = internet.pop("keys")
        answers["cannot be reached"] = songs(key)
        internet["keys"] = keys
        answers["signed in as before"] = songs(key)
        print(json.dumps(answers))
    """))
    assert answers == {
        "cannot be loaded": [503, "unavailable"], "signed in": [200, None],
        "just now, by a clock ahead of ours": [200, None], "from the future": [401, "auth"],
        "expired": [401, "auth"], "forged": [401, "auth"],
        "cannot be reached": [503, "unavailable"], "signed in as before": [200, None]}


def test_the_first_sign_ins_after_waking_up_work(fresh, tmp_path):
    codes = fresh(f"""
        import json, threading
        import app
        from src import storage

        storage._store = storage.LocalStore({str(tmp_path / "library")!r})
        codes = {{}}

        def songs(token):
            headers = {{"Authorization": "Bearer " + token}}
            codes[token] = app.app.test_client().get("/api/jobs", headers=headers).status_code

        tokens = {[_token("ana"), _token("ben"), _token("eve", "another-app"), "nonsense"]!r}
        people = [threading.Thread(target=songs, args=(token,)) for token in tokens]      # all at once
        for person in people: person.start()
        for person in people: person.join()
        print(json.dumps([codes[token] for token in tokens]))
    """, **SIGN_IN)
    assert codes == [200, 200, 401, 401]


# ---------------------------------------------------------------------------
# The container
# ---------------------------------------------------------------------------

def test_system_libraries_are_read_ahead_too(tmp_path, monkeypatch):
    """Only Linux, and so the container, has such a list. This is what it looks like."""
    from src import headstart

    (tmp_path / "maps").write_text(
        "55d0c8a00000-55d0c8a01000 r--p 00000000 00:4e 1311       /usr/local/bin/python3.11\n"
        "55d0c9b2e000-55d0c9d4f000 rw-p 00000000 00:00 0          [heap]\n"
        "7f3a5c000000-7f3a5c021000 rw-p 00000000 00:00 0 \n"
        "7f3a60c00000-7f3a60c28000 r--p 00000000 00:4e 2207       /usr/lib/x86_64-linux-gnu/libc.so.6\n"
        "7f3a60c28000-7f3a60dbd000 r-xp 00028000 00:4e 2207       /usr/lib/x86_64-linux-gnu/libc.so.6\n")
    monkeypatch.setattr(headstart, "opened", {"app.py": None})
    headstart._add_libraries(str(tmp_path / "maps"))
    assert list(headstart.opened) == [
        "app.py", "/usr/local/bin/python3.11", "[heap]", "/usr/lib/x86_64-linux-gnu/libc.so.6"]


@pytest.mark.skipif(importlib.util.find_spec("gunicorn") is None, reason="gunicorn is not installed")
@needs_ffmpeg
def test_the_container_starts_and_stops(tmp_path):
    """What the Dockerfile does: load every single part, note the files, and start with them read ahead."""
    env = _environment(tmp_path, **SIGN_IN)
    made = subprocess.run([sys.executable, "-W", "ignore", "-m", "src.headstart"], cwd=ROOT, env=env,
                          capture_output=True, text=True, timeout=240)
    assert made.returncode == 0, made.stderr
    files = made.stdout.splitlines()
    first = [next(i for i, path in enumerate(files) if f"{os.sep}{package}{os.sep}" in path)
             for package in ("gunicorn", "flask", "firebase_admin", "cv2", "yt_dlp")]
    assert first == sorted(first)                               # what the page needs comes first
    assert all(os.path.isfile(path) for path in files)
    (tmp_path / "files.txt").write_text(made.stdout)
    with open(os.path.join(ROOT, "start.sh"), encoding="utf-8") as f:
        (tmp_path / "start.sh").write_text(f.read().replace("0.0.0.0", "127.0.0.1"))     # not for the whole network
    gunicorn = tmp_path / "bin" / "gunicorn"                    # the one of this Python, wherever it is
    gunicorn.parent.mkdir()
    # Its worker begins by looking up the user's name, and doesn't need it. A busy Mac may never answer that after a fork.
    gunicorn.write_text(f'#!/bin/sh\nexec "{sys.executable}" -c "import gunicorn.util; gunicorn.util.get_username = str; '
                        """from gunicorn.app.wsgiapp import run; run('gunicorn')" "$@"\n""")
    gunicorn.chmod(0o755)

    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    env = _environment(tmp_path, PATH=f"{gunicorn.parent}{os.pathsep}{os.environ['PATH']}", PORT=str(port),
                       PYTHONPATH=ROOT, OBJC_DISABLE_INITIALIZE_FORK_SAFETY="YES", **NO_SIGN_IN)
    with open(tmp_path / "log", "w") as log:
        server = subprocess.Popen(["sh", "start.sh"], cwd=tmp_path, env=env, stdout=log, stderr=log)
    try:
        until, ready = time.monotonic() + 120, None
        while ready is None and time.monotonic() < until and server.poll() is None:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/ready", timeout=90) as answer:
                    ready = json.load(answer)
            except urllib.error.HTTPError:
                break                                           # it is there, but something is broken
            except OSError:
                time.sleep(0.1)
        assert ready == {"ready": True}, (tmp_path / "log").read_text()
        with socket.create_connection(("127.0.0.1", port), timeout=20) as line:
            # It is refused, so nobody waits for the rest: the server ends the connection.
            line.sendall(f"PUT /api/uploads/{uuid.uuid4()}?offset=0 HTTP/1.1\r\nHost: x\r\nContent-Length: 9999\r\n\r\nsome".encode())
            assert b"upload_gone" in b"".join(iter(lambda: line.recv(4096), b""))
        server.send_signal(signal.SIGTERM)                      # as Cloud Run does
        assert server.wait(30) == 0
    finally:
        server.kill()
    assert "rror" not in (tmp_path / "log").read_text()
