"""Datavideo SE-2600 client — Datavideo SE-2600 / SE-2600MU / HS-2600 switcher.

This module speaks the SE-2600 **Ethernet Command Protocol** (binary, little-
endian, length-prefixed TCP). It is modelled on ``tricaster_client.py`` for the
public-API shape, lifecycle, reconnect loop, dispatch, tally and status events,
but the internals hold a **persistent TCP socket** (adapted from
``gostream_client.py``) because — unlike TriCaster's stateless HTTP — the
SE-2600 is a persistent binary socket.

Protocol summary (from the official SE-2600 Ethernet Control Operation Guide,
Version E1, 20 Sept 2024; see se2600-integration-plan.md §3.5):

  * Every packet is an array of 32-bit little-endian words (``Dword``):
        Dword0 = packet size in BYTES (incl. this word)
        Dword1 = command (0 = GET_CONTROL, 1 = SET_CONTROL)
        Dword2 = Parameter1 = (Section << 16) | Control     ("the address")
        Dword3 = Parameter2 = value                          (for SET)
        (additional Param1/Param2 pairs may follow in one SET packet)
  * NO magic header, NO CRC, NO escaping, NO login/auth. Framing is purely
    length-prefixed by Dword0.
  * The Command Protocol is strictly request→response: every command returns a
    reply (OK = 8 bytes ``08 00 00 00 01 00 00 00``; GET-echo observed at 24 B).
    Parse by the size field, never a fixed length.
  * Command port is the **even** port (default 5002). Never connect the Command
    Protocol to an odd RealTime port (5001/5003…) — it desyncs.
  * **Sources are 1-based at the wire**: value N == Input N (1..8); 0 == Black.
    Do NOT copy TriCaster's ``src - 1`` offset — that would select Black for
    Input 1.

Simulator: pass an ip in {"SIM", "SIMULATOR", "localhost"} or set
``PRODUCTIONAIO_DATAVIDEO_SIM=1`` to auto-launch an in-process
``DatavideoSimulator`` (see datavideo_simulator.py) and connect to it. This lets
the whole UI→IPC→backend path run end-to-end with no hardware.
"""

from __future__ import annotations

import os
import socket
import struct
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple

# ─── Command opcodes (Dword 1) ────────────────────────────────────────────────

DV_CMD_GET = 0            # DV_COMMAND_GET_CONTROL
DV_CMD_SET = 1            # DV_COMMAND_SET_CONTROL

# ─── Reply result codes (Dword 1 of an 8-byte reply) ──────────────────────────

DV_RESULT_ERROR = 0
DV_RESULT_OK = 1

# ─── Sections (high 16 bits of Parameter1) ────────────────────────────────────

SEC_STATUS = 0
SEC_SYSTEM = 1
SEC_SWITCHER = 2
SEC_TRANSITION_CTRL = 7
SEC_MEMORY_CTRL = 8

# ─── SWITCHER (section 2) control IDs ──────────────────────────────────────────

SW_KEY1_ON = 19           # 0x13 — upstream keyer 1 on-air toggle (confirmed)
SW_PGM_SRC = 148          # 0x94 — program bus source
SW_PST_SRC = 149          # 0x95 — preset/preview bus source (a.k.a. PVW_SRC)
SW_TRANS_TYPE = 150       # 0x96 — 0=Mix 1=Wipe 2=Clip 3=DVE
SW_FTB_ENABLE = 195       # 0xC3

# ─── TRANSITION_CTRL (section 7) control IDs ──────────────────────────────────

ME_TRANS_COMMAND = 0
ME_TRANS_DURATION = 3     # frames
DSK_TRANS_COMMAND = 5     # same command set as ME_TRANS_COMMAND (per spec §1.4)
FTB_TRANS_COMMAND = 10    # 0x0A

# ─── ME_TRANS_COMMAND values ──────────────────────────────────────────────────

TC_STOP = 0
TC_RUN = 1
TC_PAUSE = 2
TC_CONTINUE = 3
TC_GOTO_START = 4
TC_GOTO_END = 5           # CUT (jump straight to completed — instantaneous swap)
TC_RESTART = 6
TC_STOP_CLEAR = 7
TC_READY = 8

# ─── SWITCHER_TRANS_TYPE values ───────────────────────────────────────────────

TRANS_MIX = 0
TRANS_WIPE = 1
TRANS_CLIP = 2
TRANS_DVE = 3

# ─── MEMORY_CTRL (section 8) control IDs / values ─────────────────────────────

MEMORY_SELECT = 0
MEMORY_COMMAND = 1
MEMORY_CMD_LOAD = 1

# ─── Source values (PGM/PST/keyer/aux) ────────────────────────────────────────

SRC_BLACK = 0             # Inputs are 1-based at the wire: value N == Input N (1..8)
SRC_MATTE = 17
SRC_PATTERN = 18
SRC_STILL1 = 19
SRC_STILL2 = 20
SRC_FLEX = 21
MIN_INPUT = 1             # SE-2600 has Inputs 1..8 only
MAX_INPUT = 8

# ─── Ports ────────────────────────────────────────────────────────────────────

DV_DEFAULT_CMD_PORT = 5002        # even = Command port. NEVER use odd RT ports.
DV_CONN_REQUEST_PORT = 5009       # optional free-port discovery
DV_CONN_REQUEST_CMD = 0x55AA0001  # payload sent to :5009

_RECV_TIMEOUT = 2.0               # seconds to wait for a command reply
_CONNECT_TIMEOUT = 5.0            # seconds for the initial TCP connect

# Values that route the connection to an auto-spawned in-process simulator
# instead of a real device (mirrors atem_client's SIM sentinels). NOTE:
# "localhost"/"127.0.0.1" are deliberately NOT sentinels — those are treated as
# a normal host so you can point the app at a *separately* running
# `python datavideo_simulator.py`. Use host "SIM" (or the env var) for the
# in-process auto-spawn path.
_SIM_IPS = {"SIM", "SIMULATOR"}

# The documented RealTime ports — connecting the Command Protocol to one of
# these "appears to work then desyncs" (§1.5-E). Warn if a user configures one.
_RT_PORTS = {5001, 5003, 5005, 5007}


# ─── Framing: pack / parse ────────────────────────────────────────────────────

def _dv_addr(section: int, control: int) -> int:
    """Parameter1 = (Section << 16) | Control, as one uint32."""
    return ((section & 0xFFFF) << 16) | (control & 0xFFFF)


def _dv_pack(opcode: int, pairs: List[Tuple[int, ...]]) -> bytes:
    """Encode a Command-Protocol packet.

    ``opcode`` is DV_CMD_SET or DV_CMD_GET. ``pairs`` is a list of tuples:
        SET → (section, control, value)   — value word follows each address
        GET → (section, control)          — no value word

    A single SET packet may carry multiple (address, value) pairs (e.g. FTB =
    enable + run in one packet). Frame layout:
        Dword0 = size bytes (incl. this word)
        Dword1 = opcode
        then, per pair: addr [, value]
    """
    words: List[int] = [opcode & 0xFFFFFFFF]
    for pair in pairs:
        section, control = pair[0], pair[1]
        words.append(_dv_addr(section, control))
        if opcode == DV_CMD_SET:
            value = pair[2] if len(pair) > 2 else 0
            words.append(value & 0xFFFFFFFF)
    size = 4 * (1 + len(words))            # +1 for the size word itself
    return struct.pack('<%dI' % (1 + len(words)), size, *words)


def _dv_pack_set(pairs: List[Tuple[int, int, int]]) -> bytes:
    """Convenience wrapper: encode a SET_CONTROL packet from (section, control,
    value) triples."""
    return _dv_pack(DV_CMD_SET, list(pairs))


def _dv_pack_get(section: int, control: int) -> bytes:
    """Convenience wrapper: encode a GET_CONTROL packet (size 0x0C)."""
    return _dv_pack(DV_CMD_GET, [(section, control)])


def _dv_parse(buf: bytes) -> Tuple[List[dict], bytes]:
    """Pull complete reply packets out of buf; return (replies, remaining).

    NO header/CRC — frames are length-prefixed by Dword0 (byte count). Trust the
    size field; reply lengths vary (OK = 8, GET-echo observed at 24). Handles
    partial packets split across TCP reads by returning the unconsumed tail.
    """
    out: List[dict] = []
    pos = 0
    while len(buf) - pos >= 8:                      # need at least size + cmd
        (size,) = struct.unpack_from('<I', buf, pos)
        if size < 8 or size % 4:                    # sanity: min 2 dwords, word-aligned
            return out, b''                         # corrupt stream — drop the rest
        if pos + size > len(buf):
            break                                   # partial packet — wait for more
        words = struct.unpack_from('<%dI' % (size // 4), buf, pos)
        out.append({'size': size, 'cmd': words[1], 'words': words[2:]})
        pos += size
    return out, buf[pos:]


def _discover_command_port(ip: str) -> Optional[int]:
    """Ask :5009 for a free RealTime port; the Command port = RT + 1.

    Optional robustness for the "port 5002 busy (another controller connected)"
    case. Returns None on failure (caller should fall back to the default port).
    """
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(3)
        s.connect((ip, DV_CONN_REQUEST_PORT))
        s.sendall(struct.pack('<II', 8, DV_CONN_REQUEST_CMD))   # 08 00 00 00 01 00 AA 55
        _, info = struct.unpack('<II', s.recv(8))
        s.close()
    except (OSError, struct.error):
        return None
    if (info & 0xFFFF0000) != 0xAA550000:           # 0xAA55FFFF = none free
        return None
    rt = info & 0xFFFF                               # e.g. 0x1389 = 5001
    return rt + 1                                    # Command port


# ─── Global state (renamed 1:1 from tricaster_client) ─────────────────────────

_dv_clients: Dict[str, '_DatavideoConnection'] = {}
_dv_registered: Dict[str, Tuple[str, int]] = {}   # {datavideo_id: (ip, port)}
_dv_reconnecting: set = set()
_dv_lock = threading.Lock()
_dv_notify_fn: Optional[Callable] = None


def set_datavideo_notify_fn(fn: Callable) -> None:
    global _dv_notify_fn
    _dv_notify_fn = fn


def _emit_datavideo_status(datavideo_id: str, status: str) -> None:
    if _dv_notify_fn:
        try:
            _dv_notify_fn('DATAVIDEO_STATUS', {'datavideo_id': datavideo_id, 'status': status})
        except Exception:
            pass


def _is_sim_ip(ip: str) -> bool:
    if os.environ.get('PRODUCTIONAIO_DATAVIDEO_SIM', '0') == '1':
        return True
    return (ip or '').strip().upper() in _SIM_IPS


# ─── Connection class ─────────────────────────────────────────────────────────

class _DatavideoConnection:
    """Manages a single persistent TCP connection to an SE-2600.

    The Command Protocol is strictly request→response with no unsolicited push,
    so — unlike GoStream — there is no always-on receive thread. Instead each
    command does a synchronous send→recv-reply under the socket lock
    (``_dv_send``). Local tally is tracked optimistically and swapped on cut/auto
    (exactly like TriCaster's ``update_tally``); a GET poll for authoritative
    tally is a documented Phase-2 add.
    """

    def __init__(self, datavideo_id: str, ip: str, port: int = DV_DEFAULT_CMD_PORT):
        self.datavideo_id = datavideo_id
        self.ip = ip
        self.port = port
        self._sock: Optional[socket.socket] = None
        self._lock = threading.Lock()          # guards the socket + send/recv
        self._connected = False
        self._state_lock = threading.Lock()
        self._state: Dict[str, Any] = {
            'program': 1,
            'preview': 2,
            'transition_type': 'mix',
            'rate': 60,
            'input_count': MAX_INPUT,
        }

    @property
    def connected(self) -> bool:
        return self._connected

    # ── lifecycle ────────────────────────────────────────────────────────────

    def connect(self) -> bool:
        """Open the TCP socket to the even Command port. Returns True on success.

        Simpler than GoStream: no receive thread — replies are drained
        synchronously by ``_dv_send``.
        """
        if self.port in _RT_PORTS:
            # Guard §1.5-E: the Command Protocol must use an even Command port.
            # A documented RealTime port "appears to work then desyncs".
            print(f'  Datavideo: {self.datavideo_id} WARNING port {self.port} is a '
                  f'RealTime port; the Command Protocol needs an even Command port '
                  f'(e.g. {self.port + 1}). Continuing anyway.', flush=True)
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
            sock.settimeout(_CONNECT_TIMEOUT)
            sock.connect((self.ip, self.port))
            with self._lock:
                self._sock = sock
                self._connected = True
            print(f'  Datavideo: {self.datavideo_id} connected to {self.ip}:{self.port}', flush=True)
            return True
        except Exception as e:
            print(f'  Datavideo: {self.datavideo_id} connect failed: {e}', flush=True)
            self._connected = False
            return False

    def disconnect(self) -> None:
        self._connected = False
        with self._lock:
            if self._sock:
                try:
                    self._sock.close()
                except Exception:
                    pass
                self._sock = None
        print(f'  Datavideo: {self.datavideo_id} disconnected', flush=True)

    # ── low-level send/recv ──────────────────────────────────────────────────

    def _dv_send(self, packet: bytes) -> bool:
        """Send one packet under the socket lock and drain its reply.

        Returns True on DV_RESULT_OK, False on error/no-reply. The Command
        Protocol is strictly request→response so we read exactly one reply per
        command. On a transport error the connection is marked down so the
        dispatch layer can trigger a reconnect.
        """
        with self._lock:
            if not self._connected or self._sock is None:
                return False
            try:
                self._sock.sendall(packet)
                self._sock.settimeout(_RECV_TIMEOUT)
                chunk = self._sock.recv(256)        # replies are small (8–24 B)
                if not chunk:
                    self._connected = False
                    return False
                replies, _ = _dv_parse(chunk)
                return bool(replies) and replies[0]['cmd'] == DV_RESULT_OK
            except (socket.timeout, ConnectionError, OSError) as e:
                print(f'  Datavideo: {self.datavideo_id} send/recv error: {e}', flush=True)
                self._connected = False
                return False

    # ── state ────────────────────────────────────────────────────────────────

    def get_state(self) -> Dict[str, Any]:
        with self._state_lock:
            return dict(self._state)

    def update_tally(self, program: Optional[int] = None, preview: Optional[int] = None) -> None:
        with self._state_lock:
            if program is not None:
                self._state['program'] = int(program)
            if preview is not None:
                self._state['preview'] = int(preview)

    # ── high-level commands (1-based inputs at the wire — NO src-1) ──────────

    @staticmethod
    def _valid_input(n: int) -> bool:
        return MIN_INPUT <= n <= MAX_INPUT

    def program(self, input_num: int) -> bool:
        """PGM bus select. Input N (1..8) → wire value N (no offset)."""
        n = int(input_num)
        if not self._valid_input(n):
            print(f'  Datavideo: {self.datavideo_id} PGM input {n} out of range '
                  f'({MIN_INPUT}..{MAX_INPUT}) — rejected', flush=True)
            return False
        ok = self._dv_send(_dv_pack_set([(SEC_SWITCHER, SW_PGM_SRC, n)]))
        if ok:
            self.update_tally(program=n)
            print(f'  Datavideo: {self.datavideo_id} PGM -> {n}')
        return ok

    def preview(self, input_num: int) -> bool:
        """PVW/PST bus select. Input N (1..8) → wire value N (no offset)."""
        n = int(input_num)
        if not self._valid_input(n):
            print(f'  Datavideo: {self.datavideo_id} PVW input {n} out of range '
                  f'({MIN_INPUT}..{MAX_INPUT}) — rejected', flush=True)
            return False
        ok = self._dv_send(_dv_pack_set([(SEC_SWITCHER, SW_PST_SRC, n)]))
        if ok:
            self.update_tally(preview=n)
            print(f'  Datavideo: {self.datavideo_id} PVW -> {n}')
        return ok

    def cut(self) -> bool:
        """Hard cut: ME_TRANS_COMMAND = GotoEnd. Swaps PGM/PVW locally."""
        state = self.get_state()
        old_pgm, old_pvw = state.get('program'), state.get('preview')
        ok = self._dv_send(_dv_pack_set([(SEC_TRANSITION_CTRL, ME_TRANS_COMMAND, TC_GOTO_END)]))
        if ok:
            self.update_tally(program=old_pvw, preview=old_pgm)
            print(f'  Datavideo: {self.datavideo_id} CUT')
        return ok

    def auto(self, frames: Optional[int] = None) -> bool:
        """Auto transition: (optionally set duration, then) ME_TRANS_COMMAND=Run.
        Swaps PGM/PVW locally."""
        if frames is not None:
            self.rate(int(frames))
        state = self.get_state()
        old_pgm, old_pvw = state.get('program'), state.get('preview')
        ok = self._dv_send(_dv_pack_set([(SEC_TRANSITION_CTRL, ME_TRANS_COMMAND, TC_RUN)]))
        if ok:
            self.update_tally(program=old_pvw, preview=old_pgm)
            print(f'  Datavideo: {self.datavideo_id} AUTO')
        return ok

    def transition_type(self, t: str) -> bool:
        """SWITCHER_TRANS_TYPE = mix(0) | wipe(1)."""
        mapping = {'mix': TRANS_MIX, 'wipe': TRANS_WIPE}
        key = str(t).lower()
        if key not in mapping:
            print(f'  Datavideo: {self.datavideo_id} unknown transition type "{t}"', flush=True)
            return False
        ok = self._dv_send(_dv_pack_set([(SEC_SWITCHER, SW_TRANS_TYPE, mapping[key])]))
        if ok:
            with self._state_lock:
                self._state['transition_type'] = key
            print(f'  Datavideo: {self.datavideo_id} TRANS_TYPE -> {key}')
        return ok

    def rate(self, frames: int) -> bool:
        """ME_TRANS_DURATION in frames."""
        f = int(frames)
        ok = self._dv_send(_dv_pack_set([(SEC_TRANSITION_CTRL, ME_TRANS_DURATION, f)]))
        if ok:
            with self._state_lock:
                self._state['rate'] = f
            print(f'  Datavideo: {self.datavideo_id} RATE -> {f} frames')
        return ok

    def ftb(self, on: bool) -> bool:
        """Fade-to-black. ON = enable + run (spec worked example).

        The spec only documents the "activate" example (FTB_ENABLE=1 + run);
        the OFF form (FTB_ENABLE=0 + run) is inferred symmetrically. See PR
        notes / spec-ambiguity list.
        """
        enable = 1 if on else 0
        ok = self._dv_send(_dv_pack_set([
            (SEC_SWITCHER, SW_FTB_ENABLE, enable),
            (SEC_TRANSITION_CTRL, FTB_TRANS_COMMAND, TC_RUN),
        ]))
        if ok:
            print(f'  Datavideo: {self.datavideo_id} FTB {"ON" if on else "OFF"}')
        return ok

    def dsk(self, idx: int, on: bool) -> bool:
        """Downstream-keyer on-air toggle.

        TODO(spec-ambiguity): the SE-2600 spec's worked examples only pin the
        *upstream* keyer on-air control (SWITCHER_KEY1_KEYER_ON = 0x13) and note
        that the shared transition command set "applies to DSK_TRANS_COMMAND
        (ctl 5)". They do NOT give a per-DSK-index on-air address or an explicit
        on/off SET control. We therefore trigger the DSK transition
        (TRANSITION_CTRL / DSK_TRANS_COMMAND = Run), which toggles the DSK
        on/off-air. ``idx`` and ``on`` are accepted for API symmetry but the
        per-index address + explicit-state SET are unconfirmed — flagged for
        the church/Datavideo-support confirmation.
        """
        ok = self._dv_send(_dv_pack_set([(SEC_TRANSITION_CTRL, DSK_TRANS_COMMAND, TC_RUN)]))
        if ok:
            print(f'  Datavideo: {self.datavideo_id} DSK{idx} toggle (requested on={on})')
        return ok

    def memory_recall(self, idx: int) -> bool:
        """Recall User Memory ``idx`` (MEMORY_SELECT=idx + MEMORY_COMMAND=LOAD)."""
        ok = self._dv_send(_dv_pack_set([
            (SEC_MEMORY_CTRL, MEMORY_SELECT, int(idx)),
            (SEC_MEMORY_CTRL, MEMORY_COMMAND, MEMORY_CMD_LOAD),
        ]))
        if ok:
            print(f'  Datavideo: {self.datavideo_id} MEMORY recall {idx}')
        return ok


# ─── Reconnect loop (cloned from tricaster_client) ────────────────────────────

def _start_datavideo_reconnect(datavideo_id: str, ip: str, port: int) -> None:
    """Background retry every 5 s until connect() succeeds or the device is
    deregistered. Mirrors tricaster_client._start_tricaster_reconnect."""
    with _dv_lock:
        if datavideo_id in _dv_reconnecting:
            return
        _dv_reconnecting.add(datavideo_id)

    _emit_datavideo_status(datavideo_id, 'reconnecting')

    def _loop():
        while True:
            time.sleep(5)
            with _dv_lock:
                if datavideo_id not in _dv_registered:
                    _dv_reconnecting.discard(datavideo_id)
                    return
                existing = _dv_clients.get(datavideo_id)
                if existing and existing.connected:
                    _dv_reconnecting.discard(datavideo_id)
                    return
            print(f'  Datavideo: Reconnecting {datavideo_id} at {ip}:{port}...', flush=True)
            conn = _make_connection(datavideo_id, ip, port)
            if conn.connect():
                with _dv_lock:
                    _dv_clients[datavideo_id] = conn
                    _dv_reconnecting.discard(datavideo_id)
                _emit_datavideo_status(datavideo_id, 'connected')
                print(f'  Datavideo: {datavideo_id} reconnected', flush=True)
                return

    t = threading.Thread(target=_loop, daemon=True, name=f'datavideo-reconnect-{datavideo_id}')
    t.start()


def _make_connection(datavideo_id: str, ip: str, port: int) -> _DatavideoConnection:
    """Build a connection, redirecting SIM ips to a local in-process simulator.

    When the ip is a SIM sentinel (or PRODUCTIONAIO_DATAVIDEO_SIM=1), we spin up
    a DatavideoSimulator bound to 127.0.0.1:<port> and point the real client at
    it, so the exact same wire path is exercised without hardware.
    """
    if _is_sim_ip(ip):
        _ensure_simulator(port)
        return _DatavideoConnection(datavideo_id, '127.0.0.1', port)
    return _DatavideoConnection(datavideo_id, ip, port)


# ── in-process simulator management ───────────────────────────────────────────

_sim_servers: Dict[int, Any] = {}     # {port: DatavideoSimulator}
_sim_lock = threading.Lock()


def _ensure_simulator(port: int) -> None:
    """Start (once) a DatavideoSimulator on 127.0.0.1:<port>."""
    with _sim_lock:
        if port in _sim_servers:
            return
        try:
            from modules.datavideo_simulator import DatavideoSimulator
        except ImportError:
            from datavideo_simulator import DatavideoSimulator  # test/standalone
        sim = DatavideoSimulator(host='127.0.0.1', port=port)
        sim.start()
        _sim_servers[port] = sim
        print(f'  Datavideo: in-process simulator started on 127.0.0.1:{port}', flush=True)


# ─── Public API (renamed 1:1 from tricaster_client) ───────────────────────────

def initialize_datavideo_connection(datavideo_id: str, ip: str,
                                    port: int = DV_DEFAULT_CMD_PORT) -> bool:
    """Connect to an SE-2600 in the background. Returns True optimistically; the
    status callback reports 'connected'/'reconnecting' shortly after."""
    def _connect_bg():
        conn = _make_connection(datavideo_id, ip, port)
        if conn.connect():
            with _dv_lock:
                _dv_clients[datavideo_id] = conn
            _emit_datavideo_status(datavideo_id, 'connected')
        else:
            with _dv_lock:
                _dv_clients.pop(datavideo_id, None)
            _emit_datavideo_status(datavideo_id, 'disconnected')
            _start_datavideo_reconnect(datavideo_id, ip, port)

    with _dv_lock:
        _dv_registered[datavideo_id] = (ip, port)
        old = _dv_clients.pop(datavideo_id, None)
        if old:
            try:
                old.disconnect()
            except Exception:
                pass

    print(f'  Datavideo: Connecting {datavideo_id} to {ip}:{port} (background)...', flush=True)
    t = threading.Thread(target=_connect_bg, daemon=True, name=f'datavideo-connect-{datavideo_id}')
    t.start()
    return True


def send_datavideo_command(datavideo_id: str, command_type: str, data: Dict[str, Any]) -> bool:
    """Dispatch a switcher command.

    command_type: 'program' | 'preview' | 'cut' | 'auto' | 'transition_type'
                  | 'rate' | 'ftb' | 'dsk' | 'memory_recall'
    data:
        program/preview → {'input': int (1-based, 1..8)}
        auto            → optional {'frames': int}
        transition_type → {'type': 'mix'|'wipe'}
        rate            → {'frames': int}
        ftb             → optional {'on': bool} (default True)
        dsk             → {'index': int, 'on': bool}
        memory_recall   → {'index': int}
    """
    with _dv_lock:
        conn = _dv_clients.get(datavideo_id)

    if conn is None or not conn.connected:
        print(f'  Datavideo: {datavideo_id} not connected — {command_type} dropped', flush=True)
        return False

    result = False
    try:
        if command_type == 'program':
            result = conn.program(int(data.get('input', 1)))
        elif command_type == 'preview':
            result = conn.preview(int(data.get('input', 1)))
        elif command_type == 'cut':
            result = conn.cut()
        elif command_type == 'auto':
            frames = data.get('frames')
            result = conn.auto(int(frames) if frames is not None else None)
        elif command_type == 'transition_type':
            result = conn.transition_type(str(data.get('type', 'mix')))
        elif command_type == 'rate':
            result = conn.rate(int(data.get('frames', 60)))
        elif command_type == 'ftb':
            result = conn.ftb(bool(data.get('on', True)))
        elif command_type == 'dsk':
            result = conn.dsk(int(data.get('index', 1)), bool(data.get('on', True)))
        elif command_type == 'memory_recall':
            result = conn.memory_recall(int(data.get('index', 1)))
        else:
            print(f'  Datavideo: Unknown command type "{command_type}"')
            return False
    except Exception as e:
        print(f'  Datavideo: {datavideo_id} command error: {e}', flush=True)

    # A transport-level failure marks the connection down WITHOUT raising (the
    # socket helper swallows the error and returns False). Detect that here and
    # kick off the disconnect + reconnect loop so a dead SE-2600 is retried.
    if not conn.connected:
        with _dv_lock:
            reg = _dv_registered.get(datavideo_id)
            _dv_clients.pop(datavideo_id, None)
        _emit_datavideo_status(datavideo_id, 'disconnected')
        if reg:
            _start_datavideo_reconnect(datavideo_id, reg[0], reg[1])

    return result


def get_datavideo_state(datavideo_id: str) -> Optional[Dict[str, Any]]:
    """Return the cached switcher state for datavideo_id, or None if unknown."""
    with _dv_lock:
        conn = _dv_clients.get(datavideo_id)
    if conn is None:
        return None
    state = conn.get_state()
    state['connected'] = conn.connected
    state['datavideo_id'] = datavideo_id
    return state


def get_status() -> Dict[str, Any]:
    """Return connection status for all SE-2600s."""
    statuses: Dict[str, Any] = {}
    with _dv_lock:
        for datavideo_id, conn in _dv_clients.items():
            statuses[datavideo_id] = {
                'status': 'connected' if conn.connected else 'disconnected',
            }
        for datavideo_id in _dv_reconnecting:
            if datavideo_id not in statuses:
                statuses[datavideo_id] = {'status': 'reconnecting'}
    return statuses


def disconnect_datavideo(datavideo_id: Optional[str] = None) -> None:
    """Disconnect one or all SE-2600s and stop their reconnect loops."""
    with _dv_lock:
        if datavideo_id:
            _dv_registered.pop(datavideo_id, None)
            _dv_reconnecting.discard(datavideo_id)
            conn = _dv_clients.pop(datavideo_id, None)
            if conn:
                try:
                    conn.disconnect()
                except Exception:
                    pass
            print(f'  Datavideo: Disconnected {datavideo_id}', flush=True)
        else:
            _dv_registered.clear()
            _dv_reconnecting.clear()
            for c in list(_dv_clients.values()):
                try:
                    c.disconnect()
                except Exception:
                    pass
            _dv_clients.clear()
            print('  Datavideo: All switchers disconnected', flush=True)
