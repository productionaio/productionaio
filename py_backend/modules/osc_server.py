# OSC Server to receive meter data from audio mixers
from pythonosc import dispatcher
from pythonosc import osc_server
import threading
import time
import math
import random
import zmq
import json

# Global variables
_osc_server = None
_osc_server_thread = None
_sim_meter_thread = None
_sim_meter_running = False
_meter_pub_socket = None
_mixer_type = 'behringer'
_listening_port = 10000  # Port to receive OSC meter data

# Caches (best-effort) for mixer state we learn via OSC feedback.
# Keys are 1-based channel numbers.
_channel_names = {}
_fader_positions = {}


def get_cached_channel_name(channel: int):
    return _channel_names.get(int(channel))


def get_cached_fader_position(channel: int):
    return _fader_positions.get(int(channel))

def start_osc_meter_server(port=10000, mixer_type='behringer', zmq_pub_port=5556):
    """
    Start OSC server to receive meter data from audio mixer.
    
    Args:
        port (int): UDP port to listen for OSC messages (default 10000)
        mixer_type (str): Type of mixer ('behringer', 'yamaha', 'allenheath')
        zmq_pub_port (int): ZMQ PUB socket port to send meter data to Electron
    """
    global _osc_server, _osc_server_thread, _meter_pub_socket, _mixer_type, _listening_port
    
    _mixer_type = mixer_type
    _listening_port = port

    # Reset caches for new connection/session
    global _channel_names, _fader_positions
    _channel_names = {}
    _fader_positions = {}
    
    # Setup ZMQ PUB socket to send meter data to Electron
    context = zmq.Context()
    _meter_pub_socket = context.socket(zmq.PUB)
    _meter_pub_socket.bind(f"tcp://127.0.0.1:{zmq_pub_port}")
    print(f"  📊 Meter PUB socket bound to tcp://127.0.0.1:{zmq_pub_port}")
    
    # Create dispatcher
    disp = dispatcher.Dispatcher()
    
    # Register meter handlers based on mixer type
    if mixer_type.lower() == 'behringer':
        # Behringer X32/M32 meter paths: /ch/01/meter, /ch/02/meter, etc.
        for ch in range(1, 33):  # Support up to 32 channels
            osc_path = f"/ch/{ch:02d}/meter"
            disp.map(osc_path, handle_behringer_meter)

            # Best-effort state feedback (requires mixer configured to send feedback to our port)
            # Fader feedback: /ch/01/mix/fader
            disp.map(f"/ch/{ch:02d}/mix/fader", handle_behringer_fader_feedback)
            # Channel name feedback: /ch/01/config/name
            disp.map(f"/ch/{ch:02d}/config/name", handle_behringer_channel_name)

        # Also handle bus meters
        for bus in range(1, 9):
            osc_path = f"/bus/{bus:02d}/meter"
            disp.map(osc_path, handle_behringer_meter)
    
    elif mixer_type.lower() == 'yamaha':
        # Yamaha QL/CL/TF meter paths: /ch/01/level/meter, etc.
        for ch in range(1, 33):
            osc_path = f"/ch/{ch:02d}/level/meter"
            disp.map(osc_path, handle_yamaha_meter)
    
    elif mixer_type.lower() in ['allenheath', 'allen_heath', 'sq']:
        # Allen & Heath SQ meter paths: /ch/{channel}/meter
        for ch in range(1, 33):
            osc_path = f"/ch/{ch}/meter"
            disp.map(osc_path, handle_allenheath_meter)
        
        # SQ also sends fader positions via feedback: /ch/{channel}/mix/fader
        for ch in range(1, 33):
            fader_path = f"/ch/{ch}/mix/fader"
            disp.map(fader_path, handle_sq_fader_feedback)
        
        # SQ channel names: /ch/{channel}/config/name
        for ch in range(1, 33):
            name_path = f"/ch/{ch}/config/name"
            disp.map(name_path, handle_sq_channel_name)
    
    # Check if we should run in sim mode
    try:
        from modules.osc_client import is_sim_mode
        if is_sim_mode():
            _start_sim_meter_generator()
            print(f"  ✅ OSC Meter Simulator started (generating fake meter data)")
            return True
    except Exception:
        pass

    # Create and start OSC server
    try:
        _osc_server = osc_server.ThreadingOSCUDPServer(("0.0.0.0", port), disp)
        _osc_server_thread = threading.Thread(target=_osc_server.serve_forever, daemon=True)
        _osc_server_thread.start()
        print(f"  ✅ OSC Meter Server listening on port {port}")
        return True
    except Exception as e:
        print(f"  ❌ OSC Meter Server failed to start: {e}")
        return False

def handle_behringer_meter(osc_path, *args):
    """Handle Behringer X32/M32 meter data."""
    global _meter_pub_socket
    
    if not _meter_pub_socket:
        return
    
    # Extract channel number from OSC path: /ch/01/meter -> channel 1
    try:
        channel = int(osc_path.split('/')[2]) if len(osc_path.split('/')) > 2 else None
    except (ValueError, IndexError):
        channel = None

    # Behringer sends meter data as a float (0.0 to 1.0)
    # The dispatcher passes: (address, *args) where args are the OSC message arguments
    if args:
        meter_data = args[0] if len(args) > 0 else 0.0
        level = float(meter_data) if isinstance(meter_data, (int, float)) else 0.0
        
        # Send to Electron via ZMQ
        if channel:
            send_meter_update(channel, level)

def handle_yamaha_meter(osc_path, *args):
    """Handle Yamaha QL/CL/TF meter data."""
    global _meter_pub_socket
    
    if not _meter_pub_socket:
        return
    
    # Extract channel number from OSC path: /ch/01/level/meter -> channel 1
    try:
        channel = int(osc_path.split('/')[2]) if len(osc_path.split('/')) > 2 else None
    except (ValueError, IndexError):
        channel = None

    # Yamaha meter format varies, typically sends dB values
    if args:
        db_value = args[0] if len(args) > 0 and isinstance(args[0], (int, float)) else -60.0
        
        # Convert dB to linear (0-1 range)
        # Assuming -60dB to 0dB range
        level = max(0.0, min(1.0, (db_value + 60) / 60.0))
        
        if channel:
            send_meter_update(channel, level)

def handle_allenheath_meter(osc_path, *args):
    """Handle Allen & Heath SQ meter data."""
    global _meter_pub_socket
    
    if not _meter_pub_socket:
        return
    
    # Extract channel number from OSC path: /ch/1/meter -> channel 1
    try:
        channel = int(osc_path.split('/')[2]) if len(osc_path.split('/')) > 2 else None
    except (ValueError, IndexError):
        channel = None

    # Allen & Heath SQ meter format - typically sends 0.0-1.0 range
    if args:
        meter_data = args[0] if len(args) > 0 and isinstance(args[0], (int, float)) else 0.0
        level = float(meter_data) if isinstance(meter_data, (int, float)) else 0.0
        
        if channel:
            send_meter_update(channel, level)

def handle_sq_fader_feedback(osc_path, *args):
    """Handle SQ fader position feedback."""
    global _meter_pub_socket, _fader_positions

    if not _meter_pub_socket or not args:
        return

    try:
        channel = int(osc_path.split('/')[2]) if len(osc_path.split('/')) > 2 else None
        fader_value = float(args[0]) if len(args) > 0 and isinstance(args[0], (int, float)) else None

        if channel and fader_value is not None:
            _fader_positions[int(channel)] = fader_value

            # Send fader position update
            message = {
                "type": "FADER_POSITION",
                "data": {
                    "channel": channel,
                    "position": fader_value
                }
            }
            _meter_pub_socket.send_string(json.dumps(message))
    except Exception as e:
        print(f"  ⚠️  Error handling SQ fader feedback: {e}")

def handle_sq_channel_name(osc_path, *args):
    """Handle SQ channel name feedback."""
    global _meter_pub_socket, _channel_names

    if not _meter_pub_socket or not args:
        return

    try:
        channel = int(osc_path.split('/')[2]) if len(osc_path.split('/')) > 2 else None
        channel_name = str(args[0]) if len(args) > 0 else None

        if channel and channel_name:
            _channel_names[int(channel)] = channel_name

            # Send channel name update
            message = {
                "type": "CHANNEL_NAME",
                "data": {
                    "channel": channel,
                    "name": channel_name
                }
            }
            _meter_pub_socket.send_string(json.dumps(message))
    except Exception as e:
        print(f"  ⚠️  Error handling SQ channel name: {e}")

def handle_behringer_fader_feedback(osc_path, *args):
    """Handle X32/M32 fader position feedback (best-effort)."""
    global _meter_pub_socket, _fader_positions

    if not _meter_pub_socket or not args:
        return

    try:
        channel = int(osc_path.split('/')[2]) if len(osc_path.split('/')) > 2 else None
        fader_value = float(args[0]) if len(args) > 0 and isinstance(args[0], (int, float)) else None

        if channel and fader_value is not None:
            _fader_positions[int(channel)] = fader_value
            message = {
                "type": "FADER_POSITION",
                "data": {"channel": channel, "position": fader_value}
            }
            _meter_pub_socket.send_string(json.dumps(message))
    except Exception as e:
        print(f"  ⚠️  Error handling Behringer fader feedback: {e}")


def handle_behringer_channel_name(osc_path, *args):
    """Handle X32/M32 channel name feedback (best-effort)."""
    global _meter_pub_socket, _channel_names

    if not _meter_pub_socket or not args:
        return

    try:
        channel = int(osc_path.split('/')[2]) if len(osc_path.split('/')) > 2 else None
        channel_name = str(args[0]) if len(args) > 0 else None

        if channel and channel_name:
            _channel_names[int(channel)] = channel_name
            message = {
                "type": "CHANNEL_NAME",
                "data": {"channel": channel, "name": channel_name}
            }
            _meter_pub_socket.send_string(json.dumps(message))
    except Exception as e:
        print(f"  ⚠️  Error handling Behringer channel name: {e}")


# Throttled meter buffer for SSE (AI agents don't need 20fps)
_sse_meter_buffer = {}
_sse_meter_last_flush = 0.0

def send_meter_update(channel, level):
    """Send meter update to Electron via ZMQ PUB socket."""
    global _meter_pub_socket, _sse_meter_buffer, _sse_meter_last_flush

    if not _meter_pub_socket:
        return

    try:
        # Normalize level to 0-1 range
        level = max(0.0, min(1.0, float(level)))

        # Create message
        message = {
            "type": "AUDIO_METER",
            "data": {
                "channel": channel,
                "level": level,
                "peak": level
            }
        }

        # Send via ZMQ PUB (full rate for Electron UI)
        _meter_pub_socket.send_string(json.dumps(message))

        # Buffer for SSE — flush at most once per second
        _sse_meter_buffer[channel] = level
        now = time.time()
        if now - _sse_meter_last_flush >= 1.0:
            try:
                from modules.api_server import publish_event
                publish_event("METERS", dict(_sse_meter_buffer))
                _sse_meter_buffer.clear()
                _sse_meter_last_flush = now
            except Exception:
                pass

    except Exception as e:
        print(f"  ⚠️  Error sending meter update: {e}")

def _start_sim_meter_generator():
    """Start a background thread that generates realistic simulated meter data."""
    global _sim_meter_thread, _sim_meter_running

    _sim_meter_running = True

    def _generate_meters():
        """Generate sine-wave-based meter levels with per-channel variation."""
        t = 0.0
        # Each channel gets a random phase offset, base level, and activity factor
        ch_params = {}
        for ch in range(1, 33):
            ch_params[ch] = {
                'phase': random.uniform(0, 2 * math.pi),
                'base': random.uniform(0.15, 0.55),
                'activity': random.uniform(0.3, 1.0),
                'freq': random.uniform(0.3, 1.5),
            }

        while _sim_meter_running:
            if not _meter_pub_socket:
                time.sleep(0.1)
                continue

            try:
                for ch in range(1, 9):  # Send meters for first 8 channels
                    p = ch_params[ch]
                    # Sine wave + noise for organic feel
                    wave = math.sin(t * p['freq'] + p['phase'])
                    noise = random.gauss(0, 0.05)
                    level = p['base'] + (wave * 0.2 + noise) * p['activity']
                    level = max(0.0, min(1.0, level))
                    peak = min(1.0, level + random.uniform(0.02, 0.08))
                    send_meter_update(ch, level)
            except Exception:
                pass

            t += 0.05
            time.sleep(0.05)  # ~20 fps meter updates

    _sim_meter_thread = threading.Thread(target=_generate_meters, daemon=True)
    _sim_meter_thread.start()


def stop_osc_meter_server():
    """Stop the OSC meter server (or sim generator)."""
    global _osc_server, _osc_server_thread, _meter_pub_socket
    global _sim_meter_running, _sim_meter_thread

    _sim_meter_running = False
    if _sim_meter_thread:
        _sim_meter_thread = None

    if _osc_server:
        _osc_server.shutdown()
        _osc_server = None

    if _meter_pub_socket:
        _meter_pub_socket.close()
        _meter_pub_socket = None

    print("  🔌 OSC Meter Server stopped")
