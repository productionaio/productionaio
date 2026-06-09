"""
AI Production Engine — audio-driven ATEM + PTZ auto-switching for ProductionAIO.

Subscribes to METER_UPDATE events on the in-process ZMQ PUB bus (port 5556),
runs hysteresis-based mic activity detection on per-channel RMS levels, and
dispatches ATEM cuts + PTZ preset recalls when the dominant speaker changes.

Design notes:
- Pure threading (no asyncio) to match the rest of py_backend.
- Non-invasive: when `enabled=False` the worker thread is not started; existing
  behavior is identical to a build without this module.
- Hysteresis (300ms attack, 1500ms release) prevents flicker on word breaks.
- A pending-switch model honors hold_time_ms without dropping legitimate changes:
  while hold has not elapsed, the latest target is queued; once hold expires,
  the queued target (if still active) is committed.
- Meter levels are 0–1 linear (X32 wire format); threshold_db is converted
  on configuration so the hot path stays in linear space.
"""

import json
import math
import threading
import time

# ZMQ is required by main.py; importing it here is safe.
import zmq

# Reuse the shared PUB socket on 5556 owned by x32_client so events reach
# main.js (which already subscribes there).
from modules.x32_client import publish_zmq


# ── Tunables ──────────────────────────────────────────────────────

# Sliding window for RMS smoothing — enough samples at ~20Hz to absorb spikes.
_WINDOW_MS = 500

# How long a channel must stay above threshold to count as "active".
_ACTIVE_ATTACK_MS = 300

# How long a channel must stay below threshold before it goes "inactive".
# Longer than attack to prevent flicker on consonants/word breaks.
_INACTIVE_RELEASE_MS = 1500

# Multiplier on hold_time for the silence → default-shot fallback.
_SILENCE_FALLBACK_MULT = 2.0

# How often the orchestrator re-evaluates pending switches and silence.
_TICK_INTERVAL_S = 0.1


# ── Module state ──────────────────────────────────────────────────

_lock = threading.Lock()
_thread = None
_running = False

# Configuration — set by configure(); the live profile section.
_config = {
    "enabled": False,
    "mic_camera_map": {},
    "default_shot": None,
    "cut_mode": "preview_only",  # 'preview_only' | 'hard_cut'
    "hold_time_ms": 3000,
    "threshold_db": -40.0,
    "auto_mute": False,
}

# Cached threshold in linear (0–1) — recomputed when config changes.
_threshold_linear = 0.01  # ≈ -40 dB

# Per-channel rolling sample history: {ch_key: [(timestamp, level), ...]}
_history = {}

# Per-channel state: 'active' | 'inactive' | 'attacking' | 'releasing'
# We track the last time each channel crossed each direction to enforce hysteresis.
_above_since = {}   # channel -> earliest timestamp the channel has been continuously above thr
_below_since = {}   # channel -> earliest timestamp the channel has been continuously below thr
_active_set = set()  # channels currently considered active

# Detected primary speaker (highest-RMS active channel). None if all silent.
_primary_speaker = None
_last_primary_change_ts = 0.0
_last_active_ts = 0.0  # last time any channel was active (for silence fallback)

# Switch orchestration
_last_switch_ts = 0.0
_pending_target = None  # ('mic', ch) | ('default',) | None
_current_target_key = None  # tracks last committed target so we don't spam the same switch

# Operator manual-override pause: if set to a future ts, AI suppresses switching.
_override_until_ts = 0.0

# Throttle for periodic AI_PRODUCTION_STATE publishes from the orchestrator.
_last_state_publish_ts = 0.0

# Hooks supplied by main.py during initialize().
# Signature: send_atem(atem_id, command, data); recall_ptz(camera_id, preset_id)
_send_atem = None
_recall_ptz = None
_atem_id_supplier = None  # callable() -> str  (look up current connected ATEM id)


def _db_to_linear(db: float) -> float:
    """Convert dBFS to 0–1 linear amplitude (clamped)."""
    if db is None:
        return 0.0
    if db <= -120:
        return 0.0
    return max(0.0, min(1.0, 10 ** (db / 20.0)))


def _now() -> float:
    return time.time()


# ── Public API ───────────────────────────────────────────────────

def initialize(send_atem_fn, recall_ptz_fn, atem_id_supplier_fn):
    """Wire up backend hooks. Called once at startup from main.py."""
    global _send_atem, _recall_ptz, _atem_id_supplier
    _send_atem = send_atem_fn
    _recall_ptz = recall_ptz_fn
    _atem_id_supplier = atem_id_supplier_fn


def configure(profile_section: dict):
    """Apply a profile's `ai_production` section. Safe to call while running."""
    global _config, _threshold_linear

    if not isinstance(profile_section, dict):
        profile_section = {}

    merged = {
        "enabled": bool(profile_section.get("enabled", False)),
        "mic_camera_map": dict(profile_section.get("mic_camera_map") or {}),
        "default_shot": profile_section.get("default_shot") or None,
        "cut_mode": profile_section.get("cut_mode") or "preview_only",
        "hold_time_ms": int(profile_section.get("hold_time_ms") or 3000),
        "threshold_db": float(profile_section.get("threshold_db", -40.0)),
        "auto_mute": bool(profile_section.get("auto_mute", False)),
    }

    if merged["cut_mode"] not in ("preview_only", "hard_cut"):
        merged["cut_mode"] = "preview_only"

    with _lock:
        _config = merged
        _threshold_linear = _db_to_linear(merged["threshold_db"])

    publish_zmq("AI_PRODUCTION_CONFIG", merged)


def get_config() -> dict:
    with _lock:
        return dict(_config)


def get_state() -> dict:
    """Snapshot for IPC GET_AI_PRODUCTION_STATE."""
    with _lock:
        now = _now()
        return {
            "enabled": _config.get("enabled", False),
            "running": _running,
            "active_channels": sorted(_active_set, key=_channel_sort_key),
            "primary_speaker": _primary_speaker,
            "current_target": _current_target_key,
            "pending_target": _pending_target,
            "hold_remaining_ms": max(0, int(
                _config.get("hold_time_ms", 3000) - (now - _last_switch_ts) * 1000
            )) if _last_switch_ts else 0,
            "override_active": now < _override_until_ts,
            "override_remaining_ms": max(0, int((_override_until_ts - now) * 1000)),
        }


def set_enabled(enabled: bool):
    """Toggle the engine. Persists in the live config; profile save is the caller's job."""
    with _lock:
        _config["enabled"] = bool(enabled)
        config_snapshot = dict(_config)

    if enabled:
        start()
    else:
        stop()

    publish_zmq("AI_PRODUCTION_CONFIG", config_snapshot)
    _publish_state()


def override(duration_s: float = 30.0):
    """Pause AI auto-switching for `duration_s` seconds (operator took manual control)."""
    global _override_until_ts
    with _lock:
        _override_until_ts = _now() + max(1.0, float(duration_s))
    _publish_state()


def start():
    """Start the worker thread if not already running."""
    global _thread, _running
    with _lock:
        if _running:
            return
        if not _config.get("enabled"):
            return
        _running = True
        _reset_state_locked()

    t = threading.Thread(target=_run, name="ai_engine", daemon=True)
    _thread = t
    t.start()
    print("🤖 AI engine started", flush=True)
    _publish_state()


def stop():
    """Stop the worker thread. Safe to call repeatedly."""
    global _running
    with _lock:
        if not _running:
            return
        _running = False
        _reset_state_locked()

    print("🤖 AI engine stopped", flush=True)
    _publish_state()


# ── Worker thread ────────────────────────────────────────────────

def _run():
    """Subscribe to METER_UPDATE on the ZMQ PUB port, run detection, dispatch switches."""
    from modules.x32_client import get_pub_port
    ctx = zmq.Context.instance()
    global _running
    sub = ctx.socket(zmq.SUB)
    sub.setsockopt(zmq.RCVHWM, 1000)
    pub_port = get_pub_port() or 5556  # fall back to 5556 if x32 not yet connected
    try:
        sub.connect(f"tcp://127.0.0.1:{pub_port}")
        sub.subscribe(b"")
    except Exception as e:
        print(f"  ⚠️ AI engine: ZMQ subscribe failed: {e}", flush=True)
        with _lock:
            _running = False
        return

    poller = zmq.Poller()
    poller.register(sub, zmq.POLLIN)

    last_tick = 0.0

    while True:
        with _lock:
            if not _running:
                break

        try:
            events = dict(poller.poll(timeout=int(_TICK_INTERVAL_S * 1000)))
        except Exception:
            events = {}

        # Drain any pending meter messages (don't block — process all that arrived).
        if sub in events:
            try:
                while True:
                    raw = sub.recv_string(flags=zmq.NOBLOCK)
                    try:
                        msg = json.loads(raw)
                    except Exception:
                        continue
                    if msg.get("type") != "METER_UPDATE":
                        continue
                    levels = (msg.get("data") or {}).get("levels") or {}
                    if levels:
                        _ingest_levels(levels)
            except zmq.Again:
                pass
            except Exception:
                pass

        now = _now()
        if now - last_tick >= _TICK_INTERVAL_S:
            last_tick = now
            _orchestrate_tick(now)

    try:
        sub.close(0)
    except Exception:
        pass


# ── Detection ────────────────────────────────────────────────────

def _ingest_levels(levels: dict):
    """Update per-channel hysteresis state from a single meter snapshot."""
    now = _now()
    with _lock:
        if not _config.get("enabled"):
            return

        cutoff = now - (_WINDOW_MS / 1000.0)
        thr = _threshold_linear
        attack_s = _ACTIVE_ATTACK_MS / 1000.0
        release_s = _INACTIVE_RELEASE_MS / 1000.0

        # Prune trim: keep only channels we care about (mic_camera_map keys)
        # but always feed channels we've already begun tracking, so a brief
        # config reload doesn't lose history mid-utterance.
        mapped_keys = set(_config.get("mic_camera_map") or {})

        for ch_key, level in levels.items():
            if ch_key not in mapped_keys and ch_key not in _history:
                continue
            try:
                lvl = float(level)
            except (TypeError, ValueError):
                continue

            hist = _history.setdefault(ch_key, [])
            hist.append((now, lvl))
            # Drop samples outside the window.
            while hist and hist[0][0] < cutoff:
                hist.pop(0)

            # Window RMS — robust against single-sample spikes.
            if hist:
                rms = math.sqrt(sum(v * v for _, v in hist) / len(hist))
            else:
                rms = lvl

            above = rms >= thr

            if above:
                _below_since.pop(ch_key, None)
                started = _above_since.get(ch_key)
                if started is None:
                    _above_since[ch_key] = now
                elif (now - started) >= attack_s and ch_key not in _active_set:
                    _active_set.add(ch_key)
            else:
                _above_since.pop(ch_key, None)
                started = _below_since.get(ch_key)
                if started is None:
                    _below_since[ch_key] = now
                elif (now - started) >= release_s and ch_key in _active_set:
                    _active_set.discard(ch_key)

        # Determine primary speaker = active channel with highest current RMS.
        new_primary = _compute_primary_locked()
        global _primary_speaker, _last_primary_change_ts, _last_active_ts
        if _active_set:
            _last_active_ts = now
        if new_primary != _primary_speaker:
            _primary_speaker = new_primary
            _last_primary_change_ts = now
            primary_changed = True
        else:
            primary_changed = False

    if primary_changed:
        publish_zmq("SPEAKER_CHANGE", {
            "primary_speaker": new_primary,
            "active_channels": sorted(_active_set, key=_channel_sort_key),
            "ts": now,
        })
        _on_speaker_change(new_primary)


def _compute_primary_locked() -> str:
    """Pick the active channel with the highest most-recent RMS. Caller holds _lock."""
    best_ch = None
    best_rms = -1.0
    for ch in _active_set:
        hist = _history.get(ch) or []
        if not hist:
            continue
        # Use a tail window (~150ms) for "current" loudness ranking.
        tail_cutoff = _now() - 0.15
        tail = [v for ts, v in hist if ts >= tail_cutoff] or [hist[-1][1]]
        rms = math.sqrt(sum(v * v for v in tail) / len(tail))
        if rms > best_rms:
            best_rms = rms
            best_ch = ch
    return best_ch


def _channel_sort_key(ch_key: str):
    """Sort 'ch1' < 'ch2' < 'ch10' numerically when possible."""
    if isinstance(ch_key, str) and ch_key.startswith("ch"):
        try:
            return (0, int(ch_key[2:]))
        except ValueError:
            pass
    return (1, str(ch_key))


# ── Orchestration ────────────────────────────────────────────────

def _on_speaker_change(new_primary):
    """Decide whether to commit immediately or queue under hold_time."""
    global _pending_target
    dispatch = None
    with _lock:
        if not _config.get("enabled"):
            return
        if _now() < _override_until_ts:
            return

        target = ('mic', new_primary) if new_primary else None
        # If primary went None we leave the silence-fallback to _orchestrate_tick.
        if target is None:
            _pending_target = None
            return

        _pending_target = target
        hold_s = _config.get("hold_time_ms", 3000) / 1000.0
        if (_now() - _last_switch_ts) >= hold_s:
            dispatch = _commit_locked(target)

    _dispatch(dispatch)


def _orchestrate_tick(now: float):
    """Periodic tasks: honor hold_time on pending switches; silence → default;
    throttled state publishes so the UI override countdown animates."""
    global _pending_target, _override_until_ts, _last_state_publish_ts
    dispatch = None
    do_state_publish = False

    with _lock:
        if not _config.get("enabled"):
            return

        # Override resume: when the override window has just expired, snap
        # back to whoever is currently the primary speaker without waiting
        # for the next speaker change.
        if _override_until_ts > 0 and now >= _override_until_ts:
            _override_until_ts = 0.0
            if _primary_speaker:
                _pending_target = ('mic', _primary_speaker)

        # During an active override, suppress switching but still publish
        # state so the UI countdown animates.
        if now >= _override_until_ts:
            hold_s = _config.get("hold_time_ms", 3000) / 1000.0

            # Commit pending switch if hold has elapsed and target is still valid.
            if _pending_target and (now - _last_switch_ts) >= hold_s:
                kind = _pending_target[0]
                if kind == 'mic':
                    ch = _pending_target[1]
                    if ch and ch in _active_set:
                        dispatch = _commit_locked(_pending_target)
                    else:
                        # Pending mic is no longer active — drop it.
                        _pending_target = None
                elif kind == 'default':
                    dispatch = _commit_locked(_pending_target)

            # Silence fallback: all silent for 2× hold_time → default shot.
            silence_s = (hold_s * _SILENCE_FALLBACK_MULT)
            if (not _active_set
                    and _last_active_ts
                    and (now - _last_active_ts) >= silence_s
                    and _current_target_key != 'default'
                    and _config.get("default_shot")):
                d2 = _commit_locked(('default',))
                if d2:
                    dispatch = d2

        if (now - _last_state_publish_ts) >= 0.5:
            _last_state_publish_ts = now
            do_state_publish = True

    _dispatch(dispatch)
    if do_state_publish:
        _publish_state()


def _commit_locked(target):
    """Capture a switch under the lock and return a dispatch payload for the
    caller to fire after releasing _lock. Returns None if there's nothing to do.

    Hardware dispatch (ATEM TCP, VISCA UDP) must NOT run while holding _lock —
    a slow socket would stall every meter ingest waiting on the same lock.
    """
    global _last_switch_ts, _pending_target, _current_target_key

    cfg = _config
    mapping_entry = None
    target_key = None

    if target[0] == 'mic':
        ch = target[1]
        mapping_entry = (cfg.get("mic_camera_map") or {}).get(ch)
        target_key = f"mic:{ch}"
    elif target[0] == 'default':
        mapping_entry = cfg.get("default_shot")
        target_key = "default"

    if not mapping_entry:
        _pending_target = None
        return None

    if target_key == _current_target_key:
        _pending_target = None
        return None

    camera_id = mapping_entry.get("camera_id")
    preset_id = mapping_entry.get("preset")
    atem_input = mapping_entry.get("atem_input")
    cut_mode = cfg.get("cut_mode", "preview_only")

    atem_id = None
    if atem_input is not None and _atem_id_supplier:
        try:
            atem_id = _atem_id_supplier() or 'atem1'
        except Exception:
            atem_id = 'atem1'

    _last_switch_ts = _now()
    _current_target_key = target_key
    _pending_target = None

    return {
        "target_key": target_key,
        "camera_id": camera_id,
        "preset": preset_id,
        "atem_input": atem_input,
        "cut_mode": cut_mode,
        "atem_id": atem_id,
        "ts": _last_switch_ts,
    }


def _dispatch(cmd):
    """Fire ATEM + PTZ commands for a committed switch. Must be called with _lock released."""
    if not cmd:
        return

    camera_id = cmd["camera_id"]
    preset_id = cmd["preset"]
    atem_input = cmd["atem_input"]
    cut_mode = cmd["cut_mode"]
    atem_id = cmd["atem_id"]

    if camera_id and preset_id is not None and _recall_ptz:
        try:
            _recall_ptz(camera_id, int(preset_id))
        except Exception as e:
            print(f"  ⚠️ AI engine: PTZ recall failed for {camera_id}: {e}", flush=True)

    if atem_input is not None and _send_atem and atem_id:
        try:
            inp = int(atem_input)
            if cut_mode == "hard_cut":
                _send_atem(atem_id, "preview", {"input": inp, "me": 0})
                _send_atem(atem_id, "cut", {"me": 0, "flip_flop": True})
            else:
                _send_atem(atem_id, "preview", {"input": inp, "me": 0})
        except Exception as e:
            print(f"  ⚠️ AI engine: ATEM dispatch failed: {e}", flush=True)

    publish_zmq("AI_PRODUCTION_SWITCH", {
        "target_key": cmd["target_key"],
        "camera_id": camera_id,
        "preset": preset_id,
        "atem_input": atem_input,
        "cut_mode": cut_mode,
        "ts": cmd["ts"],
    })


def _publish_state():
    """Push current state snapshot to subscribers (UI panel)."""
    snapshot = get_state()
    publish_zmq("AI_PRODUCTION_STATE", snapshot)


def _reset_state_locked():
    """Wipe all transient detection state. Caller holds _lock."""
    global _primary_speaker, _last_primary_change_ts, _last_active_ts
    global _last_switch_ts, _pending_target, _current_target_key
    global _last_state_publish_ts
    _history.clear()
    _above_since.clear()
    _below_since.clear()
    _active_set.clear()
    _primary_speaker = None
    _last_primary_change_ts = 0.0
    _last_active_ts = 0.0
    _last_switch_ts = 0.0
    _pending_target = None
    _current_target_key = None
    _last_state_publish_ts = 0.0
