# Handles Behringer/Yamaha/Allen & Heath Audio Mixer communications via OSC
from pythonosc import udp_client
import json
import os

# Cache accessors (populated by osc_server feedback when enabled)
try:
    from modules.osc_server import get_cached_channel_name, get_cached_fader_position
except Exception:
    get_cached_channel_name = lambda ch: None
    get_cached_fader_position = lambda ch: None

# Global OSC client (initialized when connecting to a church)
_osc_client = None
_mixer_ip = None
_mixer_port = 9000

def initialize_osc_connection(mixer_ip, mixer_port=9000, mixer_type='behringer'):
    """Initialize OSC connection to audio mixer.

    Args:
        mixer_ip (str): IP address of the audio mixer
        mixer_port (int): OSC port (default 9000 for Behringer X32/M32, 10023 for Yamaha, 9000 for Allen & Heath SQ)
        mixer_type (str): Type of mixer ('behringer', 'yamaha', or 'allenheath')
    """
    global _osc_client, _mixer_ip, _mixer_port
    
    try:
        _osc_client = udp_client.SimpleUDPClient(mixer_ip, mixer_port)
        _mixer_ip = mixer_ip
        _mixer_port = mixer_port

        # Best-effort: enable Behringer X32/M32 "remote" updates.
        # Many X32/M32 mixers start pushing state (faders, names, etc.) after /xremote.
        try:
            if (mixer_type or 'behringer').lower() == 'behringer':
                _osc_client.send_message('/xremote', [])
        except Exception:
            pass

        print(f"  ✅ OSC Connected to {mixer_ip}:{mixer_port}")
        return True
    except Exception as e:
        print(f"  ❌ OSC Connection failed: {e}")
        _osc_client = None
        return False

def send_osc_message(channel, value, mixer_type='behringer'):
    """
    Sends an OSC message to control audio mixer channel volume.
    
    Args:
        channel (int): The channel number (1-based)
        value (float): The volume value (0.0 to 1.0)
        mixer_type (str): Type of mixer ('behringer', 'yamaha', or 'allenheath')
    """
    global _osc_client, _mixer_ip
    
    if _osc_client is None:
        print(f"  ⚠️  OSC: Not connected. Channel {channel} -> {value:.2f} (simulated)")
        return False
    
    try:
        # Convert linear value (0-1) to dB for display
        if value > 0:
            db_value = 20 * (value - 1)  # Rough approximation
        else:
            db_value = -float('inf')
        
        # Behringer X32/M32 OSC paths
        if mixer_type.lower() == 'behringer':
            # Format: /ch/01/mix/fader for channel 1
            osc_path = f"/ch/{channel:02d}/mix/fader"
            _osc_client.send_message(osc_path, value)
        
        # Yamaha QL/CL/TF series OSC paths
        elif mixer_type.lower() == 'yamaha':
            # Format: /ch/01/level/param for channel 1
            osc_path = f"/ch/{channel:02d}/level/param"
            _osc_client.send_message(osc_path, value)
        
        # Allen & Heath SQ series OSC paths
        elif mixer_type.lower() in ['allenheath', 'allen_heath', 'sq']:
            # Format: /ch/{channel}/mix/fader for channel 1
            # SQ uses 1-based channel numbering
            osc_path = f"/ch/{channel}/mix/fader"
            _osc_client.send_message(osc_path, value)
        
        else:
            # Generic OSC path
            osc_path = f"/channel/{channel}/fader"
            _osc_client.send_message(osc_path, value)
        
        print(f"  📻 OSC: {_mixer_ip} Channel {channel} -> {value:.2f} ({db_value:.1f} dB) [{osc_path}]")
        return True
        
    except Exception as e:
        print(f"  ❌ OSC Error: {e}")
        return False

def _send_osc_request(address: str):
    """Send a best-effort OSC "query" (empty-args message).

    Many mixers will respond by emitting feedback to the configured OSC feedback port.
    This is not guaranteed across all devices/firmware.
    """
    global _osc_client
    if _osc_client is None:
        return False
    try:
        # python-osc does not have an explicit "no-args" helper; sending [] results in
        # an OSC message with no arguments.
        _osc_client.send_message(address, [])
        return True
    except Exception:
        return False


def get_channel_name(channel, mixer_type='behringer'):
    """Best-effort channel name query.

    Returns cached name if we have it; otherwise triggers a query request and returns None.
    """
    global _osc_client

    if _osc_client is None:
        return None

    # Return cache if present
    cached = get_cached_channel_name(channel)
    if cached:
        return cached

    # Trigger a query (if the mixer supports it) so osc_server can pick up feedback.
    mt = (mixer_type or 'behringer').lower()
    if mt == 'behringer':
        _send_osc_request(f"/ch/{int(channel):02d}/config/name")
    elif mt in ['allenheath', 'allen_heath', 'sq']:
        _send_osc_request(f"/ch/{int(channel)}/config/name")

    return None

def get_channel_fader(channel, mixer_type='behringer'):
    """Best-effort fader position query.

    Returns cached fader if we have it; otherwise triggers a query request and returns None.
    """
    global _osc_client

    if _osc_client is None:
        return None

    cached = get_cached_fader_position(channel)
    if cached is not None:
        return cached

    mt = (mixer_type or 'behringer').lower()
    if mt == 'behringer':
        _send_osc_request(f"/ch/{int(channel):02d}/mix/fader")
    elif mt in ['allenheath', 'allen_heath', 'sq']:
        _send_osc_request(f"/ch/{int(channel)}/mix/fader")

    return None

def query_all_channels(mixer_type='behringer', max_channels=32):
    """Best-effort query of channel names + fader positions.

    We return whatever we already have cached (from OSC feedback), and we *also* send
    query requests to prompt the mixer to emit feedback.

    Notes:
    - For SQ, this works well when OSC Feedback + Send Fader Positions is enabled.
    - For X32/M32, this may work if the mixer is configured to send OSC feedback to our port.
    - For Yamaha, this is currently placeholder-only (naming/fader feedback varies).
    """
    global _osc_client

    channels = []

    if _osc_client is None:
        for ch in range(1, max_channels + 1):
            channels.append({'channel': ch, 'name': f'Ch {ch:02d}', 'fader': None})
        return channels

    mt = (mixer_type or 'behringer').lower()

    # Kick off best-effort requests
    for ch in range(1, max_channels + 1):
        if mt == 'behringer':
            _send_osc_request(f"/ch/{ch:02d}/config/name")
            _send_osc_request(f"/ch/{ch:02d}/mix/fader")
        elif mt in ['allenheath', 'allen_heath', 'sq']:
            _send_osc_request(f"/ch/{ch}/config/name")
            _send_osc_request(f"/ch/{ch}/mix/fader")

        name = get_cached_channel_name(ch) or f"Ch {ch:02d}"
        fader = get_cached_fader_position(ch)
        channels.append({'channel': ch, 'name': name, 'fader': fader})

    if mt in ['allenheath', 'allen_heath', 'sq']:
        print(f"  📡 Requested OSC feedback (names + faders) for {max_channels} channels from SQ mixer")
        print(f"  ⚠️  SQ requires OSC Feedback + Send Fader Positions enabled")
    elif mt == 'behringer':
        print(f"  📡 Requested OSC feedback (names + faders) for {max_channels} channels from Behringer mixer")
        print(f"  ⚠️  X32/M32 must be configured to send OSC feedback to our listening port")

    return channels

def disconnect_osc():
    """Disconnect from OSC mixer."""
    global _osc_client, _mixer_ip
    _osc_client = None
    _mixer_ip = None
    print("  🔌 OSC Disconnected")
