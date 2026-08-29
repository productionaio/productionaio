"""Capture-layer tests, driven entirely by the FakeSoundDevice double.

The behaviour that matters most here is not "does it read audio" — it is what
happens when the USB interface goes away mid-service (architecture research
§8). The capture supervisor must keep producing blocks so the peer connection
and the operator's jitter buffer stay warm, and must recover on its own.
"""

import numpy as np
import pytest

from modules.audio_monitor import capture as cap
from modules.audio_monitor.capture import AudioCapture, CaptureUnavailable

from .conftest import FakeSoundDevice, wait_for


# ─── Device enumeration ──────────────────────────────────────────────
def test_lists_only_input_devices(fake_sd):
    devices = cap.list_input_devices(fake_sd)
    names = [d.name for d in devices]
    assert "MacBook Pro Speakers" not in names, "output-only device must be filtered out"
    assert names == ["MacBook Pro Microphone", "Scarlett 2i2 USB", "Aggregate Device"]


def test_device_key_is_hostapi_qualified(fake_sd):
    scarlett = cap.find_input_device("scarlett", fake_sd)
    aggregate = cap.find_input_device("aggregate", fake_sd)
    assert scarlett.key == "Core Audio:Scarlett 2i2 USB"
    # PortAudio indices renumber on re-enumeration; the key must not.
    assert aggregate.key == "ALSA:Aggregate Device"


def test_find_device_by_index_key_and_substring(fake_sd):
    assert cap.find_input_device(1, fake_sd).name == "Scarlett 2i2 USB"
    assert cap.find_input_device("SCARLETT", fake_sd).name == "Scarlett 2i2 USB"
    assert cap.find_input_device("Core Audio:Scarlett 2i2 USB", fake_sd).index == 1
    assert cap.find_input_device("nonexistent", fake_sd) is None
    assert cap.find_input_device(99, fake_sd) is None
    assert cap.find_input_device(None, fake_sd) is None


def test_recommended_device_prefers_outboard_interface(fake_sd):
    # Built-in mic is mono so it is excluded anyway; prove the ranking holds
    # when the built-in is stereo, which is the case on plenty of laptops.
    fake_sd.devices[0]["max_input_channels"] = 2
    assert cap.recommended_device(fake_sd).name == "Scarlett 2i2 USB"


def test_recommended_device_none_when_no_stereo_input():
    sd = FakeSoundDevice(devices=[
        {"name": "Mono Mic", "hostapi": 0, "max_input_channels": 1,
         "max_output_channels": 0, "default_samplerate": 48000.0},
    ])
    assert cap.recommended_device(sd) is None


def test_missing_sounddevice_raises_capture_unavailable(monkeypatch):
    import builtins
    real_import = builtins.__import__

    def _blocked(name, *args, **kwargs):
        if name == "sounddevice":
            raise OSError("PortAudio library not found")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", _blocked)
    with pytest.raises(CaptureUnavailable):
        cap.list_input_devices()


# ─── Capture loop ────────────────────────────────────────────────────
def test_capture_loop_delivers_blocks_of_the_right_shape(fake_sd):
    events = []
    c = AudioCapture(device="scarlett", sd=fake_sd, on_event=lambda e, d: events.append((e, d)))
    c.start()
    try:
        assert wait_for(lambda: c.blocks_captured >= 5), "no blocks captured"
        block = c.read(timeout=1.0)
        assert block is not None
        assert block.shape == (cap.FRAMES_PER_BLOCK, 2)
        assert block.dtype == np.float32
        assert not c.is_degraded
        assert c.device.name == "Scarlett 2i2 USB"
    finally:
        c.stop()

    assert [e for e, _ in events][0] == cap.CAPTURE_STARTED
    assert cap.CAPTURE_STOPPED in [e for e, _ in events]


def test_capture_opens_the_requested_device_at_48k_stereo_20ms(fake_sd):
    c = AudioCapture(device="scarlett", sd=fake_sd)
    c.start()
    try:
        assert wait_for(lambda: fake_sd.last_stream is not None)
        stream = fake_sd.last_stream
        assert stream.samplerate == 48000
        assert stream.channels == 2
        assert stream.blocksize == 960          # 20 ms — one Opus frame exactly
        assert stream.dtype == "float32"
    finally:
        c.stop()


def test_unknown_device_degrades_rather_than_raising(fake_sd):
    """A typo'd device name must not take the backend down."""
    c = AudioCapture(device="no-such-interface", sd=fake_sd)
    c.start()
    try:
        assert wait_for(lambda: c.is_degraded)
        assert "not found" in (c.status()["last_error"] or "")
    finally:
        c.stop()


def test_queue_drops_oldest_instead_of_growing(fake_sd):
    """A stalled consumer must cost audio, not latency."""
    c = AudioCapture(device="scarlett", sd=fake_sd, queue_blocks=4)
    c.start()
    try:
        assert wait_for(lambda: c.overruns > 0, timeout=3.0), "expected drops on a full queue"
        assert c._queue.qsize() <= 4
    finally:
        c.stop()


def test_callback_status_flag_counts_as_an_overrun(fake_sd):
    events = []
    c = AudioCapture(device="scarlett", sd=fake_sd, on_event=lambda e, d: events.append(e))
    c.start()
    try:
        assert wait_for(lambda: c.blocks_captured >= 2)
        fake_sd.status_flag = "input overflow"
        assert wait_for(lambda: cap.CAPTURE_OVERRUN in events)
    finally:
        c.stop()


# ─── Device loss (the §8 behaviour) ──────────────────────────────────
def test_device_loss_streams_silence_instead_of_stopping(fake_sd):
    """The whole point: no device, but the audio pipe keeps flowing."""
    fake_sd.fail_opens = 100          # device never comes back during this test
    events = []
    c = AudioCapture(device="scarlett", sd=fake_sd, on_event=lambda e, d: events.append(e))
    c.start()
    try:
        assert wait_for(lambda: c.is_degraded)
        assert cap.CAPTURE_DEVICE_LOST in events

        block = c.read(timeout=2.0)
        assert block is not None, "capture must keep producing blocks while degraded"
        assert block.shape == (cap.FRAMES_PER_BLOCK, 2)
        assert not block.any(), "degraded blocks must be digital silence"
        assert c.blocks_synthesized > 0
        assert c.blocks_captured == 0

        # And it must not spam the event stream once per retry.
        assert events.count(cap.CAPTURE_DEVICE_LOST) == 1
    finally:
        c.stop()


def test_device_recovers_and_reports_restored(fake_sd):
    fake_sd.fail_opens = 2            # two failed opens, then success
    events = []
    c = AudioCapture(device="scarlett", sd=fake_sd, on_event=lambda e, d: events.append(e))
    c.start()
    try:
        assert wait_for(lambda: c.is_degraded, timeout=2.0)
        assert wait_for(lambda: not c.is_degraded, timeout=15.0), "capture never recovered"
        assert wait_for(lambda: c.blocks_captured > 0)
        assert cap.CAPTURE_DEVICE_LOST in events
        assert cap.CAPTURE_DEVICE_RESTORED in events
        assert c.status()["last_error"] is None
    finally:
        c.stop()


def test_unplug_mid_stream_is_detected_and_reopened(fake_sd):
    """The console-reboot / USB re-enumeration case."""
    events = []
    c = AudioCapture(device="scarlett", sd=fake_sd, on_event=lambda e, d: events.append(e))
    c.start()
    try:
        assert wait_for(lambda: c.blocks_captured >= 3)
        first_stream = fake_sd.last_stream
        opens_before = fake_sd.open_attempts

        first_stream.unplug()

        assert wait_for(lambda: fake_sd.open_attempts > opens_before, timeout=5.0), \
            "supervisor did not reopen after the device went inactive"
        assert wait_for(lambda: cap.CAPTURE_DEVICE_RESTORED in events, timeout=5.0)
        assert first_stream.closed, "the dead stream must be closed, not leaked"
    finally:
        c.stop()


def test_raising_active_property_is_treated_as_device_loss(fake_sd):
    """PortAudio can throw from the stream rather than going inactive."""
    c = AudioCapture(device="scarlett", sd=fake_sd)
    c.start()
    try:
        assert wait_for(lambda: c.blocks_captured >= 2)
        opens_before = fake_sd.open_attempts
        fake_sd.raise_on_active = True
        assert wait_for(lambda: fake_sd.open_attempts > opens_before, timeout=5.0)
        assert "capture stream error" in (c.status()["last_error"] or "")
    finally:
        fake_sd.raise_on_active = False
        c.stop()


# ─── Lifecycle ───────────────────────────────────────────────────────
def test_start_is_idempotent_and_stop_is_safe_when_not_running(fake_sd):
    c = AudioCapture(device="scarlett", sd=fake_sd)
    c.stop()                                   # no-op, must not raise
    assert c.start() and c.start()
    try:
        assert wait_for(lambda: fake_sd.open_attempts >= 1)
        assert fake_sd.open_attempts == 1, "second start() must not open a second stream"
    finally:
        c.stop()
    assert not c.is_running


def test_context_manager_stops_capture(fake_sd):
    with AudioCapture(device="scarlett", sd=fake_sd) as c:
        assert wait_for(lambda: c.blocks_captured >= 1)
    assert not c.is_running


def test_read_returns_none_on_timeout_when_not_started(fake_sd):
    c = AudioCapture(device="scarlett", sd=fake_sd)
    assert c.read(timeout=0.05) is None


def test_status_reports_the_full_picture(fake_sd):
    c = AudioCapture(device="scarlett", sd=fake_sd)
    c.start()
    try:
        assert wait_for(lambda: c.blocks_captured >= 2)
        status = c.status()
        assert status["running"] is True
        assert status["degraded"] is False
        assert status["samplerate"] == 48000
        assert status["channels"] == 2
        assert status["blocksize"] == 960
        assert status["device"]["key"] == "Core Audio:Scarlett 2i2 USB"
    finally:
        c.stop()
