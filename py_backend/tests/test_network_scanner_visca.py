"""The VISCA discovery probe, against a real socket.

Sony VISCA-over-IP is UDP-only. The scanner used to TCP-connect to 52381,
which cannot succeed against any camera that implements it — there is nothing
listening on TCP to complete a handshake with. Every PTZ camera on every
customer subnet was therefore reported as absent, and because "no cameras
found" looks exactly like "no cameras present", nobody filed a bug.

These tests stand up an actual loopback UDP responder rather than mocking the
socket layer. Mocking ``socket`` here would assert that we call the functions
we already decided to call; the claim worth testing is that a datagram sent at
one end arrives at the other and a reply comes back, which only a real socket
can demonstrate.

Run with:
    cd py_backend && python3 -m unittest discover -s tests -v
"""

import os
import socket
import sys
import threading
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from modules import network_scanner  # noqa: E402


class ViscaResponder:
    """Minimal stand-in for a camera's VISCA-over-IP listener.

    Answers one datagram with a CAM_VersionInq-shaped reply, which is all the
    probe looks for. A camera that is powered and configured answers; a TCP-only
    device (the PTC-150's DVIP port, a switch, a closed firewall) does not.
    """

    def __init__(self):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(('127.0.0.1', 0))
        self.port = self.sock.getsockname()[1]
        self.received = []
        self._thread = threading.Thread(target=self._serve, daemon=True)

    def start(self):
        self._thread.start()
        return self

    def _serve(self):
        try:
            data, addr = self.sock.recvfrom(1024)
        except OSError:
            return
        self.received.append(data)
        # 0x0111 reply, sequence echoed, then 90 50 <vendor> <model> <rom> FF.
        reply = (b'\x01\x11' + (9).to_bytes(2, 'big') + data[4:8]
                 + bytes([0x90, 0x50, 0x00, 0x01, 0x05, 0x11, 0x02, 0x03, 0xFF]))
        try:
            self.sock.sendto(reply, addr)
        except OSError:
            pass

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


def free_udp_port():
    """A port nothing is bound to — the 'camera is off' case."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind(('127.0.0.1', 0))
    port = s.getsockname()[1]
    s.close()
    return port


class TestViscaProbeConfiguration(unittest.TestCase):

    def test_visca_probe_is_udp(self):
        # The regression this whole change exists to prevent.
        self.assertEqual(network_scanner.DEVICE_PROBES['visca']['protocol'], 'udp')

    def test_visca_probe_carries_a_real_inquiry(self):
        # An empty datagram gets no reply from a camera, so a UDP probe with no
        # payload would have been just as blind as the TCP one.
        probe_data = network_scanner.DEVICE_PROBES['visca']['probe_data']
        self.assertIsNotNone(probe_data)
        self.assertEqual(probe_data, network_scanner.VISCA_VERSION_INQUIRY)

    def test_inquiry_is_a_well_formed_cam_version_inq(self):
        frame = network_scanner.VISCA_VERSION_INQUIRY
        self.assertEqual(frame[:2], b'\x01\x10')                         # inquiry
        self.assertEqual(int.from_bytes(frame[2:4], 'big'), len(frame) - 8)
        self.assertEqual(frame[8:], bytes([0x81, 0x09, 0x00, 0x02, 0xFF]))

    def test_port_and_timeout_unchanged(self):
        cfg = network_scanner.DEVICE_PROBES['visca']
        self.assertEqual(cfg['port'], 52381)
        self.assertLessEqual(cfg['timeout'], 0.5)


class TestProbePtzCamera(unittest.TestCase):

    def test_responding_camera_is_found(self):
        responder = ViscaResponder().start()
        self.addCleanup(responder.close)
        result = network_scanner.probe_ptz_camera('127.0.0.1', responder.port, timeout=1.0)
        self.assertTrue(result['reachable'])
        self.assertGreaterEqual(result['response_time_ms'], 0)

    def test_the_camera_receives_the_inquiry_verbatim(self):
        responder = ViscaResponder().start()
        self.addCleanup(responder.close)
        network_scanner.probe_ptz_camera('127.0.0.1', responder.port, timeout=1.0)
        self.assertEqual(responder.received[0], network_scanner.VISCA_VERSION_INQUIRY)

    def test_silent_port_is_not_reachable(self):
        result = network_scanner.probe_ptz_camera('127.0.0.1', free_udp_port(), timeout=0.3)
        self.assertFalse(result['reachable'])

    def test_dvip_check_is_skipped_when_visca_answers(self):
        responder = ViscaResponder().start()
        self.addCleanup(responder.close)
        result = network_scanner.probe_ptz_camera('127.0.0.1', responder.port,
                                                  timeout=1.0, check_dvip=True)
        self.assertTrue(result['reachable'])
        self.assertIsNone(result['dvip_reachable'])

    def test_dvip_check_runs_on_a_miss(self):
        # No DVIP listener on loopback either, so the answer is False rather
        # than None — the distinction the camera dialog needs to tell "this is
        # a PTC-150" apart from "this address is wrong".
        result = network_scanner.probe_ptz_camera('127.0.0.1', free_udp_port(),
                                                  timeout=0.3, check_dvip=True)
        self.assertFalse(result['reachable'])
        self.assertIs(result['dvip_reachable'], False)

    def test_scan_network_reaches_the_same_probe(self):
        responder = ViscaResponder().start()
        self.addCleanup(responder.close)
        result = network_scanner._probe_udp(
            '127.0.0.1', responder.port,
            network_scanner.DEVICE_PROBES['visca']['probe_data'], 1.0)
        self.assertTrue(result['reachable'])


if __name__ == '__main__':
    unittest.main()
