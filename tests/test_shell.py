"""How the page is served: addresses with a version in them, what browsers may keep, compression."""

from __future__ import annotations

import gzip
import json
import os
import re
import shutil
import struct
from types import SimpleNamespace

import pytest

os.environ["DEBUG"] = "1"           # no sign-in, local library

from src.page import ROOT, STAMP, Page, page_settings, stamp  # noqa: E402

SETTINGS = {"auth": True, "max_upload_bytes": 1000, "chunk_bytes": 10, "max_minutes": 30}


@pytest.fixture()
def root(tmp_path):
    """A copy of the page's files that a test may change."""
    shutil.copytree(os.path.join(ROOT, "static"), tmp_path / "static")
    shutil.copytree(os.path.join(ROOT, "templates"), tmp_path / "templates")
    return tmp_path


@pytest.fixture()
def client(monkeypatch):
    """The app, serving its page as it does in production: files don't change while it runs."""
    import app as web

    monkeypatch.setattr(web, "page", Page(SETTINGS))
    return web.app.test_client()


def _addresses(html: str) -> list[str]:
    return re.findall(r'(?:src|href)="(/[^"]*)"', html)


# ---------------------------------------------------------------------------
# Versions
# ---------------------------------------------------------------------------

def test_everything_the_page_refers_to_is_there_and_may_be_kept_for_good(client):
    html = client.get("/").get_data(as_text=True)
    files = [a for a in _addresses(html) if a.startswith("/static/")]
    assert len(files) > 20
    version = files[0].split("/")[2]
    assert re.fullmatch(r"[0-9a-f]{10}", version)
    for address in files:
        assert address.startswith(f"/static/{version}/"), address
        answer = client.get(address)
        assert answer.status_code == 200, address
        assert answer.headers["Cache-Control"] == "public, max-age=31536000, immutable"


def test_modules_and_stylesheets_find_each_other_relatively():
    """An address without the version in it would mix a page with the files of another one."""
    for folder in ("js", "css"):
        for name in os.listdir(os.path.join(ROOT, "static", folder)):
            with open(os.path.join(ROOT, "static", folder, name), encoding="utf-8") as f:
                text = f.read()
            # (The sample video is only fetched on request and works with any version.)
            assert not re.search(r"""["'(]/static/(?!sample/)""", text), name


def test_nothing_is_left_to_be_fetched_later():
    """A tab may stay open for longer than its version is on the server, so the page starts with everything it needs.

    (A worker is a file of its own that is fetched when it starts. It is kept
    like the others, and whoever starts one has to get by without it anyway.)
    """
    for folder in ("js", "css"):
        for name in os.listdir(os.path.join(ROOT, "static", folder)):
            with open(os.path.join(ROOT, "static", folder, name), encoding="utf-8") as f:
                text = f.read()
            assert not re.search(r"""\bimport\(\s*["'`]\.""", text), f"{name}: import it at the top"
            assert not re.search(r"""\burl\(\s*["']?(?!data:|#)""", text), f"{name}: put the picture into the page or the stylesheet"


def test_the_files_of_another_version_are_gone_rather_than_mixed_in(client):
    answer = client.get("/static/0123456789/js/main.js")
    assert answer.status_code == 404
    assert answer.headers["Cache-Control"] == "no-store"


def test_the_page_itself_is_asked_for_every_time(client):
    first = client.get("/")
    assert first.status_code == 200 and first.mimetype == "text/html"
    assert first.headers["Cache-Control"] == "no-cache"
    again = client.get("/", headers={"If-None-Match": first.headers["ETag"]})
    assert again.status_code == 304 and not again.data


def test_plain_addresses_still_work(client):
    answer = client.get("/static/css/app.css")
    assert answer.status_code == 200 and answer.mimetype == "text/css"
    assert answer.headers["Cache-Control"] == "no-cache"
    assert client.get("/static/css/app.css", headers={"If-None-Match": answer.headers["ETag"]}).status_code == 304
    part = client.get("/static/sample/ode-to-joy.mp4", headers={"Range": "bytes=0-99"})
    assert part.status_code == 206 and len(part.data) == 100
    for nothing in ("/static/js/nothing.js", "/static/", "/static/../app.py", "/static/js/../../app.py", "/static/js"):
        assert client.get(nothing).status_code == 404, nothing


def test_any_change_makes_a_new_version(root):
    before = Page(SETTINGS, str(root)).version
    assert Page(SETTINGS, str(root)).version == before
    assert Page({**SETTINGS, "max_minutes": 45}, str(root)).version != before
    seen = {before}
    for path in ("static/js/tip.js", "static/css/app.css", "templates/index.html"):
        with open(root / path, "a", encoding="utf-8") as f:
            f.write("\n")
        seen.add(Page(SETTINGS, str(root)).version)
    (root / "static" / "js" / "new.js").write_text("export {};\n")
    seen.add(Page(SETTINGS, str(root)).version)
    assert len(seen) == 5


def test_while_developing_a_change_shows_at_once(root):
    page = Page(SETTINGS, str(root), watch=True)
    before = page.version
    assert page.version == before
    with open(root / "static" / "js" / "tip.js", "a", encoding="utf-8") as f:
        f.write("// changed\n")
    assert page.version != before
    assert f"/static/{page.version}/js/tip.js" in page.html


def test_what_was_worked_out_with_the_container_saves_reading_the_files(root, monkeypatch):
    with open(root / STAMP, "w", encoding="utf-8") as f:
        json.dump(stamp(str(root)), f)
    expected = Page(SETTINGS, str(root), watch=True)          # doesn't look at the stamp

    read = []
    real_open = open
    monkeypatch.setattr("builtins.open", lambda path, *a, **k: read.append(os.path.basename(path)) or real_open(path, *a, **k))
    page = Page(SETTINGS, str(root))
    html = page.html
    assert read == [STAMP, "index.html"]
    assert html == expected.html


# ---------------------------------------------------------------------------
# The service worker
# ---------------------------------------------------------------------------

def _told(script: str) -> dict:
    """What the server writes at the top of the worker."""
    return json.loads(re.match(r"self\.PAGE = (\{.*\});\n", script).group(1))


def test_the_worker_keeps_what_the_page_needs(client):
    answer = client.get("/sw.js")
    assert answer.status_code == 200 and answer.mimetype == "text/javascript"
    assert answer.headers["Cache-Control"] == "no-cache"
    told = _told(answer.get_data(as_text=True))

    html = client.get("/").get_data(as_text=True)
    needed = [a for a in _addresses(html) if a.startswith("/static/")]
    assert {f"/static/{told['version']}/{name}" for name in told["files"]} >= set(needed)
    assert not any(name.startswith("sample/") for name in told["files"])
    # All of them have to arrive, or the worker isn't installed at all.
    for name in told["files"]:
        assert client.get(f"/static/{told['version']}/{name}").status_code == 200, name


def test_a_new_version_of_the_page_is_a_new_worker(root):
    before = Page(SETTINGS, str(root)).worker
    assert Page(SETTINGS, str(root)).worker == before
    with open(root / "static" / "css" / "app.css", "a", encoding="utf-8") as f:
        f.write("\n")
    assert Page(SETTINGS, str(root)).worker != before


def test_the_worker_can_be_called_back(client, monkeypatch):
    import app as web

    assert page_settings()["worker"] == "on"
    assert page_settings(auth=False)["worker"] == "ask", "not while developing, unless asked for"
    monkeypatch.setenv("SERVICE_WORKER", "off")
    monkeypatch.setattr(web, "page", Page(page_settings()))
    script = client.get("/sw.js").get_data(as_text=True)
    assert "unregister()" in script and "respondWith" not in script


# ---------------------------------------------------------------------------
# Installing it
# ---------------------------------------------------------------------------

def _png_size(data: bytes) -> str:
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    width, height = struct.unpack(">II", data[16:24])
    return f"{width}x{height}"


def test_it_can_be_installed(client):
    html = client.get("/").get_data(as_text=True)
    assert '<link rel="manifest" href="/manifest.webmanifest">' in html
    answer = client.get("/manifest.webmanifest")
    assert answer.status_code == 200 and answer.mimetype == "application/manifest+json"
    told = answer.get_json()
    assert (told["name"], told["start_url"], told["scope"]) == ("video2notes", "/", "/")
    # An iPhone goes by "display" alone, and nobody could sign in to an app there (static/js/auth.js).
    assert (told["display_override"], told["display"]) == (["standalone"], "minimal-ui")
    assert "apple-mobile-web-app-capable" not in html
    assert f'<meta name="theme-color" content="{told["theme_color"]}">' in html
    shapes = set()
    for icon in told["icons"]:
        picture = client.get(icon["src"])
        assert picture.mimetype == icon["type"] and _png_size(picture.data) == icon["sizes"]
        shapes.add((icon["sizes"], icon.get("purpose", "any")))
    assert shapes == {("192x192", "any"), ("512x512", "any"), ("512x512", "maskable")}
    touch = re.search(r'<link rel="apple-touch-icon" href="([^"]+)">', html).group(1)
    assert _png_size(client.get(touch).data) == "180x180"


# ---------------------------------------------------------------------------
# What is in the page
# ---------------------------------------------------------------------------

def test_the_page_knows_the_settings_without_asking(client):
    html = client.get("/").get_data(as_text=True)
    told = re.search(r'<script type="application/json" id="settings">(.*?)</script>', html).group(1)
    assert json.loads(told) == SETTINGS
    tricky = Page({"title": "</script><b>"}).html
    assert "</script><b>" not in tricky


def test_the_page_names_the_limits_there_are(client):
    """It says so in plain text, so that nothing has to be filled in, and nothing moves, once the page is showing."""
    limits = page_settings()
    html = client.get("/").get_data(as_text=True)
    assert f"Up to {limits['max_minutes']} minutes and {limits['max_upload_bytes'] // 1024 // 1024} MB" in html


def test_modules_are_announced_so_that_they_load_side_by_side(client):
    html = client.get("/").get_data(as_text=True)
    announced = re.findall(r'<link rel="modulepreload" href="/static/\w+/js/([\w-]+\.js)">', html)
    assert sorted(announced) == sorted(os.listdir(os.path.join(ROOT, "static", "js")))
    assert html.index("modulepreload") < html.index("</head>")


# ---------------------------------------------------------------------------
# Compression
# ---------------------------------------------------------------------------

def test_texts_travel_compressed_when_the_browser_takes_it(client):
    for address in ("/", "/static/css/app.css", "/static/js/roll.js"):
        plain = client.get(address)
        packed = client.get(address, headers={"Accept-Encoding": "gzip, br"})
        assert "Content-Encoding" not in plain.headers
        assert packed.headers["Content-Encoding"] == "gzip" and packed.headers["Vary"] == "Accept-Encoding"
        assert gzip.decompress(packed.data) == plain.data
        assert len(packed.data) < 0.5 * len(plain.data)
        assert int(packed.headers["Content-Length"]) == len(packed.data)
        # Each kind has a tag of its own, and an answer that nothing changed.
        assert packed.headers["ETag"] != plain.headers["ETag"]
        assert client.get(address, headers={"Accept-Encoding": "gzip", "If-None-Match": packed.headers["ETag"]}).status_code == 304
    refused = client.get("/", headers={"Accept-Encoding": "gzip;q=0"})
    assert "Content-Encoding" not in refused.headers


def test_songs_travel_compressed_too(client, monkeypatch):
    import app as web

    score = b"<note/>" * 1000
    store = SimpleNamespace(get=lambda *_: {"title": "Song"}, read=lambda *_: score)
    monkeypatch.setattr(web.storage, "get_store", lambda: store)
    song = "/api/jobs/12345678-1234-4123-8123-123456789abc/files/"
    assert client.get(f"{song}sheet.musicxml").data == score
    packed = client.get(f"{song}sheet.musicxml", headers={"Accept-Encoding": "gzip"})
    assert packed.headers["Content-Encoding"] == "gzip" and packed.headers["Vary"] == "Accept-Encoding"
    assert gzip.decompress(packed.data) == score and int(packed.headers["Content-Length"]) == len(packed.data) < 200
    # A picture is as small as it gets already.
    assert "Content-Encoding" not in client.get(f"{song}roll.jpg", headers={"Accept-Encoding": "gzip"}).headers


# ---------------------------------------------------------------------------
# What the page makes of answers under /api/
# ---------------------------------------------------------------------------

def test_answers_are_never_stored_unless_they_say_so(client):
    assert client.get("/api/config").headers["Cache-Control"] == "no-store"
    assert client.get("/api/nothing").headers["Cache-Control"] == "no-store"


def test_a_kept_picture_is_for_this_sign_in_only(client, monkeypatch):
    import app as web

    store = SimpleNamespace(get=lambda *_: {"title": "Song"}, read=lambda *_: b"data")
    monkeypatch.setattr(web.storage, "get_store", lambda: store)
    song = "/api/jobs/12345678-1234-4123-8123-123456789abc/files/"
    picture = client.get(f"{song}roll.jpg").headers
    assert (picture["Cache-Control"], picture["Vary"]) == ("private, max-age=86400", "Authorization")
    assert client.get(f"{song}song.mid").headers["Cache-Control"] == "no-store"


def test_our_own_errors_are_json(client, monkeypatch):
    """The page repeats a request that was answered with a web page: that is Google, while our server isn't there."""
    import app as web

    def broken():
        raise RuntimeError("broken")

    monkeypatch.setattr(web.storage, "get_store", broken)
    answer = client.get("/api/jobs")
    assert answer.status_code == 500 and answer.get_json()["error"]


# ---------------------------------------------------------------------------
# The same page from the edge
# ---------------------------------------------------------------------------

def test_the_edge_gives_out_what_the_app_does(client, monkeypatch, tmp_path):
    """Files, texts and headers alike, so it makes no difference to a browser who answers."""
    import app as web
    from edge.build import build

    version = build(str(tmp_path)).version
    monkeypatch.setattr(web, "page", Page(page_settings(), watch=True))
    monkeypatch.setattr(web.page, "watch", False)
    page = client.get("/")
    for address in ("/", "/sw.js", "/robots.txt", "/static/js/main.js", *_addresses(page.get_data(as_text=True))):
        copy = tmp_path / (address.lstrip("/") or "index.html")
        assert copy.read_bytes() == client.get(address).data, address

    rules = (tmp_path / "_headers").read_text()
    for name in ("X-Frame-Options", "X-Content-Type-Options", "Referrer-Policy"):
        assert f"  {name}: {page.headers[name]}\n" in rules
    kept = client.get(f"/static/{version}/js/main.js").headers["Cache-Control"]
    assert f"/static/{version}/*\n  Cache-Control: {kept}\n" in rules
