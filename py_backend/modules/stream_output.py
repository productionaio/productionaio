"""Stream output — manages ffmpeg processes for streaming to external destinations.

Supports:
    RTMP  — YouTube Live, Facebook Live, Twitch, custom endpoints
    SRT   — Low-latency point-to-point (caller mode)

Each destination runs its own ffmpeg process reading from go2rtc's RTSP output
(or directly from a capture exec source) and re-encoding to the target.

Usage:
    from modules.stream_output import start_stream, stop_stream, stop_all, get_status

    start_stream('youtube', {
        'url': 'rtmp://a.rtmp.youtube.com/live2',
        'key': 'xxxx-xxxx-xxxx-xxxx',
        'source': 'decklink-program',
        'bitrate': '5M',
        'resolution': '1920x1080',
    })
"""

from __future__ import annotations

import os
import shutil
import subprocess
import threading
import time
from typing import Dict, Optional, Any

from modules.stream_server import GO2RTC_PORT

GO2RTC_RTSP_PORT = 8554  # go2rtc RTSP output port (configured in go2rtc.yaml)

_streams: Dict[str, Dict[str, Any]] = {}  # id → { proc, config, started_at, ... }
_lock = threading.Lock()


def _find_ffmpeg() -> Optional[str]:
    """Find ffmpeg binary.

    Resolution order:
      1. Bundled binary in extraResources (packaged .app / Windows installer).
         PAIO_RESOURCES_PATH is set by main.js when spawning the backend.
      2. System PATH — picks up Homebrew / system installs in dev mode.
    """
    # 1. Bundled binary (packaged build)
    resources_path = os.environ.get('PAIO_RESOURCES_PATH')
    if resources_path:
        binary_name = 'ffmpeg.exe' if os.name == 'nt' else 'ffmpeg'
        bundled = os.path.join(resources_path, binary_name)
        if os.path.isfile(bundled) and os.access(bundled, os.X_OK):
            return bundled

    # 2. System PATH (dev mode / Homebrew)
    return shutil.which('ffmpeg')


def start_stream(stream_id: str, config: Dict[str, Any]) -> Dict[str, Any]:
    """Start streaming to an external destination.

    config keys:
        url        — RTMP/SRT base URL (required)
        key        — Stream key (appended to URL for RTMP)
        source     — go2rtc stream name (default: 'decklink-program')
        bitrate    — Video bitrate (default: '4M')
        resolution — Output resolution (default: '1920x1080')
        protocol   — 'rtmp' or 'srt' (default: 'rtmp')
        audio      — Include audio (default: True)
    """
    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        return {"status": "error", "message": "ffmpeg not found"}

    with _lock:
        # Stop existing stream with same ID
        if stream_id in _streams:
            _stop_one(stream_id)

    source = config.get('source', 'decklink-program')
    bitrate = config.get('bitrate', '4M')
    resolution = config.get('resolution', '1920x1080')
    protocol = config.get('protocol', 'rtmp')
    url = config.get('url', '')
    key = config.get('key', '')
    include_audio = config.get('audio', True)

    if not url:
        return {"status": "error", "message": "No destination URL provided"}

    # Build input: pull from go2rtc RTSP output (much more reliable for re-streaming
    # than the HTTP MP4 endpoint — RTSP delivers native real-time packetized video).
    input_url = f"rtsp://localhost:{GO2RTC_RTSP_PORT}/{source}"

    # Build ffmpeg command.
    # -rtsp_transport tcp   — avoids UDP packet loss on local loopback
    # -use_wallclock_as_timestamps 1 — fixes DTS/PTS gaps when go2rtc restarts
    cmd = [
        ffmpeg,
        '-rtsp_transport', 'tcp',
        '-use_wallclock_as_timestamps', '1',
        '-i', input_url,
    ]

    # Video encoding
    cmd += [
        '-c:v', 'libx264',
        '-preset', 'fast',
        '-tune', 'zerolatency',
        '-b:v', bitrate,
        '-maxrate', bitrate,
        '-bufsize', str(int(bitrate.replace('M', '')) * 2) + 'M' if 'M' in bitrate else bitrate,
        '-s', resolution,
        '-g', '60',  # keyframe interval (2s at 30fps)
        '-keyint_min', '60',
    ]

    # Audio
    if include_audio:
        cmd += ['-c:a', 'aac', '-b:a', '128k', '-ar', '44100']
    else:
        cmd += ['-an']

    # Output
    if protocol == 'srt':
        dest = url if '?' in url else f"{url}?mode=caller"
        cmd += ['-f', 'mpegts', dest]
    else:
        # RTMP
        dest = f"{url}/{key}" if key else url
        cmd += ['-f', 'flv', dest]

    print(f"  📡 Starting stream [{stream_id}]: {protocol.upper()} → {url}", flush=True)

    try:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

        # Quick check it didn't die immediately
        time.sleep(0.5)
        if proc.poll() is not None:
            stderr = proc.stderr.read().decode('utf-8', errors='replace')
            # Skip ffmpeg version/build banner lines to surface the real error
            lines = [l for l in stderr.splitlines() if l.strip() and not l.startswith(('ffmpeg version', 'built with', 'configuration:', 'lib', 'Copyright'))]
            error_text = ' | '.join(lines[-6:]) if lines else stderr[:300]
            print(f"  ❌ Stream [{stream_id}] exited immediately: {error_text}", flush=True)
            return {"status": "error", "message": f"ffmpeg exited: {error_text}"}

        with _lock:
            _streams[stream_id] = {
                'proc': proc,
                'config': config,
                'protocol': protocol,
                'dest': url,
                'started_at': time.time(),
                'pid': proc.pid,
            }

        # Log stderr in background
        def _log_stream():
            try:
                for line in proc.stderr:
                    text = line.decode('utf-8', errors='replace').rstrip()
                    if text and ('error' in text.lower() or 'warning' in text.lower()):
                        print(f"  [stream:{stream_id}] {text}", flush=True)
            except Exception:
                pass

        t = threading.Thread(target=_log_stream, daemon=True, name=f'stream-log-{stream_id}')
        t.start()

        print(f"  ✅ Stream [{stream_id}] started (PID {proc.pid})", flush=True)
        return {"status": "ok", "message": f"Streaming to {url}", "pid": proc.pid}

    except Exception as e:
        return {"status": "error", "message": f"Failed to start stream: {str(e)}"}


def stop_stream(stream_id: str) -> Dict[str, Any]:
    """Stop a specific stream."""
    with _lock:
        if stream_id not in _streams:
            return {"status": "error", "message": f"Stream '{stream_id}' not found"}
        _stop_one(stream_id)
    return {"status": "ok", "message": f"Stream '{stream_id}' stopped"}


def _stop_one(stream_id: str):
    """Stop a stream (must be called with _lock held)."""
    info = _streams.pop(stream_id, None)
    if info and info['proc']:
        proc = info['proc']
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=2)
        print(f"  🔌 Stream [{stream_id}] stopped", flush=True)


def stop_all():
    """Stop all active streams."""
    with _lock:
        for sid in list(_streams.keys()):
            _stop_one(sid)
    print("  🔌 All streams stopped", flush=True)


def get_status() -> Dict[str, Any]:
    """Return status of all active streams."""
    with _lock:
        result = {}
        for sid, info in _streams.items():
            alive = info['proc'].poll() is None if info['proc'] else False
            result[sid] = {
                'active': alive,
                'protocol': info.get('protocol', 'rtmp'),
                'dest': info.get('dest', ''),
                'started_at': info.get('started_at', 0),
                'pid': info.get('pid', 0),
                'uptime': time.time() - info.get('started_at', time.time()) if alive else 0,
            }
        return result
