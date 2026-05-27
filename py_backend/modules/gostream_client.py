"""GoStream client — OSEE GoStream series TCP control (GSP protocol).

Connects to a GoStream video switcher over TCP (default port 19010) and
implements the GSP binary framing over JSON commands.

Packet format (little-endian):
  [0xEB, 0xA6, 0x00, len_lo, len_hi, ...json_bytes..., crc_lo, crc_hi]
  - Header: 0xEB 0xA6 (2 bytes)
  - ProType: 0x00 (1 byte)
  - Payload length: uint16LE (2 bytes) — length of JSON + 2-byte CRC = len - 5
  - JSON payload (utf-8)
  - CRC-16/Modbus over the entire packet bytes 0..N-3 (inclusive)

Command structure (JSON):
  { "id": "<action_id>", "type": "get"|"set"|"pus", "value": [...] }
  Push notifications from device have type "pus".

Key action IDs (from Companion module effectActionId):
  pgmIndex          — program source (value[0] = sourceID int)
  pvwIndex          — preview source (value[0] = sourceID int)
  cutTransition     — cut (no value)
  autoTransition    — auto (no value)
"""

from __future__ import annotations

import json
import socket
import struct
import threading
import time
from typing import Any, Callable, Dict, Optional, Set

# ─── CRC-16 Modbus ────────────────────────────────────────────────────────────

def _crc16_modbus(data: bytes) -> int:
    """Compute CRC-16/Modbus over data bytes."""
    crc = 0xFFFF
    for byte in data:
        crc ^= byte
        for _ in range(8):
            if crc & 0x0001:
                crc = (crc >> 1) ^ 0xA001
            else:
                crc >>= 1
    return crc & 0xFFFF


# ─── Packet framing constants ─────────────────────────────────────────────────

_HEAD1 = 0xEB
_HEAD2 = 0xA6
_PRO_TYPE = 0x00
_PACKET_HEADER_SIZE = 5   # HEAD1 + HEAD2 + ProType + len_lo + len_hi
_PACKET_FOOTER_SIZE = 2   # CRC lo + CRC hi
_HEADER_BYTES = bytes([_HEAD1, _HEAD2])

# Action IDs for primary switcher operations
_CMD_PGM = 'pgmIndex'
_CMD_PVW = 'pvwIndex'
_CMD_CUT = 'cutTransition'
_CMD_AUTO = 'autoTransition'
_CMD_DEVICE = 'deviceName'

# Request type strings
_REQ_GET = 'get'
_REQ_SET = 'set'
_REQ_PUSH = 'pus'

# Default sync commands sent on connect to populate state
_SYNC_CMDS = [
    {'id': _CMD_PGM,  'type': _REQ_GET},
    {'id': _CMD_PVW,  'type': _REQ_GET},
    {'id': 'transitionStyle',   'type': _REQ_GET},
    {'id': 'transitionStatus',  'type': _REQ_GET},
]


# ─── Packet builder / parser ──────────────────────────────────────────────────

def _pack(cmd: dict) -> bytes:
    """Encode a command dict into a GSP packet."""
    payload = json.dumps(cmd, separators=(',', ':')).encode('utf-8')
    # Total packet = HEADER(5) + payload + CRC(2)
    pkt_len = _PACKET_HEADER_SIZE + len(payload) + _PACKET_FOOTER_SIZE
    pkt = bytearray(pkt_len)
    pkt[0] = _HEAD1
    pkt[1] = _HEAD2
    pkt[2] = _PRO_TYPE
    struct.pack_into('<H', pkt, 3, len(payload) + _PACKET_FOOTER_SIZE)
    pkt[5:5 + len(payload)] = payload
    crc = _crc16_modbus(bytes(pkt[:pkt_len - 2]))
    struct.pack_into('<H', pkt, pkt_len - 2, crc)
    return bytes(pkt)


def _parse_packets(buf: bytes) -> tuple[list[dict], bytes]:
    """
    Parse as many complete GSP packets as possible from buf.
    Returns (list_of_cmds, remaining_bytes).
    """
    cmds: list[dict] = []
    pos = 0
    while pos < len(buf) - 1:
        # Find header
        idx = buf.find(_HEADER_BYTES, pos)
        if idx < 0:
            # No header found — keep last byte in case it's the start of a header
            remaining = buf[-1:] if len(buf) > 0 else b''
            return cmds, remaining
        if idx + _PACKET_HEADER_SIZE > len(buf):
            # Not enough bytes for a full header yet
            return cmds, buf[idx:]
        payload_plus_crc_len = struct.unpack_from('<H', buf, idx + 3)[0]
        total_len = _PACKET_HEADER_SIZE + payload_plus_crc_len
        if idx + total_len > len(buf):
            # Partial packet — wait for more data
            return cmds, buf[idx:]
        pkt = buf[idx:idx + total_len]
        # Validate CRC
        recv_crc = struct.unpack_from('<H', pkt, total_len - 2)[0]
        calc_crc = _crc16_modbus(pkt[:total_len - 2])
        if recv_crc != calc_crc:
            print(f'  GoStream: CRC mismatch (recv={recv_crc:#06x} calc={calc_crc:#06x}) — skipping packet', flush=True)
            pos = idx + 2  # skip past this header and try again
            continue
        # Extract JSON payload
        json_bytes = pkt[_PACKET_HEADER_SIZE:total_len - _PACKET_FOOTER_SIZE]
        try:
            cmd = json.loads(json_bytes.decode('utf-8'))
            cmds.append(cmd)
        except (json.JSONDecodeError, UnicodeDecodeError) as e:
            print(f'  GoStream: JSON parse error: {e}', flush=True)
        pos = idx + total_len
    return cmds, buf[pos:]


# ─── Global state ─────────────────────────────────────────────────────────────

_gs_clients: Dict[str, '_GoStreamConnection'] = {}
_gs_registered: Dict[str, tuple] = {}   # {gs_id: (ip, port)}
_gs_reconnecting: Set[str] = set()
_gs_lock = threading.Lock()
_gs_notify_fn: Optional[Callable] = None


def set_gostream_notify_fn(fn: Callable) -> None:
    global _gs_notify_fn
    _gs_notify_fn = fn


def _emit_gostream_status(gs_id: str, status: str) -> None:
    if _gs_notify_fn:
        try:
            _gs_notify_fn('GOSTREAM_STATUS', {'gs_id': gs_id, 'status': status})
        except Exception:
            pass


# ─── Connection class ─────────────────────────────────────────────────────────

class _GoStreamConnection:
    """Manages a single TCP connection to a GoStream switcher."""

    def __init__(self, gs_id: str, ip: str, port: int):
        self.gs_id = gs_id
        self.ip = ip
        self.port = port
        self._sock: Optional[socket.socket] = None
        self._lock = threading.Lock()
        self._recv_buf = b''
        self._state: Dict[str, Any] = {
            'program': None,
            'preview': None,
            'transition_style': None,
            'in_transition': False,
        }
        self._state_lock = threading.Lock()
        self._connected = False
        self._recv_thread: Optional[threading.Thread] = None

    @property
    def connected(self) -> bool:
        return self._connected

    def get_state(self) -> Dict[str, Any]:
        with self._state_lock:
            return dict(self._state)

    def connect(self) -> bool:
        """Open TCP socket and start receive thread."""
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
            sock.settimeout(10)
            sock.connect((self.ip, self.port))
            sock.settimeout(None)  # switch to blocking for recv thread
            with self._lock:
                self._sock = sock
                self._connected = True
                self._recv_buf = b''
            # Start receive thread
            self._recv_thread = threading.Thread(
                target=self._recv_loop, daemon=True,
                name=f'gostream-recv-{self.gs_id}'
            )
            self._recv_thread.start()
            # Send sync requests
            self._sync_state()
            print(f'  GoStream: {self.gs_id} connected to {self.ip}:{self.port}', flush=True)
            return True
        except Exception as e:
            print(f'  GoStream: {self.gs_id} connect failed: {e}', flush=True)
            self._connected = False
            return False

    def disconnect(self):
        """Close connection cleanly."""
        self._connected = False
        with self._lock:
            if self._sock:
                try:
                    self._sock.close()
                except Exception:
                    pass
                self._sock = None
        print(f'  GoStream: {self.gs_id} disconnected', flush=True)

    def send(self, cmd: dict) -> bool:
        """Send a single command dict."""
        with self._lock:
            if not self._connected or self._sock is None:
                return False
            try:
                self._sock.sendall(_pack(cmd))
                return True
            except Exception as e:
                print(f'  GoStream: {self.gs_id} send error: {e}', flush=True)
                self._connected = False
                return False

    def _sync_state(self):
        """Request current state from device."""
        for cmd in _SYNC_CMDS:
            self.send(cmd)

    def _recv_loop(self):
        """Background thread: receive data, parse packets, update state."""
        while self._connected:
            try:
                with self._lock:
                    sock = self._sock
                if sock is None:
                    break
                try:
                    chunk = sock.recv(4096)
                except socket.timeout:
                    continue
                if not chunk:
                    break  # connection closed by remote
                self._recv_buf += chunk
                cmds, self._recv_buf = _parse_packets(self._recv_buf)
                for cmd in cmds:
                    self._handle_cmd(cmd)
            except (ConnectionResetError, ConnectionAbortedError, OSError):
                break
            except Exception as e:
                print(f'  GoStream: {self.gs_id} recv error: {e}', flush=True)
                break

        was_connected = self._connected
        self._connected = False
        with self._lock:
            if self._sock:
                try:
                    self._sock.close()
                except Exception:
                    pass
                self._sock = None

        if was_connected:
            print(f'  GoStream: {self.gs_id} connection lost', flush=True)
            _emit_gostream_status(self.gs_id, 'disconnected')
            # Trigger reconnect loop
            with _gs_lock:
                ip, port = _gs_registered.get(self.gs_id, (self.ip, self.port))
            _start_gostream_reconnect(self.gs_id, ip, port)

    def _handle_cmd(self, cmd: dict):
        """Process an inbound command/push from the device."""
        cmd_id = cmd.get('id', '')
        cmd_type = cmd.get('type', '')
        value = cmd.get('value', [])

        updated = False
        with self._state_lock:
            if cmd_id == _CMD_PGM:
                new_pgm = int(value[0]) if value else None
                if self._state['program'] != new_pgm:
                    self._state['program'] = new_pgm
                    updated = True
            elif cmd_id == _CMD_PVW:
                new_pvw = int(value[0]) if value else None
                if self._state['preview'] != new_pvw:
                    self._state['preview'] = new_pvw
                    updated = True
            elif cmd_id == 'transitionStyle':
                style = str(value[0]).lower() if value else None
                if self._state['transition_style'] != style:
                    self._state['transition_style'] = style
                    updated = True
            elif cmd_id == 'transitionStatus':
                in_trans = bool(value[0]) if value else False
                if self._state['in_transition'] != in_trans:
                    self._state['in_transition'] = in_trans
                    updated = True

        if updated or cmd_type == _REQ_PUSH:
            _emit_gostream_status(self.gs_id, 'state_update')


# ─── Reconnect loop ───────────────────────────────────────────────────────────

def _start_gostream_reconnect(gs_id: str, ip: str, port: int) -> None:
    """Start a background thread that retries GoStream connection every 5s."""
    with _gs_lock:
        if gs_id in _gs_reconnecting:
            return
        _gs_reconnecting.add(gs_id)

    _emit_gostream_status(gs_id, 'reconnecting')

    def _loop():
        while True:
            time.sleep(5)
            with _gs_lock:
                if gs_id not in _gs_registered:
                    _gs_reconnecting.discard(gs_id)
                    return
                if gs_id in _gs_clients and _gs_clients[gs_id].connected:
                    _gs_reconnecting.discard(gs_id)
                    return
            print(f'  GoStream: Reconnecting {gs_id} at {ip}:{port}...', flush=True)
            conn = _GoStreamConnection(gs_id, ip, port)
            if conn.connect():
                with _gs_lock:
                    _gs_clients[gs_id] = conn
                    _gs_reconnecting.discard(gs_id)
                _emit_gostream_status(gs_id, 'connected')
                print(f'  GoStream: {gs_id} reconnected', flush=True)
                return
            else:
                with _gs_lock:
                    _gs_clients.pop(gs_id, None)

    t = threading.Thread(target=_loop, daemon=True, name=f'gostream-reconnect-{gs_id}')
    t.start()


# ─── Public API ───────────────────────────────────────────────────────────────

def initialize_gostream_connection(gs_id: str, ip: str, port: int = 19010) -> bool:
    """Connect to a GoStream switcher. Starts connection in background thread."""
    def _connect_bg():
        conn = _GoStreamConnection(gs_id, ip, port)
        if conn.connect():
            with _gs_lock:
                _gs_clients[gs_id] = conn
            _emit_gostream_status(gs_id, 'connected')
        else:
            with _gs_lock:
                _gs_clients.pop(gs_id, None)
            _emit_gostream_status(gs_id, 'disconnected')
            _start_gostream_reconnect(gs_id, ip, port)

    with _gs_lock:
        _gs_registered[gs_id] = (ip, port)
        # Remove any stale connection
        old = _gs_clients.pop(gs_id, None)
        if old:
            try:
                old.disconnect()
            except Exception:
                pass

    print(f'  GoStream: Connecting {gs_id} to {ip}:{port} (background)...', flush=True)
    t = threading.Thread(target=_connect_bg, daemon=True, name=f'gostream-connect-{gs_id}')
    t.start()
    return True


def send_gostream_command(gs_id: str, command_type: str, data: Dict[str, Any]) -> bool:
    """Send a command to a connected GoStream switcher.

    command_type: 'cut', 'auto', 'program', 'preview'
    data: dict with optional 'input' (int, 1-indexed)
    """
    with _gs_lock:
        conn = _gs_clients.get(gs_id)

    if conn is None or not conn.connected:
        print(f'  GoStream: {gs_id} not connected — {command_type} dropped', flush=True)
        return False

    try:
        if command_type == 'cut':
            ok = conn.send({'id': _CMD_CUT, 'type': _REQ_SET})
            print(f'  GoStream: {gs_id} CUT')
            return ok

        elif command_type == 'auto':
            ok = conn.send({'id': _CMD_AUTO, 'type': _REQ_SET})
            print(f'  GoStream: {gs_id} AUTO')
            return ok

        elif command_type == 'program':
            src = int(data.get('input', 1))
            ok = conn.send({'id': _CMD_PGM, 'type': _REQ_SET, 'value': [src]})
            print(f'  GoStream: {gs_id} PGM -> {src}')
            return ok

        elif command_type == 'preview':
            src = int(data.get('input', 1))
            ok = conn.send({'id': _CMD_PVW, 'type': _REQ_SET, 'value': [src]})
            print(f'  GoStream: {gs_id} PVW -> {src}')
            return ok

        else:
            print(f'  GoStream: Unknown command type "{command_type}"')
            return False

    except (ConnectionResetError, ConnectionAbortedError, OSError) as e:
        print(f'  GoStream: {gs_id} connection drop on send: {e}', flush=True)
        with _gs_lock:
            _gs_clients.pop(gs_id, None)
            reg = _gs_registered.get(gs_id)
        _emit_gostream_status(gs_id, 'disconnected')
        if reg:
            _start_gostream_reconnect(gs_id, reg[0], reg[1])
        return False
    except Exception as e:
        print(f'  GoStream: {gs_id} command error: {e}', flush=True)
        return False


def get_gostream_state(gs_id: str) -> Optional[Dict[str, Any]]:
    """Return the current switcher state for gs_id, or None if not connected."""
    with _gs_lock:
        conn = _gs_clients.get(gs_id)
    if conn is None:
        return None
    state = conn.get_state()
    state['connected'] = conn.connected
    state['gs_id'] = gs_id
    return state


def get_status() -> Dict[str, Any]:
    """Return connection status for all GoStream switchers."""
    statuses: Dict[str, Any] = {}
    with _gs_lock:
        for gs_id, conn in _gs_clients.items():
            statuses[gs_id] = {
                'status': 'connected' if conn.connected else 'disconnected',
            }
        for gs_id in _gs_reconnecting:
            if gs_id not in statuses:
                statuses[gs_id] = {'status': 'reconnecting'}
    return statuses


def disconnect_gostream(gs_id: Optional[str] = None) -> None:
    """Disconnect one or all GoStream switchers."""
    with _gs_lock:
        if gs_id:
            _gs_registered.pop(gs_id, None)
            _gs_reconnecting.discard(gs_id)
            conn = _gs_clients.pop(gs_id, None)
            if conn:
                try:
                    conn.disconnect()
                except Exception:
                    pass
            print(f'  GoStream: Disconnected {gs_id}', flush=True)
        else:
            _gs_registered.clear()
            _gs_reconnecting.clear()
            for c in list(_gs_clients.values()):
                try:
                    c.disconnect()
                except Exception:
                    pass
            _gs_clients.clear()
            print('  GoStream: All switchers disconnected', flush=True)
