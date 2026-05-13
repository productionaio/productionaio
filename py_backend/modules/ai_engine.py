"""
AI Production Engine for ProductionAIO

Subscribes to METER_UPDATE events on ZMQ port 5556 (published by sq_client)
and drives automated camera switching + PTZ preset recalls based on audio activity.

Algorithm:
  - 300ms attack hysteresis:  a channel must stay above threshold for 300ms before
    it's considered "active" (avoids false triggers on short pops/plosives)
  - 1500ms release hysteresis: an active channel must stay below threshold for 1500ms
    before it's considered inactive (avoids rapid switching during brief pauses)
  - When the "loudest" active channel changes, fire an ATEM program cut + PTZ recall

ZMQ PUB socket (port 5556) is owned by sq_client.  This module imports
publish_zmq from sq_client so it can publish AI events back to Electron
(AI_PRODUCTION_ACTIVE, AI_PRODUCTION_CAMERA_CUT, etc.) through the same socket
that Electron is already subscribed to.
"""

import time
import json
import threading

# ── ZMQ socket shared with sq_client ─────────────────────────────────────────
# sq_client owns the BIND on port 5556; we import its publish_zmq function
# so we can publish AI events on the same socket without creating a second
# publisher (only one socket can bind a port at a time).
try:
    from modules.sq_client import publish_zmq
except ImportError:
    # Fallback: no-op if sq_client isn't available (e.g. unit tests)
    def publish_zmq(event_type, data):
        pass

# ── Configuration (can be updated at runtime via configure()) ─────────────────
_THRESHOLD_DEFAULT   = 0.15   # channel must exceed this to count as "speaking"
_ATTACK_MS_DEFAULT   = 300    # ms before a rising channel is declared active
_RELEASE_MS_DEFAULT  = 1500   # ms before a falling channel is declared inactive

# Mic→Camera mapping: {ch_key: camera_id}  e.g. {"ch1": "cam1", "ch2": "cam2"}
# Camera→PTZ preset:  {camera_id: preset_id}   e.g. {"cam1": 1, "cam2": 2}
_mic_camera_map: dict  = {}
_camera_preset_map: dict = {}

_threshold  = _THRESHOLD_DEFAULT
_attack_ms  = _ATTACK_MS_DEFAULT
_release_ms = _RELEASE_MS_DEFAULT
_enabled    = False

_config_lock = threading.Lock()

# ── Internal state ────────────────────────────────────────────────────────────
# Per-channel timestamps (epoch seconds, or None)
_above_since: dict  = {}   # ch_key -> time when it first went above threshold
_below_since: dict  = {}   # ch_key -> time when it first went below threshold
_active_channels: set = set()  # channels currently considered "speaking"
_current_camera  = None         # camera_id of the currently live camera

# Callbacks injected by main.py so we don't import atem/visca directly here
_send_atem_fn   = None   # fn(atem_id, command, data)
_recall_ptz_fn  = None   # fn(camera_id, preset_id)
_atem_id        = "atem1"

_state_lock = threading.Lock()

# ZMQ SUB thread
_sub_thread  = None
_running     = False


# ── Runtime configuration ─────────────────────────────────────────────────────

def configure(
    mic_camera_map: dict,
    camera_preset_map: dict,
    atem_id: str = "atem1",
    threshold: float = _THRESHOLD_DEFAULT,
    attack_ms: int   = _ATTACK_MS_DEFAULT,
    release_ms: int  = _RELEASE_MS_DEFAULT,
):
    """
    Update AI engine configuration at runtime.

    Args:
        mic_camera_map:    {"ch1": "cam1", "ch2": "cam2", ...}
        camera_preset_map: {"cam1": 1, "cam2": 2, ...}
        atem_id:           ATEM device ID to drive (matches atem_client)
        threshold:         Level (0.0-1.0) a channel must exceed to be "active"
        attack_ms:         Attack hysteresis in milliseconds
        release_ms:        Release hysteresis in milliseconds
    """
    global _mic_camera_map, _camera_preset_map, _atem_id
    global _threshold, _attack_ms, _release_ms
    with _config_lock:
        _mic_camera_map    = dict(mic_camera_map)
        _camera_preset_map = dict(camera_preset_map)
        _atem_id           = atem_id
        _threshold         = float(threshold)
        _attack_ms         = int(attack_ms)
        _release_ms        = int(release_ms)
    print(
        f"🤖 AI Engine configured: {len(_mic_camera_map)} mic→cam mappings, "
        f"threshold={threshold:.2f}, attack={attack_ms}ms, release={release_ms}ms",
        flush=True,
    )


def set_callbacks(send_atem_fn=None, recall_ptz_fn=None):
    """Inject hardware callbacks from main.py (avoids circular imports)."""
    global _send_atem_fn, _recall_ptz_fn
    _send_atem_fn  = send_atem_fn
    _recall_ptz_fn = recall_ptz_fn


# ── Audio processing ──────────────────────────────────────────────────────────

def _process_levels(levels: dict):
    """
    Apply attack/release hysteresis to determine active channels and
    fire camera cuts when the dominant speaker changes.
    """
    global _current_camera

    now = time.monotonic()

    with _config_lock:
        threshold  = _threshold
        attack_s   = _attack_ms  / 1000.0
        release_s  = _release_ms / 1000.0
        mic_cam    = dict(_mic_camera_map)
        cam_preset = dict(_camera_preset_map)

    if not mic_cam:
        return   # No mapping configured — nothing to do

    newly_active   = set()
    newly_inactive = set()

    for ch_key, level in levels.items():
        if ch_key not in mic_cam:
            continue   # Unmapped channel

        if level >= threshold:
            # Channel is loud
            _below_since.pop(ch_key, None)
            if ch_key not in _active_channels:
                if ch_key not in _above_since:
                    _above_since[ch_key] = now
                elif now - _above_since[ch_key] >= attack_s:
                    newly_active.add(ch_key)
        else:
            # Channel is quiet
            _above_since.pop(ch_key, None)
            if ch_key in _active_channels:
                if ch_key not in _below_since:
                    _below_since[ch_key] = now
                elif now - _below_since[ch_key] >= release_s:
                    newly_inactive.add(ch_key)

    with _state_lock:
        _active_channels.update(newly_active)
        _active_channels.difference_update(newly_inactive)

        if not _active_channels:
            return   # Nobody speaking

        # Pick the loudest currently-active channel
        loudest = max(
            _active_channels,
            key=lambda ch: levels.get(ch, 0.0)
        )
        target_camera = mic_cam.get(loudest)
        if not target_camera or target_camera == _current_camera:
            return   # Already on the right camera

        _current_camera = target_camera

    # Fire the cut (outside _state_lock to avoid holding it during I/O)
    preset_id = cam_preset.get(target_camera)
    _fire_cut(target_camera, preset_id, loudest, levels.get(loudest, 0.0))


def _fire_cut(camera_id: str, preset_id, ch_key: str, level: float):
    """Execute ATEM program cut and PTZ preset recall."""
    print(
        f"🎬 AI cut: {ch_key} (lvl={level:.2f}) → cam={camera_id} preset={preset_id}",
        flush=True,
    )

    # ATEM program cut
    if _send_atem_fn:
        try:
            cam_num = int(''.join(filter(str.isdigit, camera_id))) if camera_id else 1
            _send_atem_fn(_atem_id, 'program', {'input': cam_num, 'me': 0})
        except Exception as e:
            print(f"⚠️ AI Engine: ATEM cut failed: {e}", flush=True)

    # PTZ preset recall
    if preset_id is not None and _recall_ptz_fn:
        try:
            _recall_ptz_fn(camera_id, int(preset_id))
        except Exception as e:
            print(f"⚠️ AI Engine: PTZ recall failed: {e}", flush=True)

    # Notify Electron
    publish_zmq("AI_PRODUCTION_CAMERA_CUT", {
        "camera_id":  camera_id,
        "preset_id":  preset_id,
        "trigger_ch": ch_key,
        "level":      round(level, 4),
    })


# ── ZMQ subscriber thread ─────────────────────────────────────────────────────

def _sub_loop():
    """Subscribe to ZMQ port 5556 and process METER_UPDATE events."""
    global _running
    try:
        import zmq
        ctx = zmq.Context.instance()
        sub = ctx.socket(zmq.SUB)
        sub.connect("tcp://127.0.0.1:5556")
        sub.setsockopt_string(zmq.SUBSCRIBE, "")   # subscribe to all topics
        sub.setsockopt(zmq.RCVTIMEO, 500)           # 500ms poll timeout
        print("🤖 AI Engine: ZMQ SUB connected on port 5556", flush=True)

        while _running:
            try:
                raw = sub.recv_string()
                if not _enabled:
                    continue
                msg = json.loads(raw)
                if msg.get("type") == "METER_UPDATE":
                    levels = (msg.get("data") or {}).get("levels") or {}
                    if levels:
                        _process_levels(levels)
            except zmq.Again:
                continue   # Timeout — check _running and loop
            except json.JSONDecodeError:
                pass
            except Exception as e:
                if _running:
                    print(f"⚠️ AI Engine: SUB error: {e}", flush=True)
                    time.sleep(0.1)

        sub.close()
    except Exception as e:
        print(f"❌ AI Engine: Failed to start ZMQ SUB: {e}", flush=True)


# ── Public API ────────────────────────────────────────────────────────────────

def start():
    """Start the AI engine's ZMQ subscriber thread."""
    global _sub_thread, _running
    if _sub_thread and _sub_thread.is_alive():
        return   # Already running
    _running   = True
    _sub_thread = threading.Thread(target=_sub_loop, daemon=True, name='ai-engine-sub')
    _sub_thread.start()
    print("🤖 AI Engine: started (waiting for METER_UPDATE events)", flush=True)


def stop():
    """Stop the AI engine."""
    global _running
    _running = False
    if _sub_thread and _sub_thread.is_alive():
        _sub_thread.join(timeout=2.0)
    print("🤖 AI Engine: stopped", flush=True)


def enable():
    """Enable automated camera switching."""
    global _enabled
    _enabled = True
    publish_zmq("AI_PRODUCTION_ACTIVE", {"active": True})
    print("🤖 AI Engine: enabled — auto-switching ON", flush=True)


def disable():
    """Disable automated camera switching (keeps listening but won't cut)."""
    global _enabled
    _enabled = False
    publish_zmq("AI_PRODUCTION_ACTIVE", {"active": False})
    print("🤖 AI Engine: disabled — auto-switching OFF", flush=True)


def get_status() -> dict:
    """Return current AI engine status."""
    with _state_lock:
        active = list(_active_channels)
        current = _current_camera
    with _config_lock:
        return {
            "running":        _running,
            "enabled":        _enabled,
            "active_channels": active,
            "current_camera": current,
            "threshold":      _threshold,
            "attack_ms":      _attack_ms,
            "release_ms":     _release_ms,
            "mic_camera_map": dict(_mic_camera_map),
            "camera_preset_map": dict(_camera_preset_map),
        }
