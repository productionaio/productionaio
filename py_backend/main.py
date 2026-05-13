import sys
import io
import json
import os
import time
import traceback
import argparse
import uuid
import signal
import datetime
import platform
import threading
import tempfile

# Force UTF-8 stdout/stderr on Windows — cp1252 cannot encode emoji.
# Use reconfigure() with line_buffering=True so each '\n' flushes even when
# stdout is a redirected pipe/file. The PyInstaller-bundled exe launched
# without a console block-buffers stdout by default, which can strand the
# __ZMQ_PORT__ handshake line if the process is killed before exit (e.g.
# the CI smoke test). Replacing sys.stdout wholesale also broke that flush
# behavior — keep the original stream and reconfigure it in place.
if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
        sys.stderr.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    except (AttributeError, io.UnsupportedOperation):
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace", line_buffering=True)
        sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8", errors="replace", line_buffering=True)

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
    # Expose the writable data dir to other modules (stream_server uses it
    # for go2rtc binary/config download, which can't live inside the .app).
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
    from modules.visca_client import send_visca_command, initialize_visca_connection, disconnect_visca, store_preset, recall_preset, query_position, get_status as visca_get_status, send_visca_focus_command, send_visca_tracking_command
    from modules.atem_client import send_atem_command, initialize_atem_connection, disconnect_atem, get_atem_state, get_status as atem_get_status, get_atem_labels, set_atem_notify_fn
    from modules.api_server import start_api_server, stop_api_server, set_dispatch_fn, update_state, publish_event
    from modules.stream_server import start_stream_server, stop_stream_server, add_stream, ensure_streams_registered, is_running as stream_server_running
    from modules.video_capture import configure_capture as configure_decklink, start_capture as start_decklink, stop_capture as stop_decklink, list_capture_devices, register_devices_as_streams
    from modules.ws_bridge import start_bridge, stop_bridge, broadcast_event, get_status as bridge_get_status, start_relay_client, stop_relay_client, update_relay_metadata, update_relay_project_state
    from modules.network_scanner import scan_network, test_device as scanner_test_device, get_local_subnet, get_network_interfaces
    from modules.x32_client import connect_x32, disconnect_x32, set_fader as x32_set_fader, set_mute as x32_set_mute, get_state as x32_get_state, get_status as x32_get_status, set_broadcast_callback as x32_set_broadcast_callback
    from modules.stream_output import start_stream as stream_start, stop_stream as stream_stop, stop_all as stream_stop_all, get_status as stream_get_status
    from modules import ai_engine
    print("  ✅ All modules loaded", flush=True)
except ImportError as e:
    print(f"❌ FATAL: Module import failed: {e}", file=sys.stderr)
    traceback.print_exc()
    sys.exit(1)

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

# Track the currently connected ATEM id so ai_engine knows where to dispatch cuts.
_active_atem_id = None


def _current_atem_id():
    return _active_atem_id


# Wire ai_engine to backend command paths once at module load.
ai_engine.initialize(
    send_atem_fn=send_atem_command,
    recall_ptz_fn=recall_preset,
    atem_id_supplier_fn=_current_atem_id,
)


def _is_valid_ip(ip):
    """Return True if ip is a real address worth connecting to."""
    if not ip or not isinstance(ip, str):
        return False
    ip = ip.strip()
    return ip != '' and ip != '0.0.0.0' and ip != '0' and ip.upper() != 'NONE'


def dispatch_command(cmd_type, data):
    """Process a single command and return the response dict.

    Used by both the ZMQ loop and the REST API server.
    """
    global _active_atem_id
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
        success = recall_preset(camera_id, preset_id)
        response["message"] = f"Preset {preset_id} recalled"
        response["success"] = success

    elif cmd_type == 'PTZ_QUERY_POSITION':
        # Live pan/tilt/zoom inquiry — used by the animation player to wait
        # until the camera has physically arrived at its start preset before
        # playing back the recorded relative moves.
        camera_id = data.get('camera_id', 'default')
        position = query_position(camera_id)
        response["position"] = position
        response["success"] = position is not None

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

    elif cmd_type == 'CONNECT_CHURCH':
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
            if _is_valid_ip(cam_ip):
                visca_successes[cam_id] = initialize_visca_connection(cam_id, cam_ip, cam_port)
            else:
                visca_successes[cam_id] = None  # null = not configured (vs False = failed)
                print(f"  ⏭️  Camera {cam_id}: IP blank — skipping")

        # Queue camera RTSP streams (go2rtc will be started after all are queued)
        for camera in cameras:
            cam_id = camera.get('id', '')
            rtsp_url = (camera.get('rtsp_url') or '').strip()
            if rtsp_url and cam_id:
                add_stream(cam_id, rtsp_url)
                print(f"  📹 Stream queued: {cam_id} -> {rtsp_url}")

        # DeckLink SDI capture (also queues streams via add_stream)
        decklink_cfg = data.get('decklink', {})
        if decklink_cfg.get('enabled'):
            configure_decklink(decklink_cfg)
            start_decklink()
        else:
            # No DeckLink — start go2rtc now with any RTSP streams
            ensure_streams_registered()

        # Enumerate capture devices so the frontend knows what's available.
        # We list only — we do NOT register exec sources here, so go2rtc won't
        # hold any camera resource until the user actually starts a stream.
        capture_devices = []
        try:
            from modules.video_capture import refresh_capture_devices, list_capture_devices
            refresh_capture_devices()
            raw_devices = list_capture_devices()
            # Annotate with the streamId they'll get when registered (capture_N)
            from modules.video_capture import CAPTURE_STREAM_PREFIX
            for dev in raw_devices:
                dev['streamId'] = f"{CAPTURE_STREAM_PREFIX}{dev['index']}"
            capture_devices = raw_devices
            print(f"  📷 Found {len(capture_devices)} capture device(s)")
        except Exception as e:
            print(f"  ⚠️ Capture device scan failed: {e}", flush=True)

        atem_ip = data.get('atem_ip', '').strip()
        atem_id = data.get('atem_id', 'atem1')
        atem_success = False
        if _is_valid_ip(atem_ip):
            atem_success = initialize_atem_connection(atem_id, atem_ip)
        else:
            print(f"  ⏭️  ATEM IP blank or invalid — skipping ATEM connection")

        # Track the active ATEM id so ai_engine can dispatch cuts to the right switcher.
        _active_atem_id = atem_id if atem_success else None

        # Audio mixer (X32/M32)
        mixer_ip = (data.get('mixer_ip') or '').strip()
        mixer_connected = False
        mixer_state = None
        mix_bus = None
        if _is_valid_ip(mixer_ip):
            try:
                mix_bus = data.get('mixer_bus') or None
                mixer_state = connect_x32(mixer_ip, 10023, mix_bus=mix_bus, source_ip=_device_bind_ip)
                mixer_connected = True
            except Exception as e:
                print(f"  ⚠️ Mixer connection failed: {e}")
        else:
            if mixer_ip.upper() in ('SIM', 'SIMULATOR'):
                try:
                    mix_bus = data.get('mixer_bus') or None
                    mixer_state = connect_x32(mixer_ip, 10023, mix_bus=mix_bus)
                    mixer_connected = True
                except Exception:
                    pass

        response["message"] = f"Connected to {church_name}"
        response["cameras"] = visca_successes
        response["atem_connected"] = atem_success
        response["mixer_connected"] = mixer_connected
        response["capture_devices"] = capture_devices
        if mixer_state:
            response["mixer"] = mixer_state

        # Register broadcast callback so x32 events reach WebSocket operators
        if mixer_connected:
            try:
                x32_set_broadcast_callback(broadcast_event)
            except Exception as e:
                print(f"  ⚠️ Could not set x32 broadcast callback: {e}", flush=True)

        # Update API state cache
        update_state("connected", True)
        update_state("church_name", church_name)
        update_state("cameras", visca_successes)
        update_state("atem", {"id": atem_id, "ip": atem_ip, "connected": atem_success})
        publish_event("CONNECTED", {"church": church_name})

        # Configure AI production engine from profile (no-op when disabled).
        try:
            ai_cfg = data.get('ai_production') or {}
            ai_engine.configure(ai_cfg)
            if ai_cfg.get('enabled'):
                ai_engine.start()
        except Exception as e:
            print(f"  ⚠️ AI engine init failed: {e}")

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

        # Gather ATEM labels and mixer channel names for relay metadata
        atem_labels = {}
        if atem_success:
            try:
                atem_inputs = data.get('atem_inputs', 8)
                atem_labels = get_atem_labels(atem_id, int(atem_inputs))
            except Exception:
                pass

        channel_names = {}
        if mixer_state and mixer_state.get('channels'):
            for idx, ch in mixer_state['channels'].items():
                if ch.get('name'):
                    channel_names[str(idx)] = ch['name']

        # Push updated metadata to relay so operators see labels on join/reconnect.
        # NOTE: don't include 'cameras' here — the renderer pushes the full
        # camera array (id, ip, rtsp_url) via UPDATE_RELAY_METADATA a moment
        # later, and the relay does an object merge. Writing visca_successes
        # ({cam_id: bool}) into 'cameras' clobbers the array if an operator
        # joins before the renderer's push lands, leaving them with no PTZ
        # control. Use 'camera_status' for the success bools instead.
        try:
            relay_meta = {
                'mixer_type': 'x32' if mixer_connected else None,
                'mixer_ip': mixer_ip,
                'mixer_bus': mix_bus,
                'camera_status': visca_successes,
                'atem_ip': atem_ip,
                'atem_inputs': data.get('atem_inputs', 8),
                'atem_labels': atem_labels,
                'channel_names': channel_names,
            }
            update_relay_metadata(relay_meta)
        except Exception:
            pass

        # Broadcast project change to all connected operators + local UI
        broadcast_event("PROJECT_CONNECTED", {
            "name": church_name,
            "cameras": visca_successes,
            "atem_connected": atem_success,
            "atem_ip": atem_ip,
            "atem_id": atem_id,
            "mixer_connected": mixer_connected,
            "mixer_ip": mixer_ip,
            "atem_labels": atem_labels,
            "channel_names": channel_names,
            "mixer_bus": mix_bus,
        })

    elif cmd_type == 'ATEM_COMMAND':
        atem_id = data.get('atem_id', 'atem1')
        command = data.get('command')
        success = send_atem_command(atem_id, command, data)
        response["message"] = f"ATEM {command} executed"
        response["success"] = success
        publish_event("ATEM_COMMAND", {"atem_id": atem_id, "command": command})

    elif cmd_type == 'DISCONNECT_CHURCH':
        print("🔌 Disconnecting from church...")
        try:
            ai_engine.stop()
        except Exception:
            pass
        disconnect_visca()
        disconnect_atem()
        try:
            disconnect_x32()
        except Exception:
            pass
        stop_decklink()
        stream_stop_all()
        stop_stream_server()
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
                # Restore mixer mute states
                mixer_mutes = scene_data.get('mixer', {})
                if mixer_mutes:
                    try:
                        for ch_idx, muted in (mixer_mutes.get('channels') or {}).items():
                            x32_set_mute('ch', int(ch_idx), muted)
                        for dca_idx, muted in (mixer_mutes.get('dcas') or {}).items():
                            x32_set_mute('dca', int(dca_idx), muted)
                        for bus_idx, muted in (mixer_mutes.get('buses') or {}).items():
                            x32_set_mute('bus', int(bus_idx), muted)
                        if 'main' in mixer_mutes:
                            x32_set_mute('main', 0, mixer_mutes['main'])
                        print(f"🔇 Scene recall: mixer mutes restored")
                    except Exception as me:
                        print(f"⚠️ Scene recall mixer mutes failed: {me}")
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

    elif cmd_type == 'LIST_CAPTURE_DEVICES':
        try:
            # Force a hardware re-scan — AVFoundation only exposes DeckLink
            # sub-devices when they're receiving a signal, so the cache from
            # a cold-start scan (before user plugs in SDI) would stay empty.
            from modules.video_capture import refresh_capture_devices
            refresh_capture_devices()
            devices = list_capture_devices()
            response["devices"] = devices
            response["message"] = f"Found {len(devices)} capture device(s)"
            # Best-effort: register with go2rtc if it's already running.
            # This may fail if called from the setup wizard before connecting
            # to a church (go2rtc not yet started) — that's fine.
            try:
                devices = register_devices_as_streams(devices)
                ensure_streams_registered()
            except Exception:
                pass
        except Exception as e:
            response["devices"] = []
            response["message"] = f"Device scan error: {str(e)}"

    elif cmd_type == 'START_STREAM':
        stream_id = data.get('stream_id', 'stream-1')
        source = data.get('source', '')
        # If source is a capture device (capture_N), register it with go2rtc
        # on demand now — this is the moment we actually need the camera.
        if source.startswith('capture_'):
            try:
                from modules.video_capture import refresh_capture_devices, register_devices_as_streams, list_capture_devices
                refresh_capture_devices()
                devices = list_capture_devices()
                register_devices_as_streams(devices)
                ensure_streams_registered()
                print(f"  📷 Registered capture sources for streaming", flush=True)
                # Give go2rtc a moment to start/reload with the new source
                time.sleep(1.5)
            except Exception as e:
                print(f"  ⚠️ Could not register capture source: {e}", flush=True)
        result = stream_start(stream_id, data)
        response.update(result)

    elif cmd_type == 'STOP_STREAM':
        stream_id = data.get('stream_id', 'stream-1')
        result = stream_stop(stream_id)
        response.update(result)

    elif cmd_type == 'STREAM_STATUS':
        response["streams"] = stream_get_status()
        response["message"] = "Stream status"

    elif cmd_type == 'BRIDGE_STATUS':
        response["bridge"] = bridge_get_status()
        response["message"] = "Bridge status"

    elif cmd_type == 'VIDEO_OFFER':
        # WebRTC signaling proxy: operator sends SDP offer, we forward to go2rtc.
        # go2rtc handles quality negotiation natively via WebRTC codec negotiation —
        # no server-side re-encoding needed.
        stream_src = data.get('src', 'decklink-multiview')
        sdp_offer = data.get('offer', '')
        if not sdp_offer:
            response = {"status": "error", "message": "No SDP offer provided"}
        else:
            try:
                from modules.stream_server import GO2RTC_PORT
                from urllib import request as urlreq
                url = f"http://localhost:{GO2RTC_PORT}/api/webrtc?src={stream_src}"
                req = urlreq.Request(url, data=sdp_offer.encode('utf-8'), method='POST')
                req.add_header('Content-Type', 'application/sdp')
                with urlreq.urlopen(req, timeout=10) as resp:
                    answer = resp.read().decode('utf-8')
                response["answer"] = answer
                response["message"] = "WebRTC answer generated"
            except Exception as e:
                response = {"status": "error", "message": f"WebRTC signaling failed: {str(e)}"}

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
        mixer_status = x32_get_status()
        response["devices"] = {
            "atem": atem_get_status(),
            "cameras": visca_get_status(),
            "mixer": {
                "connected": mixer_status.get("connected", False),
                "sim": mixer_status.get("sim", False),
            },
            "go2rtc": {
                "running": stream_server_running(),
            },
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
        try:
            test_result = scanner_test_device(ip=dev_ip, port=dev_port, device_type=dev_type,
                                              source_ip=_device_bind_ip)
            response["test"] = test_result
            response["message"] = f"Device {'reachable' if test_result.get('reachable') else 'unreachable'}"
        except Exception as e:
            response = {"status": "error", "message": f"Device test failed: {str(e)}"}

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

    # ── Audio Mixer (X32/M32) ─────────────────────────────────────
    elif cmd_type == 'CONNECT_MIXER':
        mixer_ip = (data.get('ip') or '').strip()
        mixer_port = data.get('port', 10023)
        mix_bus = data.get('mix_bus') or None  # e.g. '01' for Bus 1
        try:
            state = connect_x32(mixer_ip, mixer_port, mix_bus=mix_bus)
            response["mixer"] = state
            response["message"] = f"Mixer connected: {mixer_ip}"
        except Exception as e:
            response = {"status": "error", "message": f"Mixer connection failed: {str(e)}"}

    elif cmd_type == 'DISCONNECT_MIXER':
        try:
            disconnect_x32()
            response["message"] = "Mixer disconnected"
        except Exception as e:
            response = {"status": "error", "message": f"Mixer disconnect failed: {str(e)}"}

    elif cmd_type == 'MIXER_FADER':
        target = data.get('target', 'ch')  # 'ch', 'dca', 'bus', 'main'
        index = data.get('index', 1)
        value = data.get('value', 0.0)
        bus = data.get('bus')  # Optional: send level to this bus
        try:
            x32_set_fader(target, index, value, bus=bus)
            response["message"] = f"Fader set: {target}/{index} = {value}"
        except Exception as e:
            response = {"status": "error", "message": f"Mixer fader failed: {str(e)}"}

    elif cmd_type == 'MIXER_MUTE':
        target = data.get('target', 'ch')
        index = data.get('index', 1)
        muted = data.get('muted', True)
        bus = data.get('bus')
        try:
            x32_set_mute(target, index, muted, bus=bus)
            response["message"] = f"Mute set: {target}/{index} = {muted}"
        except Exception as e:
            response = {"status": "error", "message": f"Mixer mute failed: {str(e)}"}

    elif cmd_type == 'QUERY_MIXER_STATE':
        try:
            state = x32_get_state()
            response["mixer"] = state
            response["message"] = "Mixer state retrieved"
        except Exception as e:
            response = {"status": "error", "message": f"Mixer query failed: {str(e)}"}

    elif cmd_type == 'MIXER_SET_PAN':
        try:
            from modules.x32_client import set_pan as x32_set_pan
            x32_set_pan(data.get('target', 'ch'), data.get('index', 1), data.get('value', 0.5))
            response["message"] = "Pan set"
        except Exception as e:
            response = {"status": "error", "message": str(e)}

    elif cmd_type == 'MIXER_RENAME':
        try:
            from modules.x32_client import set_name as x32_set_name
            x32_set_name(data.get('target', 'ch'), data.get('index', 1), data.get('name', ''))
            response["message"] = "Channel renamed"
        except Exception as e:
            response = {"status": "error", "message": str(e)}

    elif cmd_type == 'MIXER_SET_EQ':
        try:
            from modules.x32_client import set_eq as x32_set_eq
            x32_set_eq(data.get('channel', 1), data.get('band', 1), data.get('param', 'g'), data.get('value', 0))
            response["message"] = "EQ set"
        except Exception as e:
            response = {"status": "error", "message": str(e)}

    elif cmd_type == 'MIXER_SET_GATE':
        try:
            from modules.x32_client import set_gate as x32_set_gate
            x32_set_gate(data.get('channel', 1), data.get('param', 'thr'), data.get('value', 0))
            response["message"] = "Gate set"
        except Exception as e:
            response = {"status": "error", "message": str(e)}

    elif cmd_type == 'MIXER_SET_DYN':
        try:
            from modules.x32_client import set_dyn as x32_set_dyn
            x32_set_dyn(data.get('channel', 1), data.get('param', 'thr'), data.get('value', 0))
            response["message"] = "Dynamics set"
        except Exception as e:
            response = {"status": "error", "message": str(e)}

    elif cmd_type == 'MIXER_SET_SOURCE':
        try:
            from modules.x32_client import set_source as x32_set_source
            x32_set_source(data.get('channel', 1), data.get('source', 0))
            response["message"] = "Source set"
        except Exception as e:
            response = {"status": "error", "message": str(e)}

    # ── AI Production (Phase 5a) ─────────────────────────────────
    elif cmd_type == 'GET_AI_PRODUCTION_CONFIG':
        try:
            response["config"] = ai_engine.get_config()
            response["message"] = "AI production config"
        except Exception as e:
            response = {"status": "error", "message": str(e)}

    elif cmd_type == 'SET_AI_PRODUCTION_CONFIG':
        try:
            new_cfg = data.get('config') or {}
            project_name = data.get('project_name') or ''
            ai_engine.configure(new_cfg)

            # Persist into the profile so it survives reconnects.
            if project_name:
                cfg_file = _read_config()
                churches = cfg_file.get('churches', [])
                proj_idx = next(
                    (i for i, c in enumerate(churches) if c.get('name') == project_name),
                    None,
                )
                if proj_idx is not None:
                    churches[proj_idx]['ai_production'] = ai_engine.get_config()
                    cfg_file['churches'] = churches
                    _write_config(cfg_file)

            # Reflect the enabled flag on the live engine.
            if ai_engine.get_config().get('enabled'):
                ai_engine.start()
            else:
                ai_engine.stop()

            response["config"] = ai_engine.get_config()
            response["message"] = "AI production config updated"
        except Exception as e:
            response = {"status": "error", "message": str(e)}

    elif cmd_type == 'SET_AI_PRODUCTION_ENABLED':
        try:
            enabled = bool(data.get('enabled', False))
            project_name = data.get('project_name') or ''
            ai_engine.set_enabled(enabled)

            if project_name:
                cfg_file = _read_config()
                churches = cfg_file.get('churches', [])
                proj_idx = next(
                    (i for i, c in enumerate(churches) if c.get('name') == project_name),
                    None,
                )
                if proj_idx is not None:
                    section = churches[proj_idx].get('ai_production') or {}
                    section['enabled'] = enabled
                    churches[proj_idx]['ai_production'] = section
                    cfg_file['churches'] = churches
                    _write_config(cfg_file)

            response["config"] = ai_engine.get_config()
            response["state"] = ai_engine.get_state()
            response["message"] = f"AI production {'enabled' if enabled else 'disabled'}"
        except Exception as e:
            response = {"status": "error", "message": str(e)}

    elif cmd_type == 'GET_AI_PRODUCTION_STATE':
        try:
            response["state"] = ai_engine.get_state()
            response["config"] = ai_engine.get_config()
            response["message"] = "AI production state"
        except Exception as e:
            response = {"status": "error", "message": str(e)}

    elif cmd_type == 'AI_PRODUCTION_OVERRIDE':
        try:
            duration_s = float(data.get('duration_s', 30.0))
            ai_engine.override(duration_s)
            response["state"] = ai_engine.get_state()
            response["message"] = f"AI production paused for {int(duration_s)}s"
        except Exception as e:
            response = {"status": "error", "message": str(e)}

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
                disconnect_visca()
            except Exception:
                pass
            try:
                disconnect_x32()
            except Exception:
                pass

            _write_config({})

            response["message"] = "All data has been reset"
            print("🗑️  All app data reset — config.json wiped", flush=True)
        except Exception as e:
            response = {"status": "error", "message": f"Reset failed: {str(e)}"}

    elif cmd_type == 'SHUTDOWN':
        # Electron sends this before killing the process to allow a clean exit.
        # Setting the event causes the main ZMQ loop to break, close sockets,
        # and call sys.exit(0) — producing a clean exit code that won't trigger
        # the crash-restart logic in main.js.
        print("🛑 Received SHUTDOWN command — initiating clean exit", flush=True)
        # Stop go2rtc and streaming even if DISCONNECT_CHURCH was never called
        # (e.g. user quit the app without explicitly disconnecting).
        try:
            stream_stop_all()
        except Exception:
            pass
        try:
            stop_stream_server()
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

# Wire ATEM reconnect notifications into the same event bus
set_atem_notify_fn(publish_event)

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
def _watchdog_loop():
    parent_pid = os.getppid()
    # If we were already reparented to init at startup (unusual), skip watchdog.
    if parent_pid == 1:
        return
    while not _shutdown_event.is_set():
        time.sleep(5)
        try:
            current_ppid = os.getppid()
            # On macOS/Linux, when the parent dies the child is reparented to
            # init (PID 1) or launchd. Treat reparenting as parent death.
            if current_ppid != parent_pid and current_ppid == 1:
                print("🛑 Watchdog: parent reparented to init — waiting 10s for clean shutdown...", flush=True)
                # Give the main loop time to receive a SHUTDOWN command or signal
                # before we force-exit. This avoids a race where Electron sends
                # SIGTERM and the watchdog races to exit at the same moment.
                _shutdown_event.wait(10)
                if not _shutdown_event.is_set():
                    print("🛑 Watchdog: clean shutdown timed out — forcing exit.", flush=True)
                    sys.exit(0)
                return
            # Also verify the original parent PID still exists.
            os.kill(parent_pid, 0)  # signal 0 = existence check, no signal sent
        except (ProcessLookupError, OSError):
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
