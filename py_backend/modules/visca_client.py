# Handles PTZ Camera communications via VISCA protocol
from visca_over_ip import Camera
import functools
import json
import logging
import os
import threading
import time
from typing import Callable, Dict, List, Optional, Set, Tuple

from modules import visca_brands
from modules.visca_brands import BRAND_GENERIC, BrandProfile

logger = logging.getLogger(__name__)

# Global VISCA clients (one per camera)
_visca_clients = {}
_visca_lock = threading.Lock()

# One reentrant lock per camera around every public send. ``visca_over_ip``'s
# Camera bumps its sequence number, sends, then blocks reading acks off the
# shared UDP socket. Operator moves (ZMQ REP thread) and autotrack (arbiter
# thread) running that concurrently on one camera can consume each other's
# acks or reuse a sequence number. Different cameras never contend. Reentrant
# because the tracking helpers fall through to send_raw_visca.
_camera_send_locks: Dict[str, threading.RLock] = {}


def _camera_send_lock(camera_id: str) -> threading.RLock:
    with _visca_lock:
        lock = _camera_send_locks.get(camera_id)
        if lock is None:
            lock = _camera_send_locks[camera_id] = threading.RLock()
        return lock


def _serialized_per_camera(fn):
    """Run ``fn(camera_id, ...)`` holding that camera's send lock."""
    @functools.wraps(fn)
    def wrapper(camera_id, *args, **kwargs):
        with _camera_send_lock(camera_id):
            return fn(camera_id, *args, **kwargs)
    return wrapper

# Per-camera brand tag, set at connect time from the saved profile. Cameras
# connected before this field existed — or with no brand chosen — resolve to
# the generic profile, which sends exactly the frames PAIO always sent.
_visca_brands: Dict[str, str] = {}


def set_camera_brand(camera_id: str, brand: Optional[str]) -> str:
    """Record the brand tag for a camera. Returns the normalized tag."""
    tag = visca_brands.normalize(brand)
    with _visca_lock:
        _visca_brands[camera_id] = tag
    return tag


def get_camera_brand(camera_id: str) -> str:
    """Brand tag for a camera, or 'generic' if none was recorded."""
    with _visca_lock:
        return _visca_brands.get(camera_id, BRAND_GENERIC)


def brand_profile(camera_id: str) -> BrandProfile:
    """Resolve the dialect profile driving this camera's frames."""
    return visca_brands.get_profile(get_camera_brand(camera_id))

# Per-camera set of preset slots that have been saved via this app. VISCA
# doesn't expose an inquiry for "which slots have a stored position", so we
# track it ourselves on every store_preset() call. Persisted to disk so the
# set survives backend restarts (the actual positions live in the camera's
# non-volatile memory, so the saved set should outlive any single session).
_saved_presets: Dict[str, Set[int]] = {}
_saved_presets_lock = threading.Lock()


def _saved_presets_path() -> str:
    """Resolve the on-disk file that mirrors _saved_presets."""
    data_dir = os.environ.get('PAIO_DATA_DIR') or os.path.dirname(os.path.abspath(__file__))
    return os.path.join(data_dir, 'visca_saved_presets.json')


def _load_saved_presets() -> None:
    """Hydrate _saved_presets from disk. Called once at module init."""
    global _saved_presets
    path = _saved_presets_path()
    try:
        if not os.path.exists(path):
            return
        with open(path, 'r') as f:
            raw = json.load(f) or {}
        with _saved_presets_lock:
            _saved_presets = {
                str(cam_id): {int(p) for p in (slots or [])}
                for cam_id, slots in raw.items()
            }
    except Exception as e:
        logger.warning("VISCA: failed to load saved-presets state: %s", e)


def _persist_saved_presets() -> None:
    """Write _saved_presets back to disk. Caller must NOT hold the lock."""
    path = _saved_presets_path()
    try:
        with _saved_presets_lock:
            serialisable = {cam_id: sorted(slots) for cam_id, slots in _saved_presets.items()}
        tmp = path + '.tmp'
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(tmp, 'w') as f:
            json.dump(serialisable, f, indent=2)
        os.replace(tmp, path)
    except Exception as e:
        logger.warning("VISCA: failed to persist saved-presets state: %s", e)


def _mark_preset_saved(camera_id: str, preset_id: int) -> None:
    with _saved_presets_lock:
        _saved_presets.setdefault(camera_id, set()).add(int(preset_id))
    _persist_saved_presets()


def get_saved_presets(camera_id: str) -> List[int]:
    """Return the sorted list of preset slot IDs known to be saved on this camera."""
    with _saved_presets_lock:
        slots = _saved_presets.get(camera_id, set())
        return sorted(slots)


def clear_saved_preset(camera_id: str, preset_id: int) -> None:
    """Remove a preset slot from the saved set (e.g. when the user deletes it)."""
    with _saved_presets_lock:
        slots = _saved_presets.get(camera_id)
        if slots and int(preset_id) in slots:
            slots.discard(int(preset_id))
        else:
            return
    _persist_saved_presets()


# Hydrate on import so the first GET_PRESETS query returns persisted state.
_load_saved_presets()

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

    def set_preset_speed(self, speed):
        print(f"  📍 VISCA [SIM]: Camera {self.camera_id} preset speed -> {speed}")

    def set_focus_mode(self, mode):
        print(f"  🔍 VISCA [SIM]: Camera {self.camera_id} focus mode -> {mode}")

    def manual_focus(self, speed):
        print(f"  🔍 VISCA [SIM]: Camera {self.camera_id} manual focus speed={speed}")

    def send_raw(self, cmd_bytes):
        print(f"  📹 VISCA [SIM]: Camera {self.camera_id} raw cmd {' '.join(f'{b:02X}' for b in cmd_bytes)}")

    def set_tracking(self, enabled):
        print(f"  🎯 VISCA [SIM]: Camera {self.camera_id} tracking -> {'ON' if enabled else 'OFF'}")

    def set_tracking_option(self, option, value):
        print(f"  🎯 VISCA [SIM]: Camera {self.camera_id} tracking {option} -> {value}")

    def close_connection(self):
        pass


def _should_use_sim(camera_ip):
    ip = (camera_ip or '').strip().lower()
    return ip in {'sim', 'simulator', 'localhost'}


def initialize_visca_connection(camera_id, camera_ip, camera_port=52381, brand=None):
    """
    Initialize VISCA connection to PTZ camera (or simulator).

    Simulator is enabled when camera_ip is 'SIM', 'SIMULATOR', or 'localhost'.

    Args:
        camera_id (str): Unique identifier for this camera
        camera_ip (str): IP address of the PTZ camera
        camera_port (int): VISCA-over-IP port (default 52381)
        brand (str): Camera brand tag (see modules.visca_brands). Absent or
            unrecognised values resolve to 'generic', which behaves exactly as
            this client did before brand tags existed.

    Returns:
        bool: True if connection successful
    """
    global _visca_clients

    tag = set_camera_brand(camera_id, brand)
    if tag != BRAND_GENERIC:
        print(f"  🏷️  VISCA: Camera {camera_id} brand -> {tag}")

    if _should_use_sim(camera_ip):
        with _visca_lock:
            _visca_clients[camera_id] = ViscaSimulator(camera_id)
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

@_serialized_per_camera
def send_visca_command(camera_id, direction, speed=5, pan_speed=None, tilt_speed=None,
                       pan_direction=None, tilt_direction=None):
    """
    Sends a VISCA command to control PTZ camera movement.
    
    Args:
        camera_id (str): Camera identifier
        direction (str): Movement direction ('left', 'right', 'up', 'down', 'stop', 'zoom_in', 'zoom_out')
        speed (int): Movement speed (1-7, default 5) - used if pan_speed/tilt_speed not specified
        pan_speed (int): Pan speed (1-24, optional — clamped to the brand's
            documented ceiling, which is 18 on Datavideo)
        tilt_speed (int): Tilt speed (1-24, optional — same clamping)
    """
    global _visca_clients
    
    if camera_id not in _visca_clients:
        print(f"  ⚠️  VISCA: Camera {camera_id} not connected. {direction.upper()} (simulated)")
        return False
    
    try:
        client = _visca_clients[camera_id]
        profile = brand_profile(camera_id)

        # Use provided speeds or default
        pan = pan_speed if pan_speed is not None else speed
        tilt = tilt_speed if tilt_speed is not None else speed

        # visca_over_ip pantilt(pan_speed, tilt_speed):
        #   pan_speed: -24 to 24 — negative = left, positive = right
        #   tilt_speed: -24 to 24 — negative = down, positive = up
        #
        # The real ceiling is per-brand, though. Datavideo documents both axes
        # as 01h-12h (1-18) and its own Q-SYS module hard-clamps to 18, so the
        # top quarter of PAIO's 1-24 slider is out of spec on every PTC model.
        # We clamp rather than rescale, matching what Datavideo's own control
        # software does — the operator loses the dead top of the slider, not
        # the linearity of the part that works.
        clamp_pan = profile.clamp_pan_speed
        clamp_tilt = profile.clamp_tilt_speed

        direction_lower = direction.lower()

        if direction_lower == 'stop':
            client.pantilt(pan_speed=0, tilt_speed=0)
            client.zoom(0)
            print(f"  📹 VISCA: Camera {camera_id} STOP")

        elif direction_lower == 'zoom_stop':
            client.zoom(0)
            print(f"  📹 VISCA: Camera {camera_id} ZOOM STOP")

        elif direction_lower == 'left':
            pan_val = clamp_pan(pan)
            client.pantilt(pan_speed=-pan_val, tilt_speed=0)
            print(f"  📹 VISCA: Camera {camera_id} LEFT at speed {pan_val}")

        elif direction_lower == 'right':
            pan_val = clamp_pan(pan)
            client.pantilt(pan_speed=pan_val, tilt_speed=0)
            print(f"  📹 VISCA: Camera {camera_id} RIGHT at speed {pan_val}")

        elif direction_lower == 'up':
            tilt_val = clamp_tilt(tilt)
            client.pantilt(pan_speed=0, tilt_speed=tilt_val)
            print(f"  📹 VISCA: Camera {camera_id} UP at speed {tilt_val}")

        elif direction_lower == 'down':
            tilt_val = clamp_tilt(tilt)
            client.pantilt(pan_speed=0, tilt_speed=-tilt_val)
            print(f"  📹 VISCA: Camera {camera_id} DOWN at speed {tilt_val}")

        elif direction_lower == 'pantilt':
            # Combined pan+tilt for diagonal movement
            pan_val = clamp_pan(pan)
            tilt_val = clamp_tilt(tilt)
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

# Sony VISCA-over-IP payload type for a command packet. The 8-byte header is
# [type:2][payload length:2][sequence:4]; the payload is the bare 8x..FF frame.
_VISCA_IP_PAYLOAD_TYPE_COMMAND = b'\x01\x00'


def _send_raw_datagram(client, cmd_bytes) -> bool:
    """Wrap a bare ``8x .. FF`` frame in a VISCA-over-IP header and send it.

    ``visca_over_ip.Camera`` builds its own frames from a hex body and always
    prefixes ``81 01`` (or ``81 09`` for a query), so its public API cannot
    express the vendor extension frames we need — Datavideo's tracking family
    starts ``81 0A``. We therefore reach for the camera's UDP socket and
    sequence counter directly and construct the packet ourselves.

    We reuse the library's sequence number rather than keeping our own: the
    camera rejects out-of-order sequences, and the library's ``_receive_response``
    silently drops any reply numbered below its own counter.
    """
    sock = getattr(client, '_sock', None)
    location = getattr(client, '_location', None)
    if sock is None or location is None:
        return False

    increment = getattr(client, '_increment_sequence_number', None)
    if callable(increment):
        increment()
    seq = int(getattr(client, 'sequence_number', 0))

    payload = bytes(cmd_bytes)
    message = (_VISCA_IP_PAYLOAD_TYPE_COMMAND
               + len(payload).to_bytes(2, 'big')
               + seq.to_bytes(4, 'big')
               + payload)
    sock.sendto(message, location)
    return True


@_serialized_per_camera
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
        if _send_raw_datagram(client, cmd_bytes):
            print(f"  📹 VISCA: Camera {camera_id} raw {' '.join(f'{b:02X}' for b in cmd_bytes)}")
            return True

        # Legacy fallback for any client object that exposes a socket-like
        # .conn instead (kept so a future non-visca_over_ip client still works).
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


@_serialized_per_camera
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


@_serialized_per_camera
def send_visca_tracking_command(camera_id, enabled):
    """
    Send the camera's onboard auto-tracking on/off command.

    The frame is brand-specific and there is no common form:

      * PTZOptics / BirdDog / generic — ``81 01 04 3F 01 01|00 FF``
      * Datavideo — ``81 0A 11 54 02|03 FF`` (PTC-145/285/305/325)

    Cameras without onboard tracking answer with a syntax error, which the
    UDP transport swallows, so the call stays safe to make defensively.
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
        profile = brand_profile(camera_id)
        cmd = profile.tracking_frame(enabled)
        if cmd is None:
            print(f"  ⚠️  VISCA: {profile.label} has no known tracking command — no-op")
            return False
        return send_raw_visca(camera_id, cmd)
    except Exception as e:
        print(f"  ❌ VISCA Tracking Error for {camera_id}: {e}")
        return False


@_serialized_per_camera
def send_visca_tracking_option(camera_id, option, value):
    """
    Set a vendor tracking parameter (speed / framing / placement / select).

    Only brands with a verified extension set expose these — today that is
    Datavideo alone, whose bytes come from its own shipped Q-SYS module. Every
    other brand returns False without sending anything, so the UI can hide the
    controls rather than offering a button that does nothing.

    Args:
        camera_id (str): Camera identifier
        option (str): 'speed' | 'framing' | 'placement' | 'select'
        value (str): option-specific token, e.g. 'slow', 'closeup', 'next'
    """
    global _visca_clients
    if camera_id not in _visca_clients:
        print(f"  ⚠️  VISCA: Camera {camera_id} not connected. TRACKING {option} (simulated)")
        return False
    client = _visca_clients[camera_id]
    if isinstance(client, ViscaSimulator):
        client.set_tracking_option(option, value)
        return True
    try:
        profile = brand_profile(camera_id)
        cmd = profile.tracking_option_frame(option, value)
        if cmd is None:
            print(f"  ⚠️  VISCA: {profile.label} has no tracking '{option}' = '{value}' — no-op")
            return False
        return send_raw_visca(camera_id, cmd)
    except Exception as e:
        print(f"  ❌ VISCA Tracking Option Error for {camera_id}: {e}")
        return False


def get_tracking_options(camera_id):
    """Vendor tracking parameters this camera's brand supports (may be empty)."""
    return list(brand_profile(camera_id).tracking_options)


@_serialized_per_camera
def store_preset(camera_id, preset_id):
    """
    Store current PTZ position as a preset. Also records the slot in the
    backend's saved-presets set so GET_PRESETS can report it later — this
    is the only way we know which slots hold positions, because VISCA has
    no inquiry for it.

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
        _mark_preset_saved(camera_id, preset_id)
        print(f"  💾 VISCA: Camera {camera_id} stored preset {preset_id}")
        return True
    except Exception as e:
        print(f"  ❌ VISCA Error storing preset for {camera_id}: {e}")
        return False

@_serialized_per_camera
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


@_serialized_per_camera
def set_preset_speed(camera_id, speed):
    """
    Set the speed used for subsequent preset recalls.

    The opcode is brand-specific:

      * Sony / PTZOptics / Lumens / generic — CAM_PresetSpeed
        ``81 01 06 24 pp FF``.
      * Datavideo — the proprietary global cap
        ``81 01 7E 01 0B 7D pp FF``. Datavideo does not implement
        CAM_PresetSpeed at all, and PAIO's original ``81 01 06 01 0p FF``
        was worse than useless there: ``01 06 01`` is Pan-tiltDrive, so a
        malformed five-byte frame risks being parsed as a move rather than
        rejected.

    Speed is clamped to the brand's ceiling (18 on Datavideo, 24 elsewhere).
    Brands with no known preset-speed command are an explicit no-op.

    Args:
        camera_id (str): Camera identifier
        speed (int): Higher = faster; clamped to the brand ceiling.
    """
    global _visca_clients

    profile = brand_profile(camera_id)
    speed = profile.clamp_preset_speed(speed)

    if camera_id not in _visca_clients:
        print(f"  ⚠️  VISCA: Camera {camera_id} not connected. Preset speed {speed} (simulated)")
        return False

    try:
        client = _visca_clients[camera_id]
        if isinstance(client, ViscaSimulator):
            client.set_preset_speed(speed)
            return True
        cmd = profile.preset_speed_frame(speed)
        if cmd is None:
            print(f"  ⚠️  VISCA: {profile.label} has no preset-speed command — no-op")
            return False
        return send_raw_visca(camera_id, cmd)
    except Exception as e:
        print(f"  ❌ VISCA Error setting preset speed for {camera_id}: {e}")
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
                "brand": _visca_brands.get(cam_id, BRAND_GENERIC),
            }
        # Include cameras registered but currently reconnecting
        for cam_id in _visca_reconnecting:
            if cam_id not in statuses:
                statuses[cam_id] = {
                    "status": "reconnecting",
                    "sim": False,
                    "brand": _visca_brands.get(cam_id, BRAND_GENERIC),
                }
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
            _visca_brands.pop(camera_id, None)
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
            _visca_brands.clear()
            for cam_id, client in list(_visca_clients.items()):
                try:
                    client.close_connection()
                except Exception:
                    pass
            _visca_clients.clear()
            print("  🔌 VISCA Disconnected: All cameras")
