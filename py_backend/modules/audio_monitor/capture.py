"""USB audio-interface capture for the venue monitor feed.

Capture path A from the architecture research (§3): the console's dedicated
stereo broadcast bus leaves on analog XLR/TRS and comes back in through a
small class-compliant USB interface — MOTU M2, Focusrite Scarlett 2i2,
Behringer UMC202HD. It wins over the console's own USB endpoint not because
it sounds better but because it is brand-agnostic, needs no vendor driver, and
**survives a console reboot without the capture device disappearing from the
OS**.

The one behaviour here worth reading carefully is device loss (§8). When the
interface is unplugged or re-enumerates mid-service, this module does **not**
stop producing audio. It keeps feeding digital silence at real-time pace while
a supervisor thread retries the open with capped exponential backoff. That
keeps the WebRTC peer connection, its ICE candidates, and the operator's
NetEQ buffer all warm, so recovery is "audio comes back" rather than "the
operator's UI drops to failed and they have to reconnect".

Usage::

    cap = AudioCapture(device="Scarlett", on_event=broadcast_event)
    cap.start()
    while True:
        block = cap.read(timeout=1.0)   # (960, 2) float32, or None on timeout
"""

from __future__ import annotations

import queue
import threading
import time
from dataclasses import dataclass, asdict
from typing import Any, Callable, Optional

SAMPLE_RATE = 48000
CHANNELS = 2
FRAME_MS = 20
FRAMES_PER_BLOCK = SAMPLE_RATE * FRAME_MS // 1000  # 960

#: Bound the queue at ~1 s. If a consumer stalls longer than that, the right
#: answer for a live monitor feed is to drop the oldest audio and stay current,
#: not to buffer up a growing delay.
DEFAULT_QUEUE_BLOCKS = 50

#: Reconnect backoff, capped at 5 s per the doc's failure-mode table.
_BACKOFF_SCHEDULE = (0.5, 1.0, 2.0, 4.0, 5.0)

# ─── Events (names match the ws_bridge broadcast_event convention) ───
CAPTURE_STARTED = "CAPTURE_STARTED"
CAPTURE_DEVICE_LOST = "CAPTURE_DEVICE_LOST"
CAPTURE_DEVICE_RESTORED = "CAPTURE_DEVICE_RESTORED"
CAPTURE_STOPPED = "CAPTURE_STOPPED"
CAPTURE_OVERRUN = "CAPTURE_OVERRUN"

#: Interfaces we have actually specified for installs. Used only to rank the
#: auto-pick — an unlisted interface still works, it just is not preferred.
PREFERRED_DEVICE_HINTS = (
    "scarlett",
    "motu",
    "umc",
    "us-", "us1", "us2",   # Tascam US-1x2 / US-2x2
    "audiobox",
    "focusrite",
    "behringer",
)

#: Devices that are almost never the broadcast bus. Ranked last so the
#: auto-pick does not silently choose the laptop's own mic.
_DEPRIORITISED_HINTS = ("built-in", "macbook", "internal", "webcam", "display audio", "iphone")

_np = None
_np_checked = False


def _numpy():
    global _np, _np_checked
    if not _np_checked:
        _np_checked = True
        try:
            import numpy
            _np = numpy
        except ImportError:
            _np = None
    return _np


class CaptureUnavailable(RuntimeError):
    """Raised when ``sounddevice``/PortAudio cannot be loaded at all."""


def _sounddevice(sd=None):
    """Resolve the sounddevice module, or the injected test double."""
    if sd is not None:
        return sd
    try:
        import sounddevice
        return sounddevice
    except Exception as exc:  # ImportError, or OSError when PortAudio is absent
        raise CaptureUnavailable(
            "sounddevice/PortAudio is not available — install the "
            "`sounddevice` package and the native PortAudio library."
        ) from exc


@dataclass(frozen=True)
class AudioDevice:
    """One PortAudio input device."""

    index: int
    name: str
    hostapi: int
    hostapi_name: str
    max_input_channels: int
    default_samplerate: float

    @property
    def key(self) -> str:
        """Stable identity for reopening the same interface after a reload.

        PortAudio indices are **not** stable — they renumber whenever any
        device is added or removed, which is precisely what happens during
        the re-enumeration this module is designed to survive. The
        host-API-qualified name is the closest thing to a persistent ID that
        PortAudio exposes, so that is what we persist and match on.
        """
        return f"{self.hostapi_name}:{self.name}"

    def as_dict(self) -> dict:
        data = asdict(self)
        data["key"] = self.key
        return data


def list_input_devices(sd=None) -> list[AudioDevice]:
    """Every device with at least one input channel."""
    sd = _sounddevice(sd)
    hostapis = list(sd.query_hostapis())
    devices = []
    for index, info in enumerate(sd.query_devices()):
        if int(info.get("max_input_channels", 0)) < 1:
            continue
        api_index = int(info.get("hostapi", 0))
        api_name = ""
        if 0 <= api_index < len(hostapis):
            api_name = hostapis[api_index].get("name", "")
        devices.append(
            AudioDevice(
                index=index,
                name=str(info.get("name", f"device {index}")),
                hostapi=api_index,
                hostapi_name=str(api_name),
                max_input_channels=int(info.get("max_input_channels", 0)),
                default_samplerate=float(info.get("default_samplerate", SAMPLE_RATE)),
            )
        )
    return devices


def find_input_device(match: Any, sd=None) -> Optional[AudioDevice]:
    """Resolve ``match`` to a device: an int index, a ``key``, or a substring.

    Substring matching is case-insensitive and prefers stereo-capable
    devices, so ``"scarlett"`` picks the Scarlett's 2-in interface rather
    than a 1-in loopback that happens to share the name.
    """
    devices = list_input_devices(sd)
    if match is None:
        return None
    if isinstance(match, int):
        for dev in devices:
            if dev.index == match:
                return dev
        return None

    needle = str(match).strip().lower()
    if not needle:
        return None
    exact = [d for d in devices if d.key.lower() == needle]
    if exact:
        return exact[0]
    partial = [d for d in devices if needle in d.name.lower()]
    if not partial:
        return None
    partial.sort(key=lambda d: (-min(d.max_input_channels, 2), d.index))
    return partial[0]


def recommended_device(sd=None) -> Optional[AudioDevice]:
    """Best guess at the install's capture interface.

    Ranks known outboard interfaces first and built-in mics last. This is a
    convenience for first-run setup only — the install engineer confirms the
    choice, and it is persisted by :attr:`AudioDevice.key` thereafter.
    """
    devices = [d for d in list_input_devices(sd) if d.max_input_channels >= 2]
    if not devices:
        return None

    def rank(dev: AudioDevice) -> tuple:
        lowered = dev.name.lower()
        preferred = any(hint in lowered for hint in PREFERRED_DEVICE_HINTS)
        deprioritised = any(hint in lowered for hint in _DEPRIORITISED_HINTS)
        return (0 if preferred else 1, 1 if deprioritised else 0, dev.index)

    return sorted(devices, key=rank)[0]


class AudioCapture:
    """Supervised PCM capture with silence-fill across device loss.

    Blocks are ``(blocksize, channels)`` float32 in [-1.0, 1.0] — the format
    ``sounddevice`` hands its callback, and the format
    :mod:`.silence_detector` and :func:`.encoder.float_to_int16_bytes` both
    accept without conversion.
    """

    def __init__(
        self,
        device: Any = None,
        samplerate: int = SAMPLE_RATE,
        channels: int = CHANNELS,
        blocksize: int = FRAMES_PER_BLOCK,
        queue_blocks: int = DEFAULT_QUEUE_BLOCKS,
        on_event: Optional[Callable[[str, dict], None]] = None,
        sd=None,
        time_fn: Callable[[], float] = time.monotonic,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self.device_spec = device
        self.samplerate = int(samplerate)
        self.channels = int(channels)
        self.blocksize = int(blocksize)
        self._on_event = on_event
        self._sd = sd
        self._time_fn = time_fn
        self._sleep_fn = sleep_fn

        self._queue: "queue.Queue" = queue.Queue(maxsize=max(2, int(queue_blocks)))
        self._thread: Optional[threading.Thread] = None
        self._stop = threading.Event()
        self._running = False
        self._degraded = False
        self._announced_loss = False
        self._device: Optional[AudioDevice] = None
        self._last_error: Optional[str] = None

        self.blocks_captured = 0
        self.blocks_synthesized = 0
        self.overruns = 0

    # ── Lifecycle ────────────────────────────────────────────────────
    def start(self) -> bool:
        """Start the supervisor thread. Returns immediately; idempotent."""
        if self._running:
            return True
        self._stop.clear()
        self._announced_loss = False
        self._degraded = False
        self._running = True
        self._thread = threading.Thread(
            target=self._supervise, name="paio-audio-capture", daemon=True
        )
        self._thread.start()
        return True

    def stop(self, timeout: float = 3.0) -> None:
        """Stop capture and join the supervisor thread."""
        if not self._running:
            return
        self._running = False
        self._stop.set()
        thread, self._thread = self._thread, None
        if thread is not None and thread.is_alive():
            thread.join(timeout=timeout)
        self._emit(CAPTURE_STOPPED, {})

    def __enter__(self) -> "AudioCapture":
        self.start()
        return self

    def __exit__(self, *exc) -> None:
        self.stop()

    # ── Consumer side ────────────────────────────────────────────────
    def read(self, timeout: Optional[float] = 1.0):
        """Pop the next block, or ``None`` if none arrived within ``timeout``."""
        try:
            return self._queue.get(timeout=timeout)
        except queue.Empty:
            return None

    def __iter__(self):
        while self._running:
            block = self.read(timeout=0.5)
            if block is not None:
                yield block

    # ── State ────────────────────────────────────────────────────────
    @property
    def is_running(self) -> bool:
        return self._running

    @property
    def is_degraded(self) -> bool:
        """True while the device is missing and silence is being synthesised."""
        return self._degraded

    @property
    def device(self) -> Optional[AudioDevice]:
        return self._device

    def status(self) -> dict:
        return {
            "running": self._running,
            "degraded": self._degraded,
            "device": self._device.as_dict() if self._device else None,
            "samplerate": self.samplerate,
            "channels": self.channels,
            "blocksize": self.blocksize,
            "blocks_captured": self.blocks_captured,
            "blocks_synthesized": self.blocks_synthesized,
            "overruns": self.overruns,
            "queued": self._queue.qsize(),
            "last_error": self._last_error,
        }

    # ── Supervisor ───────────────────────────────────────────────────
    def _supervise(self) -> None:
        """Open, watch, and re-open the stream; fill silence in between.

        Loss is announced once per outage, never once per retry, and recovery
        always reports ``CAPTURE_DEVICE_RESTORED`` rather than a second
        ``CAPTURE_STARTED`` — an install engineer reading the event log needs
        to be able to count outages.
        """
        attempt = 0
        was_open = False
        while not self._stop.is_set():
            stream = None
            try:
                stream = self._open_stream()
            except Exception as exc:
                self._last_error = str(exc)
                stream = None

            if stream is None:
                self._announce_loss()
                backoff = _BACKOFF_SCHEDULE[min(attempt, len(_BACKOFF_SCHEDULE) - 1)]
                attempt += 1
                # Keep the pipe full while we wait — this is the whole point.
                self._pump_silence(backoff)
                continue

            attempt = 0
            self._last_error = None
            self._degraded = False
            if self._announced_loss:
                self._emit(CAPTURE_DEVICE_RESTORED, self._stream_info())
            elif not was_open:
                self._emit(CAPTURE_STARTED, self._stream_info())
            self._announced_loss = False
            was_open = True

            try:
                self._watch_stream(stream)
            finally:
                try:
                    stream.stop()
                except Exception:
                    pass
                try:
                    stream.close()
                except Exception:
                    pass

            # The stream ended on its own — the interface was unplugged or the
            # console rebooted and USB re-enumerated. Announce it here rather
            # than waiting for the reopen to fail, because the reopen often
            # succeeds immediately and the outage would otherwise be silent.
            if not self._stop.is_set():
                self._announce_loss()

    def _announce_loss(self) -> None:
        """Mark the capture degraded, emitting at most one event per outage."""
        self._degraded = True
        if self._announced_loss:
            return
        self._announced_loss = True
        self._emit(
            CAPTURE_DEVICE_LOST,
            {
                "message": (
                    "Capture interface unavailable — streaming digital silence "
                    "and retrying. Check the USB interface is connected."
                ),
                "device": self._describe_spec(),
                "error": self._last_error,
            },
        )

    def _stream_info(self) -> dict:
        return {
            "device": self._device.as_dict() if self._device else None,
            "samplerate": self.samplerate,
            "channels": self.channels,
        }

    def _open_stream(self):
        sd = _sounddevice(self._sd)
        device = find_input_device(self.device_spec, sd) if self.device_spec is not None else None
        if device is None and self.device_spec is not None:
            raise RuntimeError(f"capture device {self.device_spec!r} not found")
        if device is None:
            device = recommended_device(sd)
        if device is None:
            raise RuntimeError("no input device with >= 2 channels found")

        self._device = device
        stream = sd.InputStream(
            device=device.index,
            samplerate=self.samplerate,
            channels=self.channels,
            blocksize=self.blocksize,
            dtype="float32",
            callback=self._callback,
        )
        stream.start()
        return stream

    def _watch_stream(self, stream) -> None:
        """Block until the stream dies or we are told to stop.

        PortAudio does not push a device-removal notification through the
        Python binding, so the liveness signal is ``stream.active`` going
        false — which is what happens when the USB interface is yanked.
        """
        while not self._stop.is_set():
            try:
                if not stream.active:
                    self._last_error = "capture stream went inactive"
                    return
            except Exception as exc:
                self._last_error = f"capture stream error: {exc}"
                return
            if self._stop.wait(0.2):
                return

    def _callback(self, indata, frames, time_info, status) -> None:
        """PortAudio callback — must stay short and must never raise."""
        try:
            if status:
                self.overruns += 1
                self._emit(CAPTURE_OVERRUN, {"status": str(status)})
            np = _numpy()
            block = indata.copy() if np is not None and hasattr(indata, "copy") else indata
            self._push(block)
            self.blocks_captured += 1
        except Exception as exc:
            self._last_error = f"capture callback error: {exc}"

    def _pump_silence(self, duration_s: float) -> None:
        """Emit digital silence at real-time pace for ``duration_s``.

        Paced against the block period rather than slept in one lump so the
        downstream encoder, silence detector and RTP sender all keep their
        normal 20 ms cadence while the device is missing.
        """
        block_period = self.blocksize / float(self.samplerate)
        deadline = self._time_fn() + max(0.0, duration_s)
        while not self._stop.is_set() and self._time_fn() < deadline:
            self._push(self._silence_block())
            self.blocks_synthesized += 1
            self._sleep_fn(block_period)

    def _silence_block(self):
        np = _numpy()
        if np is not None:
            return np.zeros((self.blocksize, self.channels), dtype="float32")
        return [[0.0] * self.channels for _ in range(self.blocksize)]

    def _push(self, block) -> None:
        """Enqueue a block, dropping the oldest if the consumer has stalled."""
        try:
            self._queue.put_nowait(block)
        except queue.Full:
            try:
                self._queue.get_nowait()
                self.overruns += 1
            except queue.Empty:
                pass
            try:
                self._queue.put_nowait(block)
            except queue.Full:
                pass

    def _describe_spec(self) -> Any:
        if self._device is not None:
            return self._device.as_dict()
        return {"requested": self.device_spec}

    def _emit(self, event: str, data: dict) -> None:
        if self._on_event is None:
            return
        try:
            self._on_event(event, data)
        except Exception as exc:
            print(f"[audio_monitor] capture listener raised: {exc}", flush=True)
