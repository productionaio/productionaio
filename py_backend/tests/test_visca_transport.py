"""Transport tests for modules/visca_client.py (Phase 0 fixes A and B).

These cover the two failure modes that made three shipped features silent:
  * the socket was looked up as ``client.conn``, which does not exist on
    ``visca_over_ip.Camera`` (it is ``_sock``), so every send returned False;
  * even with the right attribute, bare payload bytes are not a valid
    VISCA-over-IP datagram — Sony's 8-byte header is mandatory.

and the guard rail for fix A: the tracking toggle must never put
``04 3F 01 pp`` (CAM_Memory Set) on the wire.

Run with:
    cd py_backend && python3 -m unittest discover -s tests -v
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from modules import visca_frames as vf          # noqa: E402
from modules import visca_client as vc          # noqa: E402


class FakeSock:
    """Records sendto() and blows up on send(), like a real unconnected UDP socket."""

    def __init__(self):
        self.datagrams = []

    def sendto(self, data, addr):
        self.datagrams.append((bytes(data), addr))

    def send(self, data):
        raise OSError('Destination address required')


class FakeCamera:
    """Stands in for visca_over_ip.Camera, matching its real attribute names."""

    def __init__(self, raise_on_send=None):
        self.sequence_number = 7
        self.num_retries = 5
        self._location = ('10.0.0.5', 52381)
        self._sock = FakeSock()
        self.commands = []
        self._raise_on_send = raise_on_send

    def _send_command(self, command_hex, query=False):
        if self._raise_on_send is not None:
            raise self._raise_on_send
        self.commands.append(command_hex)
        return None


class SocketOnlyCamera(FakeCamera):
    """A camera whose library build lacks _send_command — forces the fallback."""
    _send_command = None


class LegacyConnCamera:
    """Only exposes the attribute the old buggy code looked for."""

    def __init__(self):
        self.conn = object()


class ViscaClientTestBase(unittest.TestCase):
    CAM = 'testcam'

    def install(self, client):
        vc._visca_clients[self.CAM] = client
        self.addCleanup(vc._visca_clients.pop, self.CAM, None)
        return client


class TestSendViscaFrame(ViscaClientTestBase):
    def test_prefers_the_library_framing_path(self):
        cam = self.install(FakeCamera())
        ok = vc.send_visca_frame(self.CAM, vf.focus_mode('auto'), label='focus AF ON')
        self.assertTrue(ok)
        # The library re-adds the 81 01 preamble and the FF terminator itself.
        self.assertEqual(cam.commands, ['04 38 02'])
        self.assertEqual(cam._sock.datagrams, [])

    def test_socket_fallback_builds_a_valid_visca_over_ip_datagram(self):
        cam = self.install(SocketOnlyCamera())
        payload = vf.focus_mode('one_push')          # 81 01 04 18 01 FF
        ok = vc.send_visca_frame(self.CAM, payload)
        self.assertTrue(ok)
        self.assertEqual(len(cam._sock.datagrams), 1)
        datagram, addr = cam._sock.datagrams[0]
        self.assertEqual(addr, ('10.0.0.5', 52381))
        self.assertEqual(datagram[0:2], b'\x01\x00', 'payload type')
        self.assertEqual(int.from_bytes(datagram[2:4], 'big'), len(payload), 'length field')
        self.assertEqual(int.from_bytes(datagram[4:8], 'big'), 8, 'sequence number advanced from 7')
        self.assertEqual(datagram[8:], payload)

    def test_socket_fallback_keeps_the_library_sequence_counter_in_step(self):
        cam = self.install(SocketOnlyCamera())
        vc.send_visca_frame(self.CAM, vf.focus_mode('auto'))
        vc.send_visca_frame(self.CAM, vf.focus_mode('manual'))
        self.assertEqual(cam.sequence_number, 9)
        seqs = [int.from_bytes(d[4:8], 'big') for d, _ in cam._sock.datagrams]
        self.assertEqual(seqs, [8, 9])

    def test_never_falls_back_to_the_old_conn_attribute(self):
        """Regression guard: a client exposing only `.conn` must fail loudly,
        not appear to work."""
        self.install(LegacyConnCamera())
        self.assertFalse(vc.send_visca_frame(self.CAM, vf.focus_mode('auto'), label='focus AF ON'))

    def test_unconnected_camera_returns_false(self):
        self.assertFalse(vc.send_visca_frame('nosuchcam', vf.focus_mode('auto')))

    def test_camera_side_rejection_is_reported_not_raised(self):
        exc = vc.ViscaException(b'\x90\x60\x41\xff')   # command not executable
        self.install(FakeCamera(raise_on_send=exc))
        self.assertFalse(vc.send_visca_frame(self.CAM, vf.iris_direct(4), label='iris'))

    def test_best_effort_caps_retries_and_restores_them(self):
        cam = self.install(FakeCamera())
        vc.send_visca_frame(self.CAM, vf.focus_mode('auto'), best_effort=True)
        self.assertEqual(cam.num_retries, 5, 'num_retries must be restored')

    def test_best_effort_restores_retries_even_on_rejection(self):
        exc = vc.ViscaException(b'\x90\x60\x02\xff')   # syntax error
        cam = self.install(FakeCamera(raise_on_send=exc))
        self.assertFalse(vc.send_visca_frame(self.CAM, vf.focus_mode('auto'), best_effort=True))
        self.assertEqual(cam.num_retries, 5)

    def test_simulator_accepts_frames(self):
        sim = self.install(vc.ViscaSimulator(self.CAM))
        self.assertTrue(vc.send_visca_frame(self.CAM, vf.focus_mode('auto')))
        self.assertIsInstance(sim, vc.ViscaSimulator)


class TestTrackingIsANoOp(ViscaClientTestBase):
    """Fix A. The old payload was 81 01 04 3F 01 01 FF — CAM_Memory Set,
    preset 1. With the transport fixed it would have overwritten the customer's
    preset 1 on the first press."""

    def test_sends_nothing_and_reports_unsupported(self):
        cam = self.install(FakeCamera())
        self.assertFalse(vc.send_visca_tracking_command(self.CAM, True))
        self.assertFalse(vc.send_visca_tracking_command(self.CAM, False))
        self.assertEqual(cam.commands, [])
        self.assertEqual(cam._sock.datagrams, [])

    def test_sends_nothing_on_the_simulator_too(self):
        self.install(vc.ViscaSimulator(self.CAM))
        self.assertFalse(vc.send_visca_tracking_command(self.CAM, True))

    def test_no_preset_write_reaches_an_unconnected_camera_either(self):
        self.assertFalse(vc.send_visca_tracking_command('nosuchcam', True))


class TestFocusCommands(ViscaClientTestBase):
    """The three focus-mode buttons have shipped since v1.x and have never
    reached a camera. The payloads are unchanged; only delivery is fixed."""

    def test_af_manual_and_one_push_payloads(self):
        cam = self.install(FakeCamera())
        vc.send_visca_focus_command(self.CAM, mode='auto')
        vc.send_visca_focus_command(self.CAM, mode='manual_lock')
        vc.send_visca_focus_command(self.CAM, mode='one_push')
        self.assertEqual(cam.commands, ['04 38 02', '04 38 03', '04 18 01'])

    def test_returns_false_when_the_camera_rejects(self):
        exc = vc.ViscaException(b'\x90\x60\x41\xff')
        self.install(FakeCamera(raise_on_send=exc))
        self.assertFalse(vc.send_visca_focus_command(self.CAM, mode='auto'))

    def test_simulator_path_still_reports_success(self):
        self.install(vc.ViscaSimulator(self.CAM))
        self.assertTrue(vc.send_visca_focus_command(self.CAM, mode='auto'))


class TestPresetSpeed(ViscaClientTestBase):
    def test_payload_is_unchanged_from_what_ships_today(self):
        """Deliberately not re-opcoded in Phase 0 — three competing documented
        forms, needs hardware. See set_preset_speed's comment."""
        cam = self.install(FakeCamera())
        self.assertTrue(vc.set_preset_speed(self.CAM, 12))
        self.assertEqual(cam.commands, ['06 24 0c'])

    def test_speed_is_clamped_to_the_visca_range(self):
        cam = self.install(FakeCamera())
        vc.set_preset_speed(self.CAM, 99)
        vc.set_preset_speed(self.CAM, 0)
        self.assertEqual(cam.commands, ['06 24 18', '06 24 01'])

    def test_rejection_does_not_stall_or_raise(self):
        exc = vc.ViscaException(b'\x90\x60\x02\xff')
        cam = self.install(FakeCamera(raise_on_send=exc))
        self.assertFalse(vc.set_preset_speed(self.CAM, 12))
        self.assertEqual(cam.num_retries, 5)


if __name__ == '__main__':
    unittest.main()
