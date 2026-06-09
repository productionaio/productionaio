"""
Behringer X32 / Midas M32 OSC Client for ProductionAIO

Dedicated X32 client with:
- UDP bidirectional OSC on port 10023
- /xremote keepalive thread (every 8s, within 10s window)
- Listener thread for real-time console-push updates (~20Hz)
- State cache: 32 channels + 8 DCAs + 16 buses + main (names/faders/mutes)
- Bus send level tracking for stream mix assignment
- ZMQ PUB for pushing real-time updates to Electron (port 5556)
- Full simulator mode for dev/demo

Key X32 quirk: The console does NOT echo back OSC-initiated changes.
We update the local cache immediately on send (optimistic).
"""

import socket
import struct
import threading
import time
import json
import random

# ── ZMQ PUB for real-time events to Electron ──────────────────────
_zmq_pub = None

# Optional broadcast callback — set by main.py after mixer connects.
# Signature: callback(event_type: str, data: dict) -> None
_broadcast_callback = None

def set_broadcast_callback(fn):
    """Register a callback for broadcasting events to WebSocket operators.

    Called by main.py after mixer connects so that fader/mute/meter events
    are forwarded to the relay WebSocket in addition to ZMQ.
    """
    global _broadcast_callback
    _broadcast_callback = fn

_zmq_pub_port = None  # Actual bound port, emitted via __ZMQ_PUB_PORT__

def get_pub_port():
    """Return the port the ZMQ PUB socket is bound to, or None if not initialized."""
    return _zmq_pub_port

def _init_zmq_pub():
    """Initialize ZMQ PUB socket for real-time mixer events.

    Tries port 5556 first (Electron's default), falls back to 5557 if taken.
    Emits __ZMQ_PUB_PORT__:NNNN to stdout so Electron subscribes to the right port.
    """
    global _zmq_pub, _zmq_pub_port
    try:
        import zmq
        ctx = zmq.Context.instance()
        _zmq_pub = ctx.socket(zmq.PUB)
        for port in (5556, 5557, 5558):
            try:
                _zmq_pub.bind(f"tcp://127.0.0.1:{port}")
                _zmq_pub_port = port
                break
            except zmq.error.ZMQError:
                continue
        if _zmq_pub_port is None:
            raise RuntimeError("No available port in range 5556-5558")
        print(f"__ZMQ_PUB_PORT__:{_zmq_pub_port}", flush=True)
        print(f"📊 X32: ZMQ PUB bound on port {_zmq_pub_port}", flush=True)
    except Exception as e:
        print(f"⚠️ X32: ZMQ PUB failed (non-fatal): {e}", flush=True)
        _zmq_pub = None

def _publish(event_type, data):
    """Publish event via ZMQ PUB and optional broadcast callback."""
    if _zmq_pub:
        try:
            msg = json.dumps({"type": event_type, "data": data})
            _zmq_pub.send_string(msg, flags=1)  # NOBLOCK
        except Exception:
            pass
    if _broadcast_callback:
        try:
            _broadcast_callback(event_type, data)
        except Exception:
            pass


def publish_zmq(event_type, data):
    """Publish an event via the shared ZMQ PUB socket on port 5556.

    Exposed so other backend modules (e.g. ai_engine) can publish events
    on the same bus that main.js already subscribes to.
    """
    if _zmq_pub is None:
        return
    try:
        msg = json.dumps({"type": event_type, "data": data})
        _zmq_pub.send_string(msg, flags=1)
    except Exception:
        pass

# ── OSC message building/parsing (minimal, no pythonosc needed) ──

def _build_osc_message(address, *args):
    """Build a raw OSC message (address + type tag + args)."""
    # Pad address to 4-byte boundary
    addr_bytes = address.encode('ascii') + b'\x00'
    while len(addr_bytes) % 4 != 0:
        addr_bytes += b'\x00'

    if not args:
        # Query message: just the address, no type tag
        return addr_bytes

    # Build type tag string
    type_tag = ','
    arg_bytes = b''
    for arg in args:
        if isinstance(arg, float):
            type_tag += 'f'
            arg_bytes += struct.pack('>f', arg)
        elif isinstance(arg, int):
            type_tag += 'i'
            arg_bytes += struct.pack('>i', arg)
        elif isinstance(arg, str):
            type_tag += 's'
            s_bytes = arg.encode('ascii') + b'\x00'
            while len(s_bytes) % 4 != 0:
                s_bytes += b'\x00'
            arg_bytes += s_bytes

    tag_bytes = type_tag.encode('ascii') + b'\x00'
    while len(tag_bytes) % 4 != 0:
        tag_bytes += b'\x00'

    return addr_bytes + tag_bytes + arg_bytes


def _parse_osc_message(data):
    """Parse a raw OSC message. Returns (address, [args])."""
    try:
        # Read address (null-terminated, 4-byte aligned)
        end = data.index(b'\x00')
        address = data[:end].decode('ascii')
        offset = end + 1
        while offset % 4 != 0:
            offset += 1

        if offset >= len(data):
            return address, []

        # Read type tag
        if data[offset:offset + 1] != b',':
            return address, []
        tag_end = data.index(b'\x00', offset)
        type_tag = data[offset + 1:tag_end].decode('ascii')
        offset = tag_end + 1
        while offset % 4 != 0:
            offset += 1

        args = []
        for t in type_tag:
            if t == 'f':
                args.append(struct.unpack('>f', data[offset:offset + 4])[0])
                offset += 4
            elif t == 'i':
                args.append(struct.unpack('>i', data[offset:offset + 4])[0])
                offset += 4
            elif t == 's':
                s_end = data.index(b'\x00', offset)
                args.append(data[offset:s_end].decode('ascii', errors='replace'))
                offset = s_end + 1
                while offset % 4 != 0:
                    offset += 1
            elif t == 'b':
                # Blob: 4-byte size + data
                size = struct.unpack('>i', data[offset:offset + 4])[0]
                offset += 4
                args.append(data[offset:offset + size])
                offset += size
                while offset % 4 != 0:
                    offset += 1

        return address, args
    except Exception:
        return None, []


# ── State ──────────────────────────────────────────────────────────

_lock = threading.Lock()
_socket = None
_ip = None
_port = 10023
_connected = False
_sim = False
_mix_bus = None  # e.g. "01" — which bus to track sends for

_keepalive_thread = None
_listener_thread = None
_meter_thread = None
_running = False

# Meter throttle: only broadcast to WebSocket at most every 66ms (~15fps)
_meter_last_broadcast = 0.0

# Channel state: {1: {'name': 'Ch 01', 'fader': 0.0, 'mute': False, 'sends': {}}, ...}
_channels = {}
# DCA state: {1: {'name': 'DCA 1', 'fader': 0.0, 'mute': False}, ...}
_dcas = {}
# Bus state: {1: {'name': 'Bus 01', 'fader': 0.0, 'mute': False}, ...}
_buses = {}
# Main state
_main = {'fader': 0.0, 'mute': False}


def _default_eq():
    """Default 4-band parametric EQ state."""
    return {
        'on': True,
        'bands': {
            b: {'type': 0, 'f': 200.0 * (b + 1), 'g': 0.0, 'q': 2.0}
            for b in range(1, 5)
        }
    }

def _default_gate():
    """Default gate state."""
    return {'on': False, 'thr': -80.0, 'range': 60, 'attack': 0, 'hold': 0, 'release': 2}

def _default_dyn():
    """Default compressor/dynamics state."""
    return {'on': False, 'thr': 0.0, 'ratio': 2, 'attack': 0, 'hold': 0, 'release': 2, 'gain': 0.0}

def _init_state():
    """Initialize default state for all channels/DCAs/buses."""
    global _channels, _dcas, _buses, _main
    _channels = {}
    for i in range(1, 33):
        _channels[i] = {
            'name': f'Ch {i:02d}',
            'fader': 0.0,
            'mute': False,
            'pan': 0.5,       # 0.0=L, 0.5=C, 1.0=R
            'color': 0,        # X32 color index 0-15
            'source': i - 1,   # Input source (0-based)
            'sends': {},       # {bus_index: {'level': 0.0, 'on': True}}
            'eq': _default_eq(),
            'gate': _default_gate(),
            'dyn': _default_dyn(),
        }
    _dcas = {}
    for i in range(1, 9):
        _dcas[i] = {'name': f'DCA {i}', 'fader': 0.0, 'mute': False}
    _buses = {}
    for i in range(1, 17):
        _buses[i] = {'name': f'Bus {i:02d}', 'fader': 0.0, 'mute': False, 'pan': 0.5}
    _main = {'fader': 0.0, 'mute': False}


# ── Simulator ──────────────────────────────────────────────────────

_SIM_CHANNEL_NAMES = [
    "Pastor", "Worship", "Keys L", "Keys R", "Guitar", "Bass DI",
    "Kick", "Snare", "Hi-Hat", "Tom 1", "Tom 2", "OH L",
    "OH R", "Choir L", "Choir R", "Choir 3", "Violin", "Cello",
    "Acoustic", "Elec Gtr", "Bgnd Vox1", "Bgnd Vox2", "Bgnd Vox3", "Bgnd Vox4",
    "Wireless1", "Wireless2", "Podium", "Video L", "Video R", "Click",
    "Tracks L", "Tracks R",
]

_SIM_DCA_NAMES = ["Band", "Vocals", "Choir", "Video", "FX", "Mon 1", "Mon 2", "Main"]


def _init_simulator():
    """Set up simulated mixer state with realistic church channel layout."""
    global _channels, _dcas, _buses, _main, _sim
    _sim = True
    _init_state()

    for i in range(1, 33):
        name = _SIM_CHANNEL_NAMES[i - 1] if i <= len(_SIM_CHANNEL_NAMES) else f'Ch {i:02d}'
        fader = round(random.uniform(0.3, 0.8), 3)
        muted = random.random() < 0.1  # 10% chance muted
        _channels[i] = {
            'name': name,
            'fader': fader,
            'mute': muted,
            'pan': round(random.uniform(0.3, 0.7), 2),
            'color': random.randint(0, 15),
            'source': i - 1,
            'sends': {},
            'eq': {
                'on': True,
                'bands': {
                    b: {
                        'type': random.choice([0, 1, 2, 3, 4, 5]),
                        'f': round(random.uniform(50, 8000), 1),
                        'g': round(random.uniform(-6, 6), 1),
                        'q': round(random.uniform(0.5, 8.0), 1),
                    }
                    for b in range(1, 5)
                }
            },
            'gate': {
                'on': random.random() < 0.3,
                'thr': round(random.uniform(-60, -20), 1),
                'range': random.randint(20, 60),
                'attack': random.randint(0, 4),
                'hold': random.randint(0, 4),
                'release': random.randint(1, 4),
            },
            'dyn': {
                'on': random.random() < 0.5,
                'thr': round(random.uniform(-30, 0), 1),
                'ratio': random.choice([2, 3, 4, 6, 8]),
                'attack': random.randint(0, 4),
                'hold': random.randint(0, 4),
                'release': random.randint(1, 4),
                'gain': round(random.uniform(0, 12), 1),
            },
        }
        # Simulate bus sends (all 16 buses)
        for bus_idx in range(1, 17):
            send_level = round(random.uniform(0.0, 0.6), 3)
            _channels[i]['sends'][bus_idx] = {
                'level': send_level,
                'on': random.random() < 0.7,
            }

    for i in range(1, 9):
        name = _SIM_DCA_NAMES[i - 1] if i <= len(_SIM_DCA_NAMES) else f'DCA {i}'
        _dcas[i] = {
            'name': name,
            'fader': round(random.uniform(0.5, 0.85), 3),
            'mute': False,
        }

    for i in range(1, 17):
        _buses[i] = {
            'name': f'Bus {i:02d}',
            'fader': round(random.uniform(0.4, 0.7), 3),
            'mute': False,
        }

    _main = {'fader': 0.75, 'mute': False}
    print("🎛️  X32 Simulator: 32ch + 8 DCA + 16 bus + main initialized", flush=True)


# ── OSC send/receive helpers ──────────────────────────────────────

def _send_osc(address, *args):
    """Send an OSC message to the X32."""
    if _sim or not _socket:
        return
    try:
        msg = _build_osc_message(address, *args)
        _socket.sendto(msg, (_ip, _port))
    except Exception as e:
        print(f"⚠️ X32 send error: {e}", flush=True)


def _query_osc(address):
    """Query a value from the X32 (send address with no args)."""
    _send_osc(address)


# ── Keepalive thread ──────────────────────────────────────────────

def _keepalive_loop():
    """Send /xremote every 8 seconds to maintain subscription."""
    global _running
    while _running:
        try:
            _send_osc('/xremote')
        except Exception:
            pass
        # Sleep in small increments so we can stop quickly
        for _ in range(80):  # 80 * 0.1s = 8s
            if not _running:
                return
            time.sleep(0.1)


# ── Meter polling thread ──────────────────────────────────────────

def _meter_loop():
    """Poll X32 /meters/1 at ~20Hz and broadcast METER_UPDATE events.

    /meters/1 response is a blob: 4-byte int32 count + count*float32 (linear 0–1).
    The X32 returns per-channel pre-fader input levels for channels 1-32.
    """
    global _meter_last_broadcast, _running
    while _running:
        try:
            if _socket and _connected and not _sim:
                _send_osc('/meters/1')
            # Sim mode: generate fake meter levels based on fader position
            elif _sim and _connected:
                _now = time.time()
                if _now - _meter_last_broadcast >= 0.066:
                    _meter_last_broadcast = _now
                    with _lock:
                        levels = {
                            f'ch{i}': round(_channels[i]['fader'] * (0.3 + 0.7 * abs(
                                0.5 * (1 + 0.3 * ((_now * (i + 1)) % 1.0 - 0.5))
                            )), 3)
                            for i in range(1, 33)
                        }
                    # Always publish to ZMQ so ai_engine sees sim meters
                    if _zmq_pub:
                        try:
                            _zmq_pub.send_string(
                                json.dumps({"type": "METER_UPDATE", "data": {"levels": levels}}),
                                flags=1,
                            )
                        except Exception:
                            pass
                    if _broadcast_callback:
                        try:
                            _broadcast_callback('METER_UPDATE', {'levels': levels})
                        except Exception:
                            pass
        except Exception:
            pass
        time.sleep(0.05)  # 20Hz poll rate


# ── Listener thread ───────────────────────────────────────────────

def _listener_loop():
    """Receive and parse OSC messages from the X32."""
    global _running
    while _running:
        try:
            if not _socket:
                break
            _socket.settimeout(1.0)
            data, addr = _socket.recvfrom(4096)
            address, args = _parse_osc_message(data)
            if address:
                _handle_osc_update(address, args)
        except socket.timeout:
            continue
        except OSError:
            # Socket closed or network gone — exit cleanly
            break
        except Exception as e:
            if _running:
                time.sleep(0.1)
            else:
                break


def _handle_osc_update(address, args):
    """Process an incoming OSC message and update state cache."""
    with _lock:
        changed = False

        # Channel fader: /ch/XX/mix/fader
        if address.startswith('/ch/') and address.endswith('/mix/fader') and args:
            ch = int(address[4:6])
            if 1 <= ch <= 32 and ch in _channels:
                _channels[ch]['fader'] = round(args[0], 4)
                changed = True
                _publish('MIXER_FADER_CHANGE', {
                    'target': 'ch', 'index': ch, 'value': _channels[ch]['fader']
                })

        # Channel mute: /ch/XX/mix/on
        elif address.startswith('/ch/') and address.endswith('/mix/on') and args:
            ch = int(address[4:6])
            if 1 <= ch <= 32 and ch in _channels:
                _channels[ch]['mute'] = (args[0] == 0)  # 0=muted, 1=unmuted
                changed = True
                _publish('MIXER_MUTE_CHANGE', {
                    'target': 'ch', 'index': ch, 'muted': _channels[ch]['mute']
                })

        # Channel name: /ch/XX/config/name
        elif address.startswith('/ch/') and '/config/name' in address and args:
            ch = int(address[4:6])
            if 1 <= ch <= 32 and ch in _channels:
                _channels[ch]['name'] = str(args[0]).strip()

        # Channel pan: /ch/XX/mix/pan
        elif address.startswith('/ch/') and address.endswith('/mix/pan') and args:
            ch = int(address[4:6])
            if 1 <= ch <= 32 and ch in _channels:
                _channels[ch]['pan'] = round(args[0], 4)
                changed = True

        # Channel color: /ch/XX/config/color
        elif address.startswith('/ch/') and '/config/color' in address and args:
            ch = int(address[4:6])
            if 1 <= ch <= 32 and ch in _channels:
                _channels[ch]['color'] = int(args[0])

        # Channel source: /ch/XX/config/source
        elif address.startswith('/ch/') and '/config/source' in address and args:
            ch = int(address[4:6])
            if 1 <= ch <= 32 and ch in _channels:
                _channels[ch]['source'] = int(args[0])

        # Channel EQ: /ch/XX/eq/on, /ch/XX/eq/N/type, /ch/XX/eq/N/f, /ch/XX/eq/N/g, /ch/XX/eq/N/q
        elif address.startswith('/ch/') and '/eq/' in address and args:
            try:
                ch = int(address[4:6])
                if 1 <= ch <= 32 and ch in _channels:
                    eq = _channels[ch].setdefault('eq', _default_eq())
                    if address.endswith('/eq/on'):
                        eq['on'] = (args[0] != 0)
                    else:
                        parts = address.split('/')
                        # /ch/XX/eq/N/param
                        band = int(parts[4])
                        param = parts[5]  # type, f, g, q
                        if 1 <= band <= 4:
                            bands = eq.setdefault('bands', {})
                            b = bands.setdefault(band, {'type': 0, 'f': 1000, 'g': 0, 'q': 2})
                            if param == 'type':
                                b['type'] = int(args[0])
                            elif param == 'f':
                                b['f'] = round(args[0], 1)
                            elif param == 'g':
                                b['g'] = round(args[0], 1)
                            elif param == 'q':
                                b['q'] = round(args[0], 2)
                    changed = True
            except (ValueError, IndexError):
                pass

        # Channel gate: /ch/XX/gate/on, /ch/XX/gate/thr, etc.
        elif address.startswith('/ch/') and '/gate/' in address and args:
            try:
                ch = int(address[4:6])
                if 1 <= ch <= 32 and ch in _channels:
                    gate = _channels[ch].setdefault('gate', _default_gate())
                    param = address.split('/')[-1]
                    if param == 'on':
                        gate['on'] = (args[0] != 0)
                    elif param == 'thr':
                        gate['thr'] = round(args[0], 1)
                    elif param == 'range':
                        gate['range'] = int(args[0])
                    elif param in ('attack', 'hold', 'release'):
                        gate[param] = int(args[0])
                    changed = True
            except (ValueError, IndexError):
                pass

        # Channel dynamics/compressor: /ch/XX/dyn/on, /ch/XX/dyn/thr, etc.
        elif address.startswith('/ch/') and '/dyn/' in address and args:
            try:
                ch = int(address[4:6])
                if 1 <= ch <= 32 and ch in _channels:
                    dyn = _channels[ch].setdefault('dyn', _default_dyn())
                    param = address.split('/')[-1]
                    if param == 'on':
                        dyn['on'] = (args[0] != 0)
                    elif param == 'thr':
                        dyn['thr'] = round(args[0], 1)
                    elif param == 'ratio':
                        dyn['ratio'] = int(args[0]) if isinstance(args[0], int) else round(args[0], 1)
                    elif param in ('attack', 'hold', 'release'):
                        dyn[param] = int(args[0])
                    elif param == 'gain':
                        dyn['gain'] = round(args[0], 1)
                    changed = True
            except (ValueError, IndexError):
                pass

        # Channel bus send level: /ch/XX/mix/YY/level
        elif address.startswith('/ch/') and '/mix/' in address and '/level' in address and args:
            try:
                parts = address.split('/')
                # /ch/XX/mix/YY/level → parts = ['', 'ch', 'XX', 'mix', 'YY', 'level']
                ch = int(parts[2])
                bus_idx = int(parts[4])
                if 1 <= ch <= 32 and ch in _channels:
                    if bus_idx not in _channels[ch]['sends']:
                        _channels[ch]['sends'][bus_idx] = {'level': 0.0, 'on': True}
                    _channels[ch]['sends'][bus_idx]['level'] = round(args[0], 4)
                    changed = True
                    _publish('MIXER_FADER_CHANGE', {
                        'target': 'ch_send', 'index': ch, 'bus': bus_idx,
                        'value': _channels[ch]['sends'][bus_idx]['level']
                    })
            except (ValueError, IndexError):
                pass

        # Channel bus send on: /ch/XX/mix/YY/on
        elif address.startswith('/ch/') and '/mix/' in address and '/on' in address and args:
            try:
                parts = address.split('/')
                if len(parts) >= 6 and parts[5] == 'on':
                    ch = int(parts[2])
                    bus_idx = int(parts[4])
                    if 1 <= ch <= 32 and ch in _channels:
                        if bus_idx not in _channels[ch]['sends']:
                            _channels[ch]['sends'][bus_idx] = {'level': 0.0, 'on': True}
                        _channels[ch]['sends'][bus_idx]['on'] = (args[0] != 0)
                        changed = True
            except (ValueError, IndexError):
                pass

        # DCA fader: /dca/X/fader
        elif address.startswith('/dca/') and address.endswith('/fader') and args:
            dca = int(address[5])
            if 1 <= dca <= 8 and dca in _dcas:
                _dcas[dca]['fader'] = round(args[0], 4)
                changed = True
                _publish('MIXER_FADER_CHANGE', {
                    'target': 'dca', 'index': dca, 'value': _dcas[dca]['fader']
                })

        # DCA mute: /dca/X/on
        elif address.startswith('/dca/') and address.endswith('/on') and args:
            dca = int(address[5])
            if 1 <= dca <= 8 and dca in _dcas:
                _dcas[dca]['mute'] = (args[0] == 0)
                changed = True
                _publish('MIXER_MUTE_CHANGE', {
                    'target': 'dca', 'index': dca, 'muted': _dcas[dca]['mute']
                })

        # DCA name: /dca/X/config/name
        elif address.startswith('/dca/') and '/config/name' in address and args:
            dca = int(address[5])
            if 1 <= dca <= 8 and dca in _dcas:
                _dcas[dca]['name'] = str(args[0]).strip()

        # Bus fader: /bus/XX/mix/fader
        elif address.startswith('/bus/') and address.endswith('/mix/fader') and args:
            bus = int(address[5:7])
            if 1 <= bus <= 16 and bus in _buses:
                _buses[bus]['fader'] = round(args[0], 4)
                changed = True
                _publish('MIXER_FADER_CHANGE', {
                    'target': 'bus', 'index': bus, 'value': _buses[bus]['fader']
                })

        # Bus mute: /bus/XX/mix/on
        elif address.startswith('/bus/') and address.endswith('/mix/on') and args:
            bus = int(address[5:7])
            if 1 <= bus <= 16 and bus in _buses:
                _buses[bus]['mute'] = (args[0] == 0)
                changed = True

        # Bus name: /bus/XX/config/name
        elif address.startswith('/bus/') and '/config/name' in address and args:
            bus = int(address[5:7])
            if 1 <= bus <= 16 and bus in _buses:
                _buses[bus]['name'] = str(args[0]).strip()

        # Main fader: /main/st/mix/fader
        elif address == '/main/st/mix/fader' and args:
            _main['fader'] = round(args[0], 4)
            changed = True
            _publish('MIXER_FADER_CHANGE', {
                'target': 'main', 'index': 0, 'value': _main['fader']
            })

        # Main mute: /main/st/mix/on
        elif address == '/main/st/mix/on' and args:
            _main['mute'] = (args[0] == 0)
            changed = True
            _publish('MIXER_MUTE_CHANGE', {
                'target': 'main', 'index': 0, 'muted': _main['mute']
            })

        # Meter bundle: /meters/1 response (pre-fader channel meters, blob)
        elif address == '/meters/1' and args and isinstance(args[0], (bytes, bytearray)):
            blob = args[0]
            if len(blob) >= 4:
                count = struct.unpack_from('>i', blob, 0)[0]
                count = min(count, 32, (len(blob) - 4) // 4)
                levels = {}
                for i in range(count):
                    # X32 meters are 0–1 linear level floats
                    val = struct.unpack_from('>f', blob, 4 + i * 4)[0]
                    levels[f'ch{i + 1}'] = round(max(0.0, min(1.0, val)), 3)
                if levels:
                    # In-process subscribers (ai_engine) need full-rate meter data.
                    # ZMQ PUB drops on overflow, so we don't need to throttle here.
                    if _zmq_pub:
                        try:
                            _zmq_pub.send_string(
                                json.dumps({"type": "METER_UPDATE", "data": {"levels": levels}}),
                                flags=1,
                            )
                        except Exception:
                            pass
                    # WebSocket relay path is bandwidth-sensitive — throttle to ~15fps.
                    if _broadcast_callback:
                        global _meter_last_broadcast
                        now = time.time()
                        if now - _meter_last_broadcast >= 0.066:
                            _meter_last_broadcast = now
                            try:
                                _broadcast_callback('METER_UPDATE', {'levels': levels})
                            except Exception:
                                pass


# ── Initial sync ──────────────────────────────────────────────────

def _initial_sync():
    """Query all parameters from the X32 to populate state cache."""
    print("🎛️  X32: Syncing state (32 ch + 8 DCA + 16 bus + main)...", flush=True)

    # Channels 1-32: name, fader, mute, pan, color, source, EQ, gate, dyn, all sends
    for i in range(1, 33):
        ch = f'{i:02d}'
        _query_osc(f'/ch/{ch}/config/name')
        _query_osc(f'/ch/{ch}/config/color')
        _query_osc(f'/ch/{ch}/config/source')
        _query_osc(f'/ch/{ch}/mix/fader')
        _query_osc(f'/ch/{ch}/mix/on')
        _query_osc(f'/ch/{ch}/mix/pan')
        # EQ
        _query_osc(f'/ch/{ch}/eq/on')
        for b in range(1, 5):
            _query_osc(f'/ch/{ch}/eq/{b}/type')
            _query_osc(f'/ch/{ch}/eq/{b}/f')
            _query_osc(f'/ch/{ch}/eq/{b}/g')
            _query_osc(f'/ch/{ch}/eq/{b}/q')
        # Gate
        for param in ('on', 'thr', 'range', 'attack', 'hold', 'release'):
            _query_osc(f'/ch/{ch}/gate/{param}')
        # Dynamics/Compressor
        for param in ('on', 'thr', 'ratio', 'attack', 'hold', 'release', 'gain'):
            _query_osc(f'/ch/{ch}/dyn/{param}')
        # All bus sends
        for bus_idx in range(1, 17):
            bus_str = f'{bus_idx:02d}'
            _query_osc(f'/ch/{ch}/mix/{bus_str}/level')
            _query_osc(f'/ch/{ch}/mix/{bus_str}/on')
        time.sleep(0.008)  # 8ms pacing (more queries per channel now)

    # DCAs 1-8
    for i in range(1, 9):
        _query_osc(f'/dca/{i}/config/name')
        _query_osc(f'/dca/{i}/fader')
        _query_osc(f'/dca/{i}/on')
        time.sleep(0.005)

    # Buses 1-16
    for i in range(1, 17):
        bus = f'{i:02d}'
        _query_osc(f'/bus/{bus}/config/name')
        _query_osc(f'/bus/{bus}/mix/fader')
        _query_osc(f'/bus/{bus}/mix/on')
        time.sleep(0.005)

    # Main
    _query_osc('/main/st/mix/fader')
    _query_osc('/main/st/mix/on')

    # Give the X32 time to respond to all queries
    time.sleep(0.5)
    print("🎛️  X32: State sync complete", flush=True)

    # Publish full state after sync
    _publish('MIXER_STATE', get_state())


# ── Public API ────────────────────────────────────────────────────

def connect_x32(ip, port=10023, mix_bus=None, source_ip=None):
    """
    Connect to an X32/M32 mixer.

    Args:
        ip: Mixer IP address (or 'SIM'/'SIMULATOR' for demo mode)
        port: OSC port (default 10023)
        mix_bus: Bus index string e.g. '01' for tracking send levels (optional)
        source_ip: Local IP to bind UDP socket to (optional, for multi-NIC setups)

    Returns:
        dict with full state snapshot
    """
    global _socket, _ip, _port, _connected, _sim, _running, _mix_bus
    global _keepalive_thread, _listener_thread, _meter_thread

    # Disconnect if already connected
    if _connected:
        disconnect_x32()

    _mix_bus = mix_bus
    _init_state()

    # Simulator mode
    if ip.upper() in ('SIM', 'SIMULATOR', 'LOCALHOST'):
        _init_zmq_pub()
        _init_simulator()
        _connected = True
        _running = True
        _ip = ip
        print(f"🎛️  X32 Simulator connected (mix_bus={mix_bus})", flush=True)
        state = get_state()
        _publish('MIXER_STATE', state)
        # Start meter thread for sim mode (generates fake meters)
        _meter_thread = threading.Thread(target=_meter_loop, daemon=True, name='x32-meters')
        _meter_thread.start()
        return state

    # Real hardware
    try:
        _init_zmq_pub()
        _sim = False
        _ip = ip
        _port = port

        _socket = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        if source_ip:
            _socket.bind((source_ip, 0))  # Bind to specific NIC, any port
            print(f"🎛️  X32: Bound to local interface {source_ip}", flush=True)
        _socket.settimeout(2.0)

        # Send initial /xremote to subscribe
        msg = _build_osc_message('/xremote')
        _socket.sendto(msg, (_ip, _port))

        # Also send /info to verify connection
        info_msg = _build_osc_message('/info')
        _socket.sendto(info_msg, (_ip, _port))

        # Wait for a response to confirm the mixer is there
        try:
            data, addr = _socket.recvfrom(4096)
            address, args = _parse_osc_message(data)
            print(f"🎛️  X32 responded: {address} {args}", flush=True)
        except socket.timeout:
            print("⚠️ X32: No response to /info (may still work)", flush=True)

        _connected = True
        _running = True

        # Start keepalive thread
        _keepalive_thread = threading.Thread(target=_keepalive_loop, daemon=True, name='x32-keepalive')
        _keepalive_thread.start()

        # Start listener thread
        _listener_thread = threading.Thread(target=_listener_loop, daemon=True, name='x32-listener')
        _listener_thread.start()

        # Start meter polling thread
        _meter_thread = threading.Thread(target=_meter_loop, daemon=True, name='x32-meters')
        _meter_thread.start()

        # Run initial sync in background (populates state cache)
        sync_thread = threading.Thread(target=_initial_sync, daemon=True, name='x32-sync')
        sync_thread.start()

        # Wait for sync to complete (up to 3 seconds)
        sync_thread.join(timeout=3.0)

        print(f"🎛️  X32 connected: {ip}:{port} (mix_bus={mix_bus})", flush=True)
        return get_state()

    except Exception as e:
        print(f"❌ X32 connection failed: {e}", flush=True)
        disconnect_x32()
        raise


def disconnect_x32():
    """Disconnect from the X32 and clean up."""
    global _socket, _connected, _sim, _running, _zmq_pub
    global _keepalive_thread, _listener_thread, _meter_thread

    _running = False
    _connected = False
    _sim = False

    if _keepalive_thread and _keepalive_thread.is_alive():
        _keepalive_thread.join(timeout=2.0)
    _keepalive_thread = None

    if _listener_thread and _listener_thread.is_alive():
        _listener_thread.join(timeout=2.0)
    _listener_thread = None

    # Previously _meter_thread was not joined here — on each connect/disconnect
    # cycle the old meter thread could keep running (since _running gets set
    # back to True before the thread wakes up to exit). Join it explicitly.
    if _meter_thread and _meter_thread.is_alive():
        _meter_thread.join(timeout=2.0)
    _meter_thread = None

    if _socket:
        try:
            _socket.close()
        except Exception:
            pass
        _socket = None

    if _zmq_pub:
        try:
            _zmq_pub.close()
        except Exception:
            pass
        _zmq_pub = None

    _init_state()
    print("🎛️  X32 disconnected", flush=True)


def set_fader(target, index, value, bus=None):
    """
    Set a fader level.

    Args:
        target: 'ch', 'dca', 'bus', or 'main'
        index: Channel/DCA/bus number (1-based), ignored for 'main'
        value: Float 0.0-1.0
        bus: If set, adjusts the send level to this bus instead of the main fader
    """
    value = max(0.0, min(1.0, float(value)))

    with _lock:
        if target == 'ch' and 1 <= index <= 32:
            if bus:
                bus_idx = int(bus)
                addr = f'/ch/{index:02d}/mix/{bus_idx:02d}/level'
                if bus_idx not in _channels[index]['sends']:
                    _channels[index]['sends'][bus_idx] = {'level': 0.0, 'on': True}
                _channels[index]['sends'][bus_idx]['level'] = round(value, 4)
            else:
                addr = f'/ch/{index:02d}/mix/fader'
                _channels[index]['fader'] = round(value, 4)
        elif target == 'dca' and 1 <= index <= 8:
            addr = f'/dca/{index}/fader'
            _dcas[index]['fader'] = round(value, 4)
        elif target == 'bus' and 1 <= index <= 16:
            addr = f'/bus/{index:02d}/mix/fader'
            _buses[index]['fader'] = round(value, 4)
        elif target == 'main':
            addr = '/main/st/mix/fader'
            _main['fader'] = round(value, 4)
        else:
            return False
        _send_osc(addr, value)
    return True


def set_mute(target, index, muted, bus=None):
    """
    Set mute state.

    Args:
        target: 'ch', 'dca', 'bus', or 'main'
        index: Channel/DCA/bus number (1-based), ignored for 'main'
        muted: True = silenced, False = live
        bus: If set, toggles send on/off to this bus
    """
    # X32: 1 = ON (unmuted), 0 = OFF (muted)
    osc_val = 0 if muted else 1

    with _lock:
        if target == 'ch' and 1 <= index <= 32:
            if bus:
                bus_idx = int(bus)
                addr = f'/ch/{index:02d}/mix/{bus_idx:02d}/on'
                if bus_idx not in _channels[index]['sends']:
                    _channels[index]['sends'][bus_idx] = {'level': 0.0, 'on': True}
                _channels[index]['sends'][bus_idx]['on'] = not muted
            else:
                addr = f'/ch/{index:02d}/mix/on'
                _channels[index]['mute'] = muted
        elif target == 'dca' and 1 <= index <= 8:
            addr = f'/dca/{index}/on'
            _dcas[index]['mute'] = muted
        elif target == 'bus' and 1 <= index <= 16:
            addr = f'/bus/{index:02d}/mix/on'
            _buses[index]['mute'] = muted
        elif target == 'main':
            addr = '/main/st/mix/on'
            _main['mute'] = muted
        else:
            return False
        _send_osc(addr, osc_val)
    return True


def get_state():
    """Return full mixer state snapshot."""
    with _lock:
        return {
            'connected': _connected,
            'ip': _ip,
            'sim': _sim,
            'mix_bus': _mix_bus,
            'channels': {k: dict(v) for k, v in _channels.items()},
            'dcas': {k: dict(v) for k, v in _dcas.items()},
            'buses': {k: dict(v) for k, v in _buses.items()},
            'main': dict(_main),
        }


def get_status():
    """Return mixer connection status for device monitoring."""
    return {
        'connected': _connected,
        'ip': _ip,
        'sim': _sim,
    }


def set_pan(target, index, value):
    """Set pan position (0.0=L, 0.5=C, 1.0=R)."""
    value = max(0.0, min(1.0, float(value)))
    with _lock:
        if target == 'ch' and 1 <= index <= 32:
            addr = f'/ch/{index:02d}/mix/pan'
            _channels[index]['pan'] = round(value, 4)
        elif target == 'bus' and 1 <= index <= 16:
            addr = f'/bus/{index:02d}/mix/pan'
            _buses[index]['pan'] = round(value, 4)
        else:
            return False
        _send_osc(addr, value)
    return True


def set_name(target, index, name):
    """Rename a channel/DCA/bus on the X32."""
    name = str(name)[:12]  # X32 max name length is 12 chars
    with _lock:
        if target == 'ch' and 1 <= index <= 32:
            addr = f'/ch/{index:02d}/config/name'
            _channels[index]['name'] = name
        elif target == 'dca' and 1 <= index <= 8:
            addr = f'/dca/{index}/config/name'
            _dcas[index]['name'] = name
        elif target == 'bus' and 1 <= index <= 16:
            addr = f'/bus/{index:02d}/config/name'
            _buses[index]['name'] = name
        else:
            return False
        _send_osc(addr, name)
    return True


def set_eq(channel, band, param, value):
    """Set EQ parameter. band=1-4, param=type/f/g/q or 'on' for EQ master."""
    with _lock:
        if not (1 <= channel <= 32 and channel in _channels):
            return False
        eq = _channels[channel].setdefault('eq', _default_eq())
        if param == 'on':
            addr = f'/ch/{channel:02d}/eq/on'
            eq['on'] = bool(value)
            _send_osc(addr, 1 if value else 0)
        elif 1 <= band <= 4:
            addr = f'/ch/{channel:02d}/eq/{band}/{param}'
            bands = eq.setdefault('bands', {})
            b = bands.setdefault(band, {'type': 0, 'f': 1000, 'g': 0, 'q': 2})
            if param == 'type':
                b['type'] = int(value)
                _send_osc(addr, int(value))
            elif param == 'f':
                b['f'] = round(float(value), 1)
                _send_osc(addr, float(value))
            elif param == 'g':
                b['g'] = round(float(value), 1)
                _send_osc(addr, float(value))
            elif param == 'q':
                b['q'] = round(float(value), 2)
                _send_osc(addr, float(value))
        else:
            return False
    return True


def set_gate(channel, param, value):
    """Set gate parameter. param=on/thr/range/attack/hold/release."""
    with _lock:
        if not (1 <= channel <= 32 and channel in _channels):
            return False
        gate = _channels[channel].setdefault('gate', _default_gate())
        addr = f'/ch/{channel:02d}/gate/{param}'
        if param == 'on':
            gate['on'] = bool(value)
            _send_osc(addr, 1 if value else 0)
        elif param == 'thr':
            gate['thr'] = round(float(value), 1)
            _send_osc(addr, float(value))
        elif param in ('range', 'attack', 'hold', 'release'):
            gate[param] = int(value)
            _send_osc(addr, int(value))
        else:
            return False
    return True


def set_dyn(channel, param, value):
    """Set compressor/dynamics parameter. param=on/thr/ratio/attack/hold/release/gain."""
    with _lock:
        if not (1 <= channel <= 32 and channel in _channels):
            return False
        dyn = _channels[channel].setdefault('dyn', _default_dyn())
        addr = f'/ch/{channel:02d}/dyn/{param}'
        if param == 'on':
            dyn['on'] = bool(value)
            _send_osc(addr, 1 if value else 0)
        elif param in ('thr', 'gain'):
            dyn[param] = round(float(value), 1)
            _send_osc(addr, float(value))
        elif param == 'ratio':
            dyn['ratio'] = round(float(value), 1) if isinstance(value, float) else int(value)
            _send_osc(addr, float(value))
        elif param in ('attack', 'hold', 'release'):
            dyn[param] = int(value)
            _send_osc(addr, int(value))
        else:
            return False
    return True


def set_source(channel, source):
    """Set input source routing for a channel."""
    with _lock:
        if not (1 <= channel <= 32 and channel in _channels):
            return False
        _channels[channel]['source'] = int(source)
        addr = f'/ch/{channel:02d}/config/source'
        _send_osc(addr, int(source))
    return True


def is_connected():
    return _connected


def is_sim_mode():
    return _sim
