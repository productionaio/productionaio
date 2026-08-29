"""WAN audio-monitor stream — venue-side capture, encode, and publish.

Carries a live stereo monitor mix from the church console to a remote
operator's headphones at mix-decision latency (120-250 ms typical, ~0.15 Mbps
each way). Implements the primary transport from
``paio-product-audit-2026-06/audio-consoles/monitor-stream-architecture-research.md``:
capture the console's dedicated broadcast bus through a class-compliant USB
interface, encode Opus 128 kbps stereo / 20 ms / FEC on, and publish over
WebRTC, signaled across the relay that already exists.

Modules
-------
``capture``           USB interface enumeration and supervised PCM capture,
                      including the digital-silence fill that keeps the peer
                      connection warm across a device re-enumeration.
``encoder``           The Opus profile, a standalone ``opuslib`` encoder for
                      the non-WebRTC paths, and the patch that forces aiortc's
                      built-in encoder onto the same settings.
``silence_detector``  The -60 dBFS / 30 s alarm for the single most common
                      install failure: a silent bus nobody notices.
``rtc_publisher``     Peer connections, offer/answer, and the (placeholder)
                      media-plane authorization.

**Import-safe by design.** Nothing here imports ``sounddevice``, ``opuslib``,
``aiortc``, ``av`` or ``numpy`` at module scope, so ``py_backend`` still
starts on an install without the audio extras — the failure surfaces as a
clear error when the monitor is actually started, not as a backend that will
not boot. ``rtc_publisher`` is exposed through a lazy ``__getattr__`` for the
same reason.
"""

from .capture import (
    AudioCapture,
    AudioDevice,
    CaptureUnavailable,
    FRAMES_PER_BLOCK,
    find_input_device,
    list_input_devices,
    recommended_device,
)
from .encoder import (
    DEFAULT_PROFILE,
    FALLBACK_PROFILE,
    OpusFrameEncoder,
    OpusProfile,
    OpusUnavailable,
    apply_profile_to_sdp,
    describe_packet,
    install_aiortc_opus_profile,
)
from .silence_detector import (
    SILENCE_CLEARED,
    SILENCE_WARNING,
    SilenceDetector,
    rms_dbfs,
)

__all__ = [
    "AudioCapture",
    "AudioDevice",
    "CaptureUnavailable",
    "FRAMES_PER_BLOCK",
    "find_input_device",
    "list_input_devices",
    "recommended_device",
    "DEFAULT_PROFILE",
    "FALLBACK_PROFILE",
    "OpusFrameEncoder",
    "OpusProfile",
    "OpusUnavailable",
    "apply_profile_to_sdp",
    "describe_packet",
    "install_aiortc_opus_profile",
    "SILENCE_CLEARED",
    "SILENCE_WARNING",
    "SilenceDetector",
    "rms_dbfs",
    "MonitorPublisher",
    "ice_server_config",
    "make_monitor_token",
    "verify_monitor_token",
]

_LAZY = {
    "MonitorPublisher": "rtc_publisher",
    "ice_server_config": "rtc_publisher",
    "make_monitor_token": "rtc_publisher",
    "verify_monitor_token": "rtc_publisher",
}


def __getattr__(name):
    """Defer ``rtc_publisher`` imports until something actually needs WebRTC."""
    module_name = _LAZY.get(name)
    if module_name is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    from importlib import import_module
    module = import_module(f".{module_name}", __name__)
    return getattr(module, name)
