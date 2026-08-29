"""Silence-alarm tests.

The headline requirement from the architecture research §8: a monitor feed
sitting below -60 dBFS for 30 seconds raises ``SILENCE_WARNING``; 29 seconds
does not. Because the detector derives elapsed time from the sample count
rather than the wall clock, "30 seconds" is exact and the whole suite runs in
milliseconds.
"""

import math

import numpy as np
import pytest

from modules.audio_monitor.silence_detector import (
    DBFS_FLOOR,
    SILENCE_CLEARED,
    SILENCE_WARNING,
    SilenceDetector,
    rms_dbfs,
)

SAMPLE_RATE = 48000
BLOCK = 960                      # 20 ms — one Opus frame
BLOCKS_PER_SECOND = SAMPLE_RATE // BLOCK    # 50


def silence_block(channels=2):
    return np.zeros((BLOCK, channels), dtype=np.float32)


def tone_block(dbfs=-20.0, channels=2, phase=0):
    """A sine block at approximately ``dbfs`` RMS."""
    amplitude = (10 ** (dbfs / 20.0)) * math.sqrt(2)
    t = np.arange(BLOCK, dtype=np.float32) + phase
    mono = amplitude * np.sin(2 * np.pi * 440.0 * t / SAMPLE_RATE)
    return np.repeat(mono[:, None], channels, axis=1).astype(np.float32)


def make_detector(**kwargs):
    events = []
    kwargs.setdefault("on_event", lambda e, d: events.append((e, d)))
    return SilenceDetector(samplerate=SAMPLE_RATE, **kwargs), events


def push_seconds(det, seconds, block_fn=silence_block):
    fired = []
    for i in range(int(round(seconds * BLOCKS_PER_SECOND))):
        result = det.push(block_fn(phase=i * BLOCK) if block_fn is tone_block else block_fn())
        if result:
            fired.append(result)
    return fired


# ─── The headline requirement ────────────────────────────────────────
def test_thirty_seconds_of_silence_raises_the_warning():
    det, events = make_detector()
    fired = push_seconds(det, 30)
    assert fired == [SILENCE_WARNING]
    assert det.alarm_active
    assert [e for e, _ in events] == [SILENCE_WARNING]
    assert det.silent_seconds == pytest.approx(30.0)


def test_twenty_nine_seconds_of_silence_does_not():
    det, events = make_detector()
    assert push_seconds(det, 29) == []
    assert not det.alarm_active
    assert events == []
    assert det.silent_seconds == pytest.approx(29.0)


def test_the_alarm_fires_on_the_exact_block_that_crosses_thirty_seconds():
    det, _ = make_detector()
    push_seconds(det, 29)
    # 29.98 s: still one block short.
    for _ in range(BLOCKS_PER_SECOND - 1):
        assert det.push(silence_block()) is None
    assert det.push(silence_block()) == SILENCE_WARNING


# ─── Latching and recovery ───────────────────────────────────────────
def test_the_warning_latches_and_does_not_repeat():
    det, events = make_detector()
    push_seconds(det, 60)
    assert len([e for e, _ in events if e == SILENCE_WARNING]) == 1


def test_audio_returning_clears_the_alarm_after_the_hysteresis_window():
    det, events = make_detector(clear_hysteresis_s=1.0)
    push_seconds(det, 30)
    assert det.alarm_active

    # Half a second of audio is not yet enough to declare recovery.
    push_seconds(det, 0.5, tone_block)
    assert det.alarm_active

    push_seconds(det, 0.6, tone_block)
    assert not det.alarm_active
    assert [e for e, _ in events] == [SILENCE_WARNING, SILENCE_CLEARED]


def test_a_brief_blip_does_not_clear_a_latched_alarm():
    """One stray click on a dead feed must not flap the operator's UI."""
    det, events = make_detector(clear_hysteresis_s=1.0)
    push_seconds(det, 30)
    for _ in range(5):                       # 100 ms of audio
        det.push(tone_block())
    push_seconds(det, 5)                     # back to silence
    assert det.alarm_active
    assert [e for e, _ in events] == [SILENCE_WARNING]


def test_the_alarm_rearms_after_clearing():
    det, events = make_detector(clear_hysteresis_s=1.0)
    push_seconds(det, 30)
    push_seconds(det, 2, tone_block)
    push_seconds(det, 30)
    assert [e for e, _ in events] == [SILENCE_WARNING, SILENCE_CLEARED, SILENCE_WARNING]


def test_audio_before_the_threshold_resets_the_silence_counter():
    det, events = make_detector()
    push_seconds(det, 25)
    push_seconds(det, 1, tone_block)
    assert det.silent_seconds == 0.0
    push_seconds(det, 25)                    # 25 s again, not 50 s cumulative
    assert events == []
    assert not det.alarm_active


def test_reset_clears_state_without_emitting():
    """Used when the capture device is re-opened — old silence is not evidence."""
    det, events = make_detector()
    push_seconds(det, 29)
    det.reset()
    assert det.silent_seconds == 0.0
    assert not det.alarm_active
    assert events == []
    assert push_seconds(det, 29) == []       # counter genuinely restarted


# ─── Threshold behaviour ─────────────────────────────────────────────
def test_signal_just_above_the_floor_is_not_silence():
    det, _ = make_detector()
    push_seconds(det, 40, lambda **kw: tone_block(dbfs=-55.0))
    assert not det.alarm_active


def test_signal_just_below_the_floor_is_silence():
    det, _ = make_detector()
    fired = push_seconds(det, 30, lambda **kw: tone_block(dbfs=-65.0))
    assert fired == [SILENCE_WARNING]


def test_the_threshold_is_configurable():
    det, _ = make_detector(threshold_dbfs=-40.0, duration_s=5.0)
    fired = push_seconds(det, 5, lambda **kw: tone_block(dbfs=-50.0))
    assert fired == [SILENCE_WARNING]


def test_duration_is_configurable():
    det, _ = make_detector(duration_s=2.0)
    assert push_seconds(det, 1.98) == []
    assert push_seconds(det, 0.02) == [SILENCE_WARNING]


# ─── Level measurement ───────────────────────────────────────────────
def test_rms_dbfs_of_digital_silence_is_the_floor():
    assert rms_dbfs(silence_block()) == DBFS_FLOOR
    assert rms_dbfs(b"\x00" * 3840) == DBFS_FLOOR


def test_rms_dbfs_of_a_full_scale_square_is_zero():
    block = np.ones((BLOCK, 2), dtype=np.float32)
    assert rms_dbfs(block) == pytest.approx(0.0, abs=0.01)


def test_rms_dbfs_matches_the_requested_tone_level():
    for target in (-6.0, -20.0, -60.0):
        assert rms_dbfs(tone_block(dbfs=target)) == pytest.approx(target, abs=0.1)


def test_rms_dbfs_accepts_int16_bytes_and_arrays():
    """The capture path hands out float32, but the encoder path is int16."""
    floats = tone_block(dbfs=-20.0)
    as_int16 = (np.clip(floats, -1, 1) * 32767).astype("<i2")
    assert rms_dbfs(as_int16) == pytest.approx(-20.0, abs=0.1)
    assert rms_dbfs(as_int16.tobytes()) == pytest.approx(-20.0, abs=0.1)


def test_empty_blocks_are_ignored():
    det, events = make_detector()
    assert det.push(np.zeros((0, 2), dtype=np.float32)) is None
    assert det.push(b"") is None
    assert det.silent_seconds == 0.0
    assert events == []


# ─── Robustness ──────────────────────────────────────────────────────
def test_a_raising_listener_does_not_break_the_detector():
    """A broken event listener must never take down the capture loop."""
    def _boom(event, data):
        raise RuntimeError("listener exploded")

    det = SilenceDetector(samplerate=SAMPLE_RATE, on_event=_boom)
    for _ in range(30 * BLOCKS_PER_SECOND):
        det.push(silence_block())
    assert det.alarm_active


def test_status_payload_is_reportable():
    det, _ = make_detector()
    push_seconds(det, 30)
    status = det.status()
    assert status["alarm_active"] is True
    assert status["silent_seconds"] == pytest.approx(30.0)
    assert status["threshold_dbfs"] == -60.0
    assert status["duration_s"] == 30.0
    assert status["last_dbfs"] == DBFS_FLOOR


def test_invalid_samplerate_is_rejected():
    with pytest.raises(ValueError):
        SilenceDetector(samplerate=0)
