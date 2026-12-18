"""DevicePinger keeps PING_DEVICES off the ZMQ REP loop.

Run with:
    cd py_backend && python3 -m unittest discover -s tests -v
"""

import os
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from modules.device_ping import DevicePinger  # noqa: E402


class SlowPing:
    """Each ping takes `delay` seconds; tracks peak concurrency."""

    def __init__(self, delay=0.3, down=()):
        self.delay = delay
        self.down = set(down)
        self.active = 0
        self.peak = 0
        self.calls = []
        self._lock = threading.Lock()

    def __call__(self, ip):
        with self._lock:
            self.active += 1
            self.peak = max(self.peak, self.active)
            self.calls.append(ip)
        time.sleep(self.delay)
        with self._lock:
            self.active -= 1
        return (ip not in self.down), (-1 if ip in self.down else 12)


def wait_idle(pinger, timeout=5):
    end = time.time() + timeout
    while pinger._refreshing and time.time() < end:
        time.sleep(0.01)


class DevicePingerTest(unittest.TestCase):
    TARGETS = {'atem': '10.0.0.2', 'cam1': '10.0.0.11', 'cam2': '10.0.0.12', 'cam3': '10.0.0.13'}

    def test_request_returns_immediately_even_when_pings_are_slow(self):
        ping = SlowPing(delay=0.5)
        pinger = DevicePinger(ping_fn=ping)
        start = time.time()
        self.assertEqual(pinger.request(self.TARGETS), {})
        self.assertLess(time.time() - start, 0.1, 'request() must not wait on pings')
        wait_idle(pinger)

    def test_next_request_returns_the_background_results(self):
        pinger = DevicePinger(ping_fn=SlowPing(delay=0.01, down={'10.0.0.12'}))
        pinger.request(self.TARGETS)
        wait_idle(pinger)
        got = pinger.request(self.TARGETS)
        self.assertEqual(got['cam1'], {'ip': '10.0.0.11', 'latency_ms': 12, 'reachable': True})
        self.assertEqual(got['cam2'], {'ip': '10.0.0.12', 'latency_ms': -1, 'reachable': False})
        self.assertEqual(set(got), set(self.TARGETS))
        wait_idle(pinger)

    def test_pings_run_in_parallel(self):
        ping = SlowPing(delay=0.3)
        pinger = DevicePinger(ping_fn=ping)
        start = time.time()
        pinger.refresh_now(self.TARGETS)
        self.assertGreater(ping.peak, 1)
        self.assertLess(time.time() - start, 0.3 * len(self.TARGETS) - 0.2)

    def test_polls_during_a_refresh_do_not_stack_threads(self):
        ping = SlowPing(delay=0.3)
        pinger = DevicePinger(ping_fn=ping)
        for _ in range(10):
            pinger.request(self.TARGETS)
        wait_idle(pinger)
        self.assertEqual(len(ping.calls), len(self.TARGETS))

    def test_readdressed_device_does_not_report_its_old_ip(self):
        pinger = DevicePinger(ping_fn=SlowPing(delay=0))
        pinger.refresh_now({'cam1': '10.0.0.11'})
        self.assertEqual(pinger.request({'cam1': '10.0.0.99'}), {})
        wait_idle(pinger)

    def test_no_targets_starts_nothing(self):
        ping = SlowPing(delay=0)
        pinger = DevicePinger(ping_fn=ping)
        self.assertEqual(pinger.request({}), {})
        self.assertFalse(pinger._refreshing)
        self.assertEqual(ping.calls, [])


if __name__ == '__main__':
    unittest.main()
