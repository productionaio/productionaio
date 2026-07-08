"""Datavideo SE-2600 simulator — a hardware-free fake switcher.

Listens on a TCP port (default 127.0.0.1:5002) and speaks the SE-2600 Ethernet
**Command Protocol** correctly, so the desktop app (and the golden-vector tests)
can connect to it exactly as if it were a real SE-2600 — no hardware required.

Modelled on ``atem_client.AtemSimulator`` in spirit (stateful, in-memory), but
network-based because the real ``datavideo_client`` connects over TCP.

What it implements (enough to drive the workspace UI end-to-end):
  * SET PGM_SRC / PST_SRC          → update program / preview source
  * SET ME_TRANS_COMMAND=GotoEnd   → CUT  (swap program/preview)
  * SET ME_TRANS_COMMAND=Run       → AUTO (swap program/preview)
  * SET ME_TRANS_DURATION          → transition rate (frames)
  * SET SWITCHER_TRANS_TYPE        → mix / wipe
  * SET FTB_ENABLE + FTB_TRANS_COMMAND → fade-to-black toggle
  * SET DSK_TRANS_COMMAND=Run      → DSK on-air toggle
  * SET MEMORY_SELECT + MEMORY_COMMAND=LOAD → memory recall
  * GET <addr>                     → echo the current value (SET-shaped, 24 B)

Every command is answered: SET → 8-byte OK, GET → 24-byte echo, matching the
spec's reply shapes so the client's request→response loop stays in sync.

Run standalone:
    python datavideo_simulator.py            # binds 127.0.0.1:5002
    python datavideo_simulator.py 5004        # custom port
"""

from __future__ import annotations

import socket
import struct
import threading
from typing import Any, Dict, Optional, Tuple

try:  # packaged import
    from modules.datavideo_client import (
        _dv_parse, _dv_addr,
        DV_CMD_GET, DV_CMD_SET, DV_RESULT_OK,
        SEC_SWITCHER, SEC_TRANSITION_CTRL, SEC_MEMORY_CTRL,
        SW_PGM_SRC, SW_PST_SRC, SW_TRANS_TYPE, SW_FTB_ENABLE,
        ME_TRANS_COMMAND, ME_TRANS_DURATION, DSK_TRANS_COMMAND, FTB_TRANS_COMMAND,
        MEMORY_SELECT, MEMORY_COMMAND,
        TC_GOTO_END, TC_RUN,
        TRANS_MIX,
    )
except ImportError:  # standalone / test import
    from datavideo_client import (  # type: ignore
        _dv_parse, _dv_addr,
        DV_CMD_GET, DV_CMD_SET, DV_RESULT_OK,
        SEC_SWITCHER, SEC_TRANSITION_CTRL, SEC_MEMORY_CTRL,
        SW_PGM_SRC, SW_PST_SRC, SW_TRANS_TYPE, SW_FTB_ENABLE,
        ME_TRANS_COMMAND, ME_TRANS_DURATION, DSK_TRANS_COMMAND, FTB_TRANS_COMMAND,
        MEMORY_SELECT, MEMORY_COMMAND,
        TC_GOTO_END, TC_RUN,
        TRANS_MIX,
    )


def _ok_reply() -> bytes:
    """8-byte command-OK reply: 08 00 00 00 01 00 00 00."""
    return struct.pack('<II', 8, DV_RESULT_OK)


def _get_echo(addr: int, value: int) -> bytes:
    """24-byte GET reply (SET_CONTROL-shaped echo, two trailing zero dwords).

    Matches the spec's observed 0x18-byte GET reply: size, cmd=1, addr, value,
    0, 0. The client parses by the size field, so this exact length is not
    load-bearing, but we reproduce it faithfully.
    """
    return struct.pack('<IIIIII', 0x18, DV_CMD_SET, addr & 0xFFFFFFFF,
                       value & 0xFFFFFFFF, 0, 0)


class DatavideoSimulator:
    """A stateful, in-memory fake SE-2600 reachable over TCP."""

    def __init__(self, host: str = '127.0.0.1', port: int = 5002, verbose: bool = False):
        self.host = host
        self.port = port
        self.verbose = verbose
        self._server: Optional[socket.socket] = None
        self._thread: Optional[threading.Thread] = None
        self._running = False
        self._lock = threading.Lock()
        self._clients: set = set()          # live accepted client sockets
        # Control-value store keyed by (section, control). Seeded with sane
        # defaults so GETs before any SET still return something coherent.
        self._values: Dict[Tuple[int, int], int] = {
            (SEC_SWITCHER, SW_PGM_SRC): 1,
            (SEC_SWITCHER, SW_PST_SRC): 2,
            (SEC_SWITCHER, SW_TRANS_TYPE): TRANS_MIX,
            (SEC_TRANSITION_CTRL, ME_TRANS_DURATION): 60,
        }
        # Higher-level mirror for readability / test assertions.
        self.state: Dict[str, Any] = {
            'program': 1,
            'preview': 2,
            'transition_type': 'mix',
            'rate': 60,
            'ftb': False,
            'dsk': False,
            'last_memory': None,
        }

    # ── lifecycle ────────────────────────────────────────────────────────────

    def start(self) -> 'DatavideoSimulator':
        """Bind, listen, and start accepting connections on a daemon thread."""
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind((self.host, self.port))
        # If port==0 the OS picks a free one; record what we actually got so
        # callers/tests can read sim.port after start().
        self.port = srv.getsockname()[1]
        srv.listen(4)      # up to 4 controllers, like the real unit
        srv.settimeout(0.5)
        self._server = srv
        self._running = True
        self._thread = threading.Thread(target=self._accept_loop, daemon=True,
                                        name=f'datavideo-sim-{self.port}')
        self._thread.start()
        self._log(f'listening on {self.host}:{self.port}')
        return self

    def stop(self) -> None:
        """Stop accepting and forcibly drop any live controller connections.

        Closing the accepted client sockets (not just the listener) models a
        real device power-off / cable pull, so a connected controller sees the
        drop promptly instead of lingering until its next idle timeout.
        """
        self._running = False
        with self._lock:
            clients = list(self._clients)
            self._clients.clear()
        for c in clients:
            try:
                c.shutdown(socket.SHUT_RDWR)
            except Exception:
                pass
            try:
                c.close()
            except Exception:
                pass
        if self._server:
            try:
                self._server.close()
            except Exception:
                pass
            self._server = None
        self._log('stopped')

    def get_state(self) -> Dict[str, Any]:
        with self._lock:
            return dict(self.state)

    # ── server plumbing ──────────────────────────────────────────────────────

    def _accept_loop(self) -> None:
        while self._running:
            try:
                conn, addr = self._server.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            self._log(f'controller connected from {addr}')
            t = threading.Thread(target=self._handle_client, args=(conn,), daemon=True,
                                 name=f'datavideo-sim-client-{addr[1]}')
            t.start()

    def _handle_client(self, conn: socket.socket) -> None:
        buf = b''
        conn.settimeout(1.0)
        with self._lock:
            self._clients.add(conn)
        try:
            while self._running:
                try:
                    chunk = conn.recv(4096)
                except socket.timeout:
                    continue
                except OSError:
                    break
                if not chunk:
                    break                       # controller closed
                buf += chunk
                packets, buf = _dv_parse(buf)   # same length-prefixed framing
                for pkt in packets:
                    reply = self._process(pkt)
                    if reply:
                        try:
                            conn.sendall(reply)
                        except OSError:
                            return
        finally:
            with self._lock:
                self._clients.discard(conn)
            try:
                conn.close()
            except Exception:
                pass
            self._log('controller disconnected')

    # ── command processing ───────────────────────────────────────────────────

    def _process(self, pkt: dict) -> bytes:
        """Apply one parsed packet to state and return the reply bytes.

        ``pkt`` = {'size', 'cmd', 'words'} where 'words' is everything after the
        opcode: (addr, value, addr, value, ...) for SET, (addr,) for GET.
        """
        cmd = pkt.get('cmd')
        words = list(pkt.get('words', ()))

        if cmd == DV_CMD_GET:
            addr = words[0] if words else 0
            section, control = (addr >> 16) & 0xFFFF, addr & 0xFFFF
            with self._lock:
                value = self._values.get((section, control), 0)
            self._log(f'GET section={section} control={control} -> {value}')
            return _get_echo(addr, value)

        if cmd == DV_CMD_SET:
            # Walk (addr, value) pairs.
            pairs = list(zip(words[0::2], words[1::2]))
            with self._lock:
                for addr, value in pairs:
                    section, control = (addr >> 16) & 0xFFFF, addr & 0xFFFF
                    self._apply_set(section, control, value)
            return _ok_reply()

        # Unknown opcode — still reply OK so we never stall the socket.
        self._log(f'unknown opcode {cmd} — replying OK')
        return _ok_reply()

    def _apply_set(self, section: int, control: int, value: int) -> None:
        """Mutate state for a single SET (addr, value). Caller holds _lock."""
        self._values[(section, control)] = value

        if section == SEC_SWITCHER and control == SW_PGM_SRC:
            self.state['program'] = value
        elif section == SEC_SWITCHER and control == SW_PST_SRC:
            self.state['preview'] = value
        elif section == SEC_SWITCHER and control == SW_TRANS_TYPE:
            self.state['transition_type'] = 'wipe' if value else 'mix'
        elif section == SEC_SWITCHER and control == SW_FTB_ENABLE:
            self.state['ftb'] = bool(value)
        elif section == SEC_TRANSITION_CTRL and control == ME_TRANS_DURATION:
            self.state['rate'] = value
            self._values[(SEC_TRANSITION_CTRL, ME_TRANS_DURATION)] = value
        elif section == SEC_TRANSITION_CTRL and control == ME_TRANS_COMMAND:
            if value in (TC_GOTO_END, TC_RUN):
                # CUT / AUTO both complete the transition: swap PGM <-> PVW.
                pgm, pvw = self.state['program'], self.state['preview']
                self.state['program'], self.state['preview'] = pvw, pgm
                self._values[(SEC_SWITCHER, SW_PGM_SRC)] = pvw
                self._values[(SEC_SWITCHER, SW_PST_SRC)] = pgm
                self._log('transition complete — swapped PGM/PVW '
                          f'(now PGM={pvw} PVW={pgm})')
        elif section == SEC_TRANSITION_CTRL and control == DSK_TRANS_COMMAND:
            if value == TC_RUN:
                self.state['dsk'] = not self.state['dsk']
        elif section == SEC_TRANSITION_CTRL and control == FTB_TRANS_COMMAND:
            pass  # FTB run — enable flag already captured above
        elif section == SEC_MEMORY_CTRL and control == MEMORY_SELECT:
            self.state['_pending_memory'] = value
        elif section == SEC_MEMORY_CTRL and control == MEMORY_COMMAND:
            if '_pending_memory' in self.state:
                self.state['last_memory'] = self.state.pop('_pending_memory')

    def _log(self, msg: str) -> None:
        if self.verbose:
            print(f'  [SE-2600 SIM :{self.port}] {msg}', flush=True)


# ─── Standalone entry point ───────────────────────────────────────────────────

def main() -> None:
    import sys
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 5002
    sim = DatavideoSimulator(host='127.0.0.1', port=port, verbose=True)
    sim.start()
    print(f'SE-2600 simulator running on 127.0.0.1:{port} — Ctrl-C to stop.', flush=True)
    try:
        # Block the main thread while the daemon accept-loop serves clients.
        while True:
            threading.Event().wait(3600)
    except KeyboardInterrupt:
        print('\nStopping simulator...', flush=True)
        sim.stop()


if __name__ == '__main__':
    main()
