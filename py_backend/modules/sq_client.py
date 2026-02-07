# Allen & Heath SQ Series — MIDI over TCP/IP client
# Protocol: Raw MIDI bytes over TCP, default port 51325
# Supports: SQ-5, SQ-6, SQ-7
#
# NRPN for fader levels, Note On/Off for mutes.
# Meter data comes back over the same TCP stream.

import socket
import threading
import time

_socket = None
_is_sim = False
_connected = False
_ip = None
_port = 51325
_reader_thread = None
_running = False
_lock = threading.Lock()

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


def initialize_sq_connection(ip, port=51325):
    """Connect to A&H SQ via MIDI TCP."""
    global _socket, _is_sim, _connected, _ip, _port, _reader_thread, _running

    if _should_use_sim(ip):
        _is_sim = True
        _connected = True
        _ip = ip
        _port = port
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
            _ip = ip
            _port = port
            _running = True

        # Start background reader
        _reader_thread = threading.Thread(target=_reader_loop, daemon=True)
        _reader_thread.start()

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

    if _is_sim:
        print(f"  📻 SQ [SIM]: Ch {channel} fader -> {value:.2f}")
        return True

    return _send_nrpn(0x00, ch_idx, val_msb, val_lsb)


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

    if _is_sim:
        state = "MUTED" if muted else "UNMUTED"
        print(f"  📻 SQ [SIM]: Ch {channel} -> {state}")
        return True

    return _send_bytes([_NOTE_ON, ch_idx & 0x7F, velocity])


def query_channels(max_channels=48):
    """Return channel info. In sim mode, return simulated data.
    For real hardware, we return placeholder names
    (full SysEx name queries can be added later).
    """
    channels = []
    for ch in range(1, max_channels + 1):
        if _is_sim:
            channels.append({
                'channel': ch,
                'name': _SIM_NAMES.get(ch, f'Ch {ch:02d}'),
                'fader': _SIM_FADERS.get(ch, 0.0)
            })
        else:
            channels.append({
                'channel': ch,
                'name': f'Input {ch}',
                'fader': None
            })

    if _is_sim:
        print(f"  📡 [SIM] Returned {max_channels} simulated SQ channels")
    else:
        print(f"  📡 SQ: Returned {max_channels} channel placeholders (SysEx name query not yet implemented)")

    return channels


# ── Background reader ──────────────────────────────────────

def _reader_loop():
    """Read incoming MIDI bytes from SQ for feedback (meters, fader positions, mutes)."""
    global _running

    # Parser state for NRPN tracking
    nrpn_msb = None
    nrpn_lsb = None

    while _running:
        with _lock:
            sock = _socket
        if sock is None:
            break

        try:
            data = sock.recv(4096)
            if not data:
                print("  ⚠️  SQ: Connection closed by mixer")
                break
            _parse_midi_stream(data)
        except socket.timeout:
            continue
        except OSError:
            if _running:
                print("  ⚠️  SQ: Socket error in reader")
            break

    print("  📡 SQ reader thread stopped")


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
            # note = channel index, velocity 0x7F=muted, 0x3F=unmuted

        # SysEx (F0 ... F7) — skip for now
        elif b == 0xF0:
            while i < len(data) and data[i] != 0xF7:
                i += 1
            i += 1  # skip F7

        else:
            i += 1


def _handle_nrpn(param_msb, param_lsb, val_msb, val_lsb):
    """Handle a complete NRPN value."""
    if param_msb == 0x00:
        # Fader level feedback
        channel = param_lsb + 1  # 1-based
        linear = _14bit_to_linear(val_msb, val_lsb)
        if _fader_callback and channel <= 48:
            _fader_callback(channel, linear)


# ── Lifecycle ──────────────────────────────────────────────

def disconnect_sq():
    """Disconnect from SQ."""
    global _socket, _connected, _running, _is_sim

    _running = False
    _connected = False
    _is_sim = False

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
