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

import functools
import os
import platform
import re
import shutil
import subprocess
import threading
from typing import Dict, List, Optional, Any

from modules.stream_server import add_stream, ensure_streams_registered, is_running as go2rtc_running, start_stream_server, stop_stream_server

_ffmpeg_procs: Dict[str, subprocess.Popen] = {}
_lock = threading.Lock()
_capture_config: Optional[Dict] = None


@functools.lru_cache(maxsize=1)
def _find_ffmpeg() -> Optional[str]:
    """Locate ffmpeg binary.

    Packaged macOS apps launch with a minimal PATH (/usr/bin:/bin) that
    excludes Homebrew, so `shutil.which('ffmpeg')` returns None even when
    ffmpeg is installed. Check common install locations explicitly.
    """
    # 1. PATH (dev mode, or if user has ffmpeg in /usr/local/bin which is in default PATH)
    found = shutil.which('ffmpeg')
    if found:
        return found
    # 2. Common Mac/Linux install locations
    candidates = [
        '/opt/homebrew/bin/ffmpeg',   # Apple Silicon Homebrew
        '/usr/local/bin/ffmpeg',      # Intel Homebrew
        '/opt/local/bin/ffmpeg',      # MacPorts
        '/usr/bin/ffmpeg',            # System (Linux)
    ]
    for path in candidates:
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return None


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
        { "name": str, "backend": str, "path": str, "index": int,
          "device_index": int, "kind": "decklink"|"webcam", "subtitle": str }

    `index` is a unique sequential ID across backends — used as the suffix
    in the go2rtc `capture_{index}` stream ID. `device_index` preserves the
    original per-backend index needed to address the device with ffmpeg
    (e.g. AVFoundation `-i "1:none"`).
    """
    devices = []
    system = platform.system()
    if system == 'Linux':
        devices.extend(_list_v4l2_devices())
    elif system == 'Darwin':
        devices.extend(_list_avfoundation_devices())
    elif system == 'Windows':
        devices.extend(_list_dshow_devices())
    # Native DeckLink demuxer (only when ffmpeg has --enable-decklink); on
    # macOS DeckLinks already show up under AVFoundation, so this is a no-op
    # there in most builds.
    devices.extend(_list_decklink_devices())

    # De-duplicate (a DeckLink can appear in both AVF and the decklink demuxer).
    seen = set()
    unique = []
    for dev in devices:
        sig = (dev.get('backend'), dev.get('name'), dev.get('path'))
        if sig in seen:
            continue
        seen.add(sig)
        unique.append(dev)

    # Re-index so each device has a unique sequential index. Preserve the
    # original per-backend index as `device_index` for ffmpeg addressing.
    for i, dev in enumerate(unique):
        dev['device_index'] = dev.get('index', i)
        dev['index'] = i
        dev['kind'] = _classify_device_kind(dev)
        dev['subtitle'] = _device_subtitle(dev)
    return unique


def _classify_device_kind(dev: Dict[str, Any]) -> str:
    """Categorize a device for the UI: 'decklink' | 'ndi' | 'webcam'."""
    name = (dev.get('name') or '').lower()
    backend = dev.get('backend')
    if backend == 'decklink' or 'decklink' in name or 'blackmagic' in name or 'intensity' in name:
        return 'decklink'
    return 'webcam'


def _device_subtitle(dev: Dict[str, Any]) -> str:
    """Short human-readable origin tag for a tile (USB / SDI / HDMI / V4L2)."""
    name = (dev.get('name') or '').lower()
    if 'decklink' in name or 'blackmagic' in name:
        return 'SDI'
    if 'hdmi' in name or 'gostream' in name or 'capture' in name:
        return 'HDMI'
    if dev.get('backend') == 'v4l2':
        return 'V4L2'
    return 'USB'


# Cache AVFoundation device list (expensive to query)
_avf_devices_cache: Optional[List[Dict[str, Any]]] = None


def refresh_capture_devices():
    """Clear the AVFoundation device cache so the next call re-queries hardware."""
    global _avf_devices_cache
    _avf_devices_cache = None
    print("  🔄 Capture device cache cleared — next query will re-scan hardware", flush=True)


def _list_avfoundation_devices() -> List[Dict[str, Any]]:
    """List AVFoundation video devices on macOS (includes DeckLink, webcams, etc.)."""
    global _avf_devices_cache
    if _avf_devices_cache is not None:
        return _avf_devices_cache

    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        return []

    devices = []
    try:
        result = subprocess.run(
            [ffmpeg, '-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''],
            capture_output=True, text=True, timeout=5
        )
        # Parse stderr — ffmpeg outputs device list there
        # Format:
        #   [AVFoundation ...] AVFoundation video devices:
        #   [AVFoundation ...] [0] FaceTime HD Camera
        #   [AVFoundation ...] [1] DeckLink Duo 2 (1)
        #   [AVFoundation ...] AVFoundation audio devices:
        #   [AVFoundation ...] [0] Built-in Microphone
        in_video = False
        for line in result.stderr.split('\n'):
            if 'AVFoundation video devices' in line:
                in_video = True
                continue
            if 'AVFoundation audio devices' in line:
                in_video = False
                continue
            if in_video:
                m = re.search(r'\[(\d+)\]\s+(.+)', line)
                if m:
                    idx = int(m.group(1))
                    name = m.group(2).strip()
                    devices.append({
                        'name': name,
                        'backend': 'avfound',
                        'path': str(idx),
                        'index': idx,
                    })
    except Exception:
        pass

    _avf_devices_cache = devices
    if devices:
        devs_str = ', '.join('[%d] %s' % (d['index'], d['name']) for d in devices)
        print(f"  📷 AVFoundation devices: {devs_str}", flush=True)
    return devices


def _find_avf_decklink_indices() -> List[int]:
    """Find AVFoundation device indices that are DeckLink sub-devices."""
    devices = _list_avfoundation_devices()
    return [d['index'] for d in devices if 'decklink' in d['name'].lower()]


def _is_decklink_avf_index(index: int) -> bool:
    """Return True if the given AVFoundation device index is a DeckLink SDI input."""
    try:
        return int(index) in _find_avf_decklink_indices()
    except Exception:
        return False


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


def _list_dshow_devices() -> List[Dict[str, Any]]:
    """List DirectShow video devices on Windows."""
    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        return []

    devices = []
    try:
        result = subprocess.run(
            [ffmpeg, '-hide_banner', '-f', 'dshow', '-list_devices', 'true', '-i', 'dummy'],
            capture_output=True, text=True, timeout=5
        )
        in_video = True  # dshow lists video devices first
        for line in result.stderr.split('\n'):
            if 'audio devices' in line.lower():
                in_video = False
                continue
            if in_video:
                # Match lines like: [dshow ...] "Device Name" (video)
                m = re.search(r'"(.+?)"', line)
                if m and 'Alternative name' not in line:
                    name = m.group(1)
                    devices.append({
                        'name': name,
                        'backend': 'dshow',
                        'path': name,
                        'index': len(devices),
                    })
    except Exception:
        pass
    return devices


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
        "framerate": 30,   # Optional — defaults to 30 if omitted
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
        # On macOS, Homebrew ffmpeg typically lacks --enable-decklink.
        # DeckLink devices appear as AVFoundation sources instead.
        if platform.system() == 'Darwin' and not _ffmpeg_has_decklink():
            print("  ℹ️  ffmpeg lacks DeckLink support — using AVFoundation", flush=True)
            return 'avfound'
        return 'decklink'
    if device_lower.startswith('video='):
        return 'dshow'
    # Default to platform default
    return _detect_system_backend()


@functools.lru_cache(maxsize=None)
def _ffmpeg_has_decklink() -> bool:
    """Check if the installed ffmpeg was compiled with --enable-decklink."""
    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        return False
    try:
        result = subprocess.run(
            [ffmpeg, '-hide_banner', '-demuxers'],
            capture_output=True, text=True, timeout=5
        )
        return 'decklink' in result.stdout
    except Exception:
        return False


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

def _fmt_framerate(framerate) -> str:
    """Format framerate for ffmpeg — supports decimals (29.97, 59.94) and fractions."""
    if isinstance(framerate, str):
        return framerate  # Let user pass "30000/1001" or "29.97" directly
    try:
        f = float(framerate)
        if f == int(f):
            return str(int(f))
        return f"{f:.2f}".rstrip('0').rstrip('.')
    except Exception:
        return "30"


_V4L2_DEVICE_RE = re.compile(r'^/dev/video[0-9]+$')
_GENERIC_DEVICE_RE = re.compile(r'^[A-Za-z0-9 _\-().]+$')


def _build_ffmpeg_cmd(backend: str, device: str, index: int, framerate=30) -> str:
    """Build the ffmpeg exec source command for go2rtc.

    framerate: int, float, or str. Pass 0 or None to let ffmpeg auto-detect.

    Uses the absolute path to ffmpeg (not a bare 'ffmpeg') because go2rtc
    spawns this command as a child process and inherits the packaged-app
    PATH (which on macOS excludes Homebrew dirs).

    Raises ValueError if the device name contains characters that would
    permit shell injection (the device string is interpolated into an
    'exec:' command line that go2rtc passes to a shell).
    """
    fr = _fmt_framerate(framerate) if framerate else None
    fr_flag = f"-framerate {fr} " if fr else ""
    ffmpeg_bin = _find_ffmpeg() or 'ffmpeg'

    if backend == 'decklink':
        # Native Decklink demuxer (requires ffmpeg --enable-decklink).
        # The device name IS the full listed name, no @index suffix.
        # Each SDI input on a Duo/Duo2 is its own listed device.
        if not isinstance(device, str) or not _GENERIC_DEVICE_RE.match(device):
            raise ValueError(f"Invalid decklink device name: {device!r}")
        fr_decklink = f"-r {fr} " if fr else ""
        return (
            f"exec:{ffmpeg_bin} -f decklink -raw_format uyvy422 {fr_decklink}"
            f"-i \"{device}\" "
            f"-c:v libx264 -preset ultrafast -tune zerolatency "
            f"-b:v 4M -maxrate 4M -bufsize 2M "
            f"-an -f mpegts -"
        )

    elif backend == 'v4l2':
        # V4L2: device path like /dev/video0
        # For multi-input cards, each input is a separate /dev/videoN
        dev_path = device if isinstance(device, str) and device.startswith('/dev/') else f"/dev/video{int(index)}"
        if not _V4L2_DEVICE_RE.match(dev_path):
            raise ValueError(f"Invalid v4l2 device path: {dev_path!r}")
        return (
            f"exec:{ffmpeg_bin} -f v4l2 -input_format mjpeg -video_size 1920x1080 "
            f"{fr_flag}-i \"{dev_path}\" "
            f"-c:v libx264 -preset ultrafast -tune zerolatency "
            f"-b:v 4M -maxrate 4M -bufsize 2M "
            f"-an -f mpegts -"
        )

    elif backend == 'dshow':
        # DirectShow (Windows). Blackmagic DirectShow filter needs rtbufsize and
        # uyvy422. Generic webcams (Logitech, etc.) want yuyv422/mjpeg — detect.
        if not isinstance(device, str) or not _GENERIC_DEVICE_RE.match(device):
            raise ValueError(f"Invalid dshow device name: {device!r}")
        is_decklink = 'decklink' in device.lower() or 'blackmagic' in device.lower()
        if is_decklink:
            return (
                f"exec:{ffmpeg_bin} -f dshow -rtbufsize 702000k "
                f"-pixel_format uyvy422 -video_size 1920x1080 "
                f"{fr_flag}-i video=\"{device}\" "
                f"-c:v libx264 -preset ultrafast -tune zerolatency "
                f"-b:v 4M -maxrate 4M -bufsize 2M "
                f"-an -f mpegts -"
            )
        return (
            f"exec:{ffmpeg_bin} -f dshow -video_size 1920x1080 "
            f"{fr_flag}-i video=\"{device}\" "
            f"-c:v libx264 -preset ultrafast -tune zerolatency "
            f"-b:v 4M -maxrate 4M -bufsize 2M "
            f"-an -f mpegts -"
        )

    elif backend == 'avfound':
        # AVFoundation (macOS) — video_device:audio_device ("none" = no audio).
        # Decklink via AVFoundation MUST have framerate matching the SDI signal,
        # otherwise ffmpeg errors out. Default is 29.97 (NTSC broadcast standard).
        # uyvy422 is the standard pixel format Blackmagic's AVFoundation driver
        # exposes for SDI capture. VideoToolbox HW encoder for low-latency encoding.
        # 'index' is interpolated into the command — coerce to int to defeat injection.
        try:
            avf_index = int(index)
        except (TypeError, ValueError):
            raise ValueError(f"Invalid avfoundation device index: {index!r}")
        is_decklink_like = _is_decklink_avf_index(avf_index)
        pix_fmt_flag = "-pixel_format uyvy422 " if is_decklink_like else ""
        return (
            f"exec:{ffmpeg_bin} -f avfoundation "
            f"{pix_fmt_flag}{fr_flag}-i \"{avf_index}:none\" "
            f"-c:v h264_videotoolbox -realtime true "
            f"-b:v 4M -maxrate 4M -bufsize 2M "
            f"-an -f mpegts -"
        )

    else:
        # Fallback: treat as V4L2
        return _build_ffmpeg_cmd('v4l2', device, index, framerate)


# ────────────────────── Capture Control ──────────────────────

def start_capture():
    """Start ffmpeg capture for all configured inputs."""
    if not _capture_config or not _capture_config.get('enabled'):
        return

    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        print("  ⚠️  ffmpeg not found — video capture disabled", flush=True)
        return

    device = _capture_config.get('device', '')
    backend = _capture_config.get('backend', 'auto')
    if backend == 'auto':
        backend = _guess_backend(device)
    # framerate may be int, float (29.97), or str ("29.97"). Keep as-is.
    framerate = _capture_config.get('framerate', 29.97)

    inputs = _capture_config.get('inputs', [])

    # Queue all streams first, then start/restart go2rtc once
    active_count = 0
    for input_cfg in inputs:
        # Skip disabled inputs or inputs with no device selected
        if input_cfg.get('active') is False:
            continue

        # Use device_index from the UI (user picked from dropdown)
        dev_index = input_cfg.get('device_index', input_cfg.get('index', 0))
        if dev_index < 0:
            continue  # No device selected

        stream_id = _stream_id_for_input(input_cfg)
        dev = input_cfg.get('device_path', device)
        ffmpeg_cmd = _build_ffmpeg_cmd(backend, dev, dev_index, framerate)

        add_stream(stream_id, ffmpeg_cmd)
        label = input_cfg.get('label', f'Input {dev_index}')
        active_count += 1
        print(f"  📹 Capture: {label} ({backend} [{dev_index}]) → {stream_id}", flush=True)

    print(f"  ✅ Video capture configured: {active_count} active inputs via {backend}", flush=True)

    # Now start (or restart) go2rtc with all streams baked into config
    ensure_streams_registered()


# Backward compat alias
start_decklink = start_capture


def stop_capture():
    """Stop all capture by shutting down go2rtc (which owns the ffmpeg exec processes)."""
    stop_stream_server()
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


# ────────────────────── Generic Device → go2rtc Streams ──────────────────────
#
# Beyond the user-configured "decklink inputs" flow above, register every
# capture device the OS exposes (UVC webcams, GoStream HDMI dongles, DeckLinks)
# as `capture_{index}` so the renderer can show any video source without
# hard-coded device wiring.

CAPTURE_STREAM_PREFIX = 'capture_'


def _build_ffmpeg_for_device(device: Dict[str, Any], framerate=30) -> Optional[str]:
    """Build a go2rtc `exec:` source for an auto-discovered device."""
    backend = device.get('backend')
    if not backend:
        return None
    # Use the original per-backend index/path so ffmpeg can address it.
    dev_index = device.get('device_index', device.get('index', 0))
    dev_path = device.get('path') or str(dev_index)
    return _build_ffmpeg_cmd(backend, dev_path, dev_index, framerate)


def register_devices_as_streams(devices: Optional[List[Dict[str, Any]]] = None) -> List[Dict[str, Any]]:
    """Queue every discovered capture device as a `capture_{index}` go2rtc stream.

    Returns the device list with a `streamId` field added for each entry.
    Caller is responsible for invoking `ensure_streams_registered()` after
    if go2rtc was already running and needs a config reload.
    """
    if devices is None:
        devices = list_capture_devices()

    if not _find_ffmpeg():
        # No ffmpeg → can't build any exec sources. Still annotate streamIds
        # so the UI can show the device list (placeholders only).
        for dev in devices:
            dev['streamId'] = f"{CAPTURE_STREAM_PREFIX}{dev['index']}"
        return devices

    for dev in devices:
        stream_id = f"{CAPTURE_STREAM_PREFIX}{dev['index']}"
        dev['streamId'] = stream_id
        cmd = _build_ffmpeg_for_device(dev)
        if cmd:
            add_stream(stream_id, cmd)

    return devices
