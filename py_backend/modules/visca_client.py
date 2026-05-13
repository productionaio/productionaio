# Handles PTZ Camera communications via VISCA protocol
from visca_over_ip import Camera
import logging
import threading
import time
from typing import Callable, Dict, Optional, Set, Tuple

logger = logging.getLogger(__name__)

# Global VISCA clients (one per camera)
_visca_clients = {}
_visca_lock = threading.Lock()

# Reconnect support — mirrors the ATEM client pattern in atem_client.py
_visca_registered: Dict[str, Tuple[str, int]] = {}   # { camera_id: (ip, port) }
_visca_reconnecting: Set[str] = set()                # IDs currently in reconnect loop
_visca_notify_fn: Optional[Callable] = None          # callback for VISCA_STATUS events


def set_visca_notify_fn(fn: Callable) -> None:
    """Register a notify callback (e.g. publish_event) for VISCA_STATUS events."""
    global _visca_notify_fn
    _visca_notify_fn = fn


def _emit_visca_status(camera_id: str, status: str) -> None:
    if _visca_notify_fn:
        try:
            _visca_notify_fn('VISCA_STATUS', {'camera_id': camera_id, 'status': status})
        except Exception:
            pass


def _start_visca_reconnect(camera_id: str, camera_ip: str, camera_port: int) -> None:
    """Start a background thread that retries VISCA connection every 5s.

    Exits cleanly when the camera is unregistered (explicit disconnect) or its
    registered IP/port changes (reconfiguration). Idempotent — if a loop is
    already running for this camera_id, this is a no-op.
    """
    with _visca_lock:
        if camera_id in _visca_reconnecting:
            return
        _visca_reconnecting.add(camera_id)

    _emit_visca_status(camera_id, 'reconnecting')

    def _loop():
        while True:
            time.sleep(5)
            with _visca_lock:
                current = _visca_registered.get(camera_id)
                if current != (camera_ip, camera_port):
                    # Unregistered or reconfigured — abandon this loop
                    _visca_reconnecting.discard(camera_id)
                    return
                if camera_id in _visca_clients:
                    # Something else restored the connection
                    _visca_reconnecting.discard(camera_id)
                    return
            logger.debug("VISCA: reconnect attempt for %s at %s:%s",
                         camera_id, camera_ip, camera_port)
            client = None
            try:
                client = Camera(camera_ip, camera_port)
                with _visca_lock:
                    # Re-check registration under the lock before installing
                    if _visca_registered.get(camera_id) != (camera_ip, camera_port):
                        _visca_reconnecting.discard(camera_id)
                        try:
                            client.close_connection()
                        except Exception:
                            pass
                        return
                    _visca_clients[camera_id] = client
                    _visca_reconnecting.discard(camera_id)
                logger.debug("VISCA: reconnected %s", camera_id)
                print(f"  ✅ VISCA: Reconnected {camera_id}", flush=True)
                _emit_visca_status(camera_id, 'connected')
                return
            except Exception as e:
                logger.debug("VISCA: reconnect failed for %s: %s", camera_id, e)
                if client is not None:
                    try:
                        client.close_connection()
                    except Exception:
                        pass

    t = threading.Thread(target=_loop, daemon=True, name=f"visca-reconnect-{camera_id}")
    t.start()


def _handle_visca_drop(camera_id: str) -> None:
    """Mark a camera as dropped and start the background reconnect loop."""
    with _visca_lock:
        client = _visca_clients.pop(camera_id, None)
        ip_port = _visca_registered.get(camera_id)
    if client is not None and not isinstance(client, ViscaSimulator):
        try:
            client.close_connection()
        except Exception:
            pass
    _emit_visca_status(camera_id, 'disconnected')
    if ip_port:
        ip, port = ip_port
        _start_visca_reconnect(camera_id, ip, port)


def _is_connection_error(err: Exception) -> bool:
    msg = str(err).lower()
    return ('onnect' in msg) or ('broken pipe' in msg) or ('reset' in msg)


class ViscaSimulator:
    """Stateful VISCA simulator for demo/testing without hardware."""

    def __init__(self, camera_id, sim_presets=None):
        self.camera_id = camera_id
        self.pan = 0
        self.tilt = 0
        self.zoom = 0
        # Pre-seed presets when provided so demo recalls find something to
        # restore. Keys may arrive as ints or strings depending on JSON path —
        # normalise to ints since the recall API passes int preset IDs.
        self.presets = {}
        if sim_presets:
            for k, v in sim_presets.items():
                try:
                    self.presets[int(k)] = v
                except (TypeError, ValueError):
                    pass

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

    def send_raw(self, cmd_bytes):
        print(f"  📹 VISCA [SIM]: Camera {self.camera_id} raw cmd {' '.join(f'{b:02X}' for b in cmd_bytes)}")

    def set_tracking(self, enabled):
        print(f"  🎯 VISCA [SIM]: Camera {self.camera_id} tracking -> {'ON' if enabled else 'OFF'}")

    def close_connection(self):
        pass


def _should_use_sim(camera_ip):
    ip = (camera_ip or '').strip().lower()
    return ip in {'sim', 'simulator', 'localhost'}


def initialize_visca_connection(camera_id, camera_ip, camera_port=52381, sim_presets=None):
    """
    Initialize VISCA connection to PTZ camera (or simulator).

    Simulator is enabled when camera_ip is 'SIM', 'SIMULATOR', or 'localhost'.

    Args:
        camera_id (str): Unique identifier for this camera
        camera_ip (str): IP address of the PTZ camera
        camera_port (int): VISCA-over-IP port (default 52381)
        sim_presets (dict, optional): Pre-seed preset positions for the
            simulator — { preset_id: {pan, tilt, zoom} }. Ignored for real HW.

    Returns:
        bool: True if connection successful
    """
    global _visca_clients

    if _should_use_sim(camera_ip):
        with _visca_lock:
            _visca_clients[camera_id] = ViscaSimulator(camera_id, sim_presets=sim_presets)
            print(f"  ✅ VISCA Simulator connected for camera {camera_id}")
            return True

    try:
        with _visca_lock:
            client = Camera(camera_ip, camera_port)
            _visca_clients[camera_id] = client
            _visca_registered[camera_id] = (camera_ip, camera_port)
            print(f"  ✅ VISCA Connected to camera {camera_id} at {camera_ip}:{camera_port}")
            return True
    except Exception as e:
        # Register so the reconnect loop knows the IP, then start retrying
        with _visca_lock:
            _visca_registered[camera_id] = (camera_ip, camera_port)
        print(f"  ❌ VISCA Connection failed for {camera_id}: {e} — will retry every 5s")
        _start_visca_reconnect(camera_id, camera_ip, camera_port)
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
        # Mark camera as disconnected on socket/connection errors and start reconnect loop
        if _is_connection_error(e):
            with _visca_lock:
                client = _visca_clients.get(camera_id)
                is_sim = isinstance(client, ViscaSimulator) if client else False
            if not is_sim:
                print(f"  ⚠️  VISCA: Camera {camera_id} dropped — starting reconnect loop", flush=True)
                _handle_visca_drop(camera_id)
        return False

def send_raw_visca(camera_id, cmd_bytes):
    """Send raw VISCA bytes to a camera or simulator."""
    global _visca_clients
    if camera_id not in _visca_clients:
        print(f"  ⚠️  VISCA: Camera {camera_id} not connected. Raw cmd (simulated)")
        return False
    client = _visca_clients[camera_id]
    if isinstance(client, ViscaSimulator):
        client.send_raw(cmd_bytes)
        return True
    try:
        # visca_over_ip Camera exposes the underlying socket as .conn
        conn = getattr(client, 'conn', None)
        if conn is not None:
            raw_sock = getattr(conn, 'socket', conn)
            raw_sock.send(cmd_bytes)
            print(f"  📹 VISCA: Camera {camera_id} raw {' '.join(f'{b:02X}' for b in cmd_bytes)}")
            return True
        print(f"  ⚠️  VISCA: No socket found for camera {camera_id}")
        return False
    except Exception as e:
        print(f"  ❌ VISCA raw send error for {camera_id}: {e}")
        return False


def send_visca_focus_command(camera_id, mode=None, direction=None, speed=4):
    """
    Drive PTZ focus. Supported modes/directions:
      - mode='auto'        -> AF on (81 01 04 38 02 FF)
      - mode='manual_lock' -> AF off / manual lock (81 01 04 38 03 FF)
      - mode='one_push'    -> AF one-push trigger (81 01 04 18 01 FF)
      - direction='near'   -> manual focus near at speed (1..7)
      - direction='far'    -> manual focus far at speed (1..7)
      - direction='stop'   -> halt manual focus drive
    """
    global _visca_clients
    if camera_id not in _visca_clients:
        print(f"  ⚠️  VISCA: Camera {camera_id} not connected. FOCUS (simulated)")
        return False

    try:
        client = _visca_clients[camera_id]

        if mode == 'auto':
            # AF on: 81 01 04 38 02 FF
            if isinstance(client, ViscaSimulator):
                client.set_focus_mode('auto')
            else:
                send_raw_visca(camera_id, bytes([0x81, 0x01, 0x04, 0x38, 0x02, 0xFF]))
            print(f"  🔍 VISCA: Camera {camera_id} focus AF ON")
            return True

        if mode == 'manual_lock':
            # Manual lock: 81 01 04 38 03 FF
            if isinstance(client, ViscaSimulator):
                client.set_focus_mode('manual')
            else:
                send_raw_visca(camera_id, bytes([0x81, 0x01, 0x04, 0x38, 0x03, 0xFF]))
            print(f"  🔍 VISCA: Camera {camera_id} focus MANUAL LOCK")
            return True

        if mode == 'one_push':
            # AF one-push trigger: 81 01 04 18 01 FF
            if isinstance(client, ViscaSimulator):
                client.set_focus_mode('one_push')
            else:
                send_raw_visca(camera_id, bytes([0x81, 0x01, 0x04, 0x18, 0x01, 0xFF]))
            print(f"  🔍 VISCA: Camera {camera_id} focus ONE-PUSH AF")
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


def send_visca_tracking_command(camera_id, enabled):
    """
    Send PTZ auto-tracking on/off command.
    Uses PTZOptics common pattern: 81 01 04 3F 01 [01=on / 00=off] FF
    Cameras that don't support this command will silently ignore it.
    """
    global _visca_clients
    if camera_id not in _visca_clients:
        print(f"  ⚠️  VISCA: Camera {camera_id} not connected. TRACKING (simulated)")
        return False
    client = _visca_clients[camera_id]
    if isinstance(client, ViscaSimulator):
        client.set_tracking(enabled)
        return True
    try:
        cmd = bytes([0x81, 0x01, 0x04, 0x3F, 0x01, 0x01 if enabled else 0x00, 0xFF])
        return send_raw_visca(camera_id, cmd)
    except Exception as e:
        print(f"  ❌ VISCA Tracking Error for {camera_id}: {e}")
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
        # Include cameras registered but currently reconnecting
        for cam_id in _visca_reconnecting:
            if cam_id not in statuses:
                statuses[cam_id] = {"status": "reconnecting", "sim": False}
    return statuses


def disconnect_visca(camera_id=None):
    """
    Disconnect VISCA camera(s) — also cancels any pending reconnect loop.

    Args:
        camera_id (str, optional): Specific camera to disconnect, or None for all
    """
    global _visca_clients

    with _visca_lock:
        if camera_id:
            _visca_registered.pop(camera_id, None)
            _visca_reconnecting.discard(camera_id)
            if camera_id in _visca_clients:
                try:
                    _visca_clients[camera_id].close_connection()
                except Exception:
                    pass
                del _visca_clients[camera_id]
                print(f"  🔌 VISCA Disconnected: {camera_id}")
        else:
            _visca_registered.clear()
            _visca_reconnecting.clear()
            for cam_id, client in list(_visca_clients.items()):
                try:
                    client.close_connection()
                except Exception:
                    pass
            _visca_clients.clear()
            print("  🔌 VISCA Disconnected: All cameras")
