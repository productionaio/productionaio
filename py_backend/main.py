import sys
import json
import zmq
import os
import time
from modules.osc_client import send_osc_message, initialize_osc_connection, disconnect_osc, query_all_channels
from modules.osc_server import start_osc_meter_server, stop_osc_meter_server
from modules.visca_client import send_visca_command, initialize_visca_connection, disconnect_visca, store_preset, recall_preset
from modules.atem_client import send_atem_command, initialize_atem_connection, disconnect_atem, get_atem_state

# Setup ZeroMQ Context (Listening for Electron)
context = zmq.Context()
socket = context.socket(zmq.REP)

# Handle port already in use
try:
    socket.bind("tcp://127.0.0.1:5555")
except zmq.error.ZMQError as e:
    if "Address already in use" in str(e):
        print("⚠️  Port 5555 already in use.")
        print("   This usually means another instance of the Python backend is running.")
        print("   Please close any other instances or restart the app.")
        print("   Attempting to use fallback port 5557...")
        # Try to use a different port as fallback (5557, since 5556 is for meters)
        try:
            socket.close()
            socket = context.socket(zmq.REP)
            socket.bind("tcp://127.0.0.1:5557")
            print("   ✅ Using fallback port 5557 for ZMQ communication")
            print("   ⚠️  Note: Electron will need to connect to port 5557")
        except Exception as e2:
            print(f"   ❌ Could not bind to fallback port either: {e2}")
            print("   Please close any other instances and try again.")
            import sys
            sys.exit(1)
    else:
        raise

print("🐍 Python Backend Service Started...")
print("📡 Listening on tcp://127.0.0.1:5555")

while True:
    try:
        # 1. Wait for message from UI
        message_str = socket.recv_string()
        message = json.loads(message_str)
        
        # 2. Parse Command
        cmd_type = message.get('type')
        data = message.get('data', {})

        response = {"status": "ok"}

        if cmd_type == 'AUDIO_FADER':
            # msg example: {"type": "AUDIO_FADER", "data": {"ch": 1, "val": 0.75, "mixer_type": "behringer"}}
            channel = data.get('ch')
            value = data.get('val')
            mixer_type = data.get('mixer_type', 'behringer')
            print(f"🎚️  Audio Fader: Channel {channel} -> {value}")
            success = send_osc_message(channel, value, mixer_type)
            response["message"] = f"Channel {channel} set to {value}"
            response["success"] = success
            
        elif cmd_type == 'PTZ_MOVE':
            # msg example: {"type": "PTZ_MOVE", "data": {"camera_id": "cam1", "direction": "left", "speed": 5}}
            camera_id = data.get('camera_id', 'default')
            direction = data.get('direction') or data.get('pan', 'stop')  # Support both 'direction' and 'pan'
            speed = data.get('speed', 5)
            pan_speed = data.get('pan_speed')
            tilt_speed = data.get('tilt_speed')
            print(f"📹 PTZ Move: Camera {camera_id} -> {direction} at speed {speed}")
            success = send_visca_command(camera_id, direction, speed, pan_speed, tilt_speed)
            response["message"] = f"PTZ moved {direction}"
            response["success"] = success
            
        elif cmd_type == 'PTZ_STORE_PRESET':
            # msg example: {"type": "PTZ_STORE_PRESET", "data": {"camera_id": "cam1", "preset_id": 1}}
            camera_id = data.get('camera_id', 'default')
            preset_id = data.get('preset_id', 1)
            print(f"💾 PTZ Store Preset: Camera {camera_id} -> Preset {preset_id}")
            success = store_preset(camera_id, preset_id)
            response["message"] = f"Preset {preset_id} stored"
            response["success"] = success
            
        elif cmd_type == 'PTZ_RECALL_PRESET':
            # msg example: {"type": "PTZ_RECALL_PRESET", "data": {"camera_id": "cam1", "preset_id": 1}}
            camera_id = data.get('camera_id', 'default')
            preset_id = data.get('preset_id', 1)
            print(f"📍 PTZ Recall Preset: Camera {camera_id} -> Preset {preset_id}")
            success = recall_preset(camera_id, preset_id)
            response["message"] = f"Preset {preset_id} recalled"
            response["success"] = success
            
        elif cmd_type == 'CONNECT_CHURCH':
            # msg example: {"type": "CONNECT_CHURCH", "data": {"name": "Main Campus", "mixer_ip": "192.168.1.100", "cameras": [...]}}
            church_name = data.get('name', 'Unknown')
            mixer_ip = data.get('mixer_ip')
            mixer_port = data.get('mixer_port', 9000)
            cameras = data.get('cameras', [])
            
            print(f"🏛️  Connecting to church: {church_name}")
            
            # Initialize OSC connection
            mixer_type = data.get('mixer_type', 'behringer')
            osc_success = False
            if mixer_ip:
                osc_success = initialize_osc_connection(mixer_ip, mixer_port, mixer_type=mixer_type)
                # Start OSC meter server to receive meter data
                # Note: Mixer needs to be configured to send meter data to this port
                meter_port = data.get('meter_port', 10000)
                
                # Get local IP for OSC feedback configuration
                # Prefer the UI-selected network interface when provided.
                import socket as pysocket
                local_ip = None
                try:
                    ni = data.get('network_interface') or {}
                    addrs = ni.get('addresses') or []
                    if addrs and isinstance(addrs, list):
                        # Prefer first IPv4 address
                        local_ip = addrs[0].get('address')
                except Exception:
                    local_ip = None

                if not local_ip:
                    try:
                        # Fallback: infer the IP address that can reach the mixer
                        s = pysocket.socket(pysocket.AF_INET, pysocket.SOCK_DGRAM)
                        s.connect((mixer_ip, 80))
                        local_ip = s.getsockname()[0]
                        s.close()
                    except Exception:
                        local_ip = "127.0.0.1"
                
                start_osc_meter_server(port=meter_port, mixer_type=mixer_type, zmq_pub_port=5556)
                
                if mixer_type.lower() in ['allenheath', 'allen_heath', 'sq']:
                    print(f"  📋 SQ Mixer Configuration Required:")
                    print(f"     1. On SQ mixer, go to: Setup > OSC")
                    print(f"     2. Enable 'OSC Feedback'")
                    print(f"     3. Set 'OSC Feedback IP' to: {local_ip}")
                    print(f"     4. Set 'OSC Feedback Port' to: {meter_port}")
                    print(f"     5. Enable 'Send Meters' for real-time meter data")
                    print(f"     6. Enable 'Send Fader Positions' for fader sync")
            
            # Initialize VISCA connections for cameras
            visca_successes = {}
            for camera in cameras:
                cam_id = camera.get('id', f"camera_{len(visca_successes)}")
                cam_ip = camera.get('ip')
                cam_port = camera.get('port', 52381)
                if cam_ip:
                    visca_successes[cam_id] = initialize_visca_connection(cam_id, cam_ip, cam_port)
                else:
                    visca_successes[cam_id] = False
            
            # Initialize ATEM connection if provided
            atem_ip = data.get('atem_ip')
            atem_id = data.get('atem_id', 'atem1')
            atem_success = False
            if atem_ip:
                atem_success = initialize_atem_connection(atem_id, atem_ip)
            
            response["message"] = f"Connected to {church_name}"
            response["osc_connected"] = osc_success
            response["cameras"] = visca_successes
            response["atem_connected"] = atem_success
            
        elif cmd_type == 'ATEM_COMMAND':
            # msg example: {"type": "ATEM_COMMAND", "data": {"atem_id": "atem1", "command": "program", "input": 1, "me": 0}}
            atem_id = data.get('atem_id', 'atem1')
            command = data.get('command')
            success = send_atem_command(atem_id, command, data)
            response["message"] = f"ATEM {command} executed"
            response["success"] = success
            
        elif cmd_type == 'DISCONNECT_CHURCH':
            print("🔌 Disconnecting from church...")
            disconnect_osc()
            stop_osc_meter_server()
            disconnect_visca()
            disconnect_atem()
            response["message"] = "Disconnected"
            
        elif cmd_type == 'SAVE_PROFILE':
            # Save church profile to config.json
            profile = data.get('profile', {})
            config_path = os.path.join(os.path.dirname(__file__), 'config.json')
            
            try:
                # Read existing config or create new one
                if os.path.exists(config_path):
                    with open(config_path, 'r') as f:
                        config = json.load(f)
                else:
                    config = {"churches": [], "default_profile": None}
                
                # Add or update profile
                churches = config.get('churches', [])
                existing_idx = next((i for i, c in enumerate(churches) if c.get('name') == profile.get('name')), None)
                
                if existing_idx is not None:
                    churches[existing_idx] = profile
                    print(f"💾 Updated profile: {profile.get('name')}")
                else:
                    churches.append(profile)
                    print(f"💾 Saved new profile: {profile.get('name')}")
                
                config['churches'] = churches
                
                # Write config file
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
            # Load all profiles from config.json
            config_path = os.path.join(os.path.dirname(__file__), 'config.json')
            try:
                with open(config_path, 'r') as f:
                    config = json.load(f)
                response["profiles"] = config.get('churches', [])
                response["message"] = f"Loaded {len(response['profiles'])} profiles"
            except Exception as e:
                response = {"status": "error", "message": f"Failed to load profiles: {str(e)}"}
                
        elif cmd_type == 'STORE_SCENE':
            # Store current state as a scene
            scene_id = data.get('scene_id', 1)
            scene_data = data.get('scene_data', {})  # Contains fader levels, ATEM state, etc.
            
            # Save scene to config.json
            config_path = os.path.join(os.path.dirname(__file__), 'config.json')
            try:
                if os.path.exists(config_path):
                    with open(config_path, 'r') as f:
                        config = json.load(f)
                else:
                    config = {"churches": [], "scenes": []}
                
                scenes = config.get('scenes', [])
                existing_idx = next((i for i, s in enumerate(scenes) if s.get('id') == scene_id), None)
                
                scene = {
                    'id': scene_id,
                    'name': data.get('name', f'Scene {scene_id}'),
                    'data': scene_data,
                    'timestamp': time.time()
                }
                
                if existing_idx is not None:
                    scenes[existing_idx] = scene
                else:
                    scenes.append(scene)
                
                config['scenes'] = scenes
                
                with open(config_path, 'w') as f:
                    json.dump(config, f, indent=2)
                
                response["message"] = f"Scene {scene_id} stored"
                print(f"💾 Stored scene: {scene_id}")
            except Exception as e:
                response = {"status": "error", "message": f"Failed to store scene: {str(e)}"}
                
        elif cmd_type == 'RECALL_SCENE':
            # Recall a stored scene
            scene_id = data.get('scene_id', 1)
            config_path = os.path.join(os.path.dirname(__file__), 'config.json')
            
            try:
                if os.path.exists(config_path):
                    with open(config_path, 'r') as f:
                        config = json.load(f)
                    
                    scenes = config.get('scenes', [])
                    scene = next((s for s in scenes if s.get('id') == scene_id), None)
                    
                    if scene:
                        scene_data = scene.get('data', {})
                        
                        # Restore fader levels
                        faders = scene_data.get('faders', {})
                        for ch, val in faders.items():
                            mixer_type = scene_data.get('mixer_type', 'behringer')
                            send_osc_message(int(ch), val, mixer_type)
                        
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
                        
                        response["message"] = f"Scene {scene_id} recalled"
                        print(f"📍 Recalled scene: {scene_id}")
                    else:
                        response = {"status": "error", "message": f"Scene {scene_id} not found"}
                else:
                    response = {"status": "error", "message": "No scenes stored"}
            except Exception as e:
                response = {"status": "error", "message": f"Failed to recall scene: {str(e)}"}
                
        elif cmd_type == 'LOAD_SCENES':
            # Load all stored scenes
            config_path = os.path.join(os.path.dirname(__file__), 'config.json')
            try:
                if os.path.exists(config_path):
                    with open(config_path, 'r') as f:
                        config = json.load(f)
                    response["scenes"] = config.get('scenes', [])
                    response["message"] = f"Loaded {len(response['scenes'])} scenes"
                else:
                    response["scenes"] = []
                    response["message"] = "No scenes stored"
            except Exception as e:
                response = {"status": "error", "message": f"Failed to load scenes: {str(e)}"}
        
        elif cmd_type == 'PING':
            # Health check ping
            response["message"] = "pong"
            response["timestamp"] = time.time()
        
        elif cmd_type == 'QUERY_MIXER_CHANNELS':
            # Query all channels from mixer
            mixer_type = data.get('mixer_type', 'behringer')
            max_channels = data.get('max_channels', 32)
            channels = query_all_channels(mixer_type, max_channels)
            response["channels"] = channels
            response["message"] = f"Queried {len(channels)} channels"

        elif cmd_type == 'QUERY_ATEM_STATE':
            # Query current ATEM switcher state (program/preview/ME)
            atem_id = data.get('atem_id', 'atem1')
            state = get_atem_state(atem_id)
            if state is not None:
                response["atem_state"] = state
                response["message"] = f"ATEM state for {atem_id}"
            else:
                response["atem_state"] = None
                response["message"] = f"ATEM {atem_id} not connected"

        else:
            response = {"status": "error", "message": f"Unknown command type: {cmd_type}"}

    except json.JSONDecodeError as e:
        response = {"status": "error", "message": f"Invalid JSON: {str(e)}"}
    except Exception as e:
        response = {"status": "error", "message": str(e)}
        print(f"❌ Error processing command: {e}")

    # 3. Send confirmation back to UI
    socket.send_string(json.dumps(response))
