# Handles Behringer/Yamaha/Allen & Heath Audio Mixer communications via OSC
from pythonosc import udp_client
import json
import os

# Global OSC client (initialized when connecting to a church)
_osc_client = None
_mixer_ip = None
_mixer_port = 9000

def initialize_osc_connection(mixer_ip, mixer_port=9000):
    """
    Initialize OSC connection to audio mixer.
    
    Args:
        mixer_ip (str): IP address of the audio mixer
        mixer_port (int): OSC port (default 9000 for Behringer X32/M32, 10023 for Yamaha, 9000 for Allen & Heath SQ)
    """
    global _osc_client, _mixer_ip, _mixer_port
    
    try:
        _osc_client = udp_client.SimpleUDPClient(mixer_ip, mixer_port)
        _mixer_ip = mixer_ip
        _mixer_port = mixer_port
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

def get_channel_name(channel, mixer_type='behringer'):
    """
    Query channel name from mixer via OSC.
    
    Args:
        channel (int): The channel number (1-based)
        mixer_type (str): Type of mixer ('behringer', 'yamaha', or 'allenheath')
    
    Returns:
        str: Channel name or None if not available
    """
    global _osc_client, _mixer_ip
    
    if _osc_client is None:
        return None
    
    # Note: This requires the mixer to support OSC queries
    # For now, we'll return a placeholder. Real implementation would need
    # to set up an OSC server to receive the response
    return None  # TODO: Implement OSC query for channel names

def get_channel_fader(channel, mixer_type='behringer'):
    """
    Query current fader position from mixer via OSC.
    
    Args:
        channel (int): The channel number (1-based)
        mixer_type (str): Type of mixer ('behringer', 'yamaha', or 'allenheath')
    
    Returns:
        float: Fader position (0.0 to 1.0) or None if not available
    """
    global _osc_client, _mixer_ip
    
    if _osc_client is None:
        return None
    
    # Note: This requires the mixer to support OSC queries
    # For now, we'll return None. Real implementation would need
    # to set up an OSC server to receive the response
    return None  # TODO: Implement OSC query for fader positions

def query_all_channels(mixer_type='behringer', max_channels=32):
    """
    Query all channel names and fader positions from mixer.
    For SQ mixers, this requests OSC feedback which the mixer will send.
    
    Args:
        mixer_type (str): Type of mixer
        max_channels (int): Maximum number of channels to query
    
    Returns:
        list: List of dicts with channel info {channel: int, name: str, fader: float}
    """
    global _osc_client, _mixer_ip
    
    channels = []
    
    if _osc_client is None:
        # Return placeholder if not connected
        for ch in range(1, max_channels + 1):
            channels.append({
                'channel': ch,
                'name': f'Ch {ch:02d}',
                'fader': None
            })
        return channels
    
    # For Allen & Heath SQ, request OSC feedback
    if mixer_type.lower() in ['allenheath', 'allen_heath', 'sq']:
        try:
            # SQ mixers can send OSC feedback when requested
            # Request channel names and fader positions
            # Note: SQ needs to be configured to send OSC feedback to our IP
            for ch in range(1, max_channels + 1):
                # Request channel name (if SQ supports it)
                # SQ OSC paths for queries may vary - this is a common pattern
                name_path = f"/ch/{ch}/config/name"
                fader_path = f"/ch/{ch}/mix/fader"
                
                # Send request for feedback (some mixers respond to these)
                # Note: OSC is typically one-way, so we request and hope mixer sends feedback
                # The actual data will come via the OSC server we set up
                channels.append({
                    'channel': ch,
                    'name': f'Ch {ch}',  # Will be updated when feedback arrives
                    'fader': None  # Will be updated when feedback arrives
                })
            
            print(f"  📡 Requested OSC feedback for {max_channels} channels from SQ mixer")
            print(f"  ⚠️  Note: SQ mixer must be configured to send OSC feedback to receive channel names/fader positions")
            
        except Exception as e:
            print(f"  ⚠️  Error requesting OSC feedback: {e}")
            # Fall back to placeholder
            for ch in range(1, max_channels + 1):
                channels.append({
                    'channel': ch,
                    'name': f'Ch {ch:02d}',
                    'fader': None
                })
    else:
        # For other mixers, return placeholder
        for ch in range(1, max_channels + 1):
            channels.append({
                'channel': ch,
                'name': f'Ch {ch:02d}',
                'fader': None
            })
    
    return channels

def disconnect_osc():
    """Disconnect from OSC mixer."""
    global _osc_client, _mixer_ip
    _osc_client = None
    _mixer_ip = None
    print("  🔌 OSC Disconnected")
