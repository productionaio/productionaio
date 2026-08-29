"""RMS-floor silence alarm for the venue monitor feed.

Per the monitor-stream architecture research (§8, "Failure modes"), a silent
stream is **the most common real-world install failure** — a muted broadcast
bus, an unplugged XLR, or a wrong output patch all present identically to the
remote operator: dead air with a perfectly healthy-looking connection. It is
also the cheapest failure to catch, which is why this module exists at all.

The rule is deliberately blunt: if the captured audio sits below an RMS floor
of -60 dBFS continuously for 30 seconds, raise ``SILENCE_WARNING``. Music has
rests and the preacher pauses, but neither does so for half a minute below
-60 dBFS with a live board — room noise alone clears that floor.

Clock source
------------
Elapsed time is derived from the **sample count**, not the wall clock. A
capture stream delivers exactly ``samplerate`` samples per second by
definition, so counting samples is both sample-accurate and immune to thread
scheduling jitter. It also makes the detector trivially testable: feeding 30
seconds' worth of blocks tests the 30-second threshold exactly, with no
sleeping. Pass ``use_wall_clock=True`` if you are pushing audio from a source
whose block cadence is not trustworthy.

Usage::

    det = SilenceDetector(on_event=lambda ev, data: broadcast_event(ev, data))
    for block in capture:
        det.push(block)
"""

from __future__ import annotations

import math
import time
from typing import Any, Callable, Optional

# ─── Event names (mirrors the ws_bridge broadcast_event convention) ──
SILENCE_WARNING = "SILENCE_WARNING"
SILENCE_CLEARED = "SILENCE_CLEARED"

# ─── Defaults from the architecture doc ──────────────────────────────
DEFAULT_THRESHOLD_DBFS = -60.0
DEFAULT_DURATION_S = 30.0
# How long real audio must persist before a latched alarm clears. Without
# this, a single stray click on an otherwise-dead feed would clear the alarm
# and immediately re-arm it, flapping the operator's UI.
DEFAULT_CLEAR_HYSTERESIS_S = 1.0

# Digital silence is -inf dBFS; clamp so callers can compare/format the value
# without special-casing infinities.
DBFS_FLOOR = -120.0

_np = None
_np_checked = False


def _numpy():
    """Import numpy lazily so this module stays import-safe without it."""
    global _np, _np_checked
    if not _np_checked:
        _np_checked = True
        try:
            import numpy  # noqa: WPS433 (deliberate lazy import)
            _np = numpy
        except ImportError:
            _np = None
    return _np


def _rms_and_count(pcm: Any) -> tuple[float, int]:
    """Return (linear RMS in [0, 1], frames) for one block of PCM.

    Accepts what the capture layer and the tests actually produce:

    - a numpy array of float32/float64 already scaled to [-1.0, 1.0]
    - a numpy array of int16 (scaled by 1/32768)
    - ``bytes`` / ``bytearray`` of interleaved little-endian int16
    - a plain Python sequence of floats

    ``frames`` counts **sample frames**, not individual samples, so a stereo
    block of 960 frames reports 960 — which is what the sample clock wants.
    """
    np = _numpy()

    if isinstance(pcm, (bytes, bytearray, memoryview)):
        if np is not None:
            arr = np.frombuffer(pcm, dtype="<i2").astype("float32") / 32768.0
            return float(np.sqrt(np.mean(arr * arr))) if arr.size else 0.0, arr.size // 2
        import array as _array
        raw = _array.array("h")
        raw.frombytes(bytes(pcm))
        if not len(raw):
            return 0.0, 0
        total = sum((v / 32768.0) ** 2 for v in raw)
        return math.sqrt(total / len(raw)), len(raw) // 2

    if np is not None and isinstance(pcm, np.ndarray):
        if pcm.size == 0:
            return 0.0, 0
        arr = pcm.astype("float32")
        if np.issubdtype(pcm.dtype, np.integer):
            arr = arr / 32768.0
        # (frames, channels) from sounddevice; 1-D means mono or already flat.
        frames = pcm.shape[0] if pcm.ndim >= 1 else 0
        return float(np.sqrt(np.mean(arr * arr))), frames

    seq = list(pcm)
    if not seq:
        return 0.0, 0
    flat: list[float] = []
    for item in seq:
        if isinstance(item, (list, tuple)):
            flat.extend(float(v) for v in item)
        else:
            flat.append(float(item))
    if not flat:
        return 0.0, 0
    return math.sqrt(sum(v * v for v in flat) / len(flat)), len(seq)


def rms_dbfs(pcm: Any) -> float:
    """RMS level of ``pcm`` in dBFS, floored at :data:`DBFS_FLOOR`.

    Full scale (a square wave at +/-1.0) is 0 dBFS; a full-scale sine is
    about -3 dBFS. Digital silence returns the floor rather than ``-inf``.
    """
    rms, _ = _rms_and_count(pcm)
    if rms <= 0.0:
        return DBFS_FLOOR
    return max(DBFS_FLOOR, 20.0 * math.log10(rms))


class SilenceDetector:
    """Latching RMS-floor alarm over a stream of PCM blocks.

    The alarm latches: ``SILENCE_WARNING`` fires **once** when the silence
    first crosses the duration threshold, not on every subsequent block. It
    clears only after ``clear_hysteresis_s`` of continuous audio above the
    floor, at which point ``SILENCE_CLEARED`` fires and the alarm re-arms.
    """

    def __init__(
        self,
        threshold_dbfs: float = DEFAULT_THRESHOLD_DBFS,
        duration_s: float = DEFAULT_DURATION_S,
        samplerate: int = 48000,
        on_event: Optional[Callable[[str, dict], None]] = None,
        clear_hysteresis_s: float = DEFAULT_CLEAR_HYSTERESIS_S,
        use_wall_clock: bool = False,
        time_fn: Callable[[], float] = time.monotonic,
    ) -> None:
        if samplerate <= 0:
            raise ValueError("samplerate must be positive")
        self.threshold_dbfs = float(threshold_dbfs)
        self.duration_s = float(duration_s)
        self.samplerate = int(samplerate)
        self.clear_hysteresis_s = float(clear_hysteresis_s)
        self.use_wall_clock = bool(use_wall_clock)
        self._on_event = on_event
        self._time_fn = time_fn

        # Counters are integer **samples**, not accumulated floats. Adding
        # 0.02 s fifteen hundred times lands just short of 30.0 in binary
        # floating point, which would silently miss the very threshold this
        # module exists to hit.
        self._duration_samples = int(round(self.duration_s * self.samplerate))
        self._clear_samples = int(round(self.clear_hysteresis_s * self.samplerate))
        self._silent_samples = 0
        self._signal_samples = 0
        self._alarm_active = False
        self._last_dbfs = DBFS_FLOOR
        self._last_tick: Optional[float] = None

    # ── State ────────────────────────────────────────────────────────
    @property
    def alarm_active(self) -> bool:
        """True while the silence alarm is latched."""
        return self._alarm_active

    @property
    def silent_seconds(self) -> float:
        """Contiguous seconds below the floor, reset by real audio."""
        return self._silent_samples / float(self.samplerate)

    @property
    def last_dbfs(self) -> float:
        """dBFS of the most recently pushed block."""
        return self._last_dbfs

    def status(self) -> dict:
        """Snapshot suitable for a MONITOR_STATUS response payload."""
        return {
            "alarm_active": self._alarm_active,
            "silent_seconds": round(self.silent_seconds, 3),
            "last_dbfs": round(self._last_dbfs, 2),
            "threshold_dbfs": self.threshold_dbfs,
            "duration_s": self.duration_s,
        }

    def reset(self) -> None:
        """Clear all counters and unlatch, without emitting events.

        Called when the capture device is re-opened: the silence accumulated
        while the interface was missing says nothing about the new stream.
        """
        self._silent_samples = 0
        self._signal_samples = 0
        self._alarm_active = False
        self._last_dbfs = DBFS_FLOOR
        self._last_tick = None

    # ── Ingest ───────────────────────────────────────────────────────
    def push(self, pcm: Any) -> Optional[str]:
        """Feed one block of PCM. Returns the event name if one fired."""
        rms, frames = _rms_and_count(pcm)
        if frames <= 0:
            return None

        self._last_dbfs = DBFS_FLOOR if rms <= 0.0 else max(DBFS_FLOOR, 20.0 * math.log10(rms))
        elapsed = self._elapsed_samples(frames)

        if self._last_dbfs <= self.threshold_dbfs:
            self._silent_samples += elapsed
            self._signal_samples = 0
            if not self._alarm_active and self._silent_samples >= self._duration_samples:
                self._alarm_active = True
                self._emit(
                    SILENCE_WARNING,
                    {
                        "message": (
                            f"No audio above {self.threshold_dbfs:.0f} dBFS for "
                            f"{self.duration_s:.0f}s — check the broadcast bus is "
                            "unmuted and the output is patched."
                        ),
                        "silent_seconds": round(self.silent_seconds, 3),
                        "level_dbfs": round(self._last_dbfs, 2),
                        "threshold_dbfs": self.threshold_dbfs,
                    },
                )
                return SILENCE_WARNING
            return None

        # Audio present.
        self._signal_samples += elapsed
        if self._alarm_active:
            if self._signal_samples >= self._clear_samples:
                self._alarm_active = False
                self._silent_samples = 0
                self._emit(
                    SILENCE_CLEARED,
                    {
                        "message": "Audio restored on the monitor feed.",
                        "level_dbfs": round(self._last_dbfs, 2),
                    },
                )
                return SILENCE_CLEARED
            # Still latched — hold the silence counter so a brief blip does
            # not silently re-arm the alarm from zero.
            return None

        self._silent_samples = 0
        return None

    # ── Internals ────────────────────────────────────────────────────
    def _elapsed_samples(self, frames: int) -> int:
        """Time since the previous block, expressed in samples.

        Sample-count mode returns the block length directly. Wall-clock mode
        converts the measured interval into samples, so both paths feed the
        same integer counter and neither accumulates float drift.
        """
        if not self.use_wall_clock:
            return int(frames)
        now = self._time_fn()
        if self._last_tick is None:
            self._last_tick = now
            return int(frames)
        delta = max(0.0, now - self._last_tick)
        self._last_tick = now
        return int(round(delta * self.samplerate))

    def _emit(self, event: str, data: dict) -> None:
        if self._on_event is None:
            return
        try:
            self._on_event(event, data)
        except Exception as exc:  # never let a listener kill the capture loop
            print(f"[audio_monitor] silence listener raised: {exc}", flush=True)
