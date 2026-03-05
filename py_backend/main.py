import sys
import json
import os
import time
import traceback
import argparse
import uuid
import signal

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
_args = _parser.parse_args()

print("🐍 Python backend starting — loading modules...", flush=True)

try:
    import zmq
except ImportError as e:
    print(f"❌ FATAL: Failed to import zmq: {e}", file=sys.stderr)
    print("   Run: pip install pyzmq", file=sys.stderr)
    sys.exit(1)

try:
    from modules.osc_client import send_osc_message, send_osc_mute, initialize_osc_connection, disconnect_osc, query_all_channels
    from modules.osc_server import start_osc_meter_server, stop_osc_meter_server
    from modules.sq_client import initialize_sq_connection, disconnect_sq, send_fader as sq_send_fader, send_mute as sq_send_mute, query_channels as sq_query_channels, get_status as sq_get_status
    from modules.visca_client import send_visca_command, initialize_visca_connection, disconnect_visca, store_preset, recall_preset, get_status as visca_get_status
    from modules.atem_client import send_atem_command, initialize_atem_connection, disconnect_atem, get_atem_state, get_status as atem_get_status
    from modules.api_server import start_api_server, stop_api_server, set_dispatch_fn, update_state, publish_event
    from modules.stream_server import start_stream_server, stop_stream_server, add_stream, is_running as stream_server_running
    from modules.video_capture import configure_capture as configure_decklink, start_capture as start_decklink, stop_capture as stop_decklink, list_capture_devices
    from modules.ws_bridge import start_bridge, stop_bridge, broadcast_event, get_status as bridge_get_status, start_relay_client, stop_relay_client, update_relay_metadata
    from modules.network_scanner import scan_network, test_device as scanner_test_device, get_local_subnet, get_network_interfaces
    print("  ✅ All modules loaded", flush=True)
except ImportError as e:
    print(f"❌ FATAL: Module import failed: {e}", file=sys.stderr)
    traceback.print_exc()
    sys.exit(1)

# Track which mixer protocol is active so AUDIO_FADER routes correctly
_active_mixer_type = 'behringer'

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
    global _active_mixer_type
    response = {"status": "ok"}

    if cmd_type == 'AUDIO_FADER':
        channel = data.get('ch')
        value = data.get('val')
        mixer_type = data.get('mixer_type', _active_mixer_type)
        print(f"🎚️  Audio Fader: Channel {channel} -> {value} ({mixer_type})")

        if mixer_type.lower() in ('allenheath', 'allen_heath', 'sq'):
            success = sq_send_fader(channel, value)
        else:
            success = send_osc_message(channel, value, mixer_type)

        response["message"] = f"Channel {channel} set to {value}"
        response["success"] = success
        publish_event("FADER_CHANGE", {"ch": channel, "val": value})

    elif cmd_type == 'AUDIO_MUTE':
        channel = data.get('ch')
        muted = data.get('muted', True)
        mixer_type = data.get('mixer_type', _active_mixer_type)
        print(f"🔇 Audio Mute: Channel {channel} -> {'MUTE' if muted else 'UNMUTE'} ({mixer_type})")

        if mixer_type.lower() in ('allenheath', 'allen_heath', 'sq'):
            success = sq_send_mute(channel, muted)
        else:
            success = send_osc_mute(channel, muted, mixer_type)

        response["message"] = f"Channel {channel} {'muted' if muted else 'unmuted'}"
        response["success"] = success
        publish_event("MUTE_CHANGE", {"ch": channel, "muted": muted})

    elif cmd_type == 'PTZ_MOVE':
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
        mixer_ip = data.get('mixer_ip')
        mixer_port = data.get('mixer_port', 10023)
        cameras = data.get('cameras', [])

        print(f"🏛️  Connecting to church: {church_name}")

        mixer_type = data.get('mixer_type', 'behringer')
        _active_mixer_type = mixer_type
        mixer_success = False

        if _is_valid_ip(mixer_ip):
            if mixer_type.lower() in ('allenheath', 'allen_heath', 'sq'):
                # A&H SQ: MIDI over TCP
                sq_port = mixer_port if mixer_port else 51325
                mixer_success = initialize_sq_connection(mixer_ip, sq_port)
                if mixer_success:
                    print(f"  📡 SQ connected via MIDI TCP on port {sq_port}")
            else:
                # Behringer / Yamaha: OSC over UDP
                mixer_success = initialize_osc_connection(mixer_ip, mixer_port, mixer_type=mixer_type)
                meter_port = data.get('meter_port', 10000)

                import socket as pysocket
                local_ip = None
                try:
                    ni = data.get('network_interface') or {}
                    addrs = ni.get('addresses') or []
                    if addrs and isinstance(addrs, list):
                        local_ip = addrs[0].get('address')
                except Exception:
                    local_ip = None

                if not local_ip:
                    try:
                        s = pysocket.socket(pysocket.AF_INET, pysocket.SOCK_DGRAM)
                        s.connect((mixer_ip, 80))
                        local_ip = s.getsockname()[0]
                        s.close()
                    except Exception:
                        local_ip = "127.0.0.1"

                start_osc_meter_server(port=meter_port, mixer_type=mixer_type, zmq_pub_port=5556)
        else:
            print(f"  ⏭️  Mixer IP blank or invalid — skipping mixer connection")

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

        response["message"] = f"Connected to {church_name}"
        response["osc_connected"] = mixer_success
        response["mixer_connected"] = mixer_success
        response["cameras"] = visca_successes
        response["atem_connected"] = atem_success

        # Update API state cache
        update_state("connected", True)
        update_state("church_name", church_name)
        update_state("mixer", {"type": mixer_type, "ip": mixer_ip, "connected": mixer_success})
        update_state("cameras", visca_successes)
        update_state("atem", {"id": atem_id, "ip": atem_ip, "connected": atem_success})
        publish_event("CONNECTED", {"church": church_name})

        # Auto-save last connected profile + ensure profile exists in config
        try:
            _config_path = os.path.join(os.path.dirname(__file__), 'config.json')
            if os.path.exists(_config_path):
                with open(_config_path, 'r') as _f:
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
                _churches.append(_profile)
                _cfg['churches'] = _churches
                print(f"  💾 Auto-saved new profile: {church_name}", flush=True)
            with open(_config_path, 'w') as _f:
                json.dump(_cfg, _f, indent=2)
        except Exception:
            pass  # Non-critical

    elif cmd_type == 'ATEM_COMMAND':
        atem_id = data.get('atem_id', 'atem1')
        command = data.get('command')
        success = send_atem_command(atem_id, command, data)
        response["message"] = f"ATEM {command} executed"
        response["success"] = success
        publish_event("ATEM_COMMAND", {"atem_id": atem_id, "command": command})

    elif cmd_type == 'DISCONNECT_CHURCH':
        print("🔌 Disconnecting from church...")
        disconnect_osc()
        stop_osc_meter_server()
        disconnect_sq()
        disconnect_visca()
        disconnect_atem()
        stop_decklink()
        stop_stream_server()
        response["message"] = "Disconnected"
        update_state("connected", False)
        update_state("church_name", None)
        publish_event("DISCONNECTED", {})

    elif cmd_type == 'SAVE_PROFILE':
        profile = data.get('profile', {})
        config_path = os.path.join(os.path.dirname(__file__), 'config.json')

        try:
            if os.path.exists(config_path):
                with open(config_path, 'r') as f:
                    config = json.load(f)
            else:
                config = {"churches": [], "default_profile": None}

            churches = config.get('churches', [])
            existing_idx = next((i for i, c in enumerate(churches) if c.get('name') == profile.get('name')), None)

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
        config_path = os.path.join(os.path.dirname(__file__), 'config.json')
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
        config_path = os.path.join(os.path.dirname(__file__), 'config.json')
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
        config_path = os.path.join(os.path.dirname(__file__), 'config.json')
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

    elif cmd_type == 'STORE_SCENE':
        scene_id = data.get('scene_id', 1)
        scene_data = data.get('scene_data', {})
        project_name = data.get('project_name', '')

        config_path = os.path.join(os.path.dirname(__file__), 'config.json')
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
        config_path = os.path.join(os.path.dirname(__file__), 'config.json')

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
                    mixer_type = scene_data.get('mixer_type', _active_mixer_type)

                    # Restore faders via correct protocol
                    faders = scene_data.get('faders', {})
                    for ch, val in faders.items():
                        ch_int = int(ch)
                        if mixer_type.lower() in ('allenheath', 'allen_heath', 'sq'):
                            sq_send_fader(ch_int, val)
                        else:
                            send_osc_message(ch_int, val, mixer_type)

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
        config_path = os.path.join(os.path.dirname(__file__), 'config.json')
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
        # Ping mixer
        mixer_ip = data.get('mixer_ip', '')
        if _is_valid_ip(mixer_ip) and mixer_ip.upper() not in ('SIM', 'SIMULATOR'):
            try:
                start = time.time()
                result = subprocess.run(
                    ['ping', '-c', '1', '-W', '1', mixer_ip],
                    capture_output=True, timeout=2
                )
                latency = round((time.time() - start) * 1000)
                devices['mixer'] = {'ip': mixer_ip, 'latency_ms': latency, 'reachable': result.returncode == 0}
            except Exception:
                devices['mixer'] = {'ip': mixer_ip, 'latency_ms': -1, 'reachable': False}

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

    elif cmd_type == 'QUERY_MIXER_CHANNELS':
        mixer_type = data.get('mixer_type', _active_mixer_type)
        max_channels = data.get('max_channels', 32)
        resync = data.get('resync', False)

        if mixer_type.lower() in ('allenheath', 'allen_heath', 'sq'):
            channels = sq_query_channels(max_channels, resync=resync)
        else:
            channels = query_all_channels(mixer_type, max_channels)

        response["channels"] = channels
        response["message"] = f"Queried {len(channels)} channels"

    elif cmd_type == 'QUERY_DEVICE_STATUS':
        mixer_status = sq_get_status() if _active_mixer_type.lower() in ('allenheath', 'allen_heath', 'sq') else {"status": "connected" if _active_mixer_type else "disconnected"}
        response["devices"] = {
            "mixer": mixer_status,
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
            scan_result = scan_network(subnet=subnet, device_types=device_types)
            response["scan"] = scan_result
            response["message"] = f"Found {len(scan_result.get('devices', []))} device(s)"
        except Exception as e:
            response = {"status": "error", "message": f"Network scan failed: {str(e)}"}

    elif cmd_type == 'TEST_DEVICE':
        dev_ip = data.get('ip', '').strip()
        dev_port = data.get('port')
        dev_type = data.get('device_type')
        try:
            test_result = scanner_test_device(ip=dev_ip, port=dev_port, device_type=dev_type)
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
