"""Stream server — manages go2rtc subprocess for RTSP → WebRTC conversion.

go2rtc is a lightweight media server that accepts RTSP input and serves
WebRTC/HLS to browsers.  We spawn it as a subprocess and configure streams
dynamically via its REST API.

WebRTC signaling endpoint (used by VideoPlayer.jsx):
    POST http://localhost:{GO2RTC_PORT}/api/webrtc?src={camera_id}
    Body: SDP offer (application/sdp)
    Response: SDP answer

Stream management API:
    PUT  http://localhost:{GO2RTC_PORT}/api/streams?src={camera_id}
    Body: rtsp://camera_ip:554/stream1
"""

from __future__ import annotations

import json
import os
import platform
import shutil
import signal
import subprocess
import threading
import time
from typing import Dict, Optional
from urllib import request, error

GO2RTC_PORT = 1984
_process: Optional[subprocess.Popen] = None
_lock = threading.Lock()
_streams: Dict[str, str] = {}  # camera_id → rtsp_url


def _find_go2rtc() -> Optional[str]:
    """Locate the go2rtc binary."""
    # 1. Check alongside the Python backend
    backend_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    candidates = [
        os.path.join(backend_dir, 'go2rtc'),
        os.path.join(backend_dir, 'bin', 'go2rtc'),
        os.path.join(backend_dir, '..', 'bin', 'go2rtc'),
    ]

    # Platform-specific binary name
    if platform.system() == 'Windows':
        candidates = [c + '.exe' for c in candidates] + candidates

    for path in candidates:
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path

    # 2. Check system PATH
    found = shutil.which('go2rtc')
    if found:
        return found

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
            print("  ⚠️  go2rtc binary not found — camera feeds will show placeholders", flush=True)
            print("     Download from https://github.com/AlexxIT/go2rtc/releases", flush=True)
            return False

        try:
            # Minimal config — just set the API port, streams added dynamically
            config = {
                "api": {"listen": f":{port}"},
                "webrtc": {"listen": f":{port + 1}"},
            }
            config_path = os.path.join(os.path.dirname(binary), 'go2rtc.yaml')
            import yaml
        except ImportError:
            # No yaml module — write JSON config (go2rtc also accepts yaml-like JSON)
            config_path = None

        env = os.environ.copy()
        args = [binary, '-api', f':{port}']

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
