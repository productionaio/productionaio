"""Demo PTZ stream — loops a local video file as a virtual camera feed.

The flow:
  1. Ensure go2rtc is running (the existing manager handles that).
  2. Register a go2rtc stream whose `src` is an `exec:` command running ffmpeg
     with `-stream_loop -1` so the file plays forever, pushing RTSP into go2rtc's
     internal RTSP receiver via the `{output}` template.
  3. The renderer's PtzStreamPreview then connects to go2rtc over WebRTC using
     the stream name (which is the camera id) — same path real cameras use.

We require system ffmpeg on PATH. Demo mode is a developer / testing feature,
so this is acceptable; we error gracefully if ffmpeg can't be found.
"""

from __future__ import annotations

import os
import shutil
import threading
import urllib.error
import urllib.parse
import urllib.request
from typing import Dict, Optional

from .go2rtc_manager import GO2RTC_BASE, _start_process, _lock as _go2rtc_lock


_DEMO_STREAMS: Dict[str, str] = {}  # { stream_name: video_path }
_demo_lock = threading.Lock()


def _find_ffmpeg() -> Optional[str]:
    """Return an absolute path to ffmpeg, or None if not installed.

    go2rtc's exec: source inherits the parent process PATH, but the bundled
    app may not include common Homebrew/usr-local paths. We resolve to an
    absolute path so the exec command works regardless.
    """
    found = shutil.which('ffmpeg')
    if found:
        return found
    for candidate in (
        '/opt/homebrew/bin/ffmpeg',
        '/usr/local/bin/ffmpeg',
        '/usr/bin/ffmpeg',
        r'C:\Program Files\ffmpeg\bin\ffmpeg.exe',
    ):
        if os.path.isfile(candidate):
            return candidate
    return None


def _put_stream(name: str, src: str) -> bool:
    qs = urllib.parse.urlencode({"name": name, "src": src})
    url = f"{GO2RTC_BASE}/api/streams?{qs}"
    req = urllib.request.Request(url, method="PUT")
    try:
        with urllib.request.urlopen(req, timeout=2) as resp:
            return 200 <= resp.status < 300
    except (urllib.error.URLError, OSError) as e:
        print(f"  ⚠️  go2rtc: demo PUT /api/streams failed for '{name}': {e}", flush=True)
        return False


def _delete_stream(name: str) -> None:
    qs = urllib.parse.urlencode({"src": name})
    url = f"{GO2RTC_BASE}/api/streams?{qs}"
    req = urllib.request.Request(url, method="DELETE")
    try:
        with urllib.request.urlopen(req, timeout=2):
            return
    except (urllib.error.URLError, OSError):
        return


def start_demo_stream(stream_name: str, video_path: str) -> bool:
    """Register a looping ffmpeg source under `stream_name` in go2rtc.

    Idempotent: re-registering the same name+path is a no-op. If the path
    changes, the source is replaced.
    """
    if not stream_name or not video_path:
        return False
    if not os.path.isfile(video_path):
        print(f"  ⚠️  demo_stream: file not found: {video_path}", flush=True)
        return False

    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        print("  ⚠️  demo_stream: ffmpeg not found on PATH — demo PTZ feed disabled", flush=True)
        return False

    with _go2rtc_lock:
        if not _start_process():
            print("  ⚠️  demo_stream: go2rtc unavailable", flush=True)
            return False

    with _demo_lock:
        if _DEMO_STREAMS.get(stream_name) == video_path:
            return True  # already registered for this path

        # go2rtc's exec: source replaces {output} with an internal RTSP push URL.
        # `-stream_loop -1` makes ffmpeg restart input forever, `-re` paces real-time.
        # We re-encode to h264 baseline so the WebRTC path works regardless of the
        # source codec; audio is muted because the screen recording has none worth
        # streaming and audio negotiation just adds latency.
        src = (
            f'exec:{ffmpeg} -hide_banner -loglevel error '
            f'-re -stream_loop -1 -i "{video_path}" '
            f'-c:v libx264 -preset ultrafast -tune zerolatency '
            f'-profile:v baseline -pix_fmt yuv420p -g 30 '
            f'-an -f rtsp -rtsp_transport tcp {{output}}'
        )
        ok = _put_stream(stream_name, src)
        if ok:
            _DEMO_STREAMS[stream_name] = video_path
            print(f"  🎬 demo_stream: registered '{stream_name}' looping {video_path}", flush=True)
        return ok


def stop_demo_stream(stream_name: Optional[str] = None) -> None:
    """Remove demo source(s) from go2rtc.

    With `stream_name=None`, all demo sources are torn down (used on
    DISCONNECT_CHURCH so we don't keep an ffmpeg subprocess running after
    the demo project unloads).
    """
    with _demo_lock:
        names = [stream_name] if stream_name else list(_DEMO_STREAMS.keys())
        for name in names:
            _delete_stream(name)
            _DEMO_STREAMS.pop(name, None)
            print(f"  🛑 demo_stream: stopped '{name}'", flush=True)
