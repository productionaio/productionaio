"""Video capture — manages ffmpeg processes to capture from DeckLink SDI or generic
V4L2/DirectShow/AVFoundation capture cards (e.g. AVerMedia, Elgato, Magewell).

Each capture input is an ffmpeg process fed into go2rtc as an exec source.
go2rtc handles WebRTC delivery to the browser.

Supported capture backends:
    decklink  — Blackmagic DeckLink SDI cards (ffmpeg -f decklink)
    v4l2      — Linux V4L2 devices (ffmpeg -f v4l2, e.g. /dev/video0)
    dshow     — Windows DirectShow devices (ffmpeg -f dshow)
    avfound   — macOS AVFoundation devices (ffmpeg -f avfoundation)

Stream IDs for go2rtc:
    capture-multiview   — ATEM multiview feed
    capture-program     — ATEM program out
    capture-iso-{N}     — Camera ISO feeds
"""

from __future__ import annotations

import os
import platform
import re
import shutil
import subprocess
import threading
from typing import Dict, List, Optional, Any

from modules.stream_server import add_stream, is_running as go2rtc_running, start_stream_server

_ffmpeg_procs: Dict[str, subprocess.Popen] = {}
_lock = threading.Lock()
_capture_config: Optional[Dict] = None


def _find_ffmpeg() -> Optional[str]:
    """Locate ffmpeg binary."""
    return shutil.which('ffmpeg')


# ────────────────────── Device Detection ──────────────────────

def _detect_system_backend() -> str:
    """Return the default capture backend for the current platform."""
    system = platform.system()
    if system == 'Linux':
        return 'v4l2'
    elif system == 'Darwin':
        return 'avfound'
    elif system == 'Windows':
        return 'dshow'
    return 'v4l2'


def list_capture_devices() -> List[Dict[str, Any]]:
    """Detect all available capture devices across all backends.

    Returns a list of dicts:
        { "name": str, "backend": str, "path": str, "index": int }
    """
    devices = []
    devices.extend(_list_v4l2_devices())
    devices.extend(_list_decklink_devices())
    return devices


def _list_v4l2_devices() -> List[Dict[str, Any]]:
    """List V4L2 video capture devices on Linux."""
    if platform.system() != 'Linux':
        return []

    devices = []
    try:
        # Find /dev/video* devices
        for entry in sorted(os.listdir('/dev')):
            if not entry.startswith('video'):
                continue
            dev_path = f'/dev/{entry}'
            idx = int(entry.replace('video', ''))

            # Get device name from v4l2-ctl or sysfs
            name = _v4l2_device_name(dev_path) or entry
            devices.append({
                'name': name,
                'backend': 'v4l2',
                'path': dev_path,
                'index': idx
            })
    except Exception:
        pass
    return devices


def _v4l2_device_name(dev_path: str) -> Optional[str]:
    """Get a human-readable name for a V4L2 device."""
    try:
        result = subprocess.run(
            ['v4l2-ctl', '--device', dev_path, '--info'],
            capture_output=True, text=True, timeout=3
        )
        for line in result.stdout.split('\n'):
            if 'Card type' in line:
                return line.split(':', 1)[1].strip()
    except Exception:
        pass

    # Fallback: read from sysfs
    try:
        idx = dev_path.replace('/dev/video', '')
        name_path = f'/sys/class/video4linux/video{idx}/name'
        if os.path.exists(name_path):
            with open(name_path) as f:
                return f.read().strip()
    except Exception:
        pass
    return None


def _list_decklink_devices() -> List[Dict[str, Any]]:
    """List DeckLink devices using ffmpeg."""
    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        return []

    try:
        result = subprocess.run(
            [ffmpeg, '-f', 'decklink', '-list_devices', '1', '-i', 'dummy'],
            capture_output=True, text=True, timeout=5
        )
        devices = []
        for line in result.stderr.split('\n'):
            if "decklink" in line.lower() and "'" in line:
                start = line.index("'") + 1
                end = line.index("'", start)
                dev_name = line[start:end]
                devices.append({
                    'name': dev_name,
                    'backend': 'decklink',
                    'path': dev_name,
                    'index': len(devices)
                })
        return devices
    except Exception:
        return []


# ────────────────────── Configuration ──────────────────────

def configure_capture(config: Dict[str, Any]):
    """Store capture configuration.

    config = {
        "enabled": True,
        "device": "DeckLink Duo 2" | "/dev/video0" | "AVerMedia ...",
        "backend": "decklink" | "v4l2" | "dshow" | "avfound" | "auto",
        "inputs": [
            { "index": 0, "label": "PTZ 1", "type": "camera_iso" },
            { "index": 1, "label": "Multiview", "type": "multiview" },
            ...
        ]
    }
    """
    global _capture_config
    _capture_config = config

    backend = config.get('backend', 'auto')
    if backend == 'auto':
        backend = _guess_backend(config.get('device', ''))
        config['backend'] = backend

    print(f"  🎬 Capture configured: {config.get('device', 'unknown')} "
          f"(backend={backend}), {len(config.get('inputs', []))} inputs", flush=True)


# Backward compat alias
configure_decklink = configure_capture


def _guess_backend(device: str) -> str:
    """Infer the capture backend from the device name/path."""
    device_lower = device.lower()
    if device_lower.startswith('/dev/video'):
        return 'v4l2'
    if 'decklink' in device_lower or 'intensity' in device_lower:
        return 'decklink'
    if device_lower.startswith('video='):
        return 'dshow'
    # Default to platform default
    return _detect_system_backend()


# ────────────────────── Stream ID Mapping ──────────────────────

def _stream_id_for_input(input_cfg: Dict) -> str:
    """Map an input config to a go2rtc stream ID."""
    input_type = input_cfg.get('type', 'camera_iso')
    index = input_cfg.get('index', 0)

    if input_type == 'multiview':
        return 'decklink-multiview'  # Keep legacy ID for frontend compat
    elif input_type == 'program':
        return 'decklink-program'
    else:
        return f'decklink-iso-{index}'


# ────────────────────── FFmpeg Command Builders ──────────────────────

def _build_ffmpeg_cmd(backend: str, device: str, index: int) -> str:
    """Build the ffmpeg exec source command for go2rtc."""

    if backend == 'decklink':
        decklink_name = f"{device}@{index}"
        return (
            f"exec:ffmpeg -f decklink -i \"{decklink_name}\" "
            f"-c:v libx264 -preset ultrafast -tune zerolatency "
            f"-b:v 4M -maxrate 4M -bufsize 2M "
            f"-an -f mpegts -"
        )

    elif backend == 'v4l2':
        # V4L2: device path like /dev/video0
        # For multi-input cards, each input is a separate /dev/videoN
        dev_path = device if device.startswith('/dev/') else f"/dev/video{index}"
        return (
            f"exec:ffmpeg -f v4l2 -input_format mjpeg -video_size 1920x1080 "
            f"-framerate 30 -i \"{dev_path}\" "
            f"-c:v libx264 -preset ultrafast -tune zerolatency "
            f"-b:v 4M -maxrate 4M -bufsize 2M "
            f"-an -f mpegts -"
        )

    elif backend == 'dshow':
        # DirectShow (Windows)
        return (
            f"exec:ffmpeg -f dshow -video_size 1920x1080 "
            f"-framerate 30 -i video=\"{device}\" "
            f"-c:v libx264 -preset ultrafast -tune zerolatency "
            f"-b:v 4M -maxrate 4M -bufsize 2M "
            f"-an -f mpegts -"
        )

    elif backend == 'avfound':
        # AVFoundation (macOS)
        return (
            f"exec:ffmpeg -f avfoundation -video_size 1920x1080 "
            f"-framerate 30 -i \"{index}\" "
            f"-c:v libx264 -preset ultrafast -tune zerolatency "
            f"-b:v 4M -maxrate 4M -bufsize 2M "
            f"-an -f mpegts -"
        )

    else:
        # Fallback: treat as V4L2
        return _build_ffmpeg_cmd('v4l2', device, index)


# ────────────────────── Capture Control ──────────────────────

def start_capture():
    """Start ffmpeg capture for all configured inputs."""
    if not _capture_config or not _capture_config.get('enabled'):
        return

    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        print("  ⚠️  ffmpeg not found — video capture disabled", flush=True)
        return

    # Ensure go2rtc is running
    if not go2rtc_running():
        start_stream_server()

    device = _capture_config.get('device', '')
    backend = _capture_config.get('backend', 'auto')
    if backend == 'auto':
        backend = _guess_backend(device)

    inputs = _capture_config.get('inputs', [])

    for input_cfg in inputs:
        index = input_cfg.get('index', 0)
        stream_id = _stream_id_for_input(input_cfg)

        # For V4L2, use the device_path from input config if available
        dev = input_cfg.get('device_path', device)
        ffmpeg_cmd = _build_ffmpeg_cmd(backend, dev, index)

        success = add_stream(stream_id, ffmpeg_cmd)
        label = input_cfg.get('label', f'Input {index}')
        if success:
            print(f"  📹 Capture: {label} ({backend}) → {stream_id}", flush=True)
        else:
            print(f"  ⚠️  Capture: registered {stream_id} (will activate when go2rtc starts)", flush=True)

    print(f"  ✅ Video capture configured: {len(inputs)} inputs via {backend}", flush=True)


# Backward compat alias
start_decklink = start_capture


def stop_capture():
    """Stop all ffmpeg capture processes."""
    with _lock:
        for stream_id, proc in _ffmpeg_procs.items():
            if proc and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
        _ffmpeg_procs.clear()

    if _capture_config:
        print("  🔌 Video capture stopped", flush=True)


# Backward compat alias
stop_decklink = stop_capture


def get_status() -> Dict[str, Any]:
    """Return capture status."""
    if not _capture_config or not _capture_config.get('enabled'):
        return {"enabled": False}

    return {
        "enabled": True,
        "device": _capture_config.get('device', ''),
        "backend": _capture_config.get('backend', 'auto'),
        "inputs": len(_capture_config.get('inputs', [])),
        "go2rtc_running": go2rtc_running(),
    }


# Legacy exports
list_decklink_devices = _list_decklink_devices
