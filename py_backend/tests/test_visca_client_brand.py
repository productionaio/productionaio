"""End-to-end byte assertions for brand routing in ``visca_client``.

``test_visca_brands`` proves the frame *table* is right. This file proves the
client actually puts those frames on the wire, with the Sony VISCA-over-IP
header around them — which is a separate claim, and historically a false one:
``send_raw_visca`` used to look for a ``.conn`` attribute that
``visca_over_ip.Camera`` has never had, so three shipped PTZ features returned
``False`` into the void for months. A table of correct bytes nobody sends is
worth nothing, so both halves get tested.

No hardware and no simulator binary: a ``FakeCamera`` stands in for the
library's ``Camera``, exposing the same ``_sock`` / ``_location`` /
``sequence_number`` surface the real one does, and recording every datagram.

Run with:
    cd py_backend && python3 -m unittest discover -s tests -v
"""

import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

# Keep the saved-preset sidecar out of the source tree.
os.environ.setdefault('PAIO_DATA_DIR', tempfile.mkdtemp(prefix='paio-visca-test-'))

from modules import visca_client  # noqa: E402
from modules.visca_brands import BRAND_DATAVIDEO, BRAND_GENERIC  # noqa: E402


class FakeSocket:
    """Records datagrams instead of sending them."""

    def __init__(self):
        self.sent = []

    def sendto(self, data, location):
        self.sent.append((bytes(data), location))


class FakeCamera:
    """Mirrors the attribute surface of ``visca_over_ip.Camera``.

    Deliberately *not* a Mock: the whole point is to pin down which attribute
    names the client reaches for, so that a library upgrade renaming ``_sock``
    fails here rather than in production.
    """

    def __init__(self, ip='192.168.1.50', port=52381):
        self._sock = FakeSocket()
        self._location = (ip, port)
        self.sequence_number = 0
        self.pantilt_calls = []
        self.zoom_calls = []

    def _increment_sequence_number(self):
        self.sequence_number += 1

    def pantilt(self, pan_speed, tilt_speed):
        self.pantilt_calls.append((pan_speed, tilt_speed))

    def zoom(self, speed):
        self.zoom_calls.append(speed)

    def close_connection(self):
        pass

    # ── assertions helpers ────────────────────────────────────────────
    @property
    def frames(self):
        """The bare ``8x .. FF`` payloads, header stripped."""
        return [data[8:] for data, _ in self._sock.sent]

    @property
    def headers(self):
        return [data[:8] for data, _ in self._sock.sent]


class BrandRoutingTestCase(unittest.TestCase):
    """Installs a FakeCamera under a camera id, with a brand tag attached."""

    CAMERA_ID = 'test-cam'

    def install(self, brand):
        camera = FakeCamera()
        with visca_client._visca_lock:
            visca_client._visca_clients[self.CAMERA_ID] = camera
        visca_client.set_camera_brand(self.CAMERA_ID, brand)
        return camera

    def tearDown(self):
        with visca_client._visca_lock:
            visca_client._visca_clients.pop(self.CAMERA_ID, None)
            visca_client._visca_brands.pop(self.CAMERA_ID, None)

    def hexf(self, frame):
        return ' '.join(f'{b:02X}' for b in frame)


class TestRawFraming(BrandRoutingTestCase):
    """The Sony VISCA-over-IP envelope: [type:2][length:2][sequence:4]."""

    def test_frame_reaches_the_socket_at_all(self):
        camera = self.install(BRAND_GENERIC)
        ok = visca_client.send_raw_visca(self.CAMERA_ID,
                                         bytes([0x81, 0x01, 0x04, 0x38, 0x02, 0xFF]))
        self.assertTrue(ok)
        self.assertEqual(len(camera._sock.sent), 1)

    def test_header_is_a_command_packet_of_the_right_length(self):
        camera = self.install(BRAND_GENERIC)
        payload = bytes([0x81, 0x01, 0x04, 0x38, 0x02, 0xFF])
        visca_client.send_raw_visca(self.CAMERA_ID, payload)
        header = camera.headers[0]
        self.assertEqual(header[:2], b'\x01\x00')                  # command
        self.assertEqual(int.from_bytes(header[2:4], 'big'), len(payload))
        self.assertEqual(camera.frames[0], payload)

    def test_sequence_number_advances_and_matches_the_header(self):
        # The camera drops out-of-order sequences and the library drops replies
        # numbered below its own counter, so sharing one counter is required,
        # not tidiness.
        camera = self.install(BRAND_GENERIC)
        for _ in range(3):
            visca_client.send_raw_visca(self.CAMERA_ID, bytes([0x81, 0x01, 0x04, 0x38, 0x02, 0xFF]))
        seqs = [int.from_bytes(h[4:8], 'big') for h in camera.headers]
        self.assertEqual(seqs, [1, 2, 3])
        self.assertEqual(camera.sequence_number, 3)

    def test_goes_to_the_cameras_address(self):
        camera = self.install(BRAND_GENERIC)
        visca_client.send_raw_visca(self.CAMERA_ID, bytes([0x81, 0x01, 0x04, 0x38, 0x02, 0xFF]))
        self.assertEqual(camera._sock.sent[0][1], ('192.168.1.50', 52381))


class TestTrackingRouting(BrandRoutingTestCase):

    def test_datavideo_tracking_on_wire_bytes(self):
        camera = self.install(BRAND_DATAVIDEO)
        self.assertTrue(visca_client.send_visca_tracking_command(self.CAMERA_ID, True))
        self.assertEqual(self.hexf(camera.frames[0]), '81 0A 11 54 02 FF')

    def test_datavideo_tracking_off_wire_bytes(self):
        camera = self.install(BRAND_DATAVIDEO)
        self.assertTrue(visca_client.send_visca_tracking_command(self.CAMERA_ID, False))
        self.assertEqual(self.hexf(camera.frames[0]), '81 0A 11 54 03 FF')

    def test_generic_camera_is_unaffected(self):
        camera = self.install(BRAND_GENERIC)
        visca_client.send_visca_tracking_command(self.CAMERA_ID, True)
        self.assertEqual(self.hexf(camera.frames[0]), '81 01 04 3F 01 01 FF')

    def test_untagged_camera_behaves_as_generic(self):
        # The backward-compat path: a workspace saved before brand tags.
        camera = FakeCamera()
        with visca_client._visca_lock:
            visca_client._visca_clients[self.CAMERA_ID] = camera
        visca_client.send_visca_tracking_command(self.CAMERA_ID, True)
        self.assertEqual(self.hexf(camera.frames[0]), '81 01 04 3F 01 01 FF')

    def test_tracking_options_are_datavideo_only(self):
        self.install(BRAND_DATAVIDEO)
        self.assertEqual(visca_client.get_tracking_options(self.CAMERA_ID),
                         ['speed', 'framing', 'placement', 'select'])
        self.tearDown()
        self.install(BRAND_GENERIC)
        self.assertEqual(visca_client.get_tracking_options(self.CAMERA_ID), [])

    def test_tracking_option_wire_bytes(self):
        camera = self.install(BRAND_DATAVIDEO)
        self.assertTrue(visca_client.send_visca_tracking_option(self.CAMERA_ID, 'framing', 'closeup'))
        self.assertEqual(self.hexf(camera.frames[0]), '81 0A 0F 01 00 02 FF')

    def test_tracking_option_on_wrong_brand_sends_nothing(self):
        camera = self.install(BRAND_GENERIC)
        self.assertFalse(visca_client.send_visca_tracking_option(self.CAMERA_ID, 'framing', 'closeup'))
        self.assertEqual(camera._sock.sent, [])


class TestPresetSpeedRouting(BrandRoutingTestCase):

    def test_datavideo_preset_speed_wire_bytes(self):
        camera = self.install(BRAND_DATAVIDEO)
        self.assertTrue(visca_client.set_preset_speed(self.CAMERA_ID, 12))
        self.assertEqual(self.hexf(camera.frames[0]), '81 01 7E 01 0B 7D 0C FF')

    def test_datavideo_preset_speed_clamped_at_the_client(self):
        camera = self.install(BRAND_DATAVIDEO)
        visca_client.set_preset_speed(self.CAMERA_ID, 24)
        self.assertEqual(self.hexf(camera.frames[0]), '81 01 7E 01 0B 7D 12 FF')

    def test_generic_preset_speed_wire_bytes(self):
        camera = self.install(BRAND_GENERIC)
        visca_client.set_preset_speed(self.CAMERA_ID, 24)
        self.assertEqual(self.hexf(camera.frames[0]), '81 01 06 24 18 FF')


class TestPanTiltClamping(BrandRoutingTestCase):
    """The library takes signed ints, so we assert the arguments, not bytes."""

    def test_datavideo_pan_is_clamped_to_18(self):
        camera = self.install(BRAND_DATAVIDEO)
        visca_client.send_visca_command(self.CAMERA_ID, 'right', pan_speed=24)
        self.assertEqual(camera.pantilt_calls[-1], (18, 0))

    def test_datavideo_left_is_clamped_and_still_negative(self):
        camera = self.install(BRAND_DATAVIDEO)
        visca_client.send_visca_command(self.CAMERA_ID, 'left', pan_speed=24)
        self.assertEqual(camera.pantilt_calls[-1], (-18, 0))

    def test_datavideo_tilt_is_clamped_to_18(self):
        camera = self.install(BRAND_DATAVIDEO)
        visca_client.send_visca_command(self.CAMERA_ID, 'up', tilt_speed=20)
        self.assertEqual(camera.pantilt_calls[-1], (0, 18))
        visca_client.send_visca_command(self.CAMERA_ID, 'down', tilt_speed=20)
        self.assertEqual(camera.pantilt_calls[-1], (0, -18))

    def test_datavideo_diagonal_clamps_both_axes(self):
        camera = self.install(BRAND_DATAVIDEO)
        visca_client.send_visca_command(self.CAMERA_ID, 'pantilt', pan_speed=24, tilt_speed=24,
                                        pan_direction='left', tilt_direction='up')
        self.assertEqual(camera.pantilt_calls[-1], (-18, 18))

    def test_datavideo_in_range_speed_is_not_rescaled(self):
        camera = self.install(BRAND_DATAVIDEO)
        visca_client.send_visca_command(self.CAMERA_ID, 'right', pan_speed=9)
        self.assertEqual(camera.pantilt_calls[-1], (9, 0))

    def test_generic_still_reaches_24(self):
        camera = self.install(BRAND_GENERIC)
        visca_client.send_visca_command(self.CAMERA_ID, 'right', pan_speed=24)
        self.assertEqual(camera.pantilt_calls[-1], (24, 0))

    def test_stop_is_untouched_by_clamping(self):
        # Zero must survive: a floor of 1 applied here would mean the camera
        # never stops.
        camera = self.install(BRAND_DATAVIDEO)
        visca_client.send_visca_command(self.CAMERA_ID, 'stop')
        self.assertEqual(camera.pantilt_calls[-1], (0, 0))
        self.assertEqual(camera.zoom_calls[-1], 0)


class TestBrandRegistry(BrandRoutingTestCase):

    def test_disconnect_forgets_the_brand(self):
        self.install(BRAND_DATAVIDEO)
        self.assertEqual(visca_client.get_camera_brand(self.CAMERA_ID), BRAND_DATAVIDEO)
        visca_client.disconnect_visca(self.CAMERA_ID)
        # A later camera reusing this id must not inherit Datavideo's limits.
        self.assertEqual(visca_client.get_camera_brand(self.CAMERA_ID), BRAND_GENERIC)

    def test_status_reports_the_brand(self):
        self.install(BRAND_DATAVIDEO)
        status = visca_client.get_status()
        self.assertEqual(status[self.CAMERA_ID]['brand'], BRAND_DATAVIDEO)


if __name__ == '__main__':
    unittest.main()
