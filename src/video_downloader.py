"""
Video download functionality for Light to Sheet.

Downloads YouTube videos using one of two strategies:

  1. **Download Proxy** (production) — If DOWNLOAD_PROXY_URL is set, sends
     the URL to an external proxy server running on a residential IP
     (e.g., your Mac via Cloudflare Tunnel).  The proxy downloads the video
     with yt-dlp and streams it back.

  2. **yt-dlp direct** (local dev) — Falls back to downloading directly
     with yt-dlp when no proxy is configured.

See DOWNLOAD_PROXY_SETUP.md for production proxy setup.
"""

from __future__ import annotations

import os
from collections.abc import Callable
from urllib.parse import urlparse, parse_qs, unquote

import requests

from . import MAX_UPLOAD_BYTES
from .errors import DownloadFailedError, NotPianoError, VideoError
from .later import Later

yt_dlp = Later("yt_dlp")            # hundreds of files, and not needed when there is a proxy


# --- Configuration ---

# 720p is plenty and H.264 decodes fastest. The notes are read from the picture;
# the sound tells the octave, the pedal and how loud each note is, so it is
# fetched too, at the smallest size there is. Falls back step by step to
# whatever exists (without sound, the engine makes do).
YTDLP_FORMAT = ("bv*[height<=720][vcodec^=avc1]+wa[ext=m4a]/bv*[height<=720]+wa/b[height<=720]/"
                "bv*[height<=720]/b")

_PROXY_URL = os.environ.get("DOWNLOAD_PROXY_URL", "").rstrip("/")
_PROXY_KEY = os.environ.get("PROXY_API_KEY", "")
_PROXY_CONNECT_TIMEOUT = 30   # 30s to establish connection
_PROXY_READ_TIMEOUT = 600     # 10 min for the full download stream


def prepare() -> None:
    """Load now what the first download would have to wait for."""
    if not _PROXY_URL:
        yt_dlp.load()


def download_youtube_video(
    url: str, job_dir: str, arriving: Callable[[int, int], None] = lambda got, size: None,
) -> tuple[str, str, str]:
    """Download a YouTube video and return ``(file_path, title, video_id)``.

    Uses the download proxy in production, yt-dlp directly in local dev.
    The video is downloaded into job_dir so it's cleaned up with the job.
    Title is an empty string if it couldn't be determined.

    ``arriving(got, size)`` is called again and again with the bytes that have
    come and those there are in all (0: not known). What it raises ends the
    download. A video may be as large as an upload.
    """
    video_id = _extract_video_id(url)
    if not video_id:
        raise DownloadFailedError(f"Could not extract video ID from: {url}")

    output_path = os.path.join(job_dir, "downloaded.mp4")

    def came(got: int, size: int) -> None:
        if max(got, size) > MAX_UPLOAD_BYTES:
            raise VideoError(f"That video is larger than {MAX_UPLOAD_BYTES // (1024 * 1024)} MB. "
                             "Download it yourself, cut out the part you need, and upload that.")
        arriving(got, size)

    if _PROXY_URL:
        title = _download_via_proxy(url, output_path, came)
    else:
        title = _download_via_ytdlp(url, output_path, came)

    return output_path, title, video_id


# --- Strategy 1: Download Proxy (production) ---

def _download_via_proxy(url: str, output_path: str, came: Callable[[int, int], None]) -> str:
    """Call the home download proxy to fetch the video (with retry).

    Returns the video title if the proxy provided one via the X-Video-Title
    response header, else empty string.
    """
    import time as _time

    endpoint = f"{_PROXY_URL}/download"
    headers = {"Content-Type": "application/json"}
    if _PROXY_KEY:
        headers["Authorization"] = f"Bearer {_PROXY_KEY}"

    print(f"[proxy] Requesting download from proxy: {url}")

    max_retries = 2
    last_error: Exception | None = None
    for attempt in range(1 + max_retries):
        try:
            resp = requests.post(
                endpoint,
                json={"url": url},
                headers=headers,
                stream=True,
                timeout=(_PROXY_CONNECT_TIMEOUT, _PROXY_READ_TIMEOUT),
            )
            break  # success — got a response
        except (requests.ConnectionError, requests.Timeout) as e:
            last_error = e
            if attempt < max_retries:
                wait = 2 ** attempt  # 1s, 2s
                print(f"[proxy] Attempt {attempt + 1} failed, retrying in {wait}s...")
                _time.sleep(wait)
                continue
            if isinstance(e, requests.ConnectionError):
                raise DownloadFailedError("Cannot reach download proxy — is it running?")
            raise DownloadFailedError("Download proxy timed out (10 min limit)")
        except requests.RequestException as e:
            raise DownloadFailedError(f"Proxy request failed: {e}")

    if resp.status_code != 200:
        try:
            detail = resp.json().get("error", "")
        except Exception:
            detail = ""
        # Fall back to a generic message if detail is empty or looks like HTML
        if not detail or "<html" in detail.lower():
            detail = f"Proxy returned HTTP {resp.status_code}"
        # Truncate to avoid huge error strings
        if len(detail) > 500:
            detail = detail[:500] + "..."
        if resp.status_code == 403 and "piano" in detail.lower():
            raise NotPianoError(detail)
        raise DownloadFailedError(detail)

    # Stream response body to disk
    try:
        size, got = int(resp.headers.get("Content-Length") or 0), 0
        with resp, open(output_path, "wb") as f:
            came(0, size)
            for chunk in resp.iter_content(chunk_size=1024 * 1024):
                got += len(chunk)
                came(got, size)
                f.write(chunk)
    except requests.RequestException as e:
        if os.path.exists(output_path):
            os.remove(output_path)
        raise DownloadFailedError(f"Download stream interrupted: {e}")

    size = os.path.getsize(output_path)
    if size < 100_000:
        os.remove(output_path)
        raise DownloadFailedError(f"Proxy returned a file too small ({size} bytes)")

    print(f"[proxy] Downloaded {size / 1024 / 1024:.1f} MB → {output_path}")

    encoded_title = resp.headers.get("X-Video-Title", "")
    return unquote(encoded_title) if encoded_title else ""


# --- Strategy 2: yt-dlp direct (local dev) ---

def _download_via_ytdlp(url: str, output_path: str, came: Callable[[int, int], None]) -> str:
    """Download directly with yt-dlp (works from residential IPs).

    Returns the video title if yt-dlp provided one, else empty string.
    """
    print(f"[yt-dlp] Downloading: {url}")
    trouble: list[Exception] = []

    def hook(news: dict) -> None:
        try:                                    # picture and sound come one after the other
            came(news.get("downloaded_bytes") or 0, news.get("total_bytes") or 0)
        except Exception as e:
            trouble.append(e)                   # yt-dlp would make an error of its own of it
            raise

    ydl_opts = {
        "format": YTDLP_FORMAT,
        "merge_output_format": "mp4",
        "outtmpl": output_path,
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "progress_hooks": [hook],
    }

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=True)
    except Exception as e:
        if trouble:
            raise trouble[0]
        raise DownloadFailedError(f"yt-dlp could not download the video: {e}") from e

    if not os.path.exists(output_path):
        raise DownloadFailedError("yt-dlp finished but no file was created")

    title = (info or {}).get("title", "") or ""
    print(f"[yt-dlp] Downloaded → {output_path} · title={title!r}")
    return title


# --- Helpers ---

_YOUTUBE_HOSTS = {
    "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com",
    "youtu.be", "www.youtu.be",
}


def _extract_video_id(url: str) -> str | None:
    """Extract YouTube video ID from various URL formats.

    Only accepts http/https URLs from known YouTube hostnames.
    Returns None if the URL is not a recognized YouTube video URL.
    """
    parsed = urlparse(url)

    if parsed.scheme not in ("http", "https"):
        return None

    host = parsed.hostname or ""
    if host not in _YOUTUBE_HOSTS:
        return None

    if host in ("youtu.be", "www.youtu.be"):
        return parsed.path.lstrip("/").split("/")[0].split("?")[0]

    # youtube.com variants
    qs = parse_qs(parsed.query)
    if "v" in qs:
        return qs["v"][0]
    # /embed/ID, /shorts/ID and /live/ID formats
    for prefix in ("/embed/", "/shorts/", "/live/"):
        if parsed.path.startswith(prefix):
            return parsed.path[len(prefix):].split("/")[0] or None

    return None
