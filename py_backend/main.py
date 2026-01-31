import sys
import json
import zmq
import os
from modules.osc_client import send_osc_message, initialize_osc_connection, disconnect_osc
from modules.visca_client import send_visca_command, initialize_visca_connection, disconnect_visca, store_preset, recall_preset
from modules.atem_client import send_atem_command, initialize_atem_connection, disconnect_atem

# Setup ZeroMQ Context (Listening for Electron)
context = zmq.Context()
socket = context.socket(zmq.REP)
socket.bind("tcp://127.0.0.1:5555")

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
            osc_success = False
            if mixer_ip:
                osc_success = initialize_osc_connection(mixer_ip, mixer_port)
            else:
                print("  ⚠️  No mixer IP provided")
            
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
            
        else:
            response = {"status": "error", "message": f"Unknown command type: {cmd_type}"}

    except json.JSONDecodeError as e:
        response = {"status": "error", "message": f"Invalid JSON: {str(e)}"}
    except Exception as e:
        response = {"status": "error", "message": str(e)}
        print(f"❌ Error processing command: {e}")

    # 3. Send confirmation back to UI
    socket.send_string(json.dumps(response))
