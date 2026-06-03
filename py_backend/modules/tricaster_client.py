"""TriCaster client — NewTek / Vizrt TriCaster HTTP shortcut control.

TriCaster exposes a simple HTTP "shortcut" interface on port 5952 by default
(no auth on local LAN). All control is GET requests of the form:

    http://<ip>:5952/v1/shortcut?name=<command>&value=<value>

Useful shortcut names (used here):
    main_a_row   — PGM bus select. value=1..N (1-based)
    main_b_row   — PVW bus select. value=1..N (1-based)
    main_take    — hard cut PVW→PGM
    main_auto    — automatic transition PVW→PGM

State / input discovery:
    http://<ip>:5952/v1/dictionary?key=switcher
    Returns XML describing the current input list and source labels. For MVP
    we attempt a lightweight parse for input short-names; if that fails we
    fall back to numeric "Input N" labels.

This module mirrors gostream_client.py in shape — connection class with
reconnect loop, send_tricaster_command, get_tricaster_state, get_status,
disconnect_tricaster, and a notify callback for status events.
"""

from __future__ import annotations

import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, Optional, Set, Tuple

# ─── Shortcut names ───────────────────────────────────────────────────────────

_SC_PGM = 'main_a_row'
_SC_PVW = 'main_b_row'
_SC_TAKE = 'main_take'
_SC_AUTO = 'main_auto'

_DEFAULT_PORT = 5952
_HTTP_TIMEOUT = 4  # seconds — TriCaster usually replies within ~50 ms on LAN


# ─── Global state ─────────────────────────────────────────────────────────────

_tc_clients: Dict[str, '_TriCasterConnection'] = {}
_tc_registered: Dict[str, Tuple[str, int]] = {}   # {tc_id: (ip, port)}
_tc_reconnecting: Set[str] = set()
_tc_lock = threading.Lock()
_tc_notify_fn: Optional[Callable] = None


def set_tricaster_notify_fn(fn: Callable) -> None:
    global _tc_notify_fn
    _tc_notify_fn = fn


def _emit_tricaster_status(tc_id: str, status: str) -> None:
    if _tc_notify_fn:
        try:
            _tc_notify_fn('TRICASTER_STATUS', {'tc_id': tc_id, 'status': status})
        except Exception:
            pass


# ─── Connection class ─────────────────────────────────────────────────────────

class _TriCasterConnection:
    """Holds connection metadata and a local tally for one TriCaster.

    The shortcut protocol is stateless HTTP — there is no persistent socket
    to manage. We treat "connected" as "the last request succeeded" and the
    reconnect loop simply re-probes the endpoint until it answers.
    """

    def __init__(self, tc_id: str, ip: str, port: int = _DEFAULT_PORT):
        self.tc_id = tc_id
        self.ip = ip
        self.port = port
        self._connected = False
        self._state_lock = threading.Lock()
        self._state: Dict[str, Any] = {
            'program': 1,
            'preview': 2,
            'input_count': 8,
            'labels': {},
        }

    @property
    def connected(self) -> bool:
        return self._connected

    def _shortcut_url(self, name: str, value: Optional[Any] = None) -> str:
        params = {'name': name}
        if value is not None:
            params['value'] = str(value)
        return f'http://{self.ip}:{self.port}/v1/shortcut?{urllib.parse.urlencode(params)}'

    def _dictionary_url(self, key: str) -> str:
        return f'http://{self.ip}:{self.port}/v1/dictionary?key={urllib.parse.quote(key)}'

    def _http_get(self, url: str) -> Optional[bytes]:
        try:
            req = urllib.request.Request(url, method='GET')
            with urllib.request.urlopen(req, timeout=_HTTP_TIMEOUT) as resp:
                return resp.read()
        except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, OSError) as e:
            print(f'  TriCaster: {self.tc_id} HTTP error on {url}: {e}', flush=True)
            return None

    def probe(self) -> bool:
        """Best-effort liveness check by fetching the switcher dictionary.

        Returns True if the TriCaster answered any 2xx response (even an
        empty body). Used both for initial connect and for the reconnect loop.
        """
        url = self._dictionary_url('switcher')
        try:
            req = urllib.request.Request(url, method='GET')
            with urllib.request.urlopen(req, timeout=_HTTP_TIMEOUT) as resp:
                body = resp.read()
            self._connected = True
            self._parse_switcher_dictionary(body)
            return True
        except Exception as e:
            print(f'  TriCaster: {self.tc_id} probe failed: {e}', flush=True)
            self._connected = False
            return False

    def _parse_switcher_dictionary(self, body: bytes) -> None:
        """Lightweight XML scrape for input short-names.

        TriCaster's dictionary response is an XML document with elements like
        <input name="input1" physical_input="Input 1" short_name="CAM1" .../>.
        We use a regex rather than a full parser so a schema change on a new
        firmware version simply falls back to numeric labels instead of
        crashing the connection.
        """
        try:
            text = body.decode('utf-8', errors='replace')
        except Exception:
            return

        labels: Dict[str, str] = {}
        # Match <input ... short_name="..." ... name="inputN" ...> in any order
        for match in re.finditer(r'<input\b([^>]*)/?>', text):
            attrs = match.group(1)
            name_m = re.search(r'\bname\s*=\s*"input(\d+)"', attrs, re.IGNORECASE)
            if not name_m:
                continue
            idx = name_m.group(1)
            short_m = re.search(r'\bshort_name\s*=\s*"([^"]+)"', attrs, re.IGNORECASE)
            phys_m = re.search(r'\bphysical_input\s*=\s*"([^"]+)"', attrs, re.IGNORECASE)
            label = None
            if short_m and short_m.group(1).strip():
                label = short_m.group(1).strip()
            elif phys_m and phys_m.group(1).strip():
                label = phys_m.group(1).strip()
            if label:
                labels[idx] = label

        with self._state_lock:
            if labels:
                self._state['labels'] = labels
                # Track highest seen input index as a soft input_count hint
                try:
                    max_idx = max(int(k) for k in labels.keys())
                    self._state['input_count'] = max(self._state['input_count'], max_idx)
                except ValueError:
                    pass

    def send_shortcut(self, name: str, value: Optional[Any] = None) -> bool:
        url = self._shortcut_url(name, value)
        if self._http_get(url) is None:
            self._connected = False
            return False
        self._connected = True
        return True

    def get_state(self) -> Dict[str, Any]:
        with self._state_lock:
            return dict(self._state)

    def update_tally(self, program: Optional[int] = None, preview: Optional[int] = None) -> None:
        with self._state_lock:
            if program is not None:
                self._state['program'] = int(program)
            if preview is not None:
                self._state['preview'] = int(preview)

    def disconnect(self) -> None:
        self._connected = False


# ─── Reconnect loop ───────────────────────────────────────────────────────────

def _start_tricaster_reconnect(tc_id: str, ip: str, port: int) -> None:
    """Background retry every 5 s until probe() succeeds or the TriCaster is
    deregistered. Mirrors gostream_client._start_gostream_reconnect."""
    with _tc_lock:
        if tc_id in _tc_reconnecting:
            return
        _tc_reconnecting.add(tc_id)

    _emit_tricaster_status(tc_id, 'reconnecting')

    def _loop():
        while True:
            time.sleep(5)
            with _tc_lock:
                if tc_id not in _tc_registered:
                    _tc_reconnecting.discard(tc_id)
                    return
                existing = _tc_clients.get(tc_id)
                if existing and existing.connected:
                    _tc_reconnecting.discard(tc_id)
                    return
            print(f'  TriCaster: Reconnecting {tc_id} at {ip}:{port}...', flush=True)
            conn = _TriCasterConnection(tc_id, ip, port)
            if conn.probe():
                with _tc_lock:
                    _tc_clients[tc_id] = conn
                    _tc_reconnecting.discard(tc_id)
                _emit_tricaster_status(tc_id, 'connected')
                print(f'  TriCaster: {tc_id} reconnected', flush=True)
                return

    t = threading.Thread(target=_loop, daemon=True, name=f'tricaster-reconnect-{tc_id}')
    t.start()


# ─── Public API ───────────────────────────────────────────────────────────────

def initialize_tricaster_connection(tc_id: str, ip: str, port: int = _DEFAULT_PORT) -> bool:
    """Probe a TriCaster in the background. Returns True optimistically; the
    status callback will report 'connected' or 'reconnecting' shortly."""
    def _connect_bg():
        conn = _TriCasterConnection(tc_id, ip, port)
        if conn.probe():
            with _tc_lock:
                _tc_clients[tc_id] = conn
            _emit_tricaster_status(tc_id, 'connected')
            print(f'  TriCaster: {tc_id} connected to {ip}:{port}', flush=True)
        else:
            with _tc_lock:
                _tc_clients.pop(tc_id, None)
            _emit_tricaster_status(tc_id, 'disconnected')
            _start_tricaster_reconnect(tc_id, ip, port)

    with _tc_lock:
        _tc_registered[tc_id] = (ip, port)
        old = _tc_clients.pop(tc_id, None)
        if old:
            try:
                old.disconnect()
            except Exception:
                pass

    print(f'  TriCaster: Connecting {tc_id} to {ip}:{port} (background)...', flush=True)
    t = threading.Thread(target=_connect_bg, daemon=True, name=f'tricaster-connect-{tc_id}')
    t.start()
    return True


def send_tricaster_command(tc_id: str, command_type: str, data: Dict[str, Any]) -> bool:
    """Send a primary switcher command.

    command_type: 'program' | 'preview' | 'cut' | 'auto'
    data:
        program/preview → {'input': int (1-based)}
        cut/auto        → no extra fields
    """
    with _tc_lock:
        conn = _tc_clients.get(tc_id)

    if conn is None or not conn.connected:
        print(f'  TriCaster: {tc_id} not connected — {command_type} dropped', flush=True)
        return False

    try:
        if command_type == 'program':
            src = int(data.get('input', 1))
            # TriCaster shortcuts are 0-indexed at the wire, but most operator
            # docs and other PAIO switchers (ATEM, GoStream) speak in 1-based
            # input numbers. Convert here so the UI/IPC payloads stay uniform.
            ok = conn.send_shortcut(_SC_PGM, src - 1)
            if ok:
                conn.update_tally(program=src)
                print(f'  TriCaster: {tc_id} PGM -> {src}')
            return ok

        elif command_type == 'preview':
            src = int(data.get('input', 1))
            ok = conn.send_shortcut(_SC_PVW, src - 1)
            if ok:
                conn.update_tally(preview=src)
                print(f'  TriCaster: {tc_id} PVW -> {src}')
            return ok

        elif command_type == 'cut':
            # Snapshot tally so we can swap locally (TriCaster's own state
            # won't be re-read until QUERY_TRICASTER_STATE refreshes).
            state = conn.get_state()
            old_pgm, old_pvw = state.get('program'), state.get('preview')
            ok = conn.send_shortcut(_SC_TAKE)
            if ok:
                conn.update_tally(program=old_pvw, preview=old_pgm)
                print(f'  TriCaster: {tc_id} TAKE')
            return ok

        elif command_type == 'auto':
            state = conn.get_state()
            old_pgm, old_pvw = state.get('program'), state.get('preview')
            ok = conn.send_shortcut(_SC_AUTO)
            if ok:
                conn.update_tally(program=old_pvw, preview=old_pgm)
                print(f'  TriCaster: {tc_id} AUTO')
            return ok

        else:
            print(f'  TriCaster: Unknown command type "{command_type}"')
            return False

    except Exception as e:
        print(f'  TriCaster: {tc_id} command error: {e}', flush=True)
        with _tc_lock:
            reg = _tc_registered.get(tc_id)
            _tc_clients.pop(tc_id, None)
        _emit_tricaster_status(tc_id, 'disconnected')
        if reg:
            _start_tricaster_reconnect(tc_id, reg[0], reg[1])
        return False


def get_tricaster_state(tc_id: str) -> Optional[Dict[str, Any]]:
    """Return the cached switcher state for tc_id, or None if not connected."""
    with _tc_lock:
        conn = _tc_clients.get(tc_id)
    if conn is None:
        return None
    state = conn.get_state()
    state['connected'] = conn.connected
    state['tc_id'] = tc_id
    return state


def get_status() -> Dict[str, Any]:
    """Return connection status for all TriCasters."""
    statuses: Dict[str, Any] = {}
    with _tc_lock:
        for tc_id, conn in _tc_clients.items():
            statuses[tc_id] = {
                'status': 'connected' if conn.connected else 'disconnected',
            }
        for tc_id in _tc_reconnecting:
            if tc_id not in statuses:
                statuses[tc_id] = {'status': 'reconnecting'}
    return statuses


def disconnect_tricaster(tc_id: Optional[str] = None) -> None:
    """Disconnect one or all TriCasters and stop their reconnect loops."""
    with _tc_lock:
        if tc_id:
            _tc_registered.pop(tc_id, None)
            _tc_reconnecting.discard(tc_id)
            conn = _tc_clients.pop(tc_id, None)
            if conn:
                try:
                    conn.disconnect()
                except Exception:
                    pass
            print(f'  TriCaster: Disconnected {tc_id}', flush=True)
        else:
            _tc_registered.clear()
            _tc_reconnecting.clear()
            for c in list(_tc_clients.values()):
                try:
                    c.disconnect()
                except Exception:
                    pass
            _tc_clients.clear()
            print('  TriCaster: All switchers disconnected', flush=True)
