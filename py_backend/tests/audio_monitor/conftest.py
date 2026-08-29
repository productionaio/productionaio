"""Shared fixtures and the sounddevice test double for audio-monitor tests.

There is no USB interface on CI and no console on a laptop, so every test in
this package runs against :class:`FakeSoundDevice` — a PortAudio stand-in that
implements just the surface :mod:`modules.audio_monitor.capture` touches:
``query_devices``, ``query_hostapis`` and ``InputStream``. It can also be told
to fail an open or to yank the device mid-stream, which is how the
device-loss and silence-fill behaviour gets covered without hardware.
"""

import threading
import time

import numpy as np
import pytest

# A plausible mixed bag: an outboard interface, a built-in mic, and an
# output-only device that must be filtered out of the input list.
DEFAULT_DEVICE_TABLE = [
    {"name": "MacBook Pro Microphone", "hostapi": 0, "max_input_channels": 1,
     "max_output_channels": 0, "default_samplerate": 48000.0},
    {"name": "Scarlett 2i2 USB", "hostapi": 0, "max_input_channels": 2,
     "max_output_channels": 2, "default_samplerate": 48000.0},
    {"name": "MacBook Pro Speakers", "hostapi": 0, "max_input_channels": 0,
     "max_output_channels": 2, "default_samplerate": 48000.0},
    {"name": "Aggregate Device", "hostapi": 1, "max_input_channels": 4,
     "max_output_channels": 4, "default_samplerate": 44100.0},
]


class FakeInputStream:
    """Stand-in for ``sounddevice.InputStream``.

    ``start()`` spins a feeder thread that calls the capture callback at a
    compressed cadence (``block_interval``) so tests do not run in real time.
    """

    def __init__(self, owner, device, samplerate, channels, blocksize, dtype, callback):
        self.owner = owner
        self.device = device
        self.samplerate = samplerate
        self.channels = channels
        self.blocksize = blocksize
        self.dtype = dtype
        self.callback = callback
        self._active = False
        self._thread = None
        self._stop = threading.Event()
        self.closed = False

    @property
    def active(self):
        if self.owner.raise_on_active:
            raise OSError("PortAudio: device disconnected")
        return self._active

    def start(self):
        self._active = True
        self._stop.clear()
        self._thread = threading.Thread(target=self._feed, daemon=True)
        self._thread.start()

    def _feed(self):
        while not self._stop.is_set() and self._active:
            block = self.owner.next_block(self.blocksize, self.channels)
            try:
                self.callback(block, self.blocksize, None, self.owner.next_status())
            except Exception:
                pass
            self.owner.blocks_delivered += 1
            time.sleep(self.owner.block_interval)

    def unplug(self):
        """Simulate the USB interface being yanked mid-service."""
        self._active = False
        self._stop.set()

    def stop(self):
        self._active = False
        self._stop.set()

    def close(self):
        self.stop()
        self.closed = True


class FakeSoundDevice:
    """Minimal, controllable ``sounddevice`` replacement."""

    def __init__(self, devices=None, block_interval=0.002, amplitude=0.25):
        self.devices = list(devices if devices is not None else DEFAULT_DEVICE_TABLE)
        self.hostapis = [{"name": "Core Audio"}, {"name": "ALSA"}]
        self.block_interval = block_interval
        self.amplitude = amplitude
        #: Set to a positive count to make the next N opens fail.
        self.fail_opens = 0
        #: Set to raise from ``stream.active`` (a disconnected device).
        self.raise_on_active = False
        #: Value returned as the PortAudio callback ``status`` flag.
        self.status_flag = None
        self.streams = []
        self.open_attempts = 0
        self.blocks_delivered = 0
        self._phase = 0.0

    # ── sounddevice API surface ──────────────────────────────────────
    def query_devices(self):
        return list(self.devices)

    def query_hostapis(self):
        return list(self.hostapis)

    def InputStream(self, device, samplerate, channels, blocksize, dtype, callback):
        self.open_attempts += 1
        if self.fail_opens > 0:
            self.fail_opens -= 1
            raise OSError("PortAudio: Invalid device")
        stream = FakeInputStream(self, device, samplerate, channels, blocksize, dtype, callback)
        self.streams.append(stream)
        return stream

    # ── Test controls ────────────────────────────────────────────────
    def next_block(self, blocksize, channels):
        """A quiet but non-silent tone, so blocks read as real audio."""
        t = np.arange(blocksize, dtype=np.float32) + self._phase
        self._phase += blocksize
        mono = self.amplitude * np.sin(2 * np.pi * 440.0 * t / 48000.0)
        return np.repeat(mono[:, None], channels, axis=1).astype(np.float32)

    def next_status(self):
        status, self.status_flag = self.status_flag, None
        return status

    @property
    def last_stream(self):
        return self.streams[-1] if self.streams else None


@pytest.fixture
def fake_sd():
    return FakeSoundDevice()


def wait_for(predicate, timeout=3.0, interval=0.01):
    """Poll ``predicate`` until true or ``timeout``. Returns the final result.

    Capture is thread-driven, so tests assert on outcomes rather than sleeping
    for a fixed guess.
    """
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return bool(predicate())
