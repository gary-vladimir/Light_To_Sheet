"""The page itself: its modules on their own (Node), and the whole app in a real Chrome.

Both need nothing but Node 22 and Chrome on the machine and are skipped without
them. The scripts are in tests/js and tests/browser; to run one of the latter
by hand, start the app with DEBUG=1 and

    BASE_URL=http://127.0.0.1:5000 SONG_ID=<id from the address bar> node --test tests/browser/studio.test.mjs
"""

from __future__ import annotations

import glob
import os
import re
import shutil
import subprocess
import threading
import uuid

import pytest

os.environ["DEBUG"] = "1"           # no sign-in, local library

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _node() -> str | None:
    node = shutil.which("node")
    if not node:
        return None
    version = subprocess.run([node, "--version"], capture_output=True, text=True).stdout
    return node if int(re.match(r"v(\d+)", version)[1]) >= 22 else None


def _chrome(node: str) -> bool:
    script = "import('./tests/browser/chrome.mjs').then((m) => process.exit(m.findChrome() ? 0 : 1))"
    return subprocess.run([node, "-e", script], cwd=ROOT).returncode == 0


NODE = _node()
needs_node = pytest.mark.skipif(NODE is None, reason="needs Node 22 or later")
needs_chrome = pytest.mark.skipif(NODE is None or not _chrome(NODE), reason="needs Node 22 or later and Chrome")


def _scripts(folder: str) -> list[str]:
    return sorted(os.path.relpath(p, ROOT) for p in glob.glob(os.path.join(ROOT, "tests", folder, "*.test.mjs")))


def _run(script: str, **env) -> None:
    result = subprocess.run([NODE, "--test", script], cwd=ROOT, env={**os.environ, **env},
                            capture_output=True, text=True, timeout=240)
    assert result.returncode == 0, f"{script}\n{result.stdout}\n{result.stderr}"


@needs_node
@pytest.mark.parametrize("script", _scripts("js"))
def test_module(script):
    _run(script)


@pytest.fixture(scope="module")
def site(tmp_path_factory):
    """The app, served with one song in its library: the bundled sample, transcribed."""
    from werkzeug.serving import make_server

    import app as web
    from src import storage
    from src.pipeline import transcribe

    folder = tmp_path_factory.mktemp("site")
    result = transcribe(os.path.join(ROOT, "static", "sample", "ode-to-joy.mp4"), title="Ode to Joy")
    store, job_id = storage.LocalStore(str(folder / "library")), str(uuid.uuid4())
    result.save(str(folder / "song"))
    store.save("local-dev", job_id, {"title": result.title, "summary": web._summary_for_card(result.document)},
               {name: (folder / "song" / name).read_bytes() for name in os.listdir(folder / "song")})

    patch = pytest.MonkeyPatch()
    patch.setattr(storage, "_store", store)
    patch.setattr(web, "WORK_DIR", str(folder / "work"))
    os.makedirs(web.WORK_DIR)
    server = make_server("127.0.0.1", 0, web.app, threaded=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield {"BASE_URL": f"http://127.0.0.1:{server.server_port}", "SONG_ID": job_id}
    server.shutdown()
    patch.undo()


@needs_chrome
@pytest.mark.parametrize("script", _scripts("browser"))
def test_page(script, site):
    _run(script, **site)
