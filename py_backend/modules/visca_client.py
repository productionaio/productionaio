# Handles PTZ Camera communications via VISCA protocol
from visca_over_ip import Camera
import threading

# Global VISCA clients (one per camera)
_visca_clients = {}
_visca_lock = threading.Lock()

def initialize_visca_connection(camera_id, camera_ip, camera_port=52381):
    """
    Initialize VISCA connection to PTZ camera.
    
    Args:
        camera_id (str): Unique identifier for this camera
        camera_ip (str): IP address of the PTZ camera
        camera_port (int): VISCA-over-IP port (default 52381)
    
    Returns:
        bool: True if connection successful
    """
    global _visca_clients
    
    try:
        with _visca_lock:
            client = Camera(camera_ip, camera_port)
            _visca_clients[camera_id] = client
            print(f"  ✅ VISCA Connected to camera {camera_id} at {camera_ip}:{camera_port}")
            return True
    except Exception as e:
        print(f"  ❌ VISCA Connection failed for {camera_id}: {e}")
        return False

def send_visca_command(camera_id, direction, speed=5, pan_speed=None, tilt_speed=None):
    """
    Sends a VISCA command to control PTZ camera movement.
    
    Args:
        camera_id (str): Camera identifier
        direction (str): Movement direction ('left', 'right', 'up', 'down', 'stop', 'zoom_in', 'zoom_out')
        speed (int): Movement speed (1-7, default 5) - used if pan_speed/tilt_speed not specified
        pan_speed (int): Pan speed (1-24, optional)
        tilt_speed (int): Tilt speed (1-24, optional)
    """
    global _visca_clients
    
    if camera_id not in _visca_clients:
        print(f"  ⚠️  VISCA: Camera {camera_id} not connected. {direction.upper()} (simulated)")
        return False
    
    try:
        client = _visca_clients[camera_id]
        
        # Use provided speeds or default
        pan = pan_speed if pan_speed is not None else speed
        tilt = tilt_speed if tilt_speed is not None else speed
        
        # Normalize speed to VISCA range
        # Pan/tilt: -24 to 24 (negative = right/down, positive = left/up, 0 = stop)
        # Zoom: -7 to 7 (negative = zoom out, positive = zoom in, 0 = stop)
        pan_normalized = max(-24, min(24, pan))
        tilt_normalized = max(-24, min(24, tilt))
        zoom_speed_normalized = max(-7, min(7, speed))
        
        direction_lower = direction.lower()
        
        if direction_lower == 'stop':
            # Stop pan/tilt by sending 0 speeds
            client.pantilt(0, 0)
            print(f"  📹 VISCA: Camera {camera_id} STOP")
        
        elif direction_lower == 'left':
            # Left pan: positive pan speed
            pan_val = max(1, min(24, pan))
            client.pantilt(pan_val, 0)
            print(f"  📹 VISCA: Camera {camera_id} LEFT at speed {pan_val}")
        
        elif direction_lower == 'right':
            # Right pan: negative pan speed
            pan_val = max(-24, min(-1, -pan))
            client.pantilt(pan_val, 0)
            print(f"  📹 VISCA: Camera {camera_id} RIGHT at speed {abs(pan_val)}")
        
        elif direction_lower == 'up':
            # Up tilt: positive tilt speed
            tilt_val = max(1, min(24, tilt))
            client.pantilt(0, tilt_val)
            print(f"  📹 VISCA: Camera {camera_id} UP at speed {tilt_val}")
        
        elif direction_lower == 'down':
            # Down tilt: negative tilt speed
            tilt_val = max(-24, min(-1, -tilt))
            client.pantilt(0, tilt_val)
            print(f"  📹 VISCA: Camera {camera_id} DOWN at speed {abs(tilt_val)}")
        
        elif direction_lower == 'zoom_in':
            # Zoom in: positive zoom speed
            zoom_val = max(1, min(7, speed))
            client.zoom(zoom_val)
            print(f"  📹 VISCA: Camera {camera_id} ZOOM IN at speed {zoom_val}")
        
        elif direction_lower == 'zoom_out':
            # Zoom out: negative zoom speed
            zoom_val = max(-7, min(-1, -speed))
            client.zoom(zoom_val)
            print(f"  📹 VISCA: Camera {camera_id} ZOOM OUT at speed {abs(zoom_val)}")
        
        else:
            print(f"  ⚠️  VISCA: Unknown direction '{direction}'")
            return False
        
        return True
        
    except Exception as e:
        print(f"  ❌ VISCA Error for {camera_id}: {e}")
        return False

def store_preset(camera_id, preset_id):
    """
    Store current PTZ position as a preset.
    
    Args:
        camera_id (str): Camera identifier
        preset_id (int): Preset number (typically 0-127)
    """
    global _visca_clients
    
    if camera_id not in _visca_clients:
        print(f"  ⚠️  VISCA: Camera {camera_id} not connected. Store preset {preset_id} (simulated)")
        return False
    
    try:
        client = _visca_clients[camera_id]
        client.save_preset(preset_id)
        print(f"  💾 VISCA: Camera {camera_id} stored preset {preset_id}")
        return True
    except Exception as e:
        print(f"  ❌ VISCA Error storing preset for {camera_id}: {e}")
        return False

def recall_preset(camera_id, preset_id):
    """
    Recall a stored PTZ preset.
    
    Args:
        camera_id (str): Camera identifier
        preset_id (int): Preset number (typically 0-127)
    """
    global _visca_clients
    
    if camera_id not in _visca_clients:
        print(f"  ⚠️  VISCA: Camera {camera_id} not connected. Recall preset {preset_id} (simulated)")
        return False
    
    try:
        client = _visca_clients[camera_id]
        client.recall_preset(preset_id)
        print(f"  📍 VISCA: Camera {camera_id} recalled preset {preset_id}")
        return True
    except Exception as e:
        print(f"  ❌ VISCA Error recalling preset for {camera_id}: {e}")
        return False

def disconnect_visca(camera_id=None):
    """
    Disconnect VISCA camera(s).
    
    Args:
        camera_id (str, optional): Specific camera to disconnect, or None for all
    """
    global _visca_clients
    
    with _visca_lock:
        if camera_id:
            if camera_id in _visca_clients:
                try:
                    _visca_clients[camera_id].close_connection()
                except:
                    pass
                del _visca_clients[camera_id]
                print(f"  🔌 VISCA Disconnected: {camera_id}")
        else:
            for cam_id, client in list(_visca_clients.items()):
                try:
                    client.close_connection()
                except:
                    pass
            _visca_clients.clear()
            print("  🔌 VISCA Disconnected: All cameras")
