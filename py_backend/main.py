import sys
import io
import ipaddress
import json
import os
import time
import traceback
import argparse
import uuid
import signal
import atexit
import datetime
import platform
import threading
import tempfile

# Force UTF-8 stdout/stderr on Windows — cp1252 cannot encode emoji
if sys.platform == "win32":
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
    sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8", errors="replace")

# Shutdown coordination — set by signal handler or SHUTDOWN IPC command.
# The main ZMQ loop checks this flag on every 1-second poll tick and exits
# cleanly (closing ZMQ sockets/context) before calling sys.exit(0).
# Declaring here (before signal handler registration) guarantees it exists
# the moment the first signal could arrive.
_shutdown_event = threading.Event()

# Set the shutdown event on SIGTERM/SIGINT so Electron sees exit code 0
# (clean) instead of 143 (128+SIGTERM), which would otherwise look like a
# crash and trigger an unwanted restart.
def _signal_handler(sig, frame):
    sig_name = signal.Signals(sig).name if hasattr(signal, 'Signals') else str(sig)
    print(f"🛑 Python received {sig_name} — initiating clean shutdown", flush=True)
    _shutdown_event.set()

signal.signal(signal.SIGTERM, _signal_handler)
signal.signal(signal.SIGINT, _signal_handler)


# Backstop cleanup: atexit fires on every interpreter exit path that doesn't
# bypass cleanup (SIGTERM via _signal_handler, sys.exit, normal return,
# unhandled exception). Without it, an unhandled exception can leave go2rtc
# running on port 1984 — the next launch then collides with the orphan
# instead of starting fresh.
def _atexit_cleanup():
    try:
        from modules.go2rtc_manager import stop_go2rtc
        stop_go2rtc()
    except Exception:
        pass

atexit.register(_atexit_cleanup)

# PyInstaller support: when frozen, modules are bundled inside _MEIPASS
if getattr(sys, 'frozen', False):
    _base_path = sys._MEIPASS
    if _base_path not in sys.path:
        sys.path.insert(0, _base_path)

# Parse CLI args for bridge / relay mode
_parser = argparse.ArgumentParser(description='Production AIO Backend')
_parser.add_argument('--bridge', action='store_true', help='Enable WebSocket bridge for remote control')
_parser.add_argument('--bridge-port', type=int, default=8765, help='WebSocket bridge port (default: 8765)')
_parser.add_argument('--bridge-token', type=str, default=None, help='Auth token for bridge connections')
_parser.add_argument('--relay-url', type=str, default=None, help='Relay server URL (e.g. wss://bridge.productionaio.com/bridge)')
_parser.add_argument('--relay-token', type=str, default=None, help='Relay auth token')
_parser.add_argument('--bridge-name', type=str, default='Unnamed Bridge', help='Human-readable name for this bridge')
_parser.add_argument('--config-dir', type=str, default=None, help='Directory for config.json (defaults to script dir)')
_args = _parser.parse_args()

# Resolve config path: use --config-dir if provided (packaged mode uses Electron userData),
# otherwise fall back to the script directory (dev mode).
if _args.config_dir:
    os.makedirs(_args.config_dir, exist_ok=True)
    CONFIG_PATH = os.path.join(_args.config_dir, 'config.json')
    os.environ['PAIO_DATA_DIR'] = _args.config_dir
else:
    CONFIG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'config.json')

# App version — read from package.json (one directory up from py_backend/)
def _read_app_version() -> str:
    try:
        pkg_path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'package.json')
        with open(pkg_path, 'r') as _f:
            return json.load(_f).get('version', 'unknown')
    except Exception:
        return 'unknown'

APP_VERSION = _read_app_version()

# Thread-safe config access
_config_lock = threading.Lock()


def _read_config():
    """Thread-safe read of config.json."""
    with _config_lock:
        if os.path.exists(CONFIG_PATH):
            with open(CONFIG_PATH, 'r') as f:
                return json.load(f)
        return {"churches": [], "default_profile": None, "role": None, "last_connected_profile": None}


def _write_config(config):
    """Thread-safe atomic write of config.json (write to temp, then rename)."""
    with _config_lock:
        config_dir = os.path.dirname(CONFIG_PATH)
        fd, tmp_path = tempfile.mkstemp(dir=config_dir, suffix='.json.tmp')
        try:
            with os.fdopen(fd, 'w') as f:
                json.dump(config, f, indent=2)
            # Atomic rename (POSIX); on Windows this may fail if target exists
            if os.name == 'nt':
                if os.path.exists(CONFIG_PATH):
                    os.replace(tmp_path, CONFIG_PATH)
                else:
                    os.rename(tmp_path, CONFIG_PATH)
            else:
                os.rename(tmp_path, CONFIG_PATH)
        except Exception:
            # Clean up temp file on failure
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise


print("🐍 Python backend starting — loading modules...", flush=True)

try:
    import zmq
except ImportError as e:
    print(f"❌ FATAL: Failed to import zmq: {e}", file=sys.stderr)
    print("   Run: pip install pyzmq", file=sys.stderr)
    sys.exit(1)

try:
    from modules.visca_client import send_visca_command, initialize_visca_connection, disconnect_visca, store_preset, recall_preset, get_status as visca_get_status, send_visca_focus_command, send_visca_tracking_command, send_visca_tracking_option, get_tracking_options, set_visca_notify_fn, get_saved_presets, clear_saved_preset, set_preset_speed
    from modules import visca_brands
    from modules.atem_client import send_atem_command, initialize_atem_connection, disconnect_atem, get_atem_state, get_status as atem_get_status, get_atem_labels, set_atem_notify_fn
    from modules.api_server import start_api_server, stop_api_server, set_dispatch_fn, update_state, publish_event
    from modules.ws_bridge import start_bridge, stop_bridge, broadcast_event, get_status as bridge_get_status, start_relay_client, stop_relay_client, update_relay_metadata, update_relay_project_state, refresh_relay_token
    from modules.network_scanner import scan_network, test_device as scanner_test_device, get_local_subnet, get_network_interfaces, probe_ptz_camera
    from modules.go2rtc_manager import ensure_hls_url, stop_go2rtc
    from modules.gostream_client import (
        initialize_gostream_connection, send_gostream_command,
        get_gostream_state, get_status as gostream_get_status,
        disconnect_gostream, set_gostream_notify_fn,
    )
    from modules.tricaster_client import (
        initialize_tricaster_connection, send_tricaster_command,
        get_tricaster_state, get_status as tricaster_get_status,
        disconnect_tricaster, set_tricaster_notify_fn,
    )
    # PTZ arbiter: stdlib-only; serializes all software pan/tilt writers and
    # gives the operator priority over autotrack (see modules/ptz_arbiter).
    from modules.ptz_arbiter import (
        notify_manual as ptz_notify_manual, arbiter_stats as ptz_arbiter_stats,
    )
    print("  ✅ All modules loaded", flush=True)
except ImportError as e:
    print(f"❌ FATAL: Module import failed: {e}", file=sys.stderr)
    traceback.print_exc()
    sys.exit(1)

# Autotrack (Supervision-powered AI person tracking) is OPTIONAL. Its CV deps
# (ultralytics/supervision/torch/opencv) are heavy and may be absent. The package
# is import-safe (no heavy imports at module load), but we still guard this so a
# packaging issue can't take down the whole backend — the feature just disables.
try:
    from modules.autotrack import (
        start_autotrack, stop_autotrack, get_autotrack_status,
        set_event_notifier as set_autotrack_notify_fn, stop_all as stop_all_autotrack,
    )
    _AUTOTRACK_AVAILABLE = True
    print("  ✅ Autotrack module loaded", flush=True)
except Exception as e:
    _AUTOTRACK_AVAILABLE = False
    print(f"  ⚠️  Autotrack module unavailable: {e} (feature disabled)", flush=True)

# Audio consoles (X32/M32 today; SQ, Qu and Yamaha behind the same contract).
# Stdlib-only, but guarded the way autotrack is: it is a new package with a
# subpackage, and a packaging miss must disable one feature rather than take
# the whole backend down on a Sunday morning.
try:
    # ConsoleError is the base of the whole family — ConsoleBusy,
    # ConsoleUnreachable, UnsupportedOperation, WriteRejected,
    # ConfigurationRequired and NotSynced all descend from it, and each
    # carries its own to_json() that _mixer_error folds into the reply.
    from modules.audio import (
        ConsoleError, ConsoleRuntime, ConsoleUnreachable, MonitorBusConfig,
        SyncConsole, Tap, Target, create_console, describe_adapters,
        release_console, to_json_safe,
    )
    _AUDIO_AVAILABLE = True
    print("  ✅ Audio console module loaded", flush=True)
except Exception as e:
    _AUDIO_AVAILABLE = False
    print(f"  ⚠️  Audio console module unavailable: {e} (mixers disabled)",
          flush=True)

# Experimental meter surface uses API dB values without claiming the native
# AudioConsole dBFS contract. No setter is exposed through this service.
try:
    from modules.audio.mixing_station_service import MixingStationService
    _ms_audio_service = MixingStationService()
    atexit.register(_ms_audio_service.close)
except Exception:
    _ms_audio_service = None
_ms_audio_project_active = False


# Setup ZeroMQ Context (Listening for Electron)
context = zmq.Context()
socket = context.socket(zmq.REP)
_zmq_port = 5555

# Handle port already in use
try:
    socket.bind("tcp://127.0.0.1:5555")
except zmq.error.ZMQError as e:
    if "Address already in use" in str(e):
        print("⚠️  Port 5555 already in use.", flush=True)
        print("   Attempting to use fallback port 5557...", flush=True)
        try:
            socket.close()
            socket = context.socket(zmq.REP)
            socket.bind("tcp://127.0.0.1:5557")
            _zmq_port = 5557
            print("   ✅ Using fallback port 5557", flush=True)
        except Exception as e2:
            print(f"   ❌ Could not bind to fallback port either: {e2}", file=sys.stderr)
            sys.exit(1)
    else:
        raise

# Machine-readable port signal — Electron parses this to connect to the right port
print(f"__ZMQ_PORT__:{_zmq_port}", flush=True)
print(f"🐍 Python Backend Service Started...", flush=True)
print(f"📡 Listening on tcp://127.0.0.1:{_zmq_port}", flush=True)


# Module-level bind IP for hardware connections (set by CONNECT_CHURCH from device_interface)
_device_bind_ip = None

# Track the currently connected ATEM id.
_active_atem_id = None


def _is_valid_ip(ip):
    """Return True if ip is a real address worth connecting to."""
    if not ip or not isinstance(ip, str):
        return False
    try:
        addr = ipaddress.ip_address(ip.strip())
        return not addr.is_unspecified
    except ValueError:
        return False


def _is_safe_project_path(path):
    """Return True if path resolves under a user-writable directory.

    EXPORT_PROJECT/IMPORT_PROJECT paths come from Electron's native file
    dialog, but we still validate to defeat any relay-sourced traversal
    attempts (e.g. ../../etc/passwd) that bypass the Electron UI.
    """
    if not path or not isinstance(path, str):
        return False
    safe_dirs = [
        os.path.expanduser('~/Documents'),
        os.path.expanduser('~/Desktop'),
        os.path.expanduser('~/Downloads'),
        os.path.dirname(CONFIG_PATH),
    ]
    try:
        real = os.path.realpath(path)
    except Exception:
        return False
    for d in safe_dirs:
        try:
            real_dir = os.path.realpath(d)
        except Exception:
            continue
        if real == real_dir or real.startswith(real_dir + os.sep):
            return True
    return False


# ── Audio console plumbing ────────────────────────────────────────────────────
# The abstraction is async; this REP loop is not, and REP cannot be made to
# await anything. So the audio subsystem owns one asyncio loop on a daemon
# thread — the shape ws_bridge.py already established — and dispatch_command
# reaches into it through SyncConsole, which blocks briefly and never for a
# whole WAN round trip. Reads do not enter the loop at all: they are mirror
# lookups, and hopping threads for a dict access would add latency to the one
# path that has none.
_console_runtime = None
#: mixer_id -> SyncConsole
_mixers = {}
#: mixer_id -> {"kind", "ip", "port"} — what MIXER_CONNECT was told.
_mixer_meta = {}
#: mixer_id -> {bank tuple: SubscriptionHandle}
_meter_handles = {}
#: mixer_id -> monotonic timestamp of the last METER_UPDATE we published.
_meter_last_publish = {}
#: Meters arrive as fast as the desk sends them. The bridge is bandwidth
#: sensitive over a church's uplink, so the fan-out is throttled here at
#: ~15 fps — the tiering PR #62 worked out and the one part of it worth
#: keeping verbatim.
_METER_PUBLISH_INTERVAL_S = 1.0 / 15.0


def _ensure_console_runtime():
    """Start the audio-io loop on first use. Idempotent."""
    global _console_runtime
    if _console_runtime is None:
        _console_runtime = ConsoleRuntime()
        _console_runtime.start()
    elif not _console_runtime.is_running():
        _console_runtime.start()
    return _console_runtime


def _mixer_event_sink(mixer_id):
    """Adapter events → the MIXER_* names the Electron side already speaks."""
    def _sink(event, payload):
        try:
            if event == "console_state":
                path = payload.get("path") or []
                reading = payload.get("reading") or {}
                leaf = str(path[-1]) if path else ""
                name = {
                    "fader": "MIXER_FADER_CHANGE",
                    "mute": "MIXER_MUTE_CHANGE",
                }.get(leaf, "MIXER_STATE")
                publish_event(name, {
                    "mixer_id": mixer_id,
                    "path": "/".join(str(part) for part in path),
                    "value": reading.get("value"),
                    "confidence": reading.get("confidence"),
                })
                return
            body = {"mixer_id": mixer_id, "event": event}
            body.update(to_json_safe(payload))
            publish_event("MIXER_STATE", body)
        except Exception:
            # An event sink must never be able to fail a console operation.
            pass
    return _sink


def _meter_sink(mixer_id):
    def _sink(frame):
        now = time.monotonic()
        if now - _meter_last_publish.get(mixer_id, 0.0) < _METER_PUBLISH_INTERVAL_S:
            return
        _meter_last_publish[mixer_id] = now
        try:
            publish_event("METER_UPDATE", {"mixer_id": mixer_id,
                                           **frame.to_json()})
        except Exception:
            pass
    return _sink


def _mixer(mixer_id):
    console = _mixers.get(mixer_id)
    if console is None:
        raise ConsoleUnreachable(
            f"mixer {mixer_id!r} is not connected — send MIXER_CONNECT first")
    return console


def _target(raw, field="target"):
    """``"ch/3"`` → ``Target("ch", 3)``, with a message a UI can show."""
    if raw is None:
        raise ValueError(f"{field} is required, e.g. 'ch/3', 'dca/2', 'main'")
    if isinstance(raw, dict):
        return Target(str(raw.get("kind")), int(raw.get("index", 0)))
    return Target.parse(str(raw))


def _db(raw):
    """``None`` is −∞ on the wire out of JSON, because JSON has no −Infinity."""
    return float("-inf") if raw is None else float(raw)


def _mixer_error(exc):
    """Console errors → an error response the renderer can act on.

    ``UnsupportedOperation`` in particular carries the capability name and,
    where one is provisioned, the vendor app that *can* do the job — so the UI
    renders "open advanced controls" rather than an error toast. Flattening
    every console failure to a bare string is how the send_raw_visca bug read
    from the outside.
    """
    body = {"status": "error", "message": str(exc)}
    detail = getattr(exc, "to_json", None)
    if callable(detail):
        try:
            body.update(detail())
        except Exception:
            pass
    body["error"] = body.get("error") or type(exc).__name__
    return body


def _disconnect_all_mixers():
    for mixer_id in list(_mixers):
        console = _mixers.pop(mixer_id, None)
        _mixer_meta.pop(mixer_id, None)
        _meter_handles.pop(mixer_id, None)
        _meter_last_publish.pop(mixer_id, None)
        if console is None:
            continue
        try:
            console.disconnect()
        except Exception:
            pass
        try:
            release_console(console.console)
        except Exception:
            pass
    global _console_runtime
    if _console_runtime is not None:
        try:
            _console_runtime.stop()
        except Exception:
            pass
        _console_runtime = None


def _dispatch_mixer_command(cmd_type, data):
    """Every ``MIXER_*`` command. Split out because dispatch_command is long
    enough already, and because these all share one error contract."""
    response = {"status": "ok"}
    mixer_id = data.get('mixer_id', 'mixer1')

    if cmd_type == 'MIXER_LIST_ADAPTERS':
        response["adapters"] = list(describe_adapters())
        response["connected"] = {
            mid: dict(meta, connected=_mixers[mid].is_connected())
            for mid, meta in _mixer_meta.items() if mid in _mixers
        }
        response["message"] = f"{len(response['adapters'])} adapter(s)"
        return response

    if cmd_type == 'MIXER_CONNECT':
        kind = (data.get('kind') or 'x32').strip().lower()
        ip = (data.get('ip') or '').strip()
        port = data.get('port')
        if not _is_valid_ip(ip):
            return {"status": "error", "message": "Valid ip required"}
        runtime = _ensure_console_runtime()
        existing = _mixers.get(mixer_id)
        if existing is not None and existing.is_connected():
            # A re-issued connect is a no-op, not a second socket: the desk
            # has four /xremote slots and X32-Edit already wants one.
            response["message"] = f"Mixer {mixer_id} already connected"
            response["device"] = existing.device_info().to_json()
            response["capabilities"] = existing.capabilities()
            return response
        adapter = create_console(kind, ip, port)
        adapter.set_event_sink(_mixer_event_sink(mixer_id))
        console = SyncConsole(adapter, runtime)
        info = console.connect()
        _mixers[mixer_id] = console
        _mixer_meta[mixer_id] = {"kind": kind, "ip": ip,
                                 "port": int(port or 10023)}
        print(f"🎚️  Mixer {mixer_id}: {info.vendor} {info.model} "
              f"firmware {info.firmware} at {ip}", flush=True)
        response["message"] = f"Mixer {mixer_id} connected to {ip}"
        response["device"] = info.to_json()
        response["capabilities"] = console.capabilities()
        response["required_config"] = console.required_config()
        response["missing_config"] = console.missing_config()
        # What the adapter still owes a real desk. Surfaced rather than buried
        # in a docstring, so the install engineer sees it while they are
        # standing in front of the console.
        questions = getattr(adapter, "hardware_questions", None)
        if callable(questions):
            response["hardware_questions"] = list(questions())
        return response

    if cmd_type == 'MIXER_DISCONNECT':
        console = _mixers.pop(mixer_id, None)
        _mixer_meta.pop(mixer_id, None)
        _meter_handles.pop(mixer_id, None)
        _meter_last_publish.pop(mixer_id, None)
        if console is not None:
            console.disconnect()
            release_console(console.console)
        response["message"] = f"Mixer {mixer_id} disconnected"
        return response

    if cmd_type in ('QUERY_MIXER_STATE', 'MIXER_STATE'):
        console = _mixer(mixer_id)
        # A mirror read. No wire traffic, no thread hop, no await.
        response["mixer_state"] = console.state_snapshot()
        response["device"] = console.device_info().to_json()
        response["capabilities"] = console.capabilities()
        response["connected"] = console.is_connected()
        response["message"] = f"Mixer state for {mixer_id}"
        return response

    console = _mixer(mixer_id)

    if cmd_type == 'MIXER_SET_FADER':
        receipt = console.set_fader(_target(data.get('target')),
                                    _db(data.get('db')))
    elif cmd_type == 'MIXER_SET_MUTE':
        receipt = console.set_mute(_target(data.get('target')),
                                   bool(data.get('muted')))
    elif cmd_type == 'MIXER_SET_SEND':
        tap = data.get('tap')
        receipt = console.set_send(
            _target(data.get('src'), 'src'),
            _target(data.get('dst'), 'dst'),
            db=_db(data['db']) if 'db' in data else None,
            on=bool(data['on']) if 'on' in data else None,
            tap=Tap(tap) if tap else None)
    elif cmd_type == 'MIXER_SET_GAIN':
        receipt = console.set_gain(_target(data.get('target')),
                                   float(data.get('db', 0.0)))
    elif cmd_type == 'MIXER_SET_NAME':
        receipt = console.set_channel_name(_target(data.get('target')),
                                           str(data.get('name', '')))
    elif cmd_type == 'MIXER_RECALL_SCENE':
        # confirm is the caller's, deliberately: a recall resets every
        # unsafed parameter on the desk, our monitor bus included.
        receipt = console.recall_scene(int(data.get('scene', 1)),
                                       confirm=bool(data.get('confirm')))
    elif cmd_type == 'MIXER_REFRESH':
        console.refresh(mode=str(data.get('mode', 'staggered')))
        response["message"] = f"Mixer {mixer_id} refreshing"
        return response
    elif cmd_type == 'MIXER_PLAN_MONITOR':
        plan = console.plan_monitor_source(_monitor_config(data))
        response["plan"] = plan.to_json()
        response["message"] = plan.describe()
        return response
    elif cmd_type == 'MIXER_APPLY_MONITOR':
        plan = console.plan_monitor_source(_monitor_config(data))
        receipt = console.apply_monitor_plan(plan)
        response["plan"] = plan.to_json()
    elif cmd_type == 'MIXER_SUBSCRIBE_METERS':
        banks = tuple(data.get('banks') or ('ch',))
        rate = float(data.get('rate_hz', 15.0))
        handle = _console_runtime.call(
            console.console.subscribe_meters(banks, rate, _meter_sink(mixer_id)),
            timeout=5.0)
        _meter_handles.setdefault(mixer_id, {})[banks] = handle
        response["handle"] = handle.to_json()
        response["message"] = f"Metering {', '.join(str(b) for b in banks)}"
        return response
    elif cmd_type == 'MIXER_UNSUBSCRIBE_METERS':
        for handle in list(_meter_handles.get(mixer_id, {}).values()):
            _console_runtime.call(console.console.unsubscribe(handle),
                                  timeout=5.0)
        _meter_handles.pop(mixer_id, None)
        _meter_last_publish.pop(mixer_id, None)
        response["message"] = f"Metering stopped for {mixer_id}"
        return response
    else:
        return {"status": "error",
                "message": f"Unknown mixer command: {cmd_type}"}

    # Every write answers with a receipt, never a bool: on UDP a lost command
    # is indistinguishable from a rejected one, and "accepted" and "verified"
    # are different questions.
    response["receipt"] = receipt.to_json()
    response["accepted"] = receipt.accepted
    response["verified"] = receipt.verified
    response["message"] = receipt.reason or f"{cmd_type} accepted"
    return response


def _monitor_config(data):
    """The remote-operator monitor bus, as the install UI describes it."""
    tap = data.get('tap') or 'pre_fader'
    dest_index = data.get('dest_index') or [1, 2]
    return MonitorBusConfig(
        source=str(data.get('source', 'mix_bus')),
        index=int(data.get('index', 16)),
        tap=Tap(tap),
        destination=str(data.get('destination', 'analog_out')),
        dest_index=tuple(int(i) for i in dest_index),
        name=str(data.get('name', 'REMOTE')),
    )


def dispatch_command(cmd_type, data):
    """Process a single command and return the response dict.

    Used by both the ZMQ loop and the REST API server.
    """
    global _active_atem_id, _ms_audio_project_active
    response = {"status": "ok"}

    if cmd_type == 'PTZ_MOVE':
        camera_id = data.get('camera_id', 'default')
        direction = data.get('direction') or data.get('pan', 'stop')
        speed = data.get('speed', 5)
        pan_speed = data.get('pan_speed')
        tilt_speed = data.get('tilt_speed')
        pan_direction = data.get('pan_direction')
        tilt_direction = data.get('tilt_direction')
        print(f"📹 PTZ Move: Camera {camera_id} -> {direction} at speed {speed}")
        # Operator input owns the head for a grace window — autotrack yields.
        ptz_notify_manual(camera_id)
        success = send_visca_command(camera_id, direction, speed, pan_speed, tilt_speed,
                                     pan_direction=pan_direction, tilt_direction=tilt_direction)
        response["message"] = f"PTZ moved {direction}"
        response["success"] = success

    elif cmd_type == 'PTZ_STORE_PRESET':
        camera_id = data.get('camera_id', 'default')
        preset_id = data.get('preset_id', 1)
        print(f"💾 PTZ Store Preset: Camera {camera_id} -> Preset {preset_id}")
        success = store_preset(camera_id, preset_id)
        response["message"] = f"Preset {preset_id} stored"
        response["success"] = success

    elif cmd_type == 'PTZ_RECALL_PRESET':
        camera_id = data.get('camera_id', 'default')
        preset_id = data.get('preset_id', 1)
        print(f"📍 PTZ Recall Preset: Camera {camera_id} -> Preset {preset_id}")
        # A recall is operator intent to frame a shot — autotrack must not
        # fight the move, so it yields like any manual command.
        ptz_notify_manual(camera_id)
        success = recall_preset(camera_id, preset_id)
        response["message"] = f"Preset {preset_id} recalled"
        response["success"] = success

    elif cmd_type == 'GET_PRESETS':
        # Return the per-camera set of slot IDs known to hold a position on
        # the camera. Source of truth is store_preset() calls; VISCA itself
        # exposes no inquiry for this, so the backend is the authority.
        camera_id = data.get('camera_id', 'default')
        slots = get_saved_presets(camera_id)
        response["message"] = f"{len(slots)} preset(s) saved for {camera_id}"
        response["preset_slots"] = slots

    elif cmd_type == 'PTZ_SET_PRESET_SPEED':
        # Sets the camera's preset-recall speed (VISCA CAM_PresetSpeed).
        # Used by guided animations to control how fast the move from
        # start → end executes. Cameras that don't support the command
        # ignore it silently, so the call is always safe.
        camera_id = data.get('camera_id', 'default')
        speed = int(data.get('speed', 12))
        success = set_preset_speed(camera_id, speed)
        response["message"] = f"Preset speed {speed} set for {camera_id}"
        response["success"] = success

    elif cmd_type == 'CLEAR_PRESET':
        # Frontend tells the backend the user deleted a preset entry in the
        # app — drop it from the saved set so GET_PRESETS stays accurate.
        # We don't try to "erase" the position from the camera firmware
        # because VISCA also has no such command on most models.
        camera_id = data.get('camera_id', 'default')
        preset_id = data.get('preset_id', 1)
        clear_saved_preset(camera_id, preset_id)
        response["message"] = f"Preset {preset_id} cleared from {camera_id} saved set"
        response["success"] = True

    elif cmd_type == 'PTZ_FOCUS':
        camera_id = data.get('camera_id', 'default')
        mode = data.get('mode')              # 'auto' | 'manual_lock' | 'one_push' | None
        direction = data.get('direction')    # 'near' | 'far' | 'stop' | None
        speed = data.get('speed', 4)
        success = send_visca_focus_command(camera_id, mode=mode, direction=direction, speed=speed)
        response["message"] = f"PTZ focus {mode or direction}"
        response["success"] = success

    elif cmd_type == 'PTZ_TRACKING':
        camera_id = data.get('camera_id', 'default')
        enabled = bool(data.get('enabled', False))
        print(f"🎯 PTZ Tracking: Camera {camera_id} -> {'ON' if enabled else 'OFF'}")
        success = send_visca_tracking_command(camera_id, enabled)
        response["message"] = f"PTZ tracking {'on' if enabled else 'off'}"
        response["success"] = success
        # Which vendor tracking extras this camera's brand exposes, so the UI
        # can reveal them only where they actually do something.
        response["tracking_options"] = get_tracking_options(camera_id)

    elif cmd_type == 'PTZ_TRACKING_OPTION':
        # Vendor tracking parameters — Datavideo only today (speed / framing /
        # subject placement / subject select). Brands without a verified
        # extension set return success=False and send nothing.
        camera_id = data.get('camera_id', 'default')
        option = data.get('option', '')
        value = data.get('value', '')
        print(f"🎯 PTZ Tracking Option: Camera {camera_id} {option} -> {value}")
        success = send_visca_tracking_option(camera_id, option, value)
        response["message"] = f"PTZ tracking {option} {value}"
        response["success"] = success

    elif cmd_type == 'AUTOTRACK_START':
        # Supervision-powered AI person tracking (software CV) — distinct from
        # the camera's onboard PTZ_TRACKING above. Spawns a per-camera worker.
        camera_id = data.get('camera_id', 'default')
        if not _AUTOTRACK_AVAILABLE:
            response = {"status": "error",
                        "message": "Autotrack unavailable — install ultralytics/supervision/opencv"}
        else:
            cfg = {
                # Stream source: RTSP fallback is the concrete path; NDI is
                # designed-for (see autotrack frame_source.resolve_source).
                "rtsp_url": data.get('rtsp_url') or data.get('stream_url'),
                "rtsp_user": data.get('rtsp_user'),
                "rtsp_password": data.get('rtsp_password'),
                "ndi_source": data.get('ndi_source'),
                "source": data.get('source'),  # explicit override (file/index)
                "strategy": data.get('strategy', 'closest_center'),
                # Detection tuning (per-install: low-light halls need lower conf).
                "conf": data.get('conf'),
                "model": data.get('model'),
                "device": data.get('device'),
                # Subject stickiness + operator-painted exclusion zones
                # (normalized polygons over projection screens etc.).
                "ignored_zones": data.get('ignored_zones'),
                "lost_grace_frames": data.get('lost_grace_frames'),
                "min_track_age": data.get('min_track_age'),
                "swap_area_ratio": data.get('swap_area_ratio'),
                "lost_stop_frames": data.get('lost_stop_frames'),
                # Controller tunables — field-adjustable without a code change.
                "dead_zone": data.get('dead_zone'),
                "pan_gain": data.get('pan_gain'),
                "tilt_gain": data.get('tilt_gain'),
                "smoothing": data.get('smoothing'),
                "max_speed": data.get('max_speed'),
                "stall_timeout_s": data.get('stall_timeout_s'),
            }
            # Drop None values so worker-side defaults apply.
            cfg = {k: v for k, v in cfg.items() if v is not None}
            print(f"🎯 Autotrack START: Camera {camera_id}")
            result = start_autotrack(camera_id, cfg)
            response["message"] = result.get("message")
            response["success"] = result.get("success", False)
            response["running"] = result.get("running", False)

    elif cmd_type == 'AUTOTRACK_STOP':
        camera_id = data.get('camera_id', 'default')
        if not _AUTOTRACK_AVAILABLE:
            response = {"status": "error", "message": "Autotrack unavailable"}
        else:
            print(f"🎯 Autotrack STOP: Camera {camera_id}")
            result = stop_autotrack(camera_id)
            # Belt-and-suspenders: explicitly hold position now (the worker also
            # does this as it exits).
            try:
                send_visca_command(camera_id, "stop")
            except Exception:
                pass
            response["message"] = result.get("message")
            response["success"] = result.get("success", True)
            response["running"] = result.get("running", False)

    elif cmd_type == 'AUTOTRACK_STATUS':
        camera_id = data.get('camera_id', 'default')
        if not _AUTOTRACK_AVAILABLE:
            response["running"] = False
            response["available"] = False
        else:
            status = get_autotrack_status(camera_id)
            response["available"] = True
            response.update(status)
            try:
                response["arbiter"] = ptz_arbiter_stats(camera_id)
            except Exception:
                pass

    elif cmd_type == 'CONNECT_CHURCH':
        if _ms_audio_service is not None:
            _ms_audio_service.close()
        _ms_audio_project_active = True
        church_name = data.get('name', 'Unknown')
        cameras = data.get('cameras', [])

        # Extract device network interface for socket binding (multi-NIC setups)
        global _device_bind_ip
        _device_bind_ip = None
        device_iface = data.get('device_interface') or data.get('network_interface')
        if device_iface and isinstance(device_iface, dict):
            addrs = device_iface.get('addresses', [])
            if addrs:
                addr = addrs[0]
                _device_bind_ip = addr.get('address') if isinstance(addr, dict) else str(addr)

        print(f"🏛️  Connecting to church: {church_name}")
        if _device_bind_ip:
            print(f"  🌐 Network: binding hardware to {_device_bind_ip}")

        visca_successes = {}
        for camera in cameras:
            cam_id = camera.get('id', f"camera_{len(visca_successes)}")
            cam_ip = camera.get('ip', '').strip()
            cam_port = camera.get('port', 52381)
            # Absent on every profile saved before brand tags existed —
            # normalize() turns that into 'generic', i.e. today's behaviour.
            cam_brand = camera.get('brand')
            if _is_valid_ip(cam_ip):
                visca_successes[cam_id] = initialize_visca_connection(cam_id, cam_ip, cam_port,
                                                                     brand=cam_brand)
            else:
                visca_successes[cam_id] = None  # null = not configured (vs False = failed)
                print(f"  ⏭️  Camera {cam_id}: IP blank — skipping")

        atem_ip = data.get('atem_ip', '').strip()
        atem_id = data.get('atem_id', 'atem1')
        atem_success = False
        if _is_valid_ip(atem_ip):
            atem_success = initialize_atem_connection(atem_id, atem_ip)
        else:
            print(f"  ⏭️  ATEM IP blank or invalid — skipping ATEM connection")

        _active_atem_id = atem_id if atem_success else None

        # GoStream switcher (optional)
        gostream_ip = (data.get('gostream_ip') or '').strip()
        gostream_id = data.get('gostream_id', 'gostream1')
        gostream_port = int(data.get('gostream_port') or 19010)
        gostream_success = False
        if _is_valid_ip(gostream_ip):
            try:
                gostream_success = initialize_gostream_connection(gostream_id, gostream_ip, gostream_port)
                print(f"  GoStream: Connecting {gostream_id} at {gostream_ip}:{gostream_port}", flush=True)
            except Exception as gs_err:
                print(f"  ⚠️ GoStream connection failed: {gs_err}", flush=True)
        else:
            print(f"  ⏭️  GoStream IP blank — skipping")

        # TriCaster switcher (optional)
        tricaster_ip = (data.get('tricaster_ip') or '').strip()
        tricaster_id = data.get('tricaster_id', 'tricaster1')
        tricaster_port = int(data.get('tricaster_port') or 5952)
        tricaster_success = False
        if _is_valid_ip(tricaster_ip):
            try:
                tricaster_success = initialize_tricaster_connection(tricaster_id, tricaster_ip, tricaster_port)
                print(f"  TriCaster: Connecting {tricaster_id} at {tricaster_ip}:{tricaster_port}", flush=True)
            except Exception as tc_err:
                print(f"  ⚠️ TriCaster connection failed: {tc_err}", flush=True)
        else:
            print(f"  ⏭️  TriCaster IP blank — skipping")

        response["message"] = f"Connected to {church_name}"
        response["cameras"] = visca_successes
        response["atem_connected"] = atem_success
        response["gostream_connected"] = gostream_success
        response["tricaster_connected"] = tricaster_success

        # Update API state cache
        update_state("connected", True)
        update_state("church_name", church_name)
        update_state("cameras", visca_successes)
        update_state("atem", {"id": atem_id, "ip": atem_ip, "connected": atem_success})
        publish_event("CONNECTED", {"church": church_name})

        # Auto-save last connected profile + ensure profile exists in config
        try:
            _cfg = _read_config()
            _cfg['last_connected_profile'] = church_name
            _churches = _cfg.get('churches', [])
            _existing = next((c for c in _churches if c.get('name') == church_name), None)
            if not _existing:
                _profile = dict(data)
                if not _profile.get('persistent_id'):
                    _profile['persistent_id'] = str(uuid.uuid4())
                _profile['last_used'] = datetime.datetime.now().isoformat()
                _churches.append(_profile)
                _cfg['churches'] = _churches
                print(f"  💾 Auto-saved new profile: {church_name}", flush=True)
            else:
                _existing['last_used'] = datetime.datetime.now().isoformat()
            _write_config(_cfg)
        except Exception:
            pass  # Non-critical

        # Notify relay that this bridge now has a connected project
        try:
            update_relay_project_state(True, church_name)
        except Exception:
            pass

        # Gather ATEM labels for relay metadata
        atem_labels = {}
        if atem_success:
            try:
                atem_inputs = data.get('atem_inputs', 8)
                atem_labels = get_atem_labels(atem_id, int(atem_inputs))
            except Exception:
                pass

        # Build full camera objects for relay (include stream_url so operators get PTZ previews)
        cameras_meta = []
        for cam in cameras:
            cam_id = cam.get('id', '')
            cameras_meta.append({**cam, 'connected': visca_successes.get(cam_id)})

        # Push updated metadata to relay so operators see labels on join/reconnect
        try:
            relay_meta = {
                'cameras': cameras_meta,
                'atem_ip': atem_ip,
                'atem_inputs': data.get('atem_inputs', 8),
                'atem_labels': atem_labels,
                'gostream_ip': gostream_ip,
                'gostream_id': gostream_id,
                'tricaster_ip': tricaster_ip,
                'tricaster_id': tricaster_id,
                'tricaster_port': tricaster_port,
            }
            update_relay_metadata(relay_meta)
        except Exception:
            pass

        # Broadcast project change to all connected operators + local UI
        broadcast_event("PROJECT_CONNECTED", {
            "name": church_name,
            "cameras": cameras_meta,
            "atem_connected": atem_success,
            "atem_ip": atem_ip,
            "atem_id": atem_id,
            "atem_labels": atem_labels,
            "gostream_ip": gostream_ip,
            "gostream_id": gostream_id,
            "gostream_connected": gostream_success,
            "tricaster_ip": tricaster_ip,
            "tricaster_id": tricaster_id,
            "tricaster_port": tricaster_port,
            "tricaster_connected": tricaster_success,
        })

    elif cmd_type == 'ATEM_COMMAND':
        atem_id = data.get('atem_id', 'atem1')
        command = data.get('command')
        success = send_atem_command(atem_id, command, data)
        response["message"] = f"ATEM {command} executed"
        response["success"] = success
        publish_event("ATEM_COMMAND", {"atem_id": atem_id, "command": command})

    # ── GoStream video switcher ───────────────────────────────────────────────
    elif cmd_type == 'GOSTREAM_CONNECT':
        gs_id = data.get('gs_id', 'gostream1')
        gs_ip = (data.get('ip') or '').strip()
        gs_port = int(data.get('port') or 19010)
        if not _is_valid_ip(gs_ip):
            response = {"status": "error", "message": "Valid ip required"}
        else:
            try:
                ok = initialize_gostream_connection(gs_id, gs_ip, gs_port)
                response["success"] = ok
                response["message"] = f"GoStream {gs_id} connecting to {gs_ip}:{gs_port}"
            except Exception as e:
                response = {"status": "error", "message": str(e)}

    elif cmd_type == 'GOSTREAM_DISCONNECT':
        gs_id = data.get('gs_id')
        try:
            disconnect_gostream(gs_id)
            response["message"] = f"GoStream {'all' if gs_id is None else gs_id} disconnected"
        except Exception as e:
            response = {"status": "error", "message": str(e)}

    elif cmd_type == 'GOSTREAM_COMMAND':
        gs_id = data.get('gs_id', 'gostream1')
        command = data.get('command')
        ok = send_gostream_command(gs_id, command, data)
        response["message"] = f"GoStream {command} executed"
        response["success"] = ok
        publish_event("GOSTREAM_COMMAND", {"gs_id": gs_id, "command": command})

    elif cmd_type == 'QUERY_GOSTREAM_STATE':
        gs_id = data.get('gs_id', 'gostream1')
        state = get_gostream_state(gs_id)
        response["gs_state"] = state
        response["message"] = f"GoStream state for {gs_id}"

    # ── TriCaster video switcher ──────────────────────────────────────────────
    elif cmd_type == 'TRICASTER_CONNECT':
        tc_id = data.get('tc_id', 'tricaster1')
        tc_ip = (data.get('ip') or '').strip()
        tc_port = int(data.get('port') or 5952)
        if not _is_valid_ip(tc_ip):
            response = {"status": "error", "message": "Valid ip required"}
        else:
            try:
                ok = initialize_tricaster_connection(tc_id, tc_ip, tc_port)
                response["success"] = ok
                response["message"] = f"TriCaster {tc_id} connecting to {tc_ip}:{tc_port}"
            except Exception as e:
                response = {"status": "error", "message": str(e)}

    elif cmd_type == 'TRICASTER_DISCONNECT':
        tc_id = data.get('tc_id')
        try:
            disconnect_tricaster(tc_id)
            response["message"] = f"TriCaster {'all' if tc_id is None else tc_id} disconnected"
        except Exception as e:
            response = {"status": "error", "message": str(e)}

    elif cmd_type == 'TRICASTER_COMMAND':
        tc_id = data.get('tc_id', 'tricaster1')
        command = data.get('command')
        ok = send_tricaster_command(tc_id, command, data)
        response["message"] = f"TriCaster {command} executed"
        response["success"] = ok
        publish_event("TRICASTER_COMMAND", {"tc_id": tc_id, "command": command})

    elif cmd_type == 'QUERY_TRICASTER_STATE':
        tc_id = data.get('tc_id', 'tricaster1')
        state = get_tricaster_state(tc_id)
        response["tc_state"] = state
        response["message"] = f"TriCaster state for {tc_id}"

    # ── Audio consoles (X32/M32 today) ────────────────────────────────────────
    elif cmd_type.startswith('MIXER_') or cmd_type == 'QUERY_MIXER_STATE':
        if not _AUDIO_AVAILABLE:
            response = {"status": "error",
                        "message": "audio console support is not available in "
                                   "this build"}
        else:
            try:
                response = _dispatch_mixer_command(cmd_type, data)
            except ConsoleError as e:
                response = _mixer_error(e)
            except (ValueError, KeyError) as e:
                response = {"status": "error", "message": str(e)}

    elif cmd_type in ('MS_AUDIO_CONNECT', 'MS_AUDIO_SNAPSHOT', 'MS_AUDIO_BANK', 'MS_AUDIO_DISCONNECT'):
        if _ms_audio_service is None or not _ms_audio_project_active:
            response = {"status": "error", "message": "Open a project with audio support before connecting Mixing Station."}
        else:
            response = _ms_audio_service.handle(cmd_type, data)

    elif cmd_type == 'DISCONNECT_CHURCH':
        _ms_audio_project_active = False
        if _ms_audio_service is not None:
            _ms_audio_service.close()
        print("🔌 Disconnecting from church...")
        disconnect_visca()
        disconnect_atem()
        try:
            disconnect_gostream()
        except Exception:
            pass
        try:
            disconnect_tricaster()
        except Exception:
            pass
        if _AUDIO_AVAILABLE:
            try:
                _disconnect_all_mixers()
            except Exception:
                pass
        _active_atem_id = None
        response["message"] = "Disconnected"
        update_state("connected", False)
        update_state("church_name", None)
        try:
            update_relay_project_state(False, '')
        except Exception:
            pass
        publish_event("DISCONNECTED", {})
        broadcast_event("PROJECT_DISCONNECTED", {})

    elif cmd_type == 'SAVE_PROFILE':
        profile = data.get('profile', {})
        try:
            config = _read_config()
            churches = config.get('churches', [])

            # Match by persistent_id first (handles renames), fall back to name
            pid = profile.get('persistent_id')
            existing_idx = None
            if pid:
                existing_idx = next((i for i, c in enumerate(churches) if c.get('persistent_id') == pid), None)
            if existing_idx is None:
                existing_idx = next((i for i, c in enumerate(churches) if c.get('name') == profile.get('name')), None)

            if not profile.get('persistent_id'):
                profile['persistent_id'] = str(uuid.uuid4())

            if existing_idx is not None:
                churches[existing_idx] = profile
                print(f"💾 Updated profile: {profile.get('name')}")
            else:
                churches.append(profile)
                print(f"💾 Saved new profile: {profile.get('name')}")

            config['churches'] = churches
            _write_config(config)

            response["message"] = f"Profile '{profile.get('name')}' saved successfully"
            response["profile_count"] = len(churches)
            print(f"✅ Profile saved to: {CONFIG_PATH}")
        except Exception as e:
            response = {"status": "error", "message": f"Failed to save profile: {str(e)}"}
            print(f"❌ Error saving profile: {e}")
            traceback.print_exc()

    elif cmd_type == 'LOAD_PROFILES':
        try:
            config = _read_config()
            churches = config.get('churches', [])

            needs_save = False
            for church in churches:
                if not church.get('persistent_id'):
                    church['persistent_id'] = str(uuid.uuid4())
                    needs_save = True
            if needs_save:
                config['churches'] = churches
                _write_config(config)

            response["profiles"] = churches
            response["role"] = config.get('role', None)
            response["last_connected_profile"] = config.get('last_connected_profile', None)
            response["message"] = f"Loaded {len(response['profiles'])} profiles"
        except Exception as e:
            response = {"status": "error", "message": f"Failed to load profiles: {str(e)}"}

    elif cmd_type == 'SET_APP_CONFIG':
        try:
            config = _read_config()
            for key in ('role', 'last_connected_profile'):
                if key in data:
                    config[key] = data[key]
            _write_config(config)

            response["message"] = "App config updated"
            response["role"] = config.get('role')
            response["last_connected_profile"] = config.get('last_connected_profile')
            print(f"  Config updated: role={config.get('role')}, last_connected={config.get('last_connected_profile')}", flush=True)
        except Exception as e:
            response = {"status": "error", "message": f"Failed to update config: {str(e)}"}

    elif cmd_type == 'DELETE_PROFILE':
        profile_name = data.get('name', '')
        if not profile_name:
            response = {"status": "error", "message": "No profile name provided"}
        else:
            try:
                config = _read_config()
                churches = config.get('churches', [])
                original_count = len(churches)
                churches = [c for c in churches if c.get('name') != profile_name]
                config['churches'] = churches
                if config.get('last_connected_profile') == profile_name:
                    config['last_connected_profile'] = None
                _write_config(config)

                deleted = original_count - len(churches)
                response["message"] = f"Deleted {deleted} profile(s)"
                response["profile_count"] = len(churches)
                print(f"  Deleted profile: {profile_name}", flush=True)
            except Exception as e:
                response = {"status": "error", "message": f"Failed to delete profile: {str(e)}"}

    elif cmd_type == 'GET_CONFIG_PATH':
        response["config_path"] = CONFIG_PATH
        response["config_dir"] = os.path.dirname(CONFIG_PATH)
        response["hostname"] = platform.node()
        # Machine-level persistent ID for relay bridge (survives across projects)
        config = _read_config()
        machine_id = config.get('machine_id')
        if not machine_id:
            machine_id = str(uuid.uuid4())
            config['machine_id'] = machine_id
            _write_config(config)
        response["machine_id"] = machine_id
        response["message"] = "Config path retrieved"

    elif cmd_type == 'EXPORT_PROJECT':
        profile_name = data.get('name', '')
        export_path = data.get('path', '')
        if not _is_safe_project_path(export_path):
            return {"status": "error", "message": "Export path must be under Documents, Desktop, Downloads, or app data dir"}
        try:
            config = _read_config()
            churches = config.get('churches', [])
            profile = next((c for c in churches if c.get('name') == profile_name), None)
            if not profile:
                response = {"status": "error", "message": f"Profile '{profile_name}' not found"}
            else:
                export_data = {
                    "paio_version": APP_VERSION,
                    "export_date": datetime.datetime.now().isoformat(),
                    "project": profile
                }
                with open(export_path, 'w') as f:
                    json.dump(export_data, f, indent=2)
                response["message"] = f"Exported to {export_path}"
        except Exception as e:
            response = {"status": "error", "message": f"Export failed: {str(e)}"}

    elif cmd_type == 'IMPORT_PROJECT':
        import_path = data.get('path', '')
        if not _is_safe_project_path(import_path):
            return {"status": "error", "message": "Import path must be under Documents, Desktop, Downloads, or app data dir"}
        try:
            with open(import_path, 'r') as f:
                import_data = json.load(f)
            project = import_data.get('project', import_data)
            if not project.get('name'):
                response = {"status": "error", "message": "Invalid project file (no name)"}
            else:
                if not project.get('persistent_id'):
                    project['persistent_id'] = str(uuid.uuid4())
                project['last_used'] = datetime.datetime.now().isoformat()
                config = _read_config()
                churches = config.get('churches', [])
                existing_idx = next((i for i, c in enumerate(churches) if c.get('persistent_id') == project.get('persistent_id')), None)
                if existing_idx is not None:
                    churches[existing_idx] = project
                else:
                    churches.append(project)
                config['churches'] = churches
                _write_config(config)
                response["message"] = f"Imported project: {project['name']}"
                response["profile"] = project
        except Exception as e:
            response = {"status": "error", "message": f"Import failed: {str(e)}"}

    elif cmd_type == 'SAVE_OPERATOR_BRIDGE':
        bridge_data = data.get('bridge', {})
        try:
            config = _read_config()
            bridges = config.get('operator_bridges', [])
            pid = bridge_data.get('persistentId')
            bname = bridge_data.get('name')
            bridges = [b for b in bridges if not (
                (pid and b.get('persistentId') == pid) or
                (not pid and b.get('name') == bname)
            )]
            bridges.insert(0, bridge_data)
            bridges = bridges[:20]
            config['operator_bridges'] = bridges
            _write_config(config)

            response["message"] = "Operator bridge saved"
            response["bridge_count"] = len(bridges)
        except Exception as e:
            response = {"status": "error", "message": f"Failed to save operator bridge: {str(e)}"}

    elif cmd_type == 'RENAME_SAVED_BRIDGE':
        idx = data.get('index', -1)
        new_name = data.get('newName', '').strip()
        try:
            config = _read_config()
            bridges = config.get('operator_bridges', [])
            if 0 <= idx < len(bridges) and new_name:
                bridges[idx]['name'] = new_name
                config['operator_bridges'] = bridges
                _write_config(config)
                response["message"] = f"Bridge renamed to {new_name}"
            else:
                response = {"status": "error", "message": "Invalid index or empty name"}
        except Exception as e:
            response = {"status": "error", "message": f"Failed to rename bridge: {str(e)}"}

    elif cmd_type == 'LOAD_OPERATOR_BRIDGES':
        try:
            config = _read_config()
            response["bridges"] = config.get('operator_bridges', [])
            response["operator_name"] = config.get('operator_name', '')
            response["message"] = f"Loaded {len(response['bridges'])} operator bridges"
        except Exception as e:
            response = {"status": "error", "message": f"Failed to load operator bridges: {str(e)}"}

    elif cmd_type == 'SAVE_OPERATOR_NAME':
        op_name = data.get('name', '')
        try:
            config = _read_config()
            config['operator_name'] = op_name
            _write_config(config)
            response["message"] = "Operator name saved"
        except Exception as e:
            response = {"status": "error", "message": f"Failed to save operator name: {str(e)}"}

    elif cmd_type == 'STORE_SCENE':
        scene_id = data.get('scene_id', 1)
        scene_data = data.get('scene_data', {})
        project_name = data.get('project_name', '')

        try:
            config = _read_config()
            scene = {
                'id': scene_id,
                'name': data.get('name', f'Scene {scene_id}'),
                'data': scene_data,
                'timestamp': time.time()
            }

            if project_name:
                churches = config.get('churches', [])
                proj_idx = next((i for i, c in enumerate(churches) if c.get('name') == project_name), None)
                if proj_idx is not None:
                    proj_scenes = churches[proj_idx].get('scenes', [])
                    existing_idx = next((i for i, s in enumerate(proj_scenes) if s.get('id') == scene_id), None)
                    if existing_idx is not None:
                        proj_scenes[existing_idx] = scene
                    else:
                        proj_scenes.append(scene)
                    churches[proj_idx]['scenes'] = proj_scenes
                    config['churches'] = churches
                else:
                    scenes = config.get('scenes', [])
                    existing_idx = next((i for i, s in enumerate(scenes) if s.get('id') == scene_id), None)
                    if existing_idx is not None:
                        scenes[existing_idx] = scene
                    else:
                        scenes.append(scene)
                    config['scenes'] = scenes
            else:
                scenes = config.get('scenes', [])
                existing_idx = next((i for i, s in enumerate(scenes) if s.get('id') == scene_id), None)
                if existing_idx is not None:
                    scenes[existing_idx] = scene
                else:
                    scenes.append(scene)
                config['scenes'] = scenes

            _write_config(config)
            response["message"] = f"Scene {scene_id} stored"
            print(f"💾 Stored scene: {scene_id} (project: {project_name or 'global'})")
            publish_event("SCENE_STORED", {"scene_id": scene_id})
        except Exception as e:
            response = {"status": "error", "message": f"Failed to store scene: {str(e)}"}

    elif cmd_type == 'RECALL_SCENE':
        scene_id = data.get('scene_id', 1)
        project_name = data.get('project_name', '')
        try:
            config = _read_config()
            scene = None
            if project_name:
                churches = config.get('churches', [])
                proj = next((c for c in churches if c.get('name') == project_name), None)
                if proj:
                    scene = next((s for s in proj.get('scenes', []) if s.get('id') == scene_id), None)
            if not scene:
                scene = next((s for s in config.get('scenes', []) if s.get('id') == scene_id), None)

            if scene:
                scene_data = scene.get('data', {})
                # Restore ATEM state
                atem_state = scene_data.get('atem', {})
                if atem_state:
                    atem_id = atem_state.get('atem_id', 'atem1')
                    if 'program' in atem_state:
                        send_atem_command(atem_id, 'program', {
                            'input': atem_state['program'],
                            'me': atem_state.get('me', 0)
                        })
                    if 'preview' in atem_state:
                        send_atem_command(atem_id, 'preview', {
                            'input': atem_state['preview'],
                            'me': atem_state.get('me', 0)
                        })
                # Restore PTZ presets (recall saved preset per camera)
                ptz_state = scene_data.get('ptz', {})
                ptz_presets = ptz_state.get('presets', {}) if ptz_state else {}
                for cam_id, preset_id in ptz_presets.items():
                    try:
                        recall_preset(cam_id, preset_id)
                        print(f"📍 Scene recall: PTZ {cam_id} -> preset {preset_id}")
                    except Exception as pe:
                        print(f"⚠️ Scene recall PTZ failed for {cam_id}: {pe}")
                response["message"] = f"Scene {scene_id} recalled"
                response["scene_data"] = scene_data
                print(f"📍 Recalled scene: {scene_id}")
                publish_event("SCENE_RECALLED", {"scene_id": scene_id})
            else:
                response = {"status": "error", "message": f"Scene {scene_id} not found"}
        except Exception as e:
            response = {"status": "error", "message": f"Failed to recall scene: {str(e)}"}

    elif cmd_type == 'LOAD_SCENES':
        project_name = data.get('project_name', '')
        try:
            config = _read_config()
            scenes = []
            if project_name:
                churches = config.get('churches', [])
                proj = next((c for c in churches if c.get('name') == project_name), None)
                if proj:
                    scenes = proj.get('scenes', [])
            if not scenes:
                scenes = config.get('scenes', [])
            response["scenes"] = scenes
            response["message"] = f"Loaded {len(scenes)} scenes"
        except Exception as e:
            response = {"status": "error", "message": f"Failed to load scenes: {str(e)}"}

    elif cmd_type == 'BRIDGE_STATUS':
        response["bridge"] = bridge_get_status()
        response["message"] = "Bridge status"

    elif cmd_type == 'QUERY_RELAY_STATUS':
        bridge_status = bridge_get_status()
        relay_info = bridge_status.get('relay', {})
        from modules.ws_bridge import get_operator_list
        response["connected"] = relay_info.get('connected', False)
        response["join_code"] = relay_info.get('join_code')
        response["bridge_name"] = relay_info.get('bridge_name')
        response["operators"] = get_operator_list()
        response["message"] = "Relay status"

    elif cmd_type == 'PING':
        response["message"] = "pong"
        response["timestamp"] = time.time()

    elif cmd_type == 'PING_DEVICES':
        import subprocess
        devices = {}
        _is_win = os.name == 'nt'
        _ping_cmd = (lambda ip: ['ping', '-n', '1', '-w', '1000', ip]) if _is_win else (lambda ip: ['ping', '-c', '1', '-W', '1', ip])

        # Ping ATEM
        atem_ip = data.get('atem_ip', '')
        if _is_valid_ip(atem_ip) and atem_ip.upper() not in ('SIM', 'SIMULATOR'):
            try:
                start = time.time()
                result = subprocess.run(
                    _ping_cmd(atem_ip),
                    capture_output=True, timeout=3
                )
                latency = round((time.time() - start) * 1000)
                devices['atem'] = {'ip': atem_ip, 'latency_ms': latency, 'reachable': result.returncode == 0}
            except Exception:
                devices['atem'] = {'ip': atem_ip, 'latency_ms': -1, 'reachable': False}

        # Ping cameras
        for cam in data.get('cameras', []):
            cam_ip = (cam.get('ip') or '').strip()
            cam_id = cam.get('id', '')
            if _is_valid_ip(cam_ip) and cam_ip.upper() not in ('SIM', 'SIMULATOR'):
                try:
                    start = time.time()
                    result = subprocess.run(
                        _ping_cmd(cam_ip),
                        capture_output=True, timeout=3
                    )
                    latency = round((time.time() - start) * 1000)
                    devices[cam_id] = {'ip': cam_ip, 'latency_ms': latency, 'reachable': result.returncode == 0}
                except Exception:
                    devices[cam_id] = {'ip': cam_ip, 'latency_ms': -1, 'reachable': False}

        response["devices"] = devices
        response["message"] = "Ping complete"

    elif cmd_type == 'QUERY_DEVICE_STATUS':
        response["devices"] = {
            "atem": atem_get_status(),
            "gostream": gostream_get_status(),
            "tricaster": tricaster_get_status(),
            "cameras": visca_get_status(),
        }
        response["message"] = "Device status"

    elif cmd_type == 'QUERY_ATEM_STATE':
        atem_id = data.get('atem_id', 'atem1')
        state = get_atem_state(atem_id)
        if state is not None:
            response["atem_state"] = state
            response["message"] = f"ATEM state for {atem_id}"
        else:
            response["atem_state"] = None
            response["message"] = f"ATEM {atem_id} not connected"

    elif cmd_type == 'GET_NETWORK_INTERFACES':
        try:
            ifaces = get_network_interfaces()
            response["interfaces"] = ifaces
            response["message"] = f"Found {len(ifaces)} interface(s)"
        except Exception as e:
            response = {"status": "error", "message": f"Failed to list interfaces: {str(e)}"}

    elif cmd_type == 'SCAN_NETWORK':
        subnet = data.get('subnet')  # None = auto-detect
        device_types = data.get('device_types')  # None = all types
        try:
            scan_result = scan_network(subnet=subnet, device_types=device_types,
                                       source_ip=_device_bind_ip)
            response["scan"] = scan_result
            response["message"] = f"Found {len(scan_result.get('devices', []))} device(s)"
        except Exception as e:
            response = {"status": "error", "message": f"Network scan failed: {str(e)}"}

    elif cmd_type == 'TEST_DEVICE':
        dev_ip = data.get('ip', '').strip()
        dev_port = data.get('port')
        dev_type = data.get('device_type')
        dev_timeout = float(data.get('timeout') or 1.0)
        try:
            test_result = scanner_test_device(ip=dev_ip, port=dev_port, device_type=dev_type,
                                              timeout=dev_timeout, source_ip=_device_bind_ip)
            response["test"] = test_result
            response["message"] = f"Device {'reachable' if test_result.get('reachable') else 'unreachable'}"
        except Exception as e:
            response = {"status": "error", "message": f"Device test failed: {str(e)}"}

    elif cmd_type == 'PTZ_PROBE':
        # Pre-flight for the camera dialog: does anything speak VISCA-over-IP
        # at this address? Brand-aware, because "no answer" means something
        # very specific on Datavideo — the PTC-150 generation has no VISCA
        # listener at all and never will, so the honest message is "wrong
        # model", not "check your cabling".
        dev_ip = data.get('ip', '').strip()
        dev_port = int(data.get('port') or 52381)
        brand = visca_brands.normalize(data.get('brand'))
        probe_timeout = float(data.get('timeout') or 0.5)
        is_datavideo = brand == visca_brands.BRAND_DATAVIDEO
        try:
            probe = probe_ptz_camera(ip=dev_ip, port=dev_port, timeout=probe_timeout,
                                     source_ip=_device_bind_ip, check_dvip=is_datavideo)
            probe['brand'] = brand
            if not probe['reachable'] and is_datavideo:
                probe['hint'] = visca_brands.DATAVIDEO_DVIP_HINT
                probe['hint_code'] = ('datavideo_dvip_detected' if probe.get('dvip_reachable')
                                      else 'datavideo_no_visca')
                probe['visca_models'] = list(visca_brands.DATAVIDEO_VISCA_MODELS)
                probe['dvip_models'] = list(visca_brands.DATAVIDEO_DVIP_ONLY_MODELS)
            response["probe"] = probe
            response["message"] = (f"VISCA camera responded at {dev_ip}:{dev_port}"
                                   if probe['reachable']
                                   else f"No VISCA response at {dev_ip}:{dev_port}")
        except Exception as e:
            response = {"status": "error", "message": f"PTZ probe failed: {str(e)}"}

    elif cmd_type == 'GET_JOIN_CODE':
        bridge_status = bridge_get_status()
        relay_info = bridge_status.get('relay', {})
        response["join_code"] = relay_info.get('join_code')
        response["relay_connected"] = relay_info.get('connected', False)
        response["bridge_name"] = relay_info.get('bridge_name')
        response["message"] = "Join code retrieved"

    elif cmd_type == 'START_RELAY_BRIDGE':
        relay_url = data.get('relay_url', 'wss://bridge.productionaio.com/bridge')
        relay_token = data.get('relay_token', '')
        bridge_name = data.get('bridge_name', 'Unnamed Bridge')
        metadata = data.get('metadata', {})
        persistent_id = data.get('persistent_id', None)
        try:
            start_relay_client(
                dispatch_fn=dispatch_command,
                relay_url=relay_url,
                relay_token=relay_token,
                bridge_name=bridge_name,
                metadata=metadata,
                persistent_id=persistent_id,
                notify_fn=publish_event,
            )
            response["message"] = f"Relay bridge starting: {bridge_name}"
        except Exception as e:
            response = {"status": "error", "message": f"Failed to start relay bridge: {str(e)}"}

    elif cmd_type == 'REFRESH_RELAY_TOKEN':
        # In-band relay credential swap (relay redesign, Phase 1). The desktop
        # main process owns the token cache and pushes a fresh one down at
        # T-2min; we send it over the already-open relay socket so the church's
        # bridge registration and join code survive the rollover.
        #
        # "No live socket" is reported as ok, not as an error: the new token has
        # still been stored and the next reconnect will register with it. Only a
        # missing token is a real failure.
        new_token = data.get('relay_token', '')
        if not new_token:
            response = {"status": "error", "message": "relay_token required"}
        else:
            pushed = refresh_relay_token(new_token)
            response["message"] = ("Relay token refreshed in-band" if pushed
                                   else "Relay token stored; no live relay socket to push it to")
            response["pushed"] = pushed

    elif cmd_type == 'UPDATE_RELAY_METADATA':
        try:
            metadata = data.get('metadata', {})
            success = update_relay_metadata(metadata)
            if success:
                response["message"] = "Relay metadata updated"
            else:
                response = {"status": "error", "message": "Relay not connected — metadata not sent"}
        except Exception as e:
            response = {"status": "error", "message": f"Failed to update relay metadata: {str(e)}"}

    elif cmd_type == 'STOP_RELAY_BRIDGE':
        try:
            stop_relay_client()
            response["message"] = "Relay bridge stopped"
        except Exception as e:
            response = {"status": "error", "message": f"Failed to stop relay bridge: {str(e)}"}

    elif cmd_type == 'RESET_ALL':
        # Wipe all persistent data — config.json back to empty
        try:
            # Stop any running relay bridge first
            try:
                stop_relay_client()
            except Exception:
                pass

            # Disconnect any connected hardware
            try:
                disconnect_atem()
            except Exception:
                pass
            try:
                disconnect_gostream()
            except Exception:
                pass
            try:
                disconnect_tricaster()
            except Exception:
                pass
            try:
                disconnect_visca()
            except Exception:
                pass

            _write_config({})

            response["message"] = "All data has been reset"
            print("🗑️  All app data reset — config.json wiped", flush=True)
        except Exception as e:
            response = {"status": "error", "message": f"Reset failed: {str(e)}"}

    elif cmd_type == 'GET_PTZ_HLS_URL':
        # Spawn go2rtc on first call, register the RTSP stream (with embedded
        # credentials when the camera config supplies them), and return an
        # HLS playlist URL the renderer can play directly.
        stream_name = data.get('stream_name')
        rtsp_url = data.get('rtsp_url')
        rtsp_user = data.get('rtsp_user') or ''
        rtsp_password = data.get('rtsp_password') or ''
        if not stream_name or not rtsp_url:
            response = {"status": "error", "message": "stream_name and rtsp_url are required"}
        else:
            try:
                hls = ensure_hls_url(stream_name, rtsp_url, rtsp_user, rtsp_password)
                if hls:
                    response["hls_url"] = hls
                else:
                    response = {"status": "error", "message": "go2rtc unavailable or failed to register stream"}
            except Exception as e:
                response = {"status": "error", "message": f"go2rtc error: {e}"}

    elif cmd_type == 'STOP_GO2RTC':
        try:
            stop_go2rtc()
            response["message"] = "go2rtc stopped"
        except Exception as e:
            response = {"status": "error", "message": str(e)}

    elif cmd_type == 'SHUTDOWN':
        _ms_audio_project_active = False
        if _ms_audio_service is not None:
            _ms_audio_service.close()
        # Electron sends this before killing the process to allow a clean exit.
        # Setting the event causes the main ZMQ loop to break, close sockets,
        # and call sys.exit(0) — producing a clean exit code that won't trigger
        # the crash-restart logic in main.js.
        print("🛑 Received SHUTDOWN command — initiating clean exit", flush=True)
        try:
            stop_go2rtc()
        except Exception:
            pass
        if _AUTOTRACK_AVAILABLE:
            try:
                stop_all_autotrack()
            except Exception:
                pass
        if _AUDIO_AVAILABLE:
            try:
                _disconnect_all_mixers()
            except Exception:
                pass
        _shutdown_event.set()
        response["message"] = "Shutdown initiated"

    else:
        response = {"status": "error", "message": f"Unknown command type: {cmd_type}"}

    return response


# Wrap publish_event to also broadcast to WebSocket bridge clients
_original_publish_event = publish_event
def _publish_with_bridge(event_type, data):
    _original_publish_event(event_type, data)
    try:
        broadcast_event(event_type, data)
    except Exception:
        pass
publish_event = _publish_with_bridge

# Wire ATEM and VISCA reconnect notifications into the same event bus
set_atem_notify_fn(publish_event)
set_visca_notify_fn(publish_event)

# Wire GoStream notifications into the same event bus
set_gostream_notify_fn(publish_event)

# Wire TriCaster notifications into the same event bus
set_tricaster_notify_fn(publish_event)

# Wire autotrack worker lifecycle events (started/stopped) into the event bus so
# the UI can reconcile if a worker exits on its own (stream dropped, etc.).
if _AUTOTRACK_AVAILABLE:
    set_autotrack_notify_fn(publish_event)

# Register dispatch function with the API server and start it
set_dispatch_fn(dispatch_command)
try:
    start_api_server(port=8080)
    print("  ✅ API server started on port 8080", flush=True)
except Exception as e:
    print(f"  ⚠️  API server failed to start: {e} (non-fatal)", flush=True)

# Start WebSocket bridge if requested (direct mode)
if _args.bridge:
    try:
        start_bridge(
            dispatch_fn=dispatch_command,
            port=_args.bridge_port,
            auth_token=_args.bridge_token
        )
        print(f"  🌐 Bridge mode enabled on port {_args.bridge_port}", flush=True)
        if _args.bridge_token:
            print(f"  🔒 Bridge auth token required", flush=True)
    except Exception as e:
        print(f"  ⚠️  Bridge failed to start: {e} (non-fatal)", flush=True)

# Connect to relay server if requested (outbound mode — no port forwarding needed)
if _args.relay_url:
    try:
        start_relay_client(
            dispatch_fn=dispatch_command,
            relay_url=_args.relay_url,
            relay_token=_args.relay_token or '',
            bridge_name=_args.bridge_name,
            notify_fn=publish_event,
        )
        print(f"  🔗 Relay mode: connecting to {_args.relay_url}", flush=True)
    except Exception as e:
        print(f"  ⚠️  Relay client failed to start: {e} (non-fatal)", flush=True)

print("📡 Ready — waiting for commands...", flush=True)

# ── Parent-process watchdog ───────────────────────────────────────────────────
# If the Electron parent process dies (crash, force-kill, etc.) without sending
# a clean shutdown signal, this daemon thread detects the orphan condition and
# exits so the backend doesn't keep running at 1300% CPU indefinitely.
#
# WARNING: do NOT use os.kill(pid, 0) for existence checks here. On POSIX it is
# a harmless probe, but on Windows Python's os.kill calls TerminateProcess on
# the target — passing signum=0 terminates the parent Electron process with
# exit code 0 about 5 seconds after startup. Use psutil.pid_exists() instead.
def _parent_pid_alive(pid):
    try:
        import psutil
        return psutil.pid_exists(pid)
    except Exception:
        # psutil unavailable — fail open on Windows (no false-positive kills),
        # use the harmless POSIX probe elsewhere.
        if sys.platform == 'win32':
            return True
        try:
            os.kill(pid, 0)
            return True
        except (ProcessLookupError, OSError):
            return False

def _watchdog_loop():
    parent_pid = os.getppid()
    # If we were already reparented to init at startup (unusual), skip watchdog.
    if parent_pid == 1:
        return
    while not _shutdown_event.is_set():
        time.sleep(5)
        # On macOS/Linux, when the parent dies the child is reparented to
        # init (PID 1) or launchd. Treat reparenting as parent death.
        # Windows doesn't reparent on parent death, so this check is POSIX-only.
        if sys.platform != 'win32':
            current_ppid = os.getppid()
            if current_ppid != parent_pid and current_ppid == 1:
                print("🛑 Watchdog: parent reparented to init — waiting 10s for clean shutdown...", flush=True)
                _shutdown_event.wait(10)
                if not _shutdown_event.is_set():
                    print("🛑 Watchdog: clean shutdown timed out — forcing exit.", flush=True)
                    sys.exit(0)
                return
        # Verify the original parent PID still exists.
        if not _parent_pid_alive(parent_pid):
            print(f"🛑 Watchdog: parent PID {parent_pid} gone — waiting 10s for clean shutdown...", flush=True)
            _shutdown_event.wait(10)
            if not _shutdown_event.is_set():
                print(f"🛑 Watchdog: clean shutdown timed out — forcing exit.", flush=True)
                sys.exit(0)
            return

_watchdog_thread = threading.Thread(target=_watchdog_loop, daemon=True, name='watchdog')
_watchdog_thread.start()

# ── Main ZMQ request loop ─────────────────────────────────────────────────────
# Use a poller with a 1-second timeout instead of blocking recv_string()
# indefinitely.  This ensures Python's signal handlers (SIGTERM/SIGINT) are
# processed promptly — pyzmq retries recv on EINTR, which can swallow signals
# if we block forever.
_poller = zmq.Poller()
_poller.register(socket, zmq.POLLIN)

while not _shutdown_event.is_set():
    try:
        socks = dict(_poller.poll(timeout=1000))  # 1 s tick — keeps signals deliverable
        if socket not in socks:
            continue  # timeout — loop back, check shutdown event

        message_str = socket.recv_string()
        message = json.loads(message_str)

        cmd_type = message.get('type')
        data = message.get('data', {})

        response = dispatch_command(cmd_type, data)

    except json.JSONDecodeError as e:
        response = {"status": "error", "message": f"Invalid JSON: {str(e)}"}
        socket.send_string(json.dumps(response))
        continue
    except Exception as e:
        if _shutdown_event.is_set():
            break
        response = {"status": "error", "message": str(e)}
        print(f"❌ Error processing command: {e}", flush=True)

    # Send reply before checking shutdown — ensures the SHUTDOWN command itself
    # gets a response to Electron before we break out of the loop.
    socket.send_string(json.dumps(response))

# ── Clean ZMQ teardown ────────────────────────────────────────────────────────
print("🛑 Main loop exited — closing ZMQ sockets...", flush=True)
try:
    socket.close()
except Exception:
    pass
try:
    context.term()
except Exception:
    pass
print("🛑 Python backend shut down cleanly.", flush=True)
sys.exit(0)
