# Handles PTZ Camera communications via VISCA protocol
from visca_over_ip import Camera
import threading

# Global VISCA clients (one per camera)
_visca_clients = {}
_visca_lock = threading.Lock()


class ViscaSimulator:
    """Stateful VISCA simulator for demo/testing without hardware."""

    def __init__(self, camera_id):
        self.camera_id = camera_id
        self.pan = 0
        self.tilt = 0
        self.zoom = 0
        self.presets = {}

    def pantilt(self, pan_speed, tilt_speed):
        self.pan = pan_speed
        self.tilt = tilt_speed
        if pan_speed == 0 and tilt_speed == 0:
            print(f"  📹 VISCA [SIM]: Camera {self.camera_id} STOP")
        else:
            print(f"  📹 VISCA [SIM]: Camera {self.camera_id} pan={pan_speed} tilt={tilt_speed}")

    def zoom(self, speed):
        self.zoom = speed
        direction = "IN" if speed > 0 else "OUT" if speed < 0 else "STOP"
        print(f"  📹 VISCA [SIM]: Camera {self.camera_id} ZOOM {direction} speed={abs(speed)}")

    def save_preset(self, preset_id):
        self.presets[preset_id] = {'pan': self.pan, 'tilt': self.tilt, 'zoom': self.zoom}
        print(f"  💾 VISCA [SIM]: Camera {self.camera_id} stored preset {preset_id}")

    def recall_preset(self, preset_id):
        if preset_id in self.presets:
            p = self.presets[preset_id]
            self.pan = p['pan']
            self.tilt = p['tilt']
            self.zoom = p['zoom']
        print(f"  📍 VISCA [SIM]: Camera {self.camera_id} recalled preset {preset_id}")

    def set_focus_mode(self, mode):
        print(f"  🔍 VISCA [SIM]: Camera {self.camera_id} focus mode -> {mode}")

    def manual_focus(self, speed):
        print(f"  🔍 VISCA [SIM]: Camera {self.camera_id} manual focus speed={speed}")

    def close_connection(self):
        pass


def _should_use_sim(camera_ip):
    ip = (camera_ip or '').strip().lower()
    return ip in {'sim', 'simulator', 'localhost'}


def initialize_visca_connection(camera_id, camera_ip, camera_port=52381):
    """
    Initialize VISCA connection to PTZ camera (or simulator).

    Simulator is enabled when camera_ip is 'SIM', 'SIMULATOR', or 'localhost'.

    Args:
        camera_id (str): Unique identifier for this camera
        camera_ip (str): IP address of the PTZ camera
        camera_port (int): VISCA-over-IP port (default 52381)

    Returns:
        bool: True if connection successful
    """
    global _visca_clients

    if _should_use_sim(camera_ip):
        with _visca_lock:
            _visca_clients[camera_id] = ViscaSimulator(camera_id)
            print(f"  ✅ VISCA Simulator connected for camera {camera_id}")
            return True

    try:
        with _visca_lock:
            client = Camera(camera_ip, camera_port)
            _visca_clients[camera_id] = client
            print(f"  ✅ VISCA Connected to camera {camera_id} at {camera_ip}:{camera_port}")
            return True
    except Exception as e:
        print(f"  ❌ VISCA Connection failed for {camera_id}: {e}")
        return False

def send_visca_command(camera_id, direction, speed=5, pan_speed=None, tilt_speed=None,
                       pan_direction=None, tilt_direction=None):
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

        direction_lower = direction.lower()

        # visca_over_ip pantilt(pan_speed, tilt_speed):
        #   pan_speed: -24 to 24 — negative = left, positive = right
        #   tilt_speed: -24 to 24 — negative = down, positive = up

        if direction_lower == 'stop':
            client.pantilt(pan_speed=0, tilt_speed=0)
            client.zoom(0)
            print(f"  📹 VISCA: Camera {camera_id} STOP")

        elif direction_lower == 'zoom_stop':
            client.zoom(0)
            print(f"  📹 VISCA: Camera {camera_id} ZOOM STOP")

        elif direction_lower == 'left':
            pan_val = max(1, min(24, pan))
            client.pantilt(pan_speed=-pan_val, tilt_speed=0)
            print(f"  📹 VISCA: Camera {camera_id} LEFT at speed {pan_val}")

        elif direction_lower == 'right':
            pan_val = max(1, min(24, pan))
            client.pantilt(pan_speed=pan_val, tilt_speed=0)
            print(f"  📹 VISCA: Camera {camera_id} RIGHT at speed {pan_val}")

        elif direction_lower == 'up':
            tilt_val = max(1, min(24, tilt))
            client.pantilt(pan_speed=0, tilt_speed=tilt_val)
            print(f"  📹 VISCA: Camera {camera_id} UP at speed {tilt_val}")

        elif direction_lower == 'down':
            tilt_val = max(1, min(24, tilt))
            client.pantilt(pan_speed=0, tilt_speed=-tilt_val)
            print(f"  📹 VISCA: Camera {camera_id} DOWN at speed {tilt_val}")

        elif direction_lower == 'pantilt':
            # Combined pan+tilt for diagonal movement
            pan_val = max(1, min(24, pan))
            tilt_val = max(1, min(24, tilt))
            p = -pan_val if pan_direction == 'left' else pan_val if pan_direction == 'right' else 0
            t = tilt_val if tilt_direction == 'up' else -tilt_val if tilt_direction == 'down' else 0
            client.pantilt(pan_speed=p, tilt_speed=t)
            print(f"  📹 VISCA: Camera {camera_id} PANTILT pan={p} tilt={t}")

        elif direction_lower == 'zoom_in':
            zoom_val = max(1, min(7, speed))
            client.zoom(zoom_val)
            print(f"  📹 VISCA: Camera {camera_id} ZOOM IN at speed {zoom_val}")

        elif direction_lower == 'zoom_out':
            zoom_val = max(1, min(7, speed))
            client.zoom(-zoom_val)
            print(f"  📹 VISCA: Camera {camera_id} ZOOM OUT at speed {zoom_val}")

        else:
            print(f"  ⚠️  VISCA: Unknown direction '{direction}'")
            return False

        return True
        
    except Exception as e:
        print(f"  ❌ VISCA Error for {camera_id}: {e}")
        # Mark camera as disconnected on socket/connection errors
        if 'onnect' in str(e).lower() or 'broken pipe' in str(e).lower() or 'reset' in str(e).lower():
            with _visca_lock:
                if camera_id in _visca_clients and not isinstance(_visca_clients[camera_id], ViscaSimulator):
                    try:
                        _visca_clients[camera_id].close_connection()
                    except Exception:
                        pass
                    del _visca_clients[camera_id]
                    print(f"  ⚠️  VISCA: Camera {camera_id} removed due to connection error", flush=True)
        return False

def send_visca_focus_command(camera_id, mode=None, direction=None, speed=4):
    """
    Drive PTZ focus. Three usage shapes from the UI:
      - mode='auto'                -> set autofocus on
      - direction in {near, far}   -> manual focus at given speed (1..7)
      - direction='stop'           -> halt manual focus drive

    The visca_over_ip Camera maps near as positive speed, far as negative
    (per visca_over_ip 0.5.1 docs). Speed is clamped to 1-7.
    """
    global _visca_clients
    if camera_id not in _visca_clients:
        print(f"  ⚠️  VISCA: Camera {camera_id} not connected. FOCUS (simulated)")
        return False

    try:
        client = _visca_clients[camera_id]

        if mode == 'auto':
            client.set_focus_mode('auto')
            print(f"  🔍 VISCA: Camera {camera_id} focus AUTO")
            return True

        if direction == 'stop':
            try:
                client.manual_focus(0)
            except Exception as e:
                print(f"  ⚠️  VISCA: focus stop failed: {e}")
            print(f"  🔍 VISCA: Camera {camera_id} focus STOP")
            return True

        if direction in ('near', 'far'):
            spd = max(1, min(7, int(speed or 4)))
            # Switch to manual before driving — the camera ignores manual_focus
            # while in auto mode. Best-effort; some cameras auto-switch.
            try:
                client.set_focus_mode('manual')
            except Exception:
                pass
            signed = spd if direction == 'near' else -spd
            client.manual_focus(signed)
            print(f"  🔍 VISCA: Camera {camera_id} focus {direction.upper()} speed={spd}")
            return True

        print(f"  ⚠️  VISCA: focus call without mode/direction (camera_id={camera_id})")
        return False
    except Exception as e:
        print(f"  ❌ VISCA Focus Error for {camera_id}: {e}")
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

def get_status():
    """Return connection status for all cameras."""
    statuses = {}
    with _visca_lock:
        for cam_id, client in _visca_clients.items():
            is_sim = isinstance(client, ViscaSimulator)
            statuses[cam_id] = {
                "status": "connected",
                "sim": is_sim,
            }
    return statuses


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
                except Exception:
                    pass
                del _visca_clients[camera_id]
                print(f"  🔌 VISCA Disconnected: {camera_id}")
        else:
            for cam_id, client in list(_visca_clients.items()):
                try:
                    client.close_connection()
                except Exception:
                    pass
            _visca_clients.clear()
            print("  🔌 VISCA Disconnected: All cameras")
