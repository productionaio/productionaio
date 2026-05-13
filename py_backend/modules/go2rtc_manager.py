"""go2rtc subprocess manager.

Spawns a single go2rtc child process on demand and registers RTSP/RTMP
streams with it via the REST API. Returns HLS playlist URLs that Chromium
can play directly in a <video> element.

Usage from main.py:
    from modules.go2rtc_manager import ensure_hls_url, stop_go2rtc

The process is started lazily on the first ensure_hls_url() call and
stopped via stop_go2rtc() during shutdown.
"""

from __future__ import annotations

import os
import platform
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Dict, Optional

# Local-only — go2rtc binds to 127.0.0.1
GO2RTC_PORT = 1984
GO2RTC_HOST = "127.0.0.1"
GO2RTC_BASE = f"http://{GO2RTC_HOST}:{GO2RTC_PORT}"

_proc: Optional[subprocess.Popen] = None
_lock = threading.Lock()
_registered: Dict[str, str] = {}  # name -> rtsp_url
_active_config_path: Optional[str] = None  # path of yaml passed to go2rtc, if any


def _binary_name() -> str:
    """Return the platform-appropriate go2rtc binary filename."""
    sys_name = platform.system()
    machine = platform.machine().lower()
    if sys_name == "Darwin":
        if machine in ("arm64", "aarch64"):
            return "go2rtc_mac_arm64"
        return "go2rtc_mac_amd64"
    # Windows / Linux not currently shipped — caller will get FileNotFoundError
    if sys_name == "Windows":
        return "go2rtc.exe"
    return "go2rtc"


def _find_binary() -> Optional[str]:
    """Locate the bundled go2rtc binary in the most likely Electron resource paths.

    PyInstaller frozen + Electron asar packaging puts extraResources at
    `<resources>/go2rtc/<binary>`. In dev (non-frozen) the binary lives under
    `build/bin/<binary>` at the repo root.
    """
    name = _binary_name()
    candidates = []

    # PyInstaller _MEIPASS — when frozen, look for a bundled go2rtc dir
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidates.append(os.path.join(meipass, "go2rtc", name))

    # Electron extraResources — relative to the executable. The PyInstaller
    # binary lives at .../Resources/py_backend_dist/paio-backend/, and
    # extraResources puts go2rtc at .../Resources/go2rtc/.
    if getattr(sys, "frozen", False):
        exe_dir = os.path.dirname(os.path.abspath(sys.executable))
        # Walk up until we find a Resources/go2rtc dir
        for up in range(0, 6):
            base = exe_dir
            for _ in range(up):
                base = os.path.dirname(base)
            candidate = os.path.join(base, "go2rtc", name)
            candidates.append(candidate)

    # Dev mode — repo build/bin/
    here = os.path.dirname(os.path.abspath(__file__))
    repo_root = os.path.dirname(os.path.dirname(here))
    candidates.append(os.path.join(repo_root, "build", "bin", name))

    for path in candidates:
        if os.path.isfile(path):
            return path
    return None


def _is_running() -> bool:
    """Return True if go2rtc API responds on the expected port."""
    try:
        with urllib.request.urlopen(f"{GO2RTC_BASE}/api", timeout=0.5) as resp:
            return resp.status == 200
    except (urllib.error.URLError, OSError):
        return False


def _start_process(config_path: Optional[str] = None) -> bool:
    """Start the go2rtc subprocess if not already running. Returns success.

    When `config_path` is provided, go2rtc is launched with `-config <path>`.
    This is the only path that supports declaring `exec:` / `ffmpeg:` sources
    — those are rejected by the REST API for security reasons in go2rtc 1.9+.
    """
    global _proc, _active_config_path

    # "Ensure running" semantics — if an instance is already up, it's reused
    # regardless of what config the caller asked for. Callers that need a
    # specific config (e.g. demo mode loading exec: sources) must go through
    # restart_with_config() so the swap is explicit.
    if _proc is not None and _proc.poll() is None:
        return True

    if _is_running():
        # Something else (or a leftover) is on 1984 — assume it's usable.
        return True

    binary = _find_binary()
    if binary is None:
        print(f"  ⚠️  go2rtc: binary '{_binary_name()}' not found in any expected location", flush=True)
        return False

    try:
        os.chmod(binary, 0o755)
    except OSError:
        pass

    cmd = [binary]
    if config_path:
        cmd += ['-config', config_path]

    print(f"  ▶ go2rtc: launching {cmd}", flush=True)

    try:
        # go2rtc v1.9.x serves the REST API on :1984 by default with no
        # arguments — earlier flag spellings (-listen, -api) are rejected and
        # cause the process to exit immediately. Pipe stderr so we can
        # surface any startup error if the API never comes online.
        _proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            stdin=subprocess.DEVNULL,
            close_fds=True,
        )
        _active_config_path = config_path
        print(f"  ▶ go2rtc: spawned pid={_proc.pid} config={config_path!r}", flush=True)
    except (OSError, FileNotFoundError) as e:
        print(f"  ❌ go2rtc: failed to spawn ({e})", flush=True)
        return False

    # Wait up to 3s for the API to come online
    for attempt in range(30):
        if _is_running():
            elapsed_ms = (attempt + 1) * 100
            print(f"  ✅ go2rtc started (pid {_proc.pid}, port {GO2RTC_PORT}, ready in ~{elapsed_ms}ms)", flush=True)
            # Drain stdout/stderr in background so the OS pipe buffers never
            # fill up during a long session (which would block go2rtc on its
            # next write). Daemon threads exit when the parent does. We
            # echo lines to our own stdout while draining so any runtime
            # errors (port collision, config parse failure, etc.) surface in
            # the user-visible log instead of being swallowed silently.
            def _drain(stream, label):
                try:
                    while True:
                        line = stream.readline()
                        if not line:
                            break
                        try:
                            text = line.decode('utf-8', errors='replace').rstrip()
                        except Exception:
                            continue
                        if text:
                            print(f"  · go2rtc[{label}] {text}", flush=True)
                except Exception:
                    pass
            for stream, label in ((_proc.stdout, 'out'), (_proc.stderr, 'err')):
                if stream is not None:
                    threading.Thread(target=_drain, args=(stream, label), daemon=True).start()
            return True
        # If the process died early, bail out immediately rather than waiting
        # the full 3 s. This lets us surface the stderr below right away.
        if _proc.poll() is not None:
            print(f"  ❌ go2rtc: process exited prematurely with code {_proc.returncode}", flush=True)
            break
        time.sleep(0.1)

    # Capture whatever go2rtc wrote to stderr so the failure isn't silent.
    # Terminate first if still running so .read() doesn't block on an open pipe.
    err_snippet = b''
    try:
        if _proc.poll() is None:
            _proc.terminate()
            try:
                _proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                _proc.kill()
        if _proc.stderr is not None:
            err_snippet = _proc.stderr.read(200) or b''
    except Exception:
        pass
    err_text = err_snippet.decode('utf-8', errors='replace').strip()
    if err_text:
        print(f"  ❌ go2rtc: API never came online — stderr: {err_text}", flush=True)
    else:
        print("  ❌ go2rtc: process started but API never came online", flush=True)
    return False


def _register_stream(name: str, src: str) -> bool:
    """Register an upstream RTSP/RTMP source under `name` via the go2rtc API."""
    qs = urllib.parse.urlencode({"name": name, "src": src})
    url = f"{GO2RTC_BASE}/api/streams?{qs}"
    req = urllib.request.Request(url, method="PUT")
    try:
        with urllib.request.urlopen(req, timeout=2) as resp:
            return 200 <= resp.status < 300
    except (urllib.error.URLError, OSError) as e:
        print(f"  ⚠️  go2rtc: PUT /api/streams failed for '{name}': {e}", flush=True)
        return False


def _inject_credentials(rtsp_url: str, user: str, password: str) -> str:
    """Embed user:pass into an rtsp:// or rtmp:// URL.

    Camera config keeps username/password in separate fields so we can show
    a password input in the UI; go2rtc, however, picks up credentials from
    the URL itself. We inject them only when:
      - scheme is rtsp/rtmp,
      - the URL doesn't already carry an `@` userinfo segment, and
      - a username is actually set.
    """
    if not user:
        return rtsp_url
    try:
        parsed = urllib.parse.urlparse(rtsp_url)
    except Exception:
        return rtsp_url
    scheme = (parsed.scheme or '').lower()
    if scheme not in ('rtsp', 'rtmp'):
        return rtsp_url
    if '@' in (parsed.netloc or ''):
        return rtsp_url  # caller already embedded credentials
    auth = urllib.parse.quote(user, safe='')
    if password:
        auth += ':' + urllib.parse.quote(password, safe='')
    new_netloc = f"{auth}@{parsed.netloc}"
    return urllib.parse.urlunparse(parsed._replace(netloc=new_netloc))


def ensure_hls_url(stream_name: str, rtsp_url: str,
                   rtsp_user: str = '', rtsp_password: str = '') -> Optional[str]:
    """Make sure go2rtc is running and the given stream is registered.

    Returns the HLS playlist URL Chromium can load, or None on failure.
    Credentials are inlined into the upstream URL before registration so
    go2rtc can authenticate.
    """
    if not stream_name or not rtsp_url:
        return None

    upstream = _inject_credentials(rtsp_url, rtsp_user or '', rtsp_password or '')

    with _lock:
        if not _start_process():
            return None

        # Re-register if the URL changed (camera IP edit, substream toggle,
        # or new credentials).
        if _registered.get(stream_name) != upstream:
            if not _register_stream(stream_name, upstream):
                return None
            _registered[stream_name] = upstream

    encoded = urllib.parse.quote(stream_name, safe="")
    return f"{GO2RTC_BASE}/api/stream.m3u8?src={encoded}"


def _terminate_proc() -> None:
    """Tear down the current go2rtc subprocess. Caller MUST hold `_lock`."""
    global _proc, _active_config_path
    if _proc is None:
        return
    try:
        _proc.terminate()
        try:
            _proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            _proc.kill()
            _proc.wait(timeout=1)
    except Exception:
        pass
    _proc = None
    _active_config_path = None
    _registered.clear()


def restart_with_config(config_path: Optional[str]) -> bool:
    """Restart go2rtc with the given config file (or none).

    Used by demo mode: `exec:` / `ffmpeg:` sources can only be loaded from a
    yaml config, so we kill the current go2rtc (which clears all PUT-registered
    streams) and start a fresh one with our config. Subsequent calls to
    `ensure_hls_url` then re-register real-camera sources via PUT on top of the
    new instance.
    """
    print(f"  🔁 go2rtc.restart_with_config({config_path!r})", flush=True)
    with _lock:
        if _active_config_path == config_path and _proc is not None and _proc.poll() is None:
            print(f"  🔁 go2rtc: already at requested config — skipping restart", flush=True)
            return True
        if _proc is not None:
            print(f"  🔁 go2rtc: terminating current pid={_proc.pid} (active_config={_active_config_path!r})", flush=True)
        _terminate_proc()
        # Brief pause to free the bind sockets — go2rtc keeps :1984 and :8554
        # held for a few ms after terminate; without this the relaunch hits
        # "address already in use" and the API never comes back online.
        time.sleep(0.3)
        ok = _start_process(config_path=config_path)
        print(f"  🔁 go2rtc: restart {'succeeded' if ok else 'FAILED'}", flush=True)
        return ok


def stop_go2rtc() -> None:
    """Terminate the go2rtc subprocess. Safe to call when not started."""
    with _lock:
        if _proc is None:
            return
        _terminate_proc()
        print("  🛑 go2rtc stopped", flush=True)
