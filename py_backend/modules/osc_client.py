# Handles Behringer/Yamaha/Allen & Heath Audio Mixer communications via OSC
from pythonosc import udp_client
import json
import math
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
_is_sim = False

# Simulated channel names for demo mode
_SIM_CHANNEL_NAMES = {
    1: 'Pastor', 2: 'Worship', 3: 'Keys L', 4: 'Keys R',
    5: 'Guitar', 6: 'Bass', 7: 'Drums L', 8: 'Drums R',
    9: 'Choir L', 10: 'Choir R', 11: 'Lav 1', 12: 'Lav 2',
    13: 'Handheld', 14: 'Podium', 15: 'Click', 16: 'Tracks L',
    17: 'Tracks R', 18: 'Video L', 19: 'Video R', 20: 'Aux 1',
    21: 'Aux 2', 22: 'FX Send', 23: 'FX Ret L', 24: 'FX Ret R',
    25: 'Mon 1', 26: 'Mon 2', 27: 'Mon 3', 28: 'Mon 4',
    29: 'Stream L', 30: 'Stream R', 31: 'Record L', 32: 'Record R',
}

_SIM_FADER_DEFAULTS = {
    1: 0.75, 2: 0.70, 3: 0.65, 4: 0.65,
    5: 0.60, 6: 0.55, 7: 0.50, 8: 0.50,
}


def _should_use_sim(mixer_ip):
    ip = (mixer_ip or '').strip().lower()
    return ip in {'sim', 'simulator', 'localhost'}


def initialize_osc_connection(mixer_ip, mixer_port=9000, mixer_type='behringer'):
    """Initialize OSC connection to audio mixer (or simulator).

    Simulator is enabled when mixer_ip is 'SIM', 'SIMULATOR', or 'localhost'.

    Args:
        mixer_ip (str): IP address of the audio mixer
        mixer_port (int): OSC port (default 9000 for Behringer X32/M32, 10023 for Yamaha, 9000 for Allen & Heath SQ)
        mixer_type (str): Type of mixer ('behringer', 'yamaha', or 'allenheath')
    """
    global _osc_client, _mixer_ip, _mixer_port, _is_sim

    if _should_use_sim(mixer_ip):
        _is_sim = True
        _mixer_ip = mixer_ip
        _mixer_port = mixer_port
        _osc_client = True  # Truthy sentinel so "is connected" checks pass
        print(f"  ✅ OSC Simulator connected ({mixer_type})")
        return True

    _is_sim = False
    try:
        _osc_client = udp_client.SimpleUDPClient(mixer_ip, mixer_port)
        _mixer_ip = mixer_ip
        _mixer_port = mixer_port

        # Best-effort: enable Behringer X32/M32 "remote" updates.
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
    global _osc_client, _mixer_ip, _is_sim

    if _osc_client is None:
        print(f"  ⚠️  OSC: Not connected. Channel {channel} -> {value:.2f} (simulated)")
        return False

    # Convert linear value (0-1) to dB for display
    if value > 0:
        db_value = 20 * math.log10(value)
    else:
        db_value = -float('inf')

    if _is_sim:
        ch_name = _SIM_CHANNEL_NAMES.get(channel, f'Ch {channel}')
        print(f"  📻 OSC [SIM]: {ch_name} (Ch {channel}) -> {value:.2f} ({db_value:.1f} dB)")
        return True

    try:
        # Behringer X32/M32 OSC paths
        if mixer_type.lower() == 'behringer':
            osc_path = f"/ch/{channel:02d}/mix/fader"
            _osc_client.send_message(osc_path, value)

        # Yamaha QL/CL/TF series OSC paths
        elif mixer_type.lower() == 'yamaha':
            osc_path = f"/ch/{channel:02d}/level/param"
            _osc_client.send_message(osc_path, value)

        # Allen & Heath SQ series OSC paths
        elif mixer_type.lower() in ['allenheath', 'allen_heath', 'sq']:
            osc_path = f"/ch/{channel}/mix/fader"
            _osc_client.send_message(osc_path, value)

        else:
            osc_path = f"/channel/{channel}/fader"
            _osc_client.send_message(osc_path, value)

        print(f"  📻 OSC: {_mixer_ip} Channel {channel} -> {value:.2f} ({db_value:.1f} dB) [{osc_path}]")
        return True

    except Exception as e:
        print(f"  ❌ OSC Error: {e}")
        return False

def send_osc_mute(channel, muted, mixer_type='behringer'):
    """Send mute/unmute command to a Behringer or Yamaha mixer via OSC.

    Args:
        channel (int): Channel number (1-based)
        muted (bool): True to mute, False to unmute
        mixer_type (str): 'behringer' or 'yamaha'

    Returns:
        bool: True if command was sent successfully
    """
    global _osc_client, _mixer_ip, _is_sim

    if _osc_client is None:
        print(f"  ⚠️  OSC: Not connected. Channel {channel} mute -> {muted} (dropped)")
        return False

    if _is_sim:
        state = 'MUTE' if muted else 'UNMUTE'
        ch_name = _SIM_CHANNEL_NAMES.get(channel, f'Ch {channel}')
        print(f"  📻 OSC [SIM]: {ch_name} (Ch {channel}) -> {state}")
        return True

    try:
        mt = (mixer_type or 'behringer').lower()

        if mt == 'behringer':
            # Behringer X32/M32: /ch/XX/mix/on  — 0 = mute, 1 = unmute (ON = not-muted)
            osc_path = f"/ch/{channel:02d}/mix/on"
            osc_value = 0 if muted else 1
            _osc_client.send_message(osc_path, osc_value)

        elif mt == 'yamaha':
            # Yamaha QL/CL/TF: /ch/XX/on  — 0 = mute, 1 = unmute
            osc_path = f"/ch/{channel:02d}/on"
            osc_value = 0 if muted else 1
            _osc_client.send_message(osc_path, osc_value)

        else:
            # Generic fallback
            osc_path = f"/ch/{channel}/mix/on"
            osc_value = 0 if muted else 1
            _osc_client.send_message(osc_path, osc_value)

        state = 'MUTED' if muted else 'UNMUTED'
        print(f"  📻 OSC: {_mixer_ip} Channel {channel} -> {state} [{osc_path} = {osc_value}]")
        return True

    except Exception as e:
        print(f"  ❌ OSC Mute Error: {e}")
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
    In sim mode, returns simulated names immediately.
    """
    global _osc_client, _is_sim

    if _osc_client is None:
        return None

    if _is_sim:
        return _SIM_CHANNEL_NAMES.get(channel, f'Ch {channel:02d}')

    cached = get_cached_channel_name(channel)
    if cached:
        return cached

    mt = (mixer_type or 'behringer').lower()
    if mt == 'behringer':
        _send_osc_request(f"/ch/{int(channel):02d}/config/name")
    elif mt in ['allenheath', 'allen_heath', 'sq']:
        _send_osc_request(f"/ch/{int(channel)}/config/name")

    return None

def get_channel_fader(channel, mixer_type='behringer'):
    """Best-effort fader position query.

    Returns cached fader if we have it; otherwise triggers a query request and returns None.
    In sim mode, returns default fader positions.
    """
    global _osc_client, _is_sim

    if _osc_client is None:
        return None

    if _is_sim:
        return _SIM_FADER_DEFAULTS.get(channel, 0.0)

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

    In sim mode, returns full simulated data immediately.
    Otherwise returns cached data and sends query requests to prompt feedback.
    """
    global _osc_client, _is_sim

    channels = []

    if _osc_client is None:
        for ch in range(1, max_channels + 1):
            channels.append({'channel': ch, 'name': f'Ch {ch:02d}', 'fader': None})
        return channels

    if _is_sim:
        for ch in range(1, max_channels + 1):
            channels.append({
                'channel': ch,
                'name': _SIM_CHANNEL_NAMES.get(ch, f'Ch {ch:02d}'),
                'fader': _SIM_FADER_DEFAULTS.get(ch, 0.0)
            })
        print(f"  📡 [SIM] Returned {max_channels} simulated channels")
        return channels

    mt = (mixer_type or 'behringer').lower()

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
    global _osc_client, _mixer_ip, _is_sim
    _osc_client = None
    _mixer_ip = None
    _is_sim = False
    print("  🔌 OSC Disconnected")


def is_sim_mode():
    """Return True if OSC is running in simulation mode."""
    return _is_sim
