import sys
import json
import os
import time
import traceback
import argparse
import uuid
import signal
import datetime
import platform

# Log and exit cleanly on SIGTERM/SIGINT so Electron sees a real exit code
# instead of `code null`. This helps diagnose unexpected kills.
def _signal_handler(sig, frame):
    sig_name = signal.Signals(sig).name if hasattr(signal, 'Signals') else str(sig)
    print(f"🛑 Python received {sig_name} — exiting", flush=True)
    sys.exit(128 + sig)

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
else:
    CONFIG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'config.json')

print("🐍 Python backend starting — loading modules...", flush=True)

try:
    import zmq
except ImportError as e:
    print(f"❌ FATAL: Failed to import zmq: {e}", file=sys.stderr)
    print("   Run: pip install pyzmq", file=sys.stderr)
    sys.exit(1)

try:
    from modules.visca_client import send_visca_command, initialize_visca_connection, disconnect_visca, store_preset, recall_preset, get_status as visca_get_status
    from modules.atem_client import send_atem_command, initialize_atem_connection, disconnect_atem, get_atem_state, get_status as atem_get_status
    from modules.api_server import start_api_server, stop_api_server, set_dispatch_fn, update_state, publish_event
    from modules.stream_server import start_stream_server, stop_stream_server, add_stream, is_running as stream_server_running
    from modules.video_capture import configure_capture as configure_decklink, start_capture as start_decklink, stop_capture as stop_decklink, list_capture_devices
    from modules.ws_bridge import start_bridge, stop_bridge, broadcast_event, get_status as bridge_get_status, start_relay_client, stop_relay_client, update_relay_metadata, update_relay_project_state
    from modules.network_scanner import scan_network, test_device as scanner_test_device, get_local_subnet, get_network_interfaces
    from modules.x32_client import connect_x32, disconnect_x32, set_fader as x32_set_fader, set_mute as x32_set_mute, get_state as x32_get_state, get_status as x32_get_status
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

    elif cmd_type == 'CONNECT_CHURCH':
        church_name = data.get('name', 'Unknown')
        cameras = data.get('cameras', [])

        # Extract device network interface for socket binding (multi-NIC setups)
        global _device_bind_ip
        _device_bind_ip = None
        device_iface = data.get('device_interface')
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

        # Register camera RTSP streams with go2rtc
        any_streams = False
        for camera in cameras:
            rtsp_url = (camera.get('rtsp_url') or '').strip()
            if rtsp_url:
                any_streams = True

        if any_streams:
            if not stream_server_running():
                start_stream_server()
            for camera in cameras:
                cam_id = camera.get('id', '')
                rtsp_url = (camera.get('rtsp_url') or '').strip()
                if rtsp_url and cam_id:
                    add_stream(cam_id, rtsp_url)
                    print(f"  📹 Stream registered: {cam_id} -> {rtsp_url}")

        # DeckLink SDI capture
        decklink_cfg = data.get('decklink', {})
        if decklink_cfg.get('enabled'):
            configure_decklink(decklink_cfg)
            start_decklink()

        atem_ip = data.get('atem_ip', '').strip()
        atem_id = data.get('atem_id', 'atem1')
        atem_success = False
        if _is_valid_ip(atem_ip):
            atem_success = initialize_atem_connection(atem_id, atem_ip)
        else:
            print(f"  ⏭️  ATEM IP blank or invalid — skipping ATEM connection")

        # Audio mixer (X32/M32)
        mixer_ip = (data.get('mixer_ip') or '').strip()
        mixer_connected = False
        mixer_state = None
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
        if mixer_state:
            response["mixer"] = mixer_state

        # Update API state cache
        update_state("connected", True)
        update_state("church_name", church_name)
        update_state("cameras", visca_successes)
        update_state("atem", {"id": atem_id, "ip": atem_ip, "connected": atem_success})
        publish_event("CONNECTED", {"church": church_name})

        # Auto-save last connected profile + ensure profile exists in config
        try:
            if os.path.exists(CONFIG_PATH):
                with open(CONFIG_PATH, 'r') as _f:
                    _cfg = json.load(_f)
            else:
                _cfg = {"churches": [], "default_profile": None, "role": None, "last_connected_profile": None}
            _cfg['last_connected_profile'] = church_name
            # Defense-in-depth: if this profile doesn't exist yet, save it now
            # (covers case where SAVE_PROFILE command failed due to ZMQ timeout)
            _churches = _cfg.get('churches', [])
            _existing = next((c for c in _churches if c.get('name') == church_name), None)
            if not _existing:
                _profile = dict(data)  # full connect data IS the profile
                if not _profile.get('persistent_id'):
                    _profile['persistent_id'] = str(uuid.uuid4())
                _profile['last_used'] = datetime.datetime.now().isoformat()
                _churches.append(_profile)
                _cfg['churches'] = _churches
                print(f"  💾 Auto-saved new profile: {church_name}", flush=True)
            else:
                # Update last_used timestamp
                _existing['last_used'] = datetime.datetime.now().isoformat()
            with open(CONFIG_PATH, 'w') as _f:
                json.dump(_cfg, _f, indent=2)
        except Exception:
            pass  # Non-critical

        # Notify relay that this bridge now has a connected project
        try:
            update_relay_project_state(True, church_name)
        except Exception:
            pass

    elif cmd_type == 'ATEM_COMMAND':
        atem_id = data.get('atem_id', 'atem1')
        command = data.get('command')
        success = send_atem_command(atem_id, command, data)
        response["message"] = f"ATEM {command} executed"
        response["success"] = success
        publish_event("ATEM_COMMAND", {"atem_id": atem_id, "command": command})

    elif cmd_type == 'DISCONNECT_CHURCH':
        print("🔌 Disconnecting from church...")
        disconnect_visca()
        disconnect_atem()
        try:
            disconnect_x32()
        except Exception:
            pass
        stop_decklink()
        stop_stream_server()
        response["message"] = "Disconnected"
        update_state("connected", False)
        update_state("church_name", None)
        try:
            update_relay_project_state(False, '')
        except Exception:
            pass
        publish_event("DISCONNECTED", {})

    elif cmd_type == 'SAVE_PROFILE':
        profile = data.get('profile', {})
        config_path = CONFIG_PATH

        try:
            if os.path.exists(config_path):
                with open(config_path, 'r') as f:
                    config = json.load(f)
            else:
                config = {"churches": [], "default_profile": None}

            churches = config.get('churches', [])

            # Match by persistent_id first (handles renames), fall back to name
            pid = profile.get('persistent_id')
            existing_idx = None
            if pid:
                existing_idx = next((i for i, c in enumerate(churches) if c.get('persistent_id') == pid), None)
            if existing_idx is None:
                existing_idx = next((i for i, c in enumerate(churches) if c.get('name') == profile.get('name')), None)

            # Ensure persistent_id exists
            if not profile.get('persistent_id'):
                profile['persistent_id'] = str(uuid.uuid4())

            if existing_idx is not None:
                churches[existing_idx] = profile
                print(f"💾 Updated profile: {profile.get('name')}")
            else:
                churches.append(profile)
                print(f"💾 Saved new profile: {profile.get('name')}")

            config['churches'] = churches

            with open(config_path, 'w') as f:
                json.dump(config, f, indent=2)

            response["message"] = f"Profile '{profile.get('name')}' saved successfully"
            response["profile_count"] = len(churches)
            print(f"✅ Profile saved to: {config_path}")
        except Exception as e:
            response = {"status": "error", "message": f"Failed to save profile: {str(e)}"}
            print(f"❌ Error saving profile: {e}")
            import traceback
            traceback.print_exc()

    elif cmd_type == 'LOAD_PROFILES':
        config_path = CONFIG_PATH
        try:
            with open(config_path, 'r') as f:
                config = json.load(f)
            churches = config.get('churches', [])

            # Auto-generate persistent_id for any profile missing one
            needs_save = False
            for church in churches:
                if not church.get('persistent_id'):
                    church['persistent_id'] = str(uuid.uuid4())
                    needs_save = True
            if needs_save:
                config['churches'] = churches
                with open(config_path, 'w') as f:
                    json.dump(config, f, indent=2)

            response["profiles"] = churches
            response["role"] = config.get('role', None)
            response["last_connected_profile"] = config.get('last_connected_profile', None)
            response["message"] = f"Loaded {len(response['profiles'])} profiles"
        except Exception as e:
            response = {"status": "error", "message": f"Failed to load profiles: {str(e)}"}

    elif cmd_type == 'SET_APP_CONFIG':
        config_path = CONFIG_PATH
        try:
            if os.path.exists(config_path):
                with open(config_path, 'r') as f:
                    config = json.load(f)
            else:
                config = {"churches": [], "default_profile": None, "role": None, "last_connected_profile": None}

            # Merge provided keys into config (only known keys)
            for key in ('role', 'last_connected_profile'):
                if key in data:
                    config[key] = data[key]

            with open(config_path, 'w') as f:
                json.dump(config, f, indent=2)

            response["message"] = "App config updated"
            response["role"] = config.get('role')
            response["last_connected_profile"] = config.get('last_connected_profile')
            print(f"  Config updated: role={config.get('role')}, last_connected={config.get('last_connected_profile')}", flush=True)
        except Exception as e:
            response = {"status": "error", "message": f"Failed to update config: {str(e)}"}

    elif cmd_type == 'DELETE_PROFILE':
        profile_name = data.get('name', '')
        config_path = CONFIG_PATH
        try:
            if os.path.exists(config_path):
                with open(config_path, 'r') as f:
                    config = json.load(f)
            else:
                config = {"churches": [], "default_profile": None}

            churches = config.get('churches', [])
            original_count = len(churches)
            churches = [c for c in churches if c.get('name') != profile_name]
            config['churches'] = churches

            # Clear last_connected if it was the deleted profile
            if config.get('last_connected_profile') == profile_name:
                config['last_connected_profile'] = None

            with open(config_path, 'w') as f:
                json.dump(config, f, indent=2)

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
        response["message"] = "Config path retrieved"

    elif cmd_type == 'EXPORT_PROJECT':
        profile_name = data.get('name', '')
        export_path = data.get('path', '')
        try:
            with open(CONFIG_PATH, 'r') as f:
                config = json.load(f)
            churches = config.get('churches', [])
            profile = next((c for c in churches if c.get('name') == profile_name), None)
            if not profile:
                response = {"status": "error", "message": f"Profile '{profile_name}' not found"}
            else:
                export_data = {
                    "paio_version": "0.6.8",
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
                with open(CONFIG_PATH, 'r') as f:
                    config = json.load(f)
                churches = config.get('churches', [])
                # Check for duplicate by persistent_id
                existing_idx = next((i for i, c in enumerate(churches) if c.get('persistent_id') == project.get('persistent_id')), None)
                if existing_idx is not None:
                    churches[existing_idx] = project
                else:
                    churches.append(project)
                config['churches'] = churches
                with open(CONFIG_PATH, 'w') as f:
                    json.dump(config, f, indent=2)
                response["message"] = f"Imported project: {project['name']}"
                response["profile"] = project
        except Exception as e:
            response = {"status": "error", "message": f"Import failed: {str(e)}"}

    elif cmd_type == 'SAVE_OPERATOR_BRIDGE':
        bridge_data = data.get('bridge', {})
        config_path = CONFIG_PATH
        try:
            if os.path.exists(config_path):
                with open(config_path, 'r') as f:
                    config = json.load(f)
            else:
                config = {}

            bridges = config.get('operator_bridges', [])
            # Deduplicate by persistentId or name
            pid = bridge_data.get('persistentId')
            bname = bridge_data.get('name')
            bridges = [b for b in bridges if not (
                (pid and b.get('persistentId') == pid) or
                (not pid and b.get('name') == bname)
            )]
            bridges.insert(0, bridge_data)  # Most recent first
            bridges = bridges[:20]  # Keep max 20
            config['operator_bridges'] = bridges

            with open(config_path, 'w') as f:
                json.dump(config, f, indent=2)

            response["message"] = "Operator bridge saved"
            response["bridge_count"] = len(bridges)
        except Exception as e:
            response = {"status": "error", "message": f"Failed to save operator bridge: {str(e)}"}

    elif cmd_type == 'RENAME_SAVED_BRIDGE':
        idx = data.get('index', -1)
        new_name = data.get('newName', '').strip()
        config_path = CONFIG_PATH
        try:
            if os.path.exists(config_path):
                with open(config_path, 'r') as f:
                    config = json.load(f)
            else:
                config = {}

            bridges = config.get('operator_bridges', [])
            if 0 <= idx < len(bridges) and new_name:
                bridges[idx]['name'] = new_name
                config['operator_bridges'] = bridges
                with open(config_path, 'w') as f:
                    json.dump(config, f, indent=2)
                response["message"] = f"Bridge renamed to {new_name}"
            else:
                response = {"status": "error", "message": "Invalid index or empty name"}
        except Exception as e:
            response = {"status": "error", "message": f"Failed to rename bridge: {str(e)}"}

    elif cmd_type == 'LOAD_OPERATOR_BRIDGES':
        config_path = CONFIG_PATH
        try:
            if os.path.exists(config_path):
                with open(config_path, 'r') as f:
                    config = json.load(f)
            else:
                config = {}

            response["bridges"] = config.get('operator_bridges', [])
            response["operator_name"] = config.get('operator_name', '')
            response["message"] = f"Loaded {len(response['bridges'])} operator bridges"
        except Exception as e:
            response = {"status": "error", "message": f"Failed to load operator bridges: {str(e)}"}

    elif cmd_type == 'SAVE_OPERATOR_NAME':
        op_name = data.get('name', '')
        config_path = CONFIG_PATH
        try:
            if os.path.exists(config_path):
                with open(config_path, 'r') as f:
                    config = json.load(f)
            else:
                config = {}

            config['operator_name'] = op_name

            with open(config_path, 'w') as f:
                json.dump(config, f, indent=2)

            response["message"] = "Operator name saved"
        except Exception as e:
            response = {"status": "error", "message": f"Failed to save operator name: {str(e)}"}

    elif cmd_type == 'STORE_SCENE':
        scene_id = data.get('scene_id', 1)
        scene_data = data.get('scene_data', {})
        project_name = data.get('project_name', '')

        config_path = CONFIG_PATH
        try:
            if os.path.exists(config_path):
                with open(config_path, 'r') as f:
                    config = json.load(f)
            else:
                config = {"churches": [], "scenes": []}

            scene = {
                'id': scene_id,
                'name': data.get('name', f'Scene {scene_id}'),
                'data': scene_data,
                'timestamp': time.time()
            }

            # Store per-project if project_name provided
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
                    # Fallback to global if project not found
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

            with open(config_path, 'w') as f:
                json.dump(config, f, indent=2)

            response["message"] = f"Scene {scene_id} stored"
            print(f"💾 Stored scene: {scene_id} (project: {project_name or 'global'})")
            publish_event("SCENE_STORED", {"scene_id": scene_id})
        except Exception as e:
            response = {"status": "error", "message": f"Failed to store scene: {str(e)}"}

    elif cmd_type == 'RECALL_SCENE':
        scene_id = data.get('scene_id', 1)
        project_name = data.get('project_name', '')
        config_path = CONFIG_PATH

        try:
            if os.path.exists(config_path):
                with open(config_path, 'r') as f:
                    config = json.load(f)

                # Try per-project scenes first
                scene = None
                if project_name:
                    churches = config.get('churches', [])
                    proj = next((c for c in churches if c.get('name') == project_name), None)
                    if proj:
                        proj_scenes = proj.get('scenes', [])
                        scene = next((s for s in proj_scenes if s.get('id') == scene_id), None)

                # Fallback to global scenes
                if not scene:
                    scenes = config.get('scenes', [])
                    scene = next((s for s in scenes if s.get('id') == scene_id), None)

                if scene:
                    scene_data = scene.get('data', {})

                    # Restore ATEM program/preview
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

                    response["message"] = f"Scene {scene_id} recalled"
                    response["scene_data"] = scene_data  # Return to frontend for UI state restore
                    print(f"📍 Recalled scene: {scene_id}")
                    publish_event("SCENE_RECALLED", {"scene_id": scene_id})
                else:
                    response = {"status": "error", "message": f"Scene {scene_id} not found"}
            else:
                response = {"status": "error", "message": "No scenes stored"}
        except Exception as e:
            response = {"status": "error", "message": f"Failed to recall scene: {str(e)}"}

    elif cmd_type == 'LOAD_SCENES':
        project_name = data.get('project_name', '')
        config_path = CONFIG_PATH
        try:
            if os.path.exists(config_path):
                with open(config_path, 'r') as f:
                    config = json.load(f)

                scenes = []
                # Try per-project scenes first
                if project_name:
                    churches = config.get('churches', [])
                    proj = next((c for c in churches if c.get('name') == project_name), None)
                    if proj:
                        scenes = proj.get('scenes', [])

                # Fallback to global scenes
                if not scenes:
                    scenes = config.get('scenes', [])

                response["scenes"] = scenes
                response["message"] = f"Loaded {len(scenes)} scenes"
            else:
                response["scenes"] = []
                response["message"] = "No scenes stored"
        except Exception as e:
            response = {"status": "error", "message": f"Failed to load scenes: {str(e)}"}

    elif cmd_type == 'LIST_CAPTURE_DEVICES':
        try:
            devices = list_capture_devices()
            response["devices"] = devices
            response["message"] = f"Found {len(devices)} capture device(s)"
        except Exception as e:
            response["devices"] = []
            response["message"] = f"Device scan error: {str(e)}"

    elif cmd_type == 'BRIDGE_STATUS':
        response["bridge"] = bridge_get_status()
        response["message"] = "Bridge status"

    elif cmd_type == 'PING':
        response["message"] = "pong"
        response["timestamp"] = time.time()

    elif cmd_type == 'PING_DEVICES':
        import subprocess
        devices = {}

        # Ping ATEM
        atem_ip = data.get('atem_ip', '')
        if _is_valid_ip(atem_ip) and atem_ip.upper() not in ('SIM', 'SIMULATOR'):
            try:
                start = time.time()
                result = subprocess.run(
                    ['ping', '-c', '1', '-W', '1', atem_ip],
                    capture_output=True, timeout=2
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
                        ['ping', '-c', '1', '-W', '1', cam_ip],
                        capture_output=True, timeout=2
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

            # Write empty config
            with open(CONFIG_PATH, 'w') as f:
                json.dump({}, f, indent=2)

            response["message"] = "All data has been reset"
            print("🗑️  All app data reset — config.json wiped", flush=True)
        except Exception as e:
            response = {"status": "error", "message": f"Reset failed: {str(e)}"}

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

# Main ZMQ request loop
while True:
    try:
        message_str = socket.recv_string()
        message = json.loads(message_str)

        cmd_type = message.get('type')
        data = message.get('data', {})

        response = dispatch_command(cmd_type, data)

    except json.JSONDecodeError as e:
        response = {"status": "error", "message": f"Invalid JSON: {str(e)}"}
    except Exception as e:
        response = {"status": "error", "message": str(e)}
        print(f"❌ Error processing command: {e}", flush=True)

    socket.send_string(json.dumps(response))
