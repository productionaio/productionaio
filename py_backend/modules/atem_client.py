# Handles Video Switcher communications (Blackmagic ATEM)
from PyATEMMax import ATEMMax
import threading

# Global ATEM clients
_atem_clients = {}
_atem_lock = threading.Lock()

def initialize_atem_connection(atem_id, atem_ip):
    """
    Initialize connection to ATEM video switcher.
    
    Args:
        atem_id (str): Unique identifier for this ATEM
        atem_ip (str): IP address of the ATEM switcher
    
    Returns:
        bool: True if connection successful
    """
    global _atem_clients
    
    try:
        with _atem_lock:
            switcher = ATEMMax(atem_ip)
            switcher.connect()
            _atem_clients[atem_id] = switcher
            print(f"  ✅ ATEM Connected to {atem_id} at {atem_ip}")
            return True
    except Exception as e:
        print(f"  ❌ ATEM Connection failed for {atem_id}: {e}")
        return False

def send_atem_command(atem_id, command_type, data):
    """
    Sends a command to ATEM video switcher.
    
    Args:
        atem_id (str): ATEM identifier
        command_type (str): Type of command ('program', 'preview', 'cut', 'auto', 'fade')
        data (dict): Command data (e.g., {'input': 1, 'me': 0})
    """
    global _atem_clients
    
    if atem_id not in _atem_clients:
        print(f"  ⚠️  ATEM: {atem_id} not connected. {command_type} (simulated)")
        return False
    
    try:
        switcher = _atem_clients[atem_id]
        me = data.get('me', 0)  # Mix Effect bus (0 or 1)
        input_num = data.get('input', 1)
        
        if command_type == 'program':
            switcher.setProgramInputVideoSource(me, input_num)
            print(f"  🎬 ATEM: {atem_id} Program ME{me} -> Input {input_num}")
        
        elif command_type == 'preview':
            switcher.setPreviewInputVideoSource(me, input_num)
            print(f"  👁️  ATEM: {atem_id} Preview ME{me} -> Input {input_num}")
        
        elif command_type == 'cut':
            switcher.execCutME(me)
            print(f"  ✂️  ATEM: {atem_id} CUT on ME{me}")
        
        elif command_type == 'auto':
            switcher.execAutoME(me)
            print(f"  ⚡ ATEM: {atem_id} AUTO on ME{me}")
        
        elif command_type == 'fade':
            rate = data.get('rate', 25)  # Frames (1-250)
            switcher.setTransitionRate(me, rate)
            switcher.execAutoME(me)
            print(f"  🎭 ATEM: {atem_id} FADE on ME{me} at rate {rate}")
        
        else:
            print(f"  ⚠️  ATEM: Unknown command type '{command_type}'")
            return False
        
        return True
        
    except Exception as e:
        print(f"  ❌ ATEM Error for {atem_id}: {e}")
        return False

def disconnect_atem(atem_id=None):
    """
    Disconnect ATEM switcher(s).
    
    Args:
        atem_id (str, optional): Specific ATEM to disconnect, or None for all
    """
    global _atem_clients
    
    with _atem_lock:
        if atem_id:
            if atem_id in _atem_clients:
                try:
                    _atem_clients[atem_id].disconnect()
                except:
                    pass
                del _atem_clients[atem_id]
                print(f"  🔌 ATEM Disconnected: {atem_id}")
        else:
            for atem_id_key, switcher in list(_atem_clients.items()):
                try:
                    switcher.disconnect()
                except:
                    pass
            _atem_clients.clear()
            print("  🔌 ATEM Disconnected: All switchers")
