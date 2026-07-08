"""Unit tests for the Datavideo SE-2600 client + simulator.

Runnable with either:
    python -m unittest py_backend/tests/test_datavideo_client.py
    python py_backend/tests/test_datavideo_client.py
    pytest  py_backend/tests/test_datavideo_client.py

No hardware required — protocol correctness is checked against the spec's
golden byte vectors (se2600-integration-plan.md §3.5.6) and the in-process
DatavideoSimulator exercises the full TCP send→reply path.
"""

import os
import sys
import time
import unittest

# Make `modules` importable regardless of where the test is launched from.
_PY_BACKEND = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _PY_BACKEND not in sys.path:
    sys.path.insert(0, _PY_BACKEND)

from modules.datavideo_client import (  # noqa: E402
    _dv_pack, _dv_pack_set, _dv_pack_get, _dv_parse, _dv_addr,
    _DatavideoConnection,
    DV_CMD_GET, DV_CMD_SET, DV_RESULT_OK,
    SEC_SWITCHER, SEC_TRANSITION_CTRL, SEC_MEMORY_CTRL,
    SW_PGM_SRC, SW_PST_SRC, ME_TRANS_COMMAND,
    MEMORY_SELECT, MEMORY_COMMAND, MEMORY_CMD_LOAD,
    initialize_datavideo_connection, disconnect_datavideo,
    send_datavideo_command, get_datavideo_state, get_status,
    set_datavideo_notify_fn,
)
from modules.datavideo_simulator import DatavideoSimulator  # noqa: E402


# ─── Golden vectors (exact TX bytes from spec §5.3) ───────────────────────────

class TestGoldenVectors(unittest.TestCase):
    """Assert _dv_pack_* reproduces the spec's exact worked byte examples."""

    def test_pgm_select_input3(self):
        self.assertEqual(_dv_pack_set([(2, 148, 3)]).hex(),
                         '10000000010000009400020003000000')

    def test_pvw_select_input4(self):
        self.assertEqual(_dv_pack_set([(2, 149, 4)]).hex(),
                         '10000000010000009500020004000000')

    def test_cut_goto_end(self):
        self.assertEqual(_dv_pack_set([(7, 0, 5)]).hex(),
                         '10000000010000000000070005000000')

    def test_auto_run(self):
        self.assertEqual(_dv_pack_set([(7, 0, 1)]).hex(),
                         '10000000010000000000070001000000')

    def test_rate_60_frames(self):
        self.assertEqual(_dv_pack_set([(7, 3, 60)]).hex(),
                         '100000000100000003000700' '3c000000')

    def test_trans_type_wipe(self):
        self.assertEqual(_dv_pack_set([(2, 150, 1)]).hex(),
                         '10000000010000009600020001000000')

    def test_ftb_two_pairs(self):
        self.assertEqual(_dv_pack_set([(2, 195, 1), (7, 10, 1)]).hex(),
                         '1800000001000000c3000200010000000a00070001000000')

    def test_memory_recall_two_pairs(self):
        # Recall User Memory 3: MEMORY_SELECT=3 + MEMORY_COMMAND=LOAD(1) — exact
        # spec §1.4 bytes.
        expected = '1800000001000000000008000300000001000800' '01000000'
        self.assertEqual(
            _dv_pack_set([(SEC_MEMORY_CTRL, MEMORY_SELECT, 3),
                          (SEC_MEMORY_CTRL, MEMORY_COMMAND, MEMORY_CMD_LOAD)]).hex(),
            expected)

    def test_get_pgm_12_bytes(self):
        self.assertEqual(_dv_pack_get(2, 148).hex(), '0c0000000000000094000200')

    def test_generic_pack_matches_wrappers(self):
        # The task's canonical _dv_pack(opcode, pairs) must agree with the
        # convenience wrappers on both SET and GET.
        self.assertEqual(_dv_pack(DV_CMD_SET, [(2, 148, 3)]),
                         _dv_pack_set([(2, 148, 3)]))
        self.assertEqual(_dv_pack(DV_CMD_GET, [(2, 148)]),
                         _dv_pack_get(2, 148))

    def test_addr_encoding(self):
        # PGM_SRC = section 2, control 0x94 → 0x00020094
        self.assertEqual(_dv_addr(2, 0x94), 0x00020094)


# ─── Parser: replies, split/merged reads, corruption ──────────────────────────

class TestParse(unittest.TestCase):

    def test_ok_reply(self):
        oks, rest = _dv_parse(bytes.fromhex('0800000001000000'))
        self.assertEqual(len(oks), 1)
        self.assertEqual(oks[0]['cmd'], DV_RESULT_OK)
        self.assertEqual(rest, b'')

    def test_get_echo_24_bytes(self):
        # size=0x18, cmd=1, addr, value=7, 0, 0  — GET-reply padding form (§5)
        raw = bytes.fromhex('1800000001000000940002000700000000000000' '00000000')
        replies, rest = _dv_parse(raw)
        self.assertEqual(len(replies), 1)
        self.assertEqual(replies[0]['size'], 0x18)
        self.assertEqual(replies[0]['words'][0], _dv_addr(2, 148))
        self.assertEqual(replies[0]['words'][1], 7)
        self.assertEqual(rest, b'')

    def test_partial_read_buffers_tail(self):
        full = _dv_pack_set([(2, 148, 3)])
        replies, rest = _dv_parse(full[:10])          # first 10 of 16 bytes
        self.assertEqual(replies, [])
        self.assertEqual(rest, full[:10])
        # feed the rest
        replies, rest = _dv_parse(full)
        self.assertEqual(len(replies), 1)
        self.assertEqual(rest, b'')

    def test_two_merged_packets(self):
        buf = _dv_pack_set([(2, 148, 3)]) + _dv_pack_set([(2, 149, 4)])
        replies, rest = _dv_parse(buf)
        self.assertEqual(len(replies), 2)
        self.assertEqual(rest, b'')

    def test_corrupt_size_dropped(self):
        # size=6 is < 8 and not word-aligned multiples — treated as corrupt
        replies, rest = _dv_parse(bytes.fromhex('0600000001000000'))
        self.assertEqual(replies, [])
        self.assertEqual(rest, b'')


# ─── Full TCP round-trip against the simulator ────────────────────────────────

class TestSimulatorRoundTrip(unittest.TestCase):

    def setUp(self):
        self.sim = DatavideoSimulator(host='127.0.0.1', port=0).start()
        self.conn = _DatavideoConnection('test-dv', '127.0.0.1', self.sim.port)
        self.assertTrue(self.conn.connect(), 'client should connect to sim')

    def tearDown(self):
        self.conn.disconnect()
        self.sim.stop()

    def test_program_preview(self):
        self.assertTrue(self.conn.program(3))
        self.assertTrue(self.conn.preview(5))
        # local tally
        st = self.conn.get_state()
        self.assertEqual(st['program'], 3)
        self.assertEqual(st['preview'], 5)
        # sim-side state (1-based, no offset)
        self.assertEqual(self.sim.get_state()['program'], 3)
        self.assertEqual(self.sim.get_state()['preview'], 5)

    def test_cut_swaps(self):
        self.conn.program(2)
        self.conn.preview(6)
        self.assertTrue(self.conn.cut())
        st = self.conn.get_state()
        self.assertEqual(st['program'], 6)      # PVW is now PGM
        self.assertEqual(st['preview'], 2)
        self.assertEqual(self.sim.get_state()['program'], 6)

    def test_auto_with_rate(self):
        self.conn.program(1)
        self.conn.preview(4)
        self.assertTrue(self.conn.auto(frames=30))
        self.assertEqual(self.conn.get_state()['rate'], 30)
        self.assertEqual(self.sim.get_state()['rate'], 30)
        self.assertEqual(self.conn.get_state()['program'], 4)

    def test_rate_command(self):
        self.assertTrue(self.conn.rate(45))
        self.assertEqual(self.sim.get_state()['rate'], 45)

    def test_transition_type(self):
        self.assertTrue(self.conn.transition_type('wipe'))
        self.assertEqual(self.sim.get_state()['transition_type'], 'wipe')
        self.assertTrue(self.conn.transition_type('mix'))
        self.assertEqual(self.sim.get_state()['transition_type'], 'mix')
        self.assertFalse(self.conn.transition_type('bogus'))

    def test_ftb_and_dsk_and_memory(self):
        self.assertTrue(self.conn.ftb(True))
        self.assertTrue(self.sim.get_state()['ftb'])
        self.assertTrue(self.conn.dsk(1, True))       # toggles on
        self.assertTrue(self.sim.get_state()['dsk'])
        self.assertTrue(self.conn.memory_recall(3))
        self.assertEqual(self.sim.get_state()['last_memory'], 3)

    def test_input_out_of_range_rejected(self):
        # 1-based; only 1..8 are valid. Rejections must not hit the wire.
        self.assertFalse(self.conn.program(0))    # Black (0) not exposed in MVP
        self.assertFalse(self.conn.program(9))
        self.assertFalse(self.conn.program(-1))
        self.assertFalse(self.conn.preview(0))
        self.assertFalse(self.conn.preview(12))
        # valid ones still work
        self.assertTrue(self.conn.program(8))
        self.assertTrue(self.conn.preview(1))

    def test_get_returns_echo(self):
        # Directly exercise a GET round-trip via the socket: set PGM then GET it.
        self.conn.program(7)
        # Build + send a GET for PGM_SRC and read the echo.
        import socket, struct
        with self.conn._lock:
            self.conn._sock.sendall(_dv_pack_get(SEC_SWITCHER, SW_PGM_SRC))
            self.conn._sock.settimeout(2.0)
            chunk = self.conn._sock.recv(256)
        replies, _ = _dv_parse(chunk)
        self.assertEqual(replies[0]['words'][0], _dv_addr(SEC_SWITCHER, SW_PGM_SRC))
        self.assertEqual(replies[0]['words'][1], 7)


# ─── Public dispatch API + reconnect loop ─────────────────────────────────────

class TestPublicDispatchAndReconnect(unittest.TestCase):

    def setUp(self):
        self.events = []
        set_datavideo_notify_fn(lambda ev, data: self.events.append((ev, data)))

    def tearDown(self):
        disconnect_datavideo()
        set_datavideo_notify_fn(None)

    def _wait_status(self, dv_id, want, timeout=8.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            st = get_status().get(dv_id, {}).get('status')
            if st == want:
                return True
            time.sleep(0.1)
        return False

    def test_dispatch_via_public_api(self):
        sim = DatavideoSimulator(host='127.0.0.1', port=0).start()
        try:
            initialize_datavideo_connection('dv1', '127.0.0.1', sim.port)
            self.assertTrue(self._wait_status('dv1', 'connected'),
                            'should connect to sim via public API')
            self.assertTrue(send_datavideo_command('dv1', 'program', {'input': 4}))
            self.assertTrue(send_datavideo_command('dv1', 'preview', {'input': 2}))
            self.assertTrue(send_datavideo_command('dv1', 'cut', {}))
            state = get_datavideo_state('dv1')
            self.assertEqual(state['program'], 2)      # swapped
            # invalid input rejected cleanly (returns False, no crash)
            self.assertFalse(send_datavideo_command('dv1', 'program', {'input': 99}))
        finally:
            disconnect_datavideo('dv1')
            sim.stop()

    def test_reconnect_after_sim_killed(self):
        # Start on a fixed free port, kill the sim mid-session, confirm the
        # client keeps trying, then bring the sim back and confirm it recovers.
        probe = DatavideoSimulator(host='127.0.0.1', port=0).start()
        port = probe.port
        try:
            initialize_datavideo_connection('dv2', '127.0.0.1', port)
            self.assertTrue(self._wait_status('dv2', 'connected'))

            # Kill the sim, then poke the client so it notices the dead socket.
            probe.stop()
            time.sleep(0.3)
            send_datavideo_command('dv2', 'cut', {})   # transport error → disconnect
            self.assertTrue(self._wait_status('dv2', 'reconnecting', timeout=8.0),
                            'client should enter reconnecting after sim death')

            # Bring a sim back up on the SAME port; the 5s loop should recover.
            revived = DatavideoSimulator(host='127.0.0.1', port=port).start()
            try:
                self.assertTrue(self._wait_status('dv2', 'connected', timeout=12.0),
                                'client should reconnect once sim returns')
            finally:
                revived.stop()
        finally:
            disconnect_datavideo('dv2')


if __name__ == '__main__':
    unittest.main(verbosity=2)
