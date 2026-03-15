"""Stream server — manages go2rtc subprocess for RTSP → WebRTC conversion.

go2rtc is a lightweight media server that accepts RTSP input and serves
WebRTC/HLS to browsers.  We spawn it as a subprocess and configure streams
dynamically via its REST API.

On first run, if go2rtc is not found, it will be auto-downloaded from GitHub.

WebRTC signaling endpoint (used by VideoPlayer.jsx):
    POST http://localhost:{GO2RTC_PORT}/api/webrtc?src={camera_id}
    Body: SDP offer (application/sdp)
    Response: SDP answer

Stream management API:
    PUT  http://localhost:{GO2RTC_PORT}/api/streams?src={camera_id}
    Body: rtsp://camera_ip:554/stream1
"""

from __future__ import annotations

import io
import os
import platform
import shutil
import stat
import subprocess
import sys
import threading
import time
import zipfile
from typing import Dict, Optional
from urllib import request, error as urlerror

GO2RTC_VERSION = "1.9.14"
GO2RTC_PORT = 1984
_process: Optional[subprocess.Popen] = None
_lock = threading.Lock()
_streams: Dict[str, str] = {}  # camera_id → rtsp_url


def _bin_dir() -> str:
    """Return the bin/ directory alongside the Python backend."""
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
    # 1. Check bin/ directory (where auto-download puts it)
    bin_dir = _bin_dir()
    binary_name = 'go2rtc.exe' if platform.system() == 'Windows' else 'go2rtc'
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


def _write_go2rtc_config(port: int) -> Optional[str]:
    """Generate go2rtc YAML config with STUN/ICE for remote WebRTC."""
    import json as _json
    config_dir = _bin_dir()
    config_path = os.path.join(config_dir, 'go2rtc.yaml')
    config = {
        'api': {'listen': f':{port}'},
        'webrtc': {
            'ice_servers': [
                {'urls': ['stun:stun.l.google.com:19302']},
                {'urls': ['stun:stun1.l.google.com:19302']},
            ],
        },
    }
    try:
        # Write as YAML-compatible (go2rtc also accepts YAML with simple key: value)
        # Include STUN + TURN for NAT traversal to remote operators
        lines = [
            f'api:',
            f'  listen: ":{port}"',
            f'webrtc:',
            f'  ice_servers:',
            f'    - urls: [stun:stun.l.google.com:19302]',
            f'    - urls: [stun:stun1.l.google.com:19302]',
            f'    - urls: [turn:bridge.productionaio.com:3478]',
            f'      username: paio',
            f'      credential: productionaio-turn',
            f'    - urls: [turn:bridge.productionaio.com:443?transport=tcp]',
            f'      username: paio',
            f'      credential: productionaio-turn',
        ]
        with open(config_path, 'w') as f:
            f.write('\n'.join(lines) + '\n')
        return config_path
    except Exception as e:
        print(f"  ⚠️  Failed to write go2rtc config: {e}", flush=True)
        return None


def start_stream_server(port: int = GO2RTC_PORT) -> bool:
    """Start go2rtc subprocess.  Returns True if started or already running."""
    global _process, GO2RTC_PORT
    GO2RTC_PORT = port

    with _lock:
        if _process and _process.poll() is None:
            return True  # Already running

        binary = _find_go2rtc()
        if not binary:
            print("  ⚠️  go2rtc not available — camera feeds will show placeholders", flush=True)
            return False

        env = os.environ.copy()
        config_path = _write_go2rtc_config(port)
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

        # Give it a moment to start
        time.sleep(0.5)
        if _process.poll() is not None:
            print(f"  ❌ go2rtc exited immediately (code {_process.returncode})", flush=True)
            _process = None
            return False

        print(f"  ✅ go2rtc stream server started on port {port} (PID {_process.pid})", flush=True)

        # Log output in background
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

        return True


def stop_stream_server():
    """Stop go2rtc subprocess."""
    global _process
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


def add_stream(camera_id: str, rtsp_url: str) -> bool:
    """Register an RTSP stream with go2rtc."""
    if not rtsp_url:
        return False

    _streams[camera_id] = rtsp_url

    if not _process or _process.poll() is not None:
        # go2rtc not running — streams will be added when it starts
        return False

    try:
        url = f"http://localhost:{GO2RTC_PORT}/api/streams?src={camera_id}"
        req = request.Request(url, data=rtsp_url.encode('utf-8'), method='PUT')
        req.add_header('Content-Type', 'text/plain')
        with request.urlopen(req, timeout=3) as resp:
            return resp.status < 400
    except Exception as e:
        print(f"  ⚠️  Failed to add stream {camera_id}: {e}", flush=True)
        return False


def remove_stream(camera_id: str):
    """Remove a stream from go2rtc."""
    _streams.pop(camera_id, None)

    if not _process or _process.poll() is not None:
        return

    try:
        url = f"http://localhost:{GO2RTC_PORT}/api/streams?src={camera_id}"
        req = request.Request(url, method='DELETE')
        with request.urlopen(req, timeout=3):
            pass
    except Exception:
        pass


def register_all_streams():
    """Re-register all known streams (e.g. after go2rtc restart)."""
    for cam_id, url in _streams.items():
        add_stream(cam_id, url)


def get_webrtc_url(camera_id: str) -> str:
    """Return the WebRTC signaling URL for a given camera."""
    return f"http://localhost:{GO2RTC_PORT}/api/webrtc?src={camera_id}"


def is_running() -> bool:
    """Check if go2rtc is running."""
    return _process is not None and _process.poll() is None
