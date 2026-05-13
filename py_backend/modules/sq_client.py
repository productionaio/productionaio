"""
Allen & Heath SQ MIDI-over-TCP Meter Client for ProductionAIO

Connects to SQ5/SQ6/SQ7 mixers via TCP port 51325 (MIDI over TCP).
Subscribes to input channel meter data via SysEx and publishes
METER_UPDATE events on ZMQ PUB port 5556 at ~20Hz.

METER_UPDATE format (same as x32_client):
  {"type": "METER_UPDATE", "data": {"levels": {"ch1": 0.0-1.0, ...}}}

Also exports publish_zmq() so ai_engine.py can share this socket
to publish AI production events back to Electron.

Allen & Heath SQ SysEx protocol:
  Subscribe: F0 00 00 1A 50 10 01 00 00 [type] [block] [rate] F7
  Response:  F0 00 00 1A 50 10 01 00 01 [type] [block] [ch_high] [ch_low] ... F7
  Each channel level = 14-bit value (2x7-bit bytes), range 0-16383 -> 0.0-1.0
  Input blocks: 0=ch1-8, 1=ch9-16, 2=ch17-24, 3=ch25-32, 4=ch33-40, 5=ch41-48
"""

import socket
import threading
import time
import json

# ── ZMQ PUB (shared with ai_engine via publish_zmq) ──────────────────────────
_zmq_pub = None
_zmq_lock = threading.Lock()


def _init_zmq():
    global _zmq_pub
    try:
        import zmq
        ctx = zmq.Context.instance()
        _zmq_pub = ctx.socket(zmq.PUB)
        _zmq_pub.bind("tcp://127.0.0.1:5556")
        print("📊 SQ: ZMQ PUB bound on port 5556", flush=True)
    except Exception as e:
        print(f"⚠️ SQ: ZMQ PUB failed (non-fatal): {e}", flush=True)
        _zmq_pub = None


def publish_zmq(event_type, data):
    """
    Publish an event via ZMQ PUB on port 5556.
    Imported by ai_engine.py to share this socket for publishing AI events.
    """
    if _zmq_pub:
        try:
            msg = json.dumps({"type": event_type, "data": data})
            _zmq_pub.send_string(msg, flags=1)  # NOBLOCK
        except Exception:
            pass


# Internal shorthand
_publish = publish_zmq


# ── A&H SQ SysEx constants ────────────────────────────────────────────────────
_AH_HDR = bytes([0xF0, 0x00, 0x00, 0x1A, 0x50, 0x10, 0x01, 0x00])
_AH_END = bytes([0xF7])

# Commands (byte at position 8)
_CMD_METER_SUBSCRIBE = 0x00
_CMD_METER_DATA      = 0x01

# Meter type (byte at position 9)
_METER_INPUT = 0x00   # Input channels (pre-fader)


# ── State ─────────────────────────────────────────────────────────────────────
_lock         = threading.Lock()
_tcp_sock     = None
_ip           = None
_port         = 51325
_connected    = False
_running      = False
_sim          = False
_chan_count   = 32     # 32 or 48 depending on SQ model

_levels: dict = {}     # {"ch1": 0.0, ..., "chN": 0.0}

_recv_thread      = None
_keepalive_thread = None
_sim_thread       = None


def _init_levels(count: int = 32):
    global _levels
    _levels = {f"ch{i}": 0.0 for i in range(1, count + 1)}


# ── SysEx helpers ─────────────────────────────────────────────────────────────

def _build_subscribe(meter_type: int, block: int, rate: int = 0x02) -> bytes:
    """
    Build a meter subscription SysEx.
    rate: 0x01=10ms (100Hz), 0x02=20ms (50Hz), 0x03=30ms, 0x04=40ms
    """
    return _AH_HDR + bytes([_CMD_METER_SUBSCRIBE, meter_type, block, rate]) + _AH_END


def _send(data: bytes):
    """Send raw bytes to the SQ via TCP (no-op in sim mode or when disconnected)."""
    if _sim or not _tcp_sock:
        return
    try:
        _tcp_sock.sendall(data)
    except Exception as e:
        print(f"⚠️ SQ: TCP send error: {e}", flush=True)


def _subscribe_all():
    """Subscribe to all input channel meter blocks for the configured channel count."""
    blocks_needed = (_chan_count + 7) // 8
    for block in range(blocks_needed):
        _send(_build_subscribe(_METER_INPUT, block, rate=0x02))
        time.sleep(0.015)   # small gap so console doesn't drop packets
    print(f"📊 SQ: Meter subscriptions sent ({blocks_needed} blocks, {_chan_count} ch)", flush=True)


# ── SysEx stream parser ───────────────────────────────────────────────────────

def _parse_sysex(buf: bytearray):
    """
    Extract complete SysEx messages from a byte buffer.
    Returns (list[bytes], remaining_bytearray).
    """
    messages = []
    while True:
        try:
            start = buf.index(0xF0)
        except ValueError:
            buf = bytearray()
            break
        try:
            end = buf.index(0xF7, start)
        except ValueError:
            # Incomplete message — keep from SysEx start
            buf = buf[start:]
            break
        messages.append(bytes(buf[start:end + 1]))
        buf = buf[end + 1:]
    return messages, buf


# ── SysEx handler ─────────────────────────────────────────────────────────────

def _handle_sysex(msg: bytes):
    """Dispatch a complete SysEx message."""
    if len(msg) < 11:
        return
    if msg[:8] != _AH_HDR:
        return                       # Not an A&H SQ message
    cmd = msg[8]
    if cmd == _CMD_METER_DATA:
        _handle_meter_data(msg)


def _handle_meter_data(msg: bytes):
    """
    Parse a meter-data SysEx and publish METER_UPDATE.
    msg layout: F0 [6-byte AH header] 00 01 [type] [block] [d0h] [d0l] ... F7
    Each channel = 2 bytes, 7-bit each: value = (d_high << 7) | d_low  → 0-16383
    """
    if len(msg) < 13:
        return
    # msg[8] = 0x01 (meter data), msg[9] = type, msg[10] = block
    meter_type = msg[9]
    block      = msg[10]

    if meter_type != _METER_INPUT:
        return   # Only tracking input channels for AI production

    data_bytes = msg[11:-1]          # strip trailing F7
    n_channels = len(data_bytes) // 2

    updated = {}
    for i in range(n_channels):
        ch_num = block * 8 + i + 1   # 1-based channel number
        if ch_num > _chan_count:
            break
        high = data_bytes[i * 2]     & 0x7F
        low  = data_bytes[i * 2 + 1] & 0x7F
        raw  = (high << 7) | low     # 0-16383
        updated[f"ch{ch_num}"] = round(raw / 16383.0, 4)

    if not updated:
        return

    with _lock:
        _levels.update(updated)
        snapshot = dict(_levels)

    _publish("METER_UPDATE", {"levels": snapshot})


# ── Background threads ────────────────────────────────────────────────────────

def _recv_loop():
    """Read bytes from TCP socket and parse SysEx messages."""
    buf = bytearray()
    while _running:
        try:
            if not _tcp_sock:
                break
            _tcp_sock.settimeout(1.0)
            chunk = _tcp_sock.recv(4096)
            if not chunk:
                print("⚠️ SQ: TCP connection closed by remote", flush=True)
                break
            buf.extend(chunk)
            messages, buf = _parse_sysex(buf)
            for msg in messages:
                _handle_sysex(msg)
        except socket.timeout:
            continue
        except OSError:
            break
        except Exception as e:
            if _running:
                print(f"⚠️ SQ: Recv error: {e}", flush=True)
                time.sleep(0.1)


def _keepalive_loop():
    """Re-subscribe to meter data every 5 seconds to keep the stream alive."""
    while _running:
        for _ in range(50):     # 50 × 0.1s = 5 s
            if not _running:
                return
            time.sleep(0.1)
        if _running and _connected:
            _subscribe_all()


def _sim_loop():
    """Generate realistic-ish fake meter data at ~20 Hz for dev/demo."""
    import math, random

    t = 0.0
    while _running and _sim:
        t += 0.05
        levels = {}
        for i in range(1, _chan_count + 1):
            if i <= 2:            # First 2 = active vocals
                lvl = max(0.0, 0.45 + 0.35 * math.sin(t * (0.8 + i * 0.25)) + random.gauss(0, 0.04))
            elif i <= 6:          # Instruments — moderate activity
                lvl = max(0.0, 0.25 + 0.20 * math.sin(t * (1.2 + i * 0.18)) + random.gauss(0, 0.03))
            else:                 # Rest — near-silence with occasional noise
                lvl = max(0.0, 0.02 + random.gauss(0, 0.012))
            levels[f"ch{i}"] = round(min(1.0, lvl), 4)

        with _lock:
            _levels.update(levels)
        _publish("METER_UPDATE", {"levels": dict(levels)})
        time.sleep(0.05)        # 20 Hz


# ── Public API ────────────────────────────────────────────────────────────────

def connect_sq(ip: str, port: int = 51325, channel_count: int = 32) -> dict:
    """
    Connect to an Allen & Heath SQ mixer.

    Args:
        ip:            Mixer IP address (or 'SIM'/'SIMULATOR' for demo mode)
        port:          MIDI-over-TCP port (default 51325)
        channel_count: Input channels to monitor — 32 (SQ5) or 48 (SQ6/SQ7)

    Returns: dict with connection status
    """
    global _tcp_sock, _ip, _port, _chan_count, _connected, _running, _sim
    global _recv_thread, _keepalive_thread, _sim_thread

    if _connected:
        disconnect_sq()

    _ip          = ip
    _port        = port
    _chan_count  = channel_count
    _init_levels(channel_count)

    # ── Simulator mode ────────────────────────────────────────────────────────
    if ip.upper() in ('SIM', 'SIMULATOR'):
        _init_zmq()
        _sim      = True
        _running  = True
        _connected = True
        _sim_thread = threading.Thread(target=_sim_loop, daemon=True, name='sq-sim')
        _sim_thread.start()
        print(f"🎛️ SQ Simulator: {channel_count}ch fake meters active", flush=True)
        return get_status()

    # ── Real hardware ─────────────────────────────────────────────────────────
    try:
        _init_zmq()
        _sim     = False
        _running = True

        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.settimeout(5.0)
        sock.connect((ip, port))
        sock.settimeout(None)
        _tcp_sock  = sock
        _connected = True

        # Subscribe to meter data for all channel blocks
        _subscribe_all()

        # Receive thread — parses SysEx from TCP stream
        _recv_thread = threading.Thread(target=_recv_loop, daemon=True, name='sq-recv')
        _recv_thread.start()

        # Keepalive — re-subscribes every 5 seconds
        _keepalive_thread = threading.Thread(target=_keepalive_loop, daemon=True, name='sq-keepalive')
        _keepalive_thread.start()

        print(f"🎛️ SQ connected: {ip}:{port} ({channel_count}ch metering active)", flush=True)
        return get_status()

    except Exception as e:
        print(f"❌ SQ connection failed: {e}", flush=True)
        disconnect_sq()
        raise


def disconnect_sq():
    """Disconnect from the SQ mixer and release resources."""
    global _tcp_sock, _connected, _running, _sim, _zmq_pub
    global _recv_thread, _keepalive_thread, _sim_thread

    _running   = False
    _connected = False
    _sim       = False

    for t in (_recv_thread, _keepalive_thread, _sim_thread):
        if t and t.is_alive():
            t.join(timeout=2.0)
    _recv_thread = _keepalive_thread = _sim_thread = None

    if _tcp_sock:
        try:
            _tcp_sock.close()
        except Exception:
            pass
        _tcp_sock = None

    if _zmq_pub:
        try:
            _zmq_pub.close()
        except Exception:
            pass
        _zmq_pub = None

    _init_levels()
    print("🎛️ SQ disconnected", flush=True)


def get_status() -> dict:
    """Return current connection status."""
    return {
        'connected': _connected,
        'ip':        _ip,
        'port':      _port,
        'sim':       _sim,
        'channel_count': _chan_count,
    }


def get_levels() -> dict:
    """Return a snapshot of current channel levels (thread-safe)."""
    with _lock:
        return dict(_levels)


def is_connected() -> bool:
    return _connected


def is_sim_mode() -> bool:
    return _sim
