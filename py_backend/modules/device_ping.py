"""Background device reachability checks for PING_DEVICES.

The ZMQ REP loop in main.py handles one request at a time. PING_DEVICES used
to ping the ATEM and every camera serially inside that loop (up to 3 s each),
so one unplugged camera froze cuts and PTZ for every client while the UI's 5 s
poll kept re-triggering it.

Now the handler only asks for a refresh and returns the most recent results it
already has. The pings run in parallel on a worker thread, and the next poll
picks them up. The first poll after launch returns nothing for new devices,
which the UI already treats as "no latency to show yet".
"""

import os
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor


def _system_ping(ip):
    """Return (reachable, latency_ms) using the OS ping binary."""
    cmd = ['ping', '-n', '1', '-w', '1000', ip] if os.name == 'nt' else ['ping', '-c', '1', '-W', '1', ip]
    start = time.time()
    try:
        result = subprocess.run(cmd, capture_output=True, timeout=3)
    except Exception:
        return False, -1
    return result.returncode == 0, round((time.time() - start) * 1000)


class DevicePinger:
    """Caches the latest ping result per (device id, ip); refreshes off-thread."""

    def __init__(self, ping_fn=_system_ping, max_workers=8):
        self._ping = ping_fn
        self._max_workers = max_workers
        self._lock = threading.Lock()
        self._results = {}      # device_id -> {'ip', 'latency_ms', 'reachable'}
        self._refreshing = False

    def request(self, targets):
        """Return cached results for ``targets`` and start a refresh if idle.

        ``targets`` maps device id -> ip. Results cached for a different ip
        (the device was re-addressed) are not returned.
        """
        targets = dict(targets)
        with self._lock:
            snapshot = {
                dev: dict(res) for dev, res in self._results.items()
                if targets.get(dev) == res['ip']
            }
            start = bool(targets) and not self._refreshing
            if start:
                self._refreshing = True
        if start:
            threading.Thread(target=self._refresh, args=(targets,), daemon=True,
                             name='paio-device-ping').start()
        return snapshot

    def refresh_now(self, targets):
        """Synchronous refresh (tests and callers that are already off the loop)."""
        with self._lock:
            self._refreshing = True
        self._refresh(dict(targets))

    def _refresh(self, targets):
        try:
            items = list(targets.items())
            with ThreadPoolExecutor(max_workers=max(1, min(self._max_workers, len(items)))) as pool:
                outcomes = list(pool.map(lambda kv: self._ping(kv[1]), items))
            fresh = {
                dev: {'ip': ip, 'latency_ms': latency, 'reachable': bool(ok)}
                for (dev, ip), (ok, latency) in zip(items, outcomes)
            }
            with self._lock:
                self._results = fresh
        finally:
            with self._lock:
                self._refreshing = False
