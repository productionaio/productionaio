# Allen & Heath SQ Series — MIDI over TCP/IP client
# Protocol: Raw MIDI bytes over TCP, default port 51325
# Supports: SQ-5, SQ-6, SQ-7
#
# NRPN for fader levels, Note On/Off for mutes.
# Fader feedback is published on ZMQ PUB port 5556.

import socket
import threading
import time
import json

_socket = None
_is_sim = False
_connected = False
_ip = None
_port = 51325
_reader_thread = None
_meter_thread = None
_reconnect_thread = None
_running = False
_auto_reconnect = False
_lock = threading.Lock()

# Cached state from the mixer
_fader_values = {}   # { 1-based channel: 0.0-1.0 }
_mute_states = {}    # { 1-based channel: True/False }
_channel_names = {}  # { 1-based channel: str } (populated if SysEx names come back)

# ZMQ PUB for forwarding feedback to Electron
_zmq_pub = None

# Callbacks for feeding data back to the rest of the system
_meter_callback = None   # fn(channel, level_0_1)
_fader_callback = None   # fn(channel, value_0_1)

# MIDI status bytes (channel 0)
_CC = 0xB0          # Control Change
_NOTE_ON = 0x90     # Note On

# CC numbers for NRPN
_NRPN_MSB = 99      # 0x63
_NRPN_LSB = 98      # 0x62
_DATA_MSB = 6       # 0x06
_DATA_LSB = 38      # 0x26

# SQ NRPN parameter pages (MSB values on MIDI ch 0 = LR bus)
# 0x00 = Assign (on/off) — DO NOT use for fader level!
# 0x40 = Level (14-bit fader position)
# 0x44 = Pan
_LEVEL_MSB = 0x40   # Fader level to LR mix

# SQ channel mapping (0-based indices for NRPN LSB)
# Input channels 1-48:  0x00-0x2F
# Mix 1-12:             0x30-0x3B
# LR:                   0x3C
# FX Send 1-4:          0x3D-0x40
# FX Return 1-8:        0x41-0x48
# DCA 1-8:              0x49-0x50

# Simulated channel names for demo mode
_SIM_NAMES = {
    1: 'Pastor', 2: 'Worship', 3: 'Keys L', 4: 'Keys R',
    5: 'Guitar', 6: 'Bass', 7: 'Drums L', 8: 'Drums R',
    9: 'Choir L', 10: 'Choir R', 11: 'Lav 1', 12: 'Lav 2',
    13: 'Handheld', 14: 'Podium', 15: 'Click', 16: 'Tracks L',
}
_SIM_FADERS = {
    1: 0.75, 2: 0.70, 3: 0.65, 4: 0.65,
    5: 0.60, 6: 0.55, 7: 0.50, 8: 0.50,
}


def _should_use_sim(ip):
    return (ip or '').strip().upper() in ('SIM', 'SIMULATOR', 'LOCALHOST')


def set_callbacks(meter_cb=None, fader_cb=None):
    """Register optional callbacks for incoming meter/fader data."""
    global _meter_callback, _fader_callback
    _meter_callback = meter_cb
    _fader_callback = fader_cb


def _start_zmq_pub(port=5556):
    """Start ZMQ PUB socket for forwarding SQ feedback to Electron."""
    global _zmq_pub
    try:
        import zmq
        ctx = zmq.Context.instance()
        _zmq_pub = ctx.socket(zmq.PUB)
        _zmq_pub.bind(f"tcp://127.0.0.1:{port}")
        print(f"  📡 SQ feedback publisher started on port {port}", flush=True)
    except Exception as e:
        print(f"  ⚠️  SQ: Could not start ZMQ PUB on port {port}: {e}", flush=True)
        _zmq_pub = None


def _stop_zmq_pub():
    """Stop ZMQ PUB socket."""
    global _zmq_pub
    if _zmq_pub:
        try:
            _zmq_pub.close()
        except Exception:
            pass
        _zmq_pub = None


def _publish_feedback(msg_type, data):
    """Publish a feedback message to ZMQ PUB (picked up by Electron's meter subscriber)."""
    if _zmq_pub is None:
        return
    try:
        msg = json.dumps({"type": msg_type, "data": data})
        _zmq_pub.send_string(msg)
    except Exception:
        pass


def initialize_sq_connection(ip, port=51325):
    """Connect to A&H SQ via MIDI TCP."""
    global _socket, _is_sim, _connected, _ip, _port, _reader_thread, _running
    global _fader_values, _mute_states, _channel_names, _auto_reconnect

    # Reset cached state
    _fader_values.clear()
    _mute_states.clear()
    _channel_names.clear()

    _ip = ip
    _port = port

    if _should_use_sim(ip):
        _is_sim = True
        _connected = True
        _running = True
        _auto_reconnect = False
        # Pre-populate sim data
        _fader_values.update(_SIM_FADERS)
        _channel_names.update(_SIM_NAMES)
        _start_zmq_pub()
        # Start meter polling for sim (animated levels)
        _meter_thread = threading.Thread(target=_meter_poll_loop, daemon=True)
        _meter_thread.start()
        _publish_feedback("DEVICE_STATUS", {
            "device": "mixer", "status": "connected",
            "ip": ip, "sim": True
        })
        print(f"  ✅ A&H SQ Simulator connected")
        return True

    _is_sim = False
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.settimeout(5)  # 5 second connect timeout
        sock.connect((ip, port))
        sock.settimeout(0.5)  # Short timeout for reader thread recv()

        with _lock:
            _socket = sock
            _connected = True
            _running = True
            _auto_reconnect = True

        # Start ZMQ PUB for feedback (only if not already running)
        if _zmq_pub is None:
            _start_zmq_pub()

        # Start background reader
        _reader_thread = threading.Thread(target=_reader_loop, daemon=True)
        _reader_thread.start()

        # Start meter polling thread (only if not already running)
        if _meter_thread is None or not _meter_thread.is_alive():
            _meter_thread = threading.Thread(target=_meter_poll_loop, daemon=True)
            _meter_thread.start()

        # Request initial state after connection stabilizes
        threading.Timer(1.5, request_initial_sync).start()

        _publish_feedback("DEVICE_STATUS", {
            "device": "mixer", "status": "connected",
            "ip": ip, "sim": False
        })

        print(f"  ✅ A&H SQ Connected via MIDI TCP to {ip}:{port}")
        return True
    except socket.timeout:
        print(f"  ❌ A&H SQ Connection timed out (5s) to {ip}:{port}")
        return False
    except ConnectionRefusedError:
        print(f"  ❌ A&H SQ Connection refused at {ip}:{port} — is the mixer on?")
        return False
    except Exception as e:
        print(f"  ❌ A&H SQ Connection failed: {e}")
        return False


def request_initial_sync():
    """Request current fader positions from the SQ.

    Per the A&H SQ MIDI spec: sending an NRPN address (CC99 + CC98)
    without data bytes causes the SQ to respond with the current value.
    We pace requests at ~30ms each so the mixer can keep up.
    """
    if not _connected or _is_sim:
        return

    print(f"  📡 SQ: Requesting fader sync for 48 channels...", flush=True)

    # Method 1: SysEx scene dump request (A&H proprietary)
    # Manufacturer ID 00 00 1A, SQ device family 0x50
    _send_bytes([0xF0, 0x00, 0x00, 0x1A, 0x50, 0x00, 0x10, 0x01, 0xF7])
    time.sleep(0.1)

    # Method 2: Query each input channel level individually
    # Send NRPN address only (no data bytes) — SQ echoes back current value
    for ch in range(48):
        if not _connected:
            break
        _send_bytes([
            _CC, _NRPN_MSB, _LEVEL_MSB,  # Parameter page: Level (0x40)
            _CC, _NRPN_LSB, ch,           # Channel index
        ])
        time.sleep(0.03)  # 30ms per channel — gives mixer time to respond

    known = len(_fader_values)
    print(f"  📡 SQ: Sync requests sent — {known} faders cached so far", flush=True)


def _send_bytes(data):
    """Send raw bytes over TCP. Thread-safe."""
    with _lock:
        if _socket is None:
            return False
        try:
            _socket.sendall(bytes(data))
            return True
        except Exception as e:
            print(f"  ❌ SQ MIDI send error: {e}")
            return False


def _send_nrpn(param_msb, param_lsb, val_msb, val_lsb):
    """Send an NRPN message (4 consecutive CC messages)."""
    return _send_bytes([
        _CC, _NRPN_MSB, param_msb & 0x7F,
        _CC, _NRPN_LSB, param_lsb & 0x7F,
        _CC, _DATA_MSB,  val_msb & 0x7F,
        _CC, _DATA_LSB,  val_lsb & 0x7F,
    ])


def _linear_to_14bit(value):
    """Convert 0.0-1.0 float to 14-bit MIDI value (0-16383)."""
    v = max(0.0, min(1.0, value))
    val14 = int(v * 16383)
    return (val14 >> 7) & 0x7F, val14 & 0x7F


def _14bit_to_linear(msb, lsb):
    """Convert 14-bit MIDI value back to 0.0-1.0 float."""
    return ((msb << 7) | lsb) / 16383.0


def send_fader(channel, value):
    """Set input channel fader level.

    Args:
        channel: 1-based channel number (1-48 for inputs)
        value:   0.0 to 1.0 linear
    """
    if not _connected:
        return False

    ch_idx = channel - 1  # 0-based
    val_msb, val_lsb = _linear_to_14bit(value)

    # Update local cache
    _fader_values[channel] = value

    # Immediately publish as AUDIO_METER so the knob arc updates in real-time
    _publish_feedback("AUDIO_METER", {
        "channel": channel,
        "level": round(value, 3),
        "peak": round(value, 3)
    })

    if _is_sim:
        print(f"  📻 SQ [SIM]: Ch {channel} fader -> {value:.2f}")
        return True

    return _send_nrpn(_LEVEL_MSB, ch_idx, val_msb, val_lsb)


def send_mute(channel, muted):
    """Set input channel mute.

    Args:
        channel: 1-based
        muted:   True = mute, False = unmute
    """
    if not _connected:
        return False

    ch_idx = channel - 1
    velocity = 0x7F if muted else 0x3F

    _mute_states[channel] = muted

    if _is_sim:
        state = "MUTED" if muted else "UNMUTED"
        print(f"  📻 SQ [SIM]: Ch {channel} -> {state}")
        return True

    return _send_bytes([_NOTE_ON, ch_idx & 0x7F, velocity])


def query_channels(max_channels=48, resync=False):
    """Return channel info with cached fader positions and names.

    If resync=True, triggers a fresh NRPN query to the mixer first
    (blocks for ~1.5s while the mixer responds).
    """
    if resync and _connected and not _is_sim:
        request_initial_sync()
        # Wait for responses to arrive
        time.sleep(1.5)

    channels = []
    for ch in range(1, max_channels + 1):
        if _is_sim:
            channels.append({
                'channel': ch,
                'name': _SIM_NAMES.get(ch, f'Ch {ch:02d}'),
                'fader': _SIM_FADERS.get(ch, 0.0),
                'muted': _mute_states.get(ch, False),
            })
        else:
            channels.append({
                'channel': ch,
                'name': _channel_names.get(ch, f'Input {ch}'),
                'fader': _fader_values.get(ch),
                'muted': _mute_states.get(ch, False),
            })

    known = sum(1 for ch in channels if ch['fader'] is not None)
    print(f"  📡 SQ: Returned {max_channels} channels ({known} with known fader positions)", flush=True)
    return channels


def get_cached_fader(channel):
    """Return cached fader value or None."""
    return _fader_values.get(channel)


# ── Background reader ──────────────────────────────────────

_rx_byte_count = 0

def _reader_loop():
    """Read incoming MIDI bytes from SQ for feedback (fader positions, mutes)."""
    global _running, _rx_byte_count, _connected

    while _running:
        with _lock:
            sock = _socket
        if sock is None:
            break

        try:
            data = sock.recv(4096)
            if not data:
                print("  ⚠️  SQ: Connection closed by mixer", flush=True)
                break
            _rx_byte_count += len(data)
            _parse_midi_stream(data)
        except socket.timeout:
            continue
        except OSError:
            if _running:
                print("  ⚠️  SQ: Socket error in reader", flush=True)
            break

    print(f"  📡 SQ reader thread stopped (received {_rx_byte_count} bytes total)", flush=True)

    # If still running (not manual disconnect), attempt auto-reconnect
    if _running and _auto_reconnect:
        _connected = False
        _publish_feedback("DEVICE_STATUS", {
            "device": "mixer", "status": "reconnecting",
            "ip": _ip, "sim": False,
            "message": "Connection lost, reconnecting..."
        })
        _start_reconnect()


# Persistent parser state across recv() calls
_parse_state = {
    'nrpn_msb': None,
    'nrpn_lsb': None,
    'data_msb': None,
}

def _parse_midi_stream(data):
    """Parse incoming MIDI bytes. Tracks NRPN state across packets."""
    s = _parse_state
    i = 0
    while i < len(data):
        b = data[i]

        # CC message (status 0xB0-0xBF)
        if b & 0xF0 == 0xB0:
            if i + 2 >= len(data):
                break
            cc_num = data[i + 1]
            cc_val = data[i + 2]
            i += 3

            if cc_num == _NRPN_MSB:
                s['nrpn_msb'] = cc_val
                s['data_msb'] = None
            elif cc_num == _NRPN_LSB:
                s['nrpn_lsb'] = cc_val
                s['data_msb'] = None
            elif cc_num == _DATA_MSB:
                s['data_msb'] = cc_val
            elif cc_num == _DATA_LSB:
                # Complete NRPN value received
                if s['nrpn_msb'] is not None and s['nrpn_lsb'] is not None and s['data_msb'] is not None:
                    _handle_nrpn(s['nrpn_msb'], s['nrpn_lsb'], s['data_msb'], cc_val)

        # Note On (mute feedback)
        elif b & 0xF0 == 0x90:
            if i + 2 >= len(data):
                break
            note = data[i + 1]
            velocity = data[i + 2]
            i += 3
            _handle_mute(note, velocity)

        # SysEx (F0 ... F7) — capture for name parsing
        elif b == 0xF0:
            sysex_start = i
            i += 1
            while i < len(data) and data[i] != 0xF7:
                i += 1
            if i < len(data):
                _handle_sysex(data[sysex_start:i + 1])
                i += 1  # skip F7
        else:
            i += 1


_sysex_meters_supported = False  # Set True once we receive a valid meter SysEx

def _handle_nrpn(param_msb, param_lsb, val_msb, val_lsb):
    """Handle a complete NRPN value — cache it and forward to Electron."""
    if param_msb == _LEVEL_MSB and param_lsb < 48:
        # Input channel fader level
        channel = param_lsb + 1  # 1-based
        linear = _14bit_to_linear(val_msb, val_lsb)

        _fader_values[channel] = linear

        # Publish to ZMQ for Electron
        _publish_feedback("FADER_POSITION", {
            "channel": channel,
            "position": round(linear, 4)
        })
        # Also publish as meter data so the knob arc updates immediately
        _publish_feedback("AUDIO_METER", {
            "channel": channel,
            "level": round(linear, 3),
            "peak": round(linear, 3)
        })

        if _fader_callback:
            _fader_callback(channel, linear)


def _handle_mute(note, velocity):
    """Handle mute feedback — Note On with velocity."""
    if note < 48:
        channel = note + 1  # 1-based
        muted = velocity >= 0x40  # 0x7F = muted, 0x3F = unmuted
        _mute_states[channel] = muted


def _handle_sysex(data):
    """Handle SysEx message — meter data, channel names, etc."""
    global _sysex_meters_supported

    # A&H SQ SysEx: F0 00 00 1A 50 ...
    if len(data) < 7:
        return

    # Check for A&H manufacturer ID + SQ family
    if data[1:4] != bytes([0x00, 0x00, 0x1A]) or data[4] != 0x50:
        return

    # payload: [device_id] [command] [data...] (between header and F7)
    payload = data[5:-1]
    if len(payload) < 2:
        return

    device_id = payload[0]
    cmd = payload[1]

    # Meter data response (command 0x17)
    if cmd == 0x17 and len(payload) > 3:
        _sysex_meters_supported = True
        meter_type = payload[2]  # 0x00 = input meters
        levels = payload[3:]
        if meter_type == 0x00:
            # Input channel meters — each byte is a 7-bit level (0-127)
            for ch_idx, level_byte in enumerate(levels):
                if ch_idx >= 48:
                    break
                channel = ch_idx + 1
                level = (level_byte & 0x7F) / 127.0
                _publish_feedback("AUDIO_METER", {
                    "channel": channel,
                    "level": round(level, 3),
                    "peak": round(level, 3)
                })
        return

    # Channel name response (try to parse)
    if len(payload) > 4:
        try:
            group = payload[1]
            ch_idx = payload[2]
            name_bytes = payload[3:]
            if group == 0x00 and ch_idx < 48:
                name = bytes(name_bytes).decode('ascii', errors='ignore').strip('\x00').strip()
                if name:
                    channel = ch_idx + 1
                    _channel_names[channel] = name
                    _publish_feedback("CHANNEL_NAME", {
                        "channel": channel,
                        "name": name
                    })
                    print(f"  📡 SQ: Ch {channel} name = '{name}'", flush=True)
        except Exception:
            pass


# ── Auto-reconnection ─────────────────────────────────────

def _start_reconnect():
    """Start the reconnection loop in a background thread."""
    global _reconnect_thread
    if _reconnect_thread and _reconnect_thread.is_alive():
        return  # Already reconnecting
    _reconnect_thread = threading.Thread(target=_reconnect_loop, daemon=True)
    _reconnect_thread.start()


def _reconnect_loop():
    """Try to reconnect to the SQ with exponential backoff."""
    global _socket, _connected, _reader_thread

    attempt = 0
    max_delay = 30

    while _running and _auto_reconnect and not _connected:
        attempt += 1
        delay = min(2 ** attempt, max_delay)
        print(f"  🔄 SQ: Reconnect attempt {attempt} in {delay}s to {_ip}:{_port}...", flush=True)
        time.sleep(delay)

        if not _running or not _auto_reconnect:
            break

        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            sock.settimeout(5)
            sock.connect((_ip, _port))
            sock.settimeout(0.5)

            with _lock:
                if _socket:
                    try:
                        _socket.close()
                    except Exception:
                        pass
                _socket = sock
                _connected = True

            print(f"  ✅ SQ: Reconnected to {_ip}:{_port} (attempt {attempt})", flush=True)

            _publish_feedback("DEVICE_STATUS", {
                "device": "mixer", "status": "connected",
                "ip": _ip, "sim": False,
                "message": f"Reconnected after {attempt} attempts"
            })

            # Restart reader thread
            _reader_thread = threading.Thread(target=_reader_loop, daemon=True)
            _reader_thread.start()

            # Re-sync fader positions
            threading.Timer(1.5, request_initial_sync).start()
            return

        except Exception as e:
            next_delay = min(2 ** (attempt + 1), max_delay)
            print(f"  ❌ SQ: Reconnect attempt {attempt} failed: {e}", flush=True)
            _publish_feedback("DEVICE_STATUS", {
                "device": "mixer", "status": "reconnecting",
                "ip": _ip, "sim": False,
                "message": f"Attempt {attempt} failed, retrying in {next_delay}s"
            })

    if not _connected:
        print(f"  ❌ SQ: Auto-reconnect stopped", flush=True)


# ── Meter polling ─────────────────────────────────────────

def _meter_poll_loop():
    """Request and publish meter data at ~10 Hz.

    Tries SysEx meter requests first. If the SQ doesn't respond with
    SysEx meters after a few tries, falls back to publishing the cached
    fader positions as meter levels so the UI arcs always show something.
    """
    global _sysex_meters_supported
    import random
    _sysex_tries = 0
    _sysex_max_tries = 30  # Try SysEx for ~3 seconds before fallback
    _logged_fallback = False

    while _running:
        # Wait during reconnection — don't exit the thread
        if not _connected:
            time.sleep(0.5)
            _sysex_tries = 0
            _sysex_meters_supported = False
            _logged_fallback = False
            continue

        if _is_sim:
            # Sim mode: publish fader values as meter levels with small random variation
            for ch, fader in _SIM_FADERS.items():
                jitter = random.uniform(-0.05, 0.05)
                level = max(0.0, min(1.0, fader + jitter))
                _publish_feedback("AUDIO_METER", {
                    "channel": ch,
                    "level": round(level, 3),
                    "peak": round(min(1.0, level + 0.03), 3)
                })
            time.sleep(0.1)
            continue

        # Real mixer: try SysEx meter request
        if _sysex_meters_supported or _sysex_tries < _sysex_max_tries:
            # Request input meters: F0 00 00 1A 50 00 17 00 F7
            _send_bytes([0xF0, 0x00, 0x00, 0x1A, 0x50, 0x00, 0x17, 0x00, 0xF7])
            _sysex_tries += 1

        # Fallback: publish fader positions as meter levels for ALL channels
        if not _sysex_meters_supported and _sysex_tries >= _sysex_max_tries:
            if not _logged_fallback:
                _logged_fallback = True
                print(f"  📡 SQ: SysEx meters not supported, using fader-position fallback for all channels", flush=True)

            for ch in range(1, 49):
                fader = _fader_values.get(ch)
                if fader is not None and fader > 0:
                    # Add small jitter so the meter looks alive
                    jitter = random.uniform(-0.03, 0.03)
                    level = max(0.0, min(1.0, fader + jitter))
                    _publish_feedback("AUDIO_METER", {
                        "channel": ch,
                        "level": round(level, 3),
                        "peak": round(min(1.0, level + 0.02), 3)
                    })

        time.sleep(0.1)  # 10 Hz


# ── Lifecycle ──────────────────────────────────────────────

def disconnect_sq():
    """Disconnect from SQ."""
    global _socket, _connected, _running, _is_sim, _sysex_meters_supported, _auto_reconnect

    _auto_reconnect = False  # Prevent reconnection on manual disconnect
    _running = False
    _connected = False
    _is_sim = False
    _sysex_meters_supported = False

    _publish_feedback("DEVICE_STATUS", {
        "device": "mixer", "status": "disconnected",
        "ip": _ip, "sim": False
    })

    _stop_zmq_pub()

    with _lock:
        if _socket:
            try:
                _socket.close()
            except Exception:
                pass
            _socket = None

    print("  🔌 A&H SQ Disconnected")


def is_connected():
    return _connected


def is_sim_mode():
    return _is_sim


def get_status():
    """Return current connection status for the UI."""
    if _is_sim:
        return {"status": "connected", "ip": _ip, "port": _port, "sim": True}
    if _connected:
        return {"status": "connected", "ip": _ip, "port": _port, "sim": False}
    if _auto_reconnect and _running:
        return {"status": "reconnecting", "ip": _ip, "port": _port, "sim": False}
    return {"status": "disconnected", "ip": _ip, "port": _port, "sim": False}
