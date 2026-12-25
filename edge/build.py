"""
Put the page together for the edge: ``python3 edge/build.py``.

Afterwards ``edge/dist`` holds, as plain files, what the app itself gives out as
well: the page, the service worker, the manifest, and everything in ``static/``
under its plain address and under the lasting one with the version in it. Python
alone is enough, none of the app's packages are needed.

See DEPLOYMENT.md, "The page from the edge".
"""

from __future__ import annotations

import os
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from src.page import Page, page_settings  # noqa: E402

# Cloudflare adds these to its answers. Without a rule of its own, a file is
# checked for changes every time, as it should be.
HEADERS = """\
/*
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
/static/{version}/*
  Cache-Control: public, max-age=31536000, immutable
"""


def build(out: str = os.path.join(ROOT, "edge", "dist")) -> Page:
    """Fill the folder ``out``. What was in it before is gone."""
    page = Page(page_settings(), watch=True)          # watch: look at the files, whatever a container was told
    shutil.rmtree(out, ignore_errors=True)
    for name in page.files:
        for folder in ("static", f"static/{page.version}"):
            copy = os.path.join(out, folder, name)
            os.makedirs(os.path.dirname(copy), exist_ok=True)
            shutil.copyfile(os.path.join(page.static, name), copy)
    for name in ("manifest.webmanifest", "robots.txt"):        # these two have their place at the top
        shutil.copyfile(os.path.join(page.static, name), os.path.join(out, name))
    for name, text in {"index.html": page.html, "sw.js": page.worker,
                       "_headers": HEADERS.format(version=page.version)}.items():
        with open(os.path.join(out, name), "w", encoding="utf-8") as f:
            f.write(text)
    return page


if __name__ == "__main__":
    print(f"Version {build().version} of the page is in edge/dist")
