"""Concurrent sends to one camera are serialized; different cameras are not.

The operator's moves arrive on the ZMQ REP thread while autotrack drives the
same head from the arbiter thread. ``visca_over_ip.Camera`` is not thread-safe:
each command bumps a shared sequence number, sends, then blocks reading acks
off the one UDP socket. This pins down that visca_client never runs two of
those at once on the same camera.

Run with:
    cd py_backend && python3 -m unittest discover -s tests -v
"""

import os
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault('PAIO_DATA_DIR', tempfile.mkdtemp(prefix='paio-visca-test-'))

from modules import visca_client  # noqa: E402


class OverlapCamera:
    """Each call sleeps, as the real library does while waiting for an ack,
    and records how many calls were in flight at once."""

    def __init__(self, hold=0.02):
        self.hold = hold
        self.active = 0
        self.peak = 0
        self.calls = 0
        self._lock = threading.Lock()

    def _call(self, *_args, **_kwargs):
        with self._lock:
            self.active += 1
            self.calls += 1
            self.peak = max(self.peak, self.active)
        time.sleep(self.hold)
        with self._lock:
            self.active -= 1

    pantilt = zoom = recall_preset = save_preset = manual_focus = set_focus_mode = _call


class PerCameraSerializationTest(unittest.TestCase):
    def setUp(self):
        self._saved = dict(visca_client._visca_clients)
        visca_client._visca_clients.clear()

    def tearDown(self):
        visca_client._visca_clients.clear()
        visca_client._visca_clients.update(self._saved)

    def _hammer(self, calls):
        threads = [threading.Thread(target=c) for c in calls]
        for t in threads:
            t.start()
        for t in threads:
            t.join(10)

    def test_manual_and_autotrack_sends_never_overlap_on_one_camera(self):
        cam = OverlapCamera()
        visca_client._visca_clients['cam1'] = cam
        operator = lambda: [visca_client.send_visca_command('cam1', 'left', speed=5) for _ in range(5)]  # noqa: E731
        autotrack = lambda: [visca_client.send_visca_command(  # noqa: E731
            'cam1', 'pantilt', pan_speed=3, tilt_speed=2,
            pan_direction='right', tilt_direction='up') for _ in range(5)]
        presets = lambda: [visca_client.recall_preset('cam1', 2) for _ in range(3)]  # noqa: E731
        self._hammer([operator, autotrack, presets, operator])
        self.assertEqual(cam.peak, 1, 'two sends overlapped on the same camera')
        self.assertEqual(cam.calls, 18)  # 5 + 5 operator, 5 autotrack, 3 presets

    def test_different_cameras_still_send_concurrently(self):
        a, b = OverlapCamera(hold=0.2), OverlapCamera(hold=0.2)
        visca_client._visca_clients.update({'camA': a, 'camB': b})
        start = time.time()
        self._hammer([lambda: visca_client.send_visca_command('camA', 'zoom_in'),
                      lambda: visca_client.send_visca_command('camB', 'zoom_in')])
        self.assertLess(time.time() - start, 0.35, 'one camera blocked another')

    def test_lock_is_reentrant_for_helpers_that_fall_through_to_raw(self):
        visca_client._visca_clients['cam1'] = OverlapCamera(hold=0)
        done = threading.Event()

        def nested():
            with visca_client._camera_send_lock('cam1'):
                visca_client.send_visca_command('cam1', 'stop')
            done.set()

        threading.Thread(target=nested, daemon=True).start()
        self.assertTrue(done.wait(2), 'nested send on the same camera deadlocked')


if __name__ == '__main__':
    unittest.main()
