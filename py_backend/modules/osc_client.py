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

def disconnect_osc():
    """Disconnect from OSC mixer."""
    global _osc_client, _mixer_ip
    _osc_client = None
    _mixer_ip = None
    print("  🔌 OSC Disconnected")
