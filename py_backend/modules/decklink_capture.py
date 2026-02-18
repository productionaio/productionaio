"""DeckLink capture — manages ffmpeg processes to capture SDI inputs via DeckLink.

Each DeckLink SDI input is captured by an ffmpeg process and fed into go2rtc
as an exec source.  The go2rtc stream server handles WebRTC delivery to the
browser.

Typical DeckLink Duo 2 setup:
    SDI 1 → PTZ 1 ISO          → go2rtc stream "decklink-iso-0"
    SDI 2 → PTZ 2 ISO          → go2rtc stream "decklink-iso-1"
    SDI 3 → ATEM Multiview     → go2rtc stream "decklink-multiview"
    SDI 4 → ATEM Program       → go2rtc stream "decklink-program"

The ffmpeg command for each input:
    ffmpeg -f decklink -i "{device}@{index}" -c:v libx264 -preset ultrafast
           -tune zerolatency -an -f rtsp rtsp://localhost:8554/{stream_id}

With go2rtc, we can use exec sources instead:
    go2rtc streams config: { "decklink-multiview": "exec:ffmpeg -f decklink ..." }
"""

from __future__ import annotations

import os
import platform
import shutil
import subprocess
import threading
from typing import Dict, List, Optional, Any

from modules.stream_server import add_stream, is_running as go2rtc_running, start_stream_server

_ffmpeg_procs: Dict[str, subprocess.Popen] = {}
_lock = threading.Lock()
_decklink_config: Optional[Dict] = None


def _find_ffmpeg() -> Optional[str]:
    """Locate ffmpeg binary."""
    return shutil.which('ffmpeg')


def _decklink_device_name(device: str, index: int) -> str:
    """Build the ffmpeg decklink input device name.

    On macOS:  'DeckLink Duo (2)' for the second sub-device
    On Linux:  'DeckLink Duo 2' (uses DeckLink device index)
    On Windows: uses DirectShow device name
    """
    system = platform.system()
    if system == 'Darwin':
        # macOS: ffmpeg -f avfoundation or -f decklink
        # DeckLink inputs appear as separate sub-devices
        return f"{device}@{index}"
    elif system == 'Linux':
        # Linux: DeckLink driver creates /dev/blackmagic/ entries
        # ffmpeg uses the DeckLink SDK device name
        return f"{device}@{index}"
    else:
        # Windows: DirectShow capture
        return f"{device}@{index}"


def configure_decklink(config: Dict[str, Any]):
    """Store DeckLink configuration for later use.

    config = {
        "enabled": True,
        "device": "DeckLink Duo 2",
        "inputs": [
            { "index": 0, "label": "PTZ 1", "type": "camera_iso" },
            { "index": 1, "label": "PTZ 2", "type": "camera_iso" },
            { "index": 2, "label": "Multiview", "type": "multiview" },
            { "index": 3, "label": "Program", "type": "program" }
        ]
    }
    """
    global _decklink_config
    _decklink_config = config
    print(f"  🎬 DeckLink configured: {config.get('device', 'unknown')}, "
          f"{len(config.get('inputs', []))} inputs", flush=True)


def _stream_id_for_input(input_cfg: Dict) -> str:
    """Map a DeckLink input config to a go2rtc stream ID."""
    input_type = input_cfg.get('type', 'camera_iso')
    index = input_cfg.get('index', 0)

    if input_type == 'multiview':
        return 'decklink-multiview'
    elif input_type == 'program':
        return 'decklink-program'
    else:
        return f'decklink-iso-{index}'


def start_capture():
    """Start ffmpeg capture processes for all configured DeckLink inputs.

    Each input gets an ffmpeg process that captures from the DeckLink device
    and registers the stream with go2rtc for WebRTC delivery.
    """
    if not _decklink_config or not _decklink_config.get('enabled'):
        return

    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        print("  ⚠️  ffmpeg not found — DeckLink capture disabled", flush=True)
        print("     Install ffmpeg with DeckLink support to enable SDI capture", flush=True)
        return

    # Ensure go2rtc is running
    if not go2rtc_running():
        start_stream_server()

    device = _decklink_config.get('device', 'DeckLink Duo 2')
    inputs = _decklink_config.get('inputs', [])

    for input_cfg in inputs:
        index = input_cfg.get('index', 0)
        stream_id = _stream_id_for_input(input_cfg)
        decklink_name = _decklink_device_name(device, index)

        # Build ffmpeg exec source for go2rtc
        # go2rtc exec sources: the {output} placeholder is replaced by go2rtc
        # with a pipe URL for receiving the stream
        ffmpeg_cmd = (
            f"exec:ffmpeg -f decklink -i \"{decklink_name}\" "
            f"-c:v libx264 -preset ultrafast -tune zerolatency "
            f"-b:v 4M -maxrate 4M -bufsize 2M "
            f"-an -f mpegts -"
        )

        # Register with go2rtc as an exec source
        success = add_stream(stream_id, ffmpeg_cmd)
        if success:
            print(f"  📹 DeckLink capture: SDI {index + 1} ({input_cfg.get('label', '')}) → {stream_id}", flush=True)
        else:
            print(f"  ⚠️  DeckLink: registered {stream_id} (will activate when go2rtc starts)", flush=True)

    print(f"  ✅ DeckLink capture configured for {len(inputs)} inputs", flush=True)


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

    if _decklink_config:
        print("  🔌 DeckLink capture stopped", flush=True)


def get_status() -> Dict[str, Any]:
    """Return DeckLink capture status."""
    if not _decklink_config or not _decklink_config.get('enabled'):
        return {"enabled": False}

    return {
        "enabled": True,
        "device": _decklink_config.get('device', ''),
        "inputs": len(_decklink_config.get('inputs', [])),
        "go2rtc_running": go2rtc_running(),
    }


def list_decklink_devices() -> List[str]:
    """List available DeckLink devices using ffmpeg.

    Returns a list of device names, or empty list if none found.
    """
    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        return []

    try:
        # ffmpeg -f decklink -list_devices 1 -i dummy
        result = subprocess.run(
            [ffmpeg, '-f', 'decklink', '-list_devices', '1', '-i', 'dummy'],
            capture_output=True, text=True, timeout=5
        )
        # Parse device names from stderr output
        devices = []
        for line in result.stderr.split('\n'):
            # Look for lines like: [decklink @ ...] 'DeckLink Duo 2'
            if "decklink" in line.lower() and "'" in line:
                start = line.index("'") + 1
                end = line.index("'", start)
                devices.append(line[start:end])
        return devices
    except Exception:
        return []
