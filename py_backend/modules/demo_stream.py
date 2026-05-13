"""Demo PTZ stream — loops a local video file as a virtual camera feed.

go2rtc 1.9+ rejects `exec:` / `ffmpeg:` sources submitted via the REST API
("source from insecure producer") — they can only be declared in a yaml config
loaded at startup. So demo mode works by writing a config file that pins the
looping ffmpeg source, then restarting go2rtc with `-config <path>`.

The renderer's PtzStreamPreview then connects to go2rtc over WebRTC using the
stream name (which is the camera id) — same path real cameras use. When the
demo project disconnects we restart go2rtc back to plain mode so subsequent
real-camera flows continue to work over the regular PUT /api/streams path.

System ffmpeg must be on PATH (or in a handful of well-known locations).
Demo mode is a developer / testing feature so this is acceptable; we error
gracefully if ffmpeg can't be found.
"""

from __future__ import annotations

import os
import shutil
import tempfile
import threading
from typing import Dict, Optional

from .go2rtc_manager import restart_with_config


_DEMO_STREAMS: Dict[str, str] = {}  # { stream_name: video_path }
_demo_lock = threading.Lock()
_config_path: Optional[str] = None  # path to the active demo yaml, if any


def _find_ffmpeg() -> Optional[str]:
    """Return an absolute path to ffmpeg, or None if not installed.

    go2rtc inherits the parent process PATH, but the packaged Electron app
    may launch without common Homebrew/usr-local paths. We resolve to an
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


def _yaml_escape(s: str) -> str:
    """Escape a string for safe embedding inside a yaml double-quoted scalar."""
    return s.replace('\\', '\\\\').replace('"', '\\"')


def _build_exec_src(ffmpeg: str, video_path: str) -> str:
    """Build the go2rtc `exec:` source string for one looping video.

    `-stream_loop -1` makes ffmpeg restart input forever, `-re` paces real-time.
    We re-encode to h264 baseline so the WebRTC path works regardless of the
    source codec; audio is muted because the screen recording has none worth
    streaming and audio negotiation just adds latency.

    go2rtc's exec parser respects double-quoted args, so the video path's
    spaces are tolerated when quoted.
    """
    return (
        f'exec:{ffmpeg} -hide_banner -loglevel warning '
        f'-re -stream_loop -1 -i "{video_path}" '
        f'-c:v libx264 -preset ultrafast -tune zerolatency '
        f'-profile:v baseline -pix_fmt yuv420p -g 30 '
        f'-an -f rtsp -rtsp_transport tcp {{output}}'
    )


def _write_config(streams: Dict[str, str]) -> Optional[str]:
    """Write a go2rtc yaml at a stable temp path and return its path.

    Using a stable path lets repeated calls rewrite the same file instead of
    leaking new temp files each time the demo is reconnected.
    """
    global _config_path
    if not streams:
        return None
    if _config_path is None:
        fd, path = tempfile.mkstemp(prefix='paio-go2rtc-demo-', suffix='.yaml')
        os.close(fd)
        _config_path = path

    lines = ['streams:']
    for name, src in streams.items():
        lines.append(f'  {name}: "{_yaml_escape(src)}"')
    try:
        with open(_config_path, 'w') as f:
            f.write('\n'.join(lines) + '\n')
        return _config_path
    except OSError as e:
        print(f"  ⚠️  demo_stream: failed to write config: {e}", flush=True)
        return None


def start_demo_stream(stream_name: str, video_path: str) -> bool:
    """Register a looping ffmpeg source under `stream_name` in go2rtc.

    Idempotent: re-registering the same name+path is a no-op. Adding or
    changing entries triggers a go2rtc restart so the new yaml takes effect.
    """
    print(f"  🎬 demo_stream.start_demo_stream(name={stream_name!r}, path={video_path!r})", flush=True)
    if not stream_name or not video_path:
        print(f"  ❌ demo_stream: blank stream_name or video_path", flush=True)
        return False
    if not os.path.isfile(video_path):
        print(f"  ❌ demo_stream: file not found: {video_path}", flush=True)
        return False

    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        print("  ❌ demo_stream: ffmpeg not found on PATH — demo PTZ feed disabled", flush=True)
        return False
    print(f"  🎬 demo_stream: using ffmpeg at {ffmpeg}", flush=True)

    with _demo_lock:
        if _DEMO_STREAMS.get(stream_name) == video_path and _config_path:
            print(f"  🎬 demo_stream: already wired up for {stream_name} -> {video_path}", flush=True)
            return True

        _DEMO_STREAMS[stream_name] = video_path

        streams = {
            name: _build_exec_src(ffmpeg, path)
            for name, path in _DEMO_STREAMS.items()
        }
        cfg = _write_config(streams)
        if not cfg:
            print("  ❌ demo_stream: yaml write failed", flush=True)
            return False
        print(f"  🎬 demo_stream: wrote yaml at {cfg}", flush=True)
        # Echo the yaml content so the user can confirm go2rtc receives a
        # valid config — particularly useful when streams break and we
        # need to know exactly what was passed in.
        try:
            with open(cfg, 'r') as _f:
                contents = _f.read()
            print(f"  🎬 demo_stream: yaml contents follow ▼\n{contents}  🎬 demo_stream: yaml contents end ▲", flush=True)
        except OSError as e:
            print(f"  ⚠️  demo_stream: could not read back yaml: {e}", flush=True)

    print(f"  🎬 demo_stream: calling restart_with_config({cfg!r})", flush=True)
    ok = restart_with_config(cfg)
    if ok:
        print(f"  ✅ demo_stream: go2rtc restarted with demo config for '{stream_name}'", flush=True)
    else:
        print(f"  ❌ demo_stream: go2rtc restart returned False", flush=True)
    return ok


def get_active_demo_streams() -> Dict[str, str]:
    """Return a copy of currently-registered demo streams. Useful for tests
    and for the diagnostic logs that report demo state on CONNECT_CHURCH."""
    with _demo_lock:
        return dict(_DEMO_STREAMS)


def stop_demo_stream(stream_name: Optional[str] = None) -> None:
    """Drop demo source(s) and restart go2rtc back to plain mode.

    With `stream_name=None`, all demo sources are torn down (used on
    DISCONNECT_CHURCH so we don't keep an ffmpeg subprocess running after
    the demo project unloads).
    """
    global _config_path
    with _demo_lock:
        if stream_name:
            _DEMO_STREAMS.pop(stream_name, None)
        else:
            _DEMO_STREAMS.clear()
        remaining = dict(_DEMO_STREAMS)
        cfg_path_to_delete = None
        if not remaining and _config_path:
            cfg_path_to_delete = _config_path
            _config_path = None
            new_cfg = None
        else:
            new_cfg = _write_config({
                name: _build_exec_src(_find_ffmpeg() or 'ffmpeg', path)
                for name, path in remaining.items()
            }) if remaining else None

    # Restart outside the lock to avoid nesting locks across modules
    restart_with_config(new_cfg)
    if cfg_path_to_delete:
        try:
            os.unlink(cfg_path_to_delete)
        except OSError:
            pass
        print("  🛑 demo_stream: all demo streams stopped", flush=True)
