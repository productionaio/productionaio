"""Stream server — manages go2rtc subprocess for RTSP → WebRTC conversion.

go2rtc is a lightweight media server that accepts RTSP input and serves
WebRTC/HLS to browsers.  We spawn it as a subprocess and configure streams
via go2rtc.yaml (pre-configured before launch).

On first run, if go2rtc is not found, it will be auto-downloaded from GitHub.

WebRTC signaling endpoint (used by VideoPlayer.jsx):
    POST http://localhost:{GO2RTC_PORT}/api/webrtc?src={stream_name}
    Body: SDP offer (application/sdp)
    Response: SDP answer
"""

from __future__ import annotations

import atexit
import io
import json as _json
import os
import platform
import re
import shutil
import stat
import subprocess
import sys
import threading
import time
import zipfile
from typing import Dict, List, Optional
from urllib import request, error as urlerror

GO2RTC_VERSION = "1.9.14"
GO2RTC_PORT = 1984
_process: Optional[subprocess.Popen] = None
_lock = threading.Lock()
_streams: Dict[str, str] = {}  # stream_name → source_url

# TURN credentials — override with TURN_USERNAME / TURN_CREDENTIAL env vars
_TURN_USERNAME = os.environ.get('TURN_USERNAME', 'paio')
_TURN_CREDENTIAL = os.environ.get('TURN_CREDENTIAL', 'productionaio-turn')

# Crash monitor
_monitor_thread: Optional[threading.Thread] = None
_monitor_stop = threading.Event()
_restart_count = 0
_MAX_RESTARTS = 3
_RESTART_BACKOFF_S = 10


def _monitor_go2rtc() -> None:
    """Background thread: detect unexpected go2rtc exits and restart up to _MAX_RESTARTS times."""
    global _restart_count
    _restart_count = 0
    while not _monitor_stop.wait(timeout=5):
        with _lock:
            proc = _process
        if proc is None:
            return  # stop_stream_server() was called
        if proc.poll() is None:
            continue  # still running
        # Unexpected exit
        exit_code = proc.returncode
        if _restart_count >= _MAX_RESTARTS:
            print(f"  ❌ go2rtc crashed (exit {exit_code}) — max restarts ({_MAX_RESTARTS}) reached, "
                  f"camera feeds will be offline", flush=True)
            return
        _restart_count += 1
        print(f"  ⚠️  go2rtc crashed (exit {exit_code}) — "
              f"restart {_restart_count}/{_MAX_RESTARTS} in {_RESTART_BACKOFF_S}s...", flush=True)
        if _monitor_stop.wait(timeout=_RESTART_BACKOFF_S):
            return  # stop requested during backoff
        print(f"  🔄 Restarting go2rtc...", flush=True)
        _start_go2rtc_process(GO2RTC_PORT)


def _bin_dir() -> str:
    """Return a writable directory for go2rtc binary + config.

    In packaged mode (PyInstaller .app bundle) the backend dir lives inside
    the read-only signed .app, so we can't download go2rtc there. Use
    PAIO_DATA_DIR (set by main.py from --config-dir) if available, otherwise
    fall back to the backend directory (dev mode).
    """
    data_dir = os.environ.get('PAIO_DATA_DIR')
    if data_dir:
        d = os.path.join(data_dir, 'bin')
    else:
        backend_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        d = os.path.join(backend_dir, 'bin')
    os.makedirs(d, exist_ok=True)
    return d


def _go2rtc_download_info() -> tuple:
    """Return (download_url, is_zip, binary_name) for the current platform."""
    system = platform.system().lower()
    machine = platform.machine().lower()

    # Normalize architecture names
    arch_map = {
        'x86_64': 'amd64', 'amd64': 'amd64',
        'aarch64': 'arm64', 'arm64': 'arm64',
        'armv7l': 'arm', 'armv6l': 'armv6',
        'i386': 'i386', 'i686': 'i386',
    }
    arch = arch_map.get(machine, machine)

    base = f"https://github.com/AlexxIT/go2rtc/releases/download/v{GO2RTC_VERSION}"

    if system == 'linux':
        filename = f"go2rtc_linux_{arch}"
        return f"{base}/{filename}", False, 'go2rtc'
    elif system == 'darwin':
        filename = f"go2rtc_mac_{arch}.zip"
        return f"{base}/{filename}", True, 'go2rtc'
    elif system == 'windows':
        win_arch = 'win64' if arch == 'amd64' else 'win32' if arch == 'i386' else f'win_{arch}'
        filename = f"go2rtc_{win_arch}.zip"
        return f"{base}/{filename}", True, 'go2rtc.exe'
    else:
        return None, False, 'go2rtc'


def _download_go2rtc() -> Optional[str]:
    """Download go2rtc binary for the current platform. Returns path or None."""
    url, is_zip, binary_name = _go2rtc_download_info()
    if not url:
        print(f"  ⚠️  No go2rtc binary available for {platform.system()} {platform.machine()}", flush=True)
        return None

    dest = os.path.join(_bin_dir(), binary_name)

    # Already downloaded?
    if os.path.isfile(dest) and os.access(dest, os.X_OK):
        return dest

    print(f"  📥 Downloading go2rtc v{GO2RTC_VERSION}...", flush=True)
    print(f"     {url}", flush=True)

    try:
        req = request.Request(url, headers={'User-Agent': 'ProductionAIO'})
        with request.urlopen(req, timeout=60) as resp:
            data = resp.read()

        if is_zip:
            # Extract binary from zip
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                # Find the go2rtc binary inside (could be at root or in a folder)
                names = zf.namelist()
                target = None
                for name in names:
                    basename = os.path.basename(name)
                    if basename == binary_name or basename == 'go2rtc' or basename == 'go2rtc.exe':
                        target = name
                        break
                if not target:
                    print(f"  ❌ go2rtc binary not found inside zip: {names}", flush=True)
                    return None

                with zf.open(target) as src, open(dest, 'wb') as dst:
                    dst.write(src.read())
        else:
            # Raw binary (Linux)
            with open(dest, 'wb') as f:
                f.write(data)

        # Make executable
        st = os.stat(dest)
        os.chmod(dest, st.st_mode | stat.S_IEXEC | stat.S_IXGRP | stat.S_IXOTH)

        size_mb = len(data) / (1024 * 1024)
        print(f"  ✅ go2rtc downloaded ({size_mb:.1f} MB) → {dest}", flush=True)
        return dest

    except Exception as e:
        print(f"  ❌ Failed to download go2rtc: {e}", flush=True)
        # Clean up partial download
        if os.path.exists(dest):
            try:
                os.remove(dest)
            except OSError:
                pass
        return None


def _find_go2rtc() -> Optional[str]:
    """Locate the go2rtc binary, downloading if necessary."""
    binary_name = 'go2rtc.exe' if platform.system() == 'Windows' else 'go2rtc'

    # 0. Check bundled resources path (packaged .app — go2rtc is in extraResources,
    #    code-signed with the app so macOS Gatekeeper won't block it).
    resources_path = os.environ.get('PAIO_RESOURCES_PATH')
    if resources_path:
        bundled = os.path.join(resources_path, binary_name)
        if os.path.isfile(bundled) and os.access(bundled, os.X_OK):
            return bundled

    # 1. Check bin/ directory (where auto-download puts it)
    bin_dir = _bin_dir()
    bin_path = os.path.join(bin_dir, binary_name)
    if os.path.isfile(bin_path) and os.access(bin_path, os.X_OK):
        return bin_path

    # 2. Check alongside the Python backend
    backend_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    candidates = [
        os.path.join(backend_dir, binary_name),
        os.path.join(backend_dir, '..', 'bin', binary_name),
    ]
    for path in candidates:
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path

    # 3. Check system PATH
    found = shutil.which('go2rtc')
    if found:
        return found

    # 4. Auto-download
    return _download_go2rtc()


def _write_go2rtc_config(port: int, streams: Optional[Dict[str, str]] = None) -> Optional[str]:
    """Generate go2rtc YAML config with streams, STUN/ICE for remote WebRTC.

    Streams are baked into the config so go2rtc loads them on startup,
    avoiding the flaky REST API for stream registration.
    """
    config_dir = _bin_dir()
    config_path = os.path.join(config_dir, 'go2rtc.yaml')
    try:
        lines = [
            'api:',
            f'  listen: ":{port}"',
            'rtsp:',
            '  listen: ":8554"',
            'webrtc:',
            '  ice_servers:',
            '    - urls: ["stun:stun.l.google.com:19302"]',
            '    - urls: ["stun:stun1.l.google.com:19302"]',
            '    - urls: ["turn:bridge.productionaio.com:3478"]',
            f'      username: {_TURN_USERNAME}',
            f'      credential: {_TURN_CREDENTIAL}',
        ]

        # Add pre-configured streams
        if streams:
            lines.append('streams:')
            _rtsp_re = re.compile(r'^rtsp://[^\n\r"\\]+$')
            for name, source in streams.items():
                # Reject obviously bogus sources to prevent YAML injection
                if not isinstance(source, str) or any(c in source for c in ('\n', '\r', '\t')):
                    print(f"  ⚠️  Skipping stream '{name}': invalid characters in source URL", flush=True)
                    continue
                if not _rtsp_re.match(source):
                    print(f"  ⚠️  Skipping stream '{name}': source URL must match rtsp://...", flush=True)
                    continue
                # Quote the source URL to handle special chars in YAML
                escaped = source.replace('\\', '\\\\').replace('"', '\\"')
                lines.append(f'  {name}: "{escaped}"')

        with open(config_path, 'w') as f:
            f.write('\n'.join(lines) + '\n')
        return config_path
    except Exception as e:
        print(f"  ⚠️  Failed to write go2rtc config: {e}", flush=True)
        return None


def _restart_with_streams():
    """Restart go2rtc with current streams baked into the config."""
    global _process
    with _lock:
        # Stop existing process
        if _process and _process.poll() is None:
            _process.terminate()
            try:
                _process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                _process.kill()
            _process = None

    # Re-start with streams in config (don't hold lock during start)
    _start_go2rtc_process(GO2RTC_PORT)


def _start_go2rtc_process(port: int) -> bool:
    """Internal: start go2rtc with all current _streams in config."""
    global _process, GO2RTC_PORT
    GO2RTC_PORT = port

    with _lock:
        if _process and _process.poll() is None:
            return True  # Already running

        binary = _find_go2rtc()
        if not binary:
            print("  ⚠️  go2rtc not available — camera feeds will show placeholders", flush=True)
            return False

        # Augment PATH so go2rtc's child ffmpeg processes can find ffmpeg
        # on packaged macOS apps (launched with minimal /usr/bin:/bin PATH).
        env = os.environ.copy()
        extra_paths = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin']
        env['PATH'] = os.pathsep.join(extra_paths + [env.get('PATH', '')])
        config_path = _write_go2rtc_config(port, _streams if _streams else None)
        args = [binary]
        if config_path:
            args += ['-config', config_path]
        else:
            args += ['-api', f':{port}']

        _process = subprocess.Popen(
            args,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=env,
        )

        # Log output in background (start immediately so we don't miss output)
        def _log_output():
            try:
                for line in _process.stdout:
                    text = line.decode('utf-8', errors='replace').rstrip()
                    if text:
                        print(f"  [go2rtc] {text}", flush=True)
            except Exception:
                pass

        t = threading.Thread(target=_log_output, daemon=True, name='go2rtc-log')
        t.start()

        # Wait for go2rtc API to be ready (poll until responsive)
        api_ready = False
        for attempt in range(20):  # Up to ~4s total
            if _process.poll() is not None:
                print(f"  ❌ go2rtc exited (code {_process.returncode})", flush=True)
                _process = None
                return False
            try:
                req = request.Request(f"http://localhost:{port}/api/streams")
                with request.urlopen(req, timeout=1):
                    api_ready = True
                    break
            except Exception:
                time.sleep(0.2)

        if not api_ready:
            print(f"  ⚠️  go2rtc started (PID {_process.pid}) but API not responding", flush=True)
        else:
            print(f"  ✅ go2rtc stream server ready on port {port} (PID {_process.pid})", flush=True)

        # Log what go2rtc actually has
        _log_registered_streams()

        # Start crash monitor (only if not already running)
        global _monitor_thread
        if _monitor_thread is None or not _monitor_thread.is_alive():
            _monitor_stop.clear()
            _monitor_thread = threading.Thread(
                target=_monitor_go2rtc, daemon=True, name='go2rtc-monitor'
            )
            _monitor_thread.start()

        return True


def start_stream_server(port: int = GO2RTC_PORT) -> bool:
    """Start go2rtc subprocess.  Returns True if started or already running."""
    return _start_go2rtc_process(port)


def stop_stream_server():
    """Stop go2rtc subprocess."""
    global _process
    # Signal monitor to stop before terminating the process
    _monitor_stop.set()
    with _lock:
        if _process and _process.poll() is None:
            _process.terminate()
            try:
                _process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                _process.kill()
            print("  🔌 go2rtc stream server stopped", flush=True)
        _process = None
        _streams.clear()


# Ensure go2rtc is killed when Python exits for any reason (crash, SIGKILL, dev
# mode Ctrl+C) — without this the go2rtc process can become an orphan that holds
# camera resources after the app closes.
def _atexit_stop():
    try:
        stop_stream_server()
    except Exception:
        pass

atexit.register(_atexit_stop)


def add_stream(camera_id: str, source_url: str) -> bool:
    """Register a stream with go2rtc.

    If go2rtc is already running, restarts it with the new stream in config.
    If not running, queues the stream for when go2rtc starts.
    """
    if not source_url:
        return False

    _streams[camera_id] = source_url

    if not _process or _process.poll() is not None:
        # go2rtc not running — stream stored, will be included when it starts
        return False

    # go2rtc is running — need to restart with updated config
    # (Deferred: we batch all add_stream calls, then restart once via
    #  ensure_streams_registered)
    return True


def ensure_streams_registered():
    """Ensure all queued streams are registered with go2rtc.

    Call this after all add_stream() calls are done. If go2rtc is running
    but missing streams, restarts it with the full config.
    """
    if not _streams:
        return

    if not _process or _process.poll() is not None:
        # Not running — start fresh with all streams
        _start_go2rtc_process(GO2RTC_PORT)
        return

    # Check if go2rtc already has all streams
    registered = _get_registered_streams()
    missing = [s for s in _streams if s not in registered]
    if not missing:
        print(f"  ✅ All {len(_streams)} streams already registered in go2rtc", flush=True)
        return

    print(f"  🔄 {len(missing)} streams missing from go2rtc, restarting with updated config...", flush=True)
    _restart_with_streams()


def _get_registered_streams() -> List[str]:
    """Query go2rtc for currently registered stream names."""
    try:
        url = f"http://localhost:{GO2RTC_PORT}/api/streams"
        req = request.Request(url)
        with request.urlopen(req, timeout=3) as resp:
            data = _json.loads(resp.read().decode('utf-8'))
            return list(data.keys()) if isinstance(data, dict) else []
    except Exception:
        return []


def remove_stream(camera_id: str):
    """Remove a stream from go2rtc (takes effect on next restart)."""
    _streams.pop(camera_id, None)


def register_all_streams():
    """Re-register all known streams (e.g. after go2rtc restart)."""
    if _streams:
        _restart_with_streams()


def _log_registered_streams():
    """Query go2rtc and log all registered streams for debugging."""
    names = _get_registered_streams()
    if names:
        print(f"  📋 go2rtc streams registered: {', '.join(names)}", flush=True)
    else:
        print(f"  ⚠️  go2rtc has NO streams registered!", flush=True)


def get_webrtc_url(camera_id: str) -> str:
    """Return the WebRTC signaling URL for a given camera."""
    return f"http://localhost:{GO2RTC_PORT}/api/webrtc?src={camera_id}"


def is_running() -> bool:
    """Check if go2rtc is running."""
    return _process is not None and _process.poll() is None
