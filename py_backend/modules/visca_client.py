# Handles PTZ Camera communications via VISCA protocol
from visca_over_ip import Camera
import threading
import time
from typing import Callable, Optional, Set, Tuple

# Global VISCA clients (one per camera)
_visca_clients = {}
_visca_lock = threading.Lock()

# Reconnect support
_visca_registered: dict = {}            # { camera_id: (camera_ip, camera_port) } — survives drops
_visca_reconnecting: Set[str] = set()   # IDs currently in reconnect loop
_visca_notify_fn: Optional[Callable] = None  # callback for VISCA_STATUS events


def set_visca_notify_fn(fn: Callable) -> None:
    global _visca_notify_fn
    _visca_notify_fn = fn


def _emit_visca_status(camera_id: str, status: str) -> None:
    if _visca_notify_fn:
        try:
            _visca_notify_fn('VISCA_STATUS', {'camera_id': camera_id, 'status': status})
        except Exception:
            pass


def _is_connection_error(exc: BaseException) -> bool:
    if isinstance(exc, (ConnectionResetError, ConnectionAbortedError, ConnectionRefusedError, BrokenPipeError, TimeoutError)):
        return True
    if isinstance(exc, OSError):
        return True
    msg = str(exc).lower()
    return ('onnect' in msg) or ('broken pipe' in msg) or ('reset' in msg) or ('timed out' in msg) or ('timeout' in msg) or ('unreachable' in msg)


def _start_visca_reconnect(camera_id: str, camera_ip: str, camera_port: int) -> None:
    """Start a background thread that retries VISCA connection every 5s."""
    with _visca_lock:
        if camera_id in _visca_reconnecting:
            return  # Already retrying
        _visca_reconnecting.add(camera_id)

    _emit_visca_status(camera_id, 'reconnecting')

    def _loop():
        while True:
            time.sleep(5)
            with _visca_lock:
                # User explicitly disconnected — stop trying
                if camera_id not in _visca_registered:
                    _visca_reconnecting.discard(camera_id)
                    return
                # Already reconnected by another path
                if camera_id in _visca_clients:
                    _visca_reconnecting.discard(camera_id)
                    return
            print(f"  🔄 VISCA: Reconnecting {camera_id} at {camera_ip}:{camera_port}...", flush=True)
            client = None
            try:
                client = Camera(camera_ip, camera_port)
                # Probe with a benign no-op — pantilt(0,0) requires the camera
                # to ACK, so a missing/offline camera surfaces here as an
                # exception rather than letting us flap to "connected" only
                # to fail on the first real command.
                client.pantilt(pan_speed=0, tilt_speed=0)
            except Exception as e:
                print(f"  ❌ VISCA: Reconnect failed for {camera_id}: {e}", flush=True)
                if client is not None:
                    try:
                        client.close_connection()
                    except Exception:
                        pass
                continue

            with _visca_lock:
                # User disconnected during the probe — clean up the new socket
                if camera_id not in _visca_registered:
                    try:
                        client.close_connection()
                    except Exception:
                        pass
                    _visca_reconnecting.discard(camera_id)
                    return
                _visca_clients[camera_id] = client
                _visca_reconnecting.discard(camera_id)
            print(f"  ✅ VISCA: Reconnected {camera_id}", flush=True)
            _emit_visca_status(camera_id, 'connected')
            return

    t = threading.Thread(target=_loop, daemon=True, name=f"visca-reconnect-{camera_id}")
    t.start()


def _handle_connection_drop(camera_id: str) -> None:
    """Tear down a dead client and kick off the background reconnect loop."""
    ip_port: Optional[Tuple[str, int]] = None
    with _visca_lock:
        client = _visca_clients.pop(camera_id, None)
        if client is not None and not isinstance(client, ViscaSimulator):
            ip_port = _visca_registered.get(camera_id)
        if client is not None:
            try:
                client.close_connection()
            except Exception:
                pass
    if ip_port is None:
        return
    _emit_visca_status(camera_id, 'disconnected')
    print(f"  ⚠️  VISCA: Camera {camera_id} dropped — starting background reconnect", flush=True)
    _start_visca_reconnect(camera_id, ip_port[0], ip_port[1])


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

    def send_raw(self, cmd_bytes):
        print(f"  📹 VISCA [SIM]: Camera {self.camera_id} raw cmd {' '.join(f'{b:02X}' for b in cmd_bytes)}")

    def set_tracking(self, enabled):
        print(f"  🎯 VISCA [SIM]: Camera {self.camera_id} tracking -> {'ON' if enabled else 'OFF'}")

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
            # Don't register simulators for reconnect — they never drop.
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
        print(f"  ❌ VISCA Connection failed for {camera_id}: {e}")
        # Register so the background reconnect loop can keep trying.
        with _visca_lock:
            _visca_registered[camera_id] = (camera_ip, camera_port)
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
        if _is_connection_error(e):
            _handle_connection_drop(camera_id)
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
        if _is_connection_error(e):
            _handle_connection_drop(camera_id)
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
        if _is_connection_error(e):
            _handle_connection_drop(camera_id)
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
        if _is_connection_error(e):
            _handle_connection_drop(camera_id)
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
        # Cameras registered but not currently connected are reconnecting in
        # the background (or pending the first attempt).
        for cam_id in _visca_registered:
            if cam_id not in statuses:
                statuses[cam_id] = {"status": "reconnecting", "sim": False}
    return statuses


def disconnect_visca(camera_id=None):
    """
    Disconnect VISCA camera(s) — clears registration so the background
    reconnect loop exits cleanly.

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
