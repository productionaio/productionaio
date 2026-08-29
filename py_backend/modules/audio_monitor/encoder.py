"""Opus encoding profile and encoder for the WAN audio monitor feed.

Settings come straight from the architecture research (§2): **48 kHz stereo,
128 kbps, 20 ms frames, in-band FEC on, ``audio`` application**. Xiph's own
listening tests put 128 kbps stereo at effectively transparent, which is more
than enough for the calls the remote operator is actually making (gain, mute,
EQ, compression) while costing only ~0.15 Mbps upstream with RTP overhead.

Two encoders, one profile
-------------------------
There are two Opus encoders in this system and they must agree:

1. **aiortc's built-in encoder** is what actually runs on the WebRTC path.
   aiortc takes raw ``AudioFrame``s from a ``MediaStreamTrack`` and encodes
   them itself — there is no supported way to hand it pre-encoded packets. Its
   defaults are wrong for us: **96 kbps, ``application=voip``, no FEC**
   (see ``aiortc/codecs/opus.py``). ``voip`` in particular applies
   speech-oriented processing that is audibly wrong on a music bus.
   :func:`install_aiortc_opus_profile` corrects all three.

2. :class:`OpusFrameEncoder` (this module, via ``opuslib``) is the encoder for
   every path that is *not* WebRTC: the buffered LL-HLS/HTTP fallback feed,
   the post-service cloud mixdown (§7), and offline/golden-vector testing.

Keeping the profile in one dataclass is what stops the two drifting apart.

DTX stays off deliberately. A live-but-quiet bus must keep sending packets:
it keeps the operator's jitter buffer warm, and it keeps
:mod:`.silence_detector` seeing frames so it can tell "quiet room" from
"stream died".
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

SAMPLE_RATE = 48000
FRAME_MS = 20

# ─── RFC 6716 §3.1 TOC byte tables (used by :func:`describe_packet`) ──
_TOC_CONFIG = {
    **{c: ("SILK", "narrowband", ms) for c, ms in zip(range(0, 4), (10, 20, 40, 60))},
    **{c: ("SILK", "mediumband", ms) for c, ms in zip(range(4, 8), (10, 20, 40, 60))},
    **{c: ("SILK", "wideband", ms) for c, ms in zip(range(8, 12), (10, 20, 40, 60))},
    **{c: ("Hybrid", "superwideband", ms) for c, ms in zip(range(12, 14), (10, 20))},
    **{c: ("Hybrid", "fullband", ms) for c, ms in zip(range(14, 16), (10, 20))},
    **{c: ("CELT", "narrowband", ms) for c, ms in zip(range(16, 20), (2.5, 5, 10, 20))},
    **{c: ("CELT", "wideband", ms) for c, ms in zip(range(20, 24), (2.5, 5, 10, 20))},
    **{c: ("CELT", "superwideband", ms) for c, ms in zip(range(24, 28), (2.5, 5, 10, 20))},
    **{c: ("CELT", "fullband", ms) for c, ms in zip(range(28, 32), (2.5, 5, 10, 20))},
}


@dataclass(frozen=True)
class OpusProfile:
    """A complete, self-consistent Opus configuration.

    ``frame_ms`` is fixed at 20 by the rest of the stack: aiortc's Opus
    encoder resamples to exactly 960 samples per frame, and the capture layer
    hands out 960-frame blocks so no re-blocking is needed anywhere.
    """

    name: str
    bitrate: int
    channels: int
    application: str = "audio"
    samplerate: int = SAMPLE_RATE
    frame_ms: int = FRAME_MS
    inband_fec: bool = True
    # What loss rate to tell libopus to plan its FEC for. 10% is the usual
    # starting point; the publisher raises it from live RTCP loss stats.
    packet_loss_perc: int = 10
    vbr: bool = True
    # Constrained VBR: keeps the average at `bitrate` so capacity planning
    # holds, while still letting complex passages spend a little more.
    vbr_constraint: bool = True
    signal: str = "music"
    complexity: int = 10
    # Never enable DTX — see the module docstring.
    dtx: bool = False

    @property
    def samples_per_frame(self) -> int:
        """Sample frames in one Opus frame (960 at 48 kHz / 20 ms)."""
        return self.samplerate * self.frame_ms // 1000

    @property
    def bytes_per_frame(self) -> int:
        """Size of one interleaved int16 PCM frame, in bytes."""
        return self.samples_per_frame * self.channels * 2

    @property
    def approx_wire_kbps(self) -> float:
        """Payload + RTP/UDP/IP/SRTP overhead, in kbps.

        40 bytes of RTP/UDP/IP per packet at 50 packets/s is 16 kbps; SRTP
        adds a ~10-byte auth tag. This is the number the research doc quotes
        as "~0.15 Mbps upstream".
        """
        packets_per_s = 1000.0 / self.frame_ms
        overhead_bits = (40 + 10) * 8 * packets_per_s
        return (self.bitrate + overhead_bits) / 1000.0

    def fmtp_params(self) -> dict:
        """SDP ``a=fmtp`` parameters advertising this profile to the peer.

        These are what tell the browser's decoder to expect stereo and to
        keep FEC decoding enabled; ``maxaveragebitrate`` also stops Chromium
        from asking us to back down to its own 32 kbps default.
        """
        params = {
            "maxaveragebitrate": str(self.bitrate),
            "stereo": "1" if self.channels == 2 else "0",
            "sprop-stereo": "1" if self.channels == 2 else "0",
            "useinbandfec": "1" if self.inband_fec else "0",
            "usedtx": "1" if self.dtx else "0",
            "maxplaybackrate": str(self.samplerate),
        }
        return params

    def fmtp_line(self) -> str:
        """The fmtp parameters as an SDP-ready ``k=v;k=v`` string."""
        return ";".join(f"{k}={v}" for k, v in self.fmtp_params().items())

    def ffmpeg_options(self) -> dict:
        """Options for PyAV/FFmpeg's ``libopus`` encoder (aiortc's path).

        FFmpeg spells these differently from libopus's own CTL API, which is
        why this mapping is explicit rather than inferred.
        """
        return {
            "application": self.application,
            "frame_duration": str(self.frame_ms),
            "fec": "1" if self.inband_fec else "0",
            "packet_loss": str(self.packet_loss_perc),
            "vbr": "constrained" if (self.vbr and self.vbr_constraint) else ("on" if self.vbr else "off"),
        }


#: Primary tier — the doc's recommendation. Stereo, transparent, ~0.15 Mbps.
DEFAULT_PROFILE = OpusProfile(name="stereo-128k", bitrate=128_000, channels=2)

#: Degraded tier for a contended operator link (§8, "Operator bandwidth
#: contention"). Mono halves the bitrate again for the same perceived
#: reliability; the operator loses the stereo image, not the mix decisions.
FALLBACK_PROFILE = OpusProfile(name="mono-64k", bitrate=64_000, channels=1)

PROFILES = {p.name: p for p in (DEFAULT_PROFILE, FALLBACK_PROFILE)}


# ─── PCM helpers ─────────────────────────────────────────────────────
def float_to_int16_bytes(pcm: Any) -> bytes:
    """Convert float PCM in [-1.0, 1.0] to interleaved little-endian int16.

    Clips rather than wrapping — a wrapped sample is a full-scale click in
    the operator's headphones, which is exactly the kind of thing that gets
    blamed on the network.
    """
    try:
        import numpy as np
    except ImportError:
        clipped = [max(-1.0, min(1.0, float(v))) for v in _flatten(pcm)]
        out = bytearray()
        for v in clipped:
            out += int(round(v * 32767.0)).to_bytes(2, "little", signed=True)
        return bytes(out)

    arr = np.asarray(pcm)
    if arr.dtype == np.int16:
        return arr.tobytes()
    arr = np.clip(arr.astype(np.float32), -1.0, 1.0)
    return (arr * 32767.0).round().astype("<i2").tobytes()


def _flatten(pcm: Any) -> list:
    out: list = []
    for item in pcm:
        if isinstance(item, (list, tuple)):
            out.extend(item)
        else:
            out.append(item)
    return out


def describe_packet(packet: bytes) -> dict:
    """Decode an Opus packet's TOC byte (RFC 6716 §3.1).

    The TOC is format-defined and therefore stable across libopus versions,
    which makes it the one part of an encoded packet worth asserting on in a
    regression test. Returns mode, bandwidth, frame duration, channel count
    and frames-per-packet.
    """
    if not packet:
        raise ValueError("empty Opus packet")
    toc = packet[0]
    config = toc >> 3
    stereo = bool((toc >> 2) & 0x01)
    frame_count_code = toc & 0x03
    mode, bandwidth, frame_ms = _TOC_CONFIG[config]
    if frame_count_code == 0:
        frames = 1
    elif frame_count_code in (1, 2):
        frames = 2
    else:
        frames = packet[1] & 0x3F if len(packet) > 1 else 0
    return {
        "toc": toc,
        "config": config,
        "mode": mode,
        "bandwidth": bandwidth,
        "frame_ms": frame_ms,
        "channels": 2 if stereo else 1,
        "frames_per_packet": frames,
        "bytes": len(packet),
    }


class OpusUnavailable(RuntimeError):
    """Raised when ``opuslib`` or the native ``libopus`` cannot be loaded."""


# ─── libopus CTL ─────────────────────────────────────────────────────
#
# opuslib's own CTL properties (``encoder.bitrate = ...``) are **broken on
# Apple Silicon**, and this app ships a Mac arm64 build. ``opus_encoder_ctl``
# is a C variadic function; opuslib declares a ctypes prototype covering all
# three arguments, which makes ctypes use the standard calling convention and
# pass the value in a register. AAPCS64 requires variadic arguments to be
# passed on the *stack*, so libopus's ``va_arg`` reads whatever happens to be
# there and every CTL returns ``OPUS_BAD_ARG`` — including the FEC and bitrate
# calls this whole module exists to make. (Verified against libopus 1.6.1 on
# macOS arm64: every set and get fails through opuslib, and every one succeeds
# through the wrapper below.)
#
# The fix is to declare only the two *fixed* parameters in ``argtypes``, which
# is what tells ctypes the remaining argument is variadic. That is correct on
# every platform, not just arm64, so there is no per-architecture branch here.
#
# Request numbers are from opus_defines.h and are ABI-stable.
_CTL = {
    "set_application": 4000, "get_application": 4001,
    "set_bitrate": 4002, "get_bitrate": 4003,
    "set_vbr": 4006, "get_vbr": 4007,
    "set_complexity": 4010, "get_complexity": 4011,
    "set_inband_fec": 4012, "get_inband_fec": 4013,
    "set_packet_loss_perc": 4014, "get_packet_loss_perc": 4015,
    "set_dtx": 4016, "get_dtx": 4017,
    "set_vbr_constraint": 4020, "get_vbr_constraint": 4021,
    "set_signal": 4024, "get_signal": 4025,
    "get_lookahead": 4027,
}

OPUS_AUTO = -1000
OPUS_SIGNAL_VOICE = 3001
OPUS_SIGNAL_MUSIC = 3002
_SIGNALS = {"voice": OPUS_SIGNAL_VOICE, "music": OPUS_SIGNAL_MUSIC, "auto": OPUS_AUTO}


class _EncoderCtl:
    """Correctly-typed access to ``opus_encoder_ctl`` for one encoder state."""

    def __init__(self, encoder_state) -> None:
        import ctypes
        import opuslib.api

        self._ctypes = ctypes
        self._state = ctypes.cast(encoder_state, ctypes.c_void_p)
        fn = opuslib.api.libopus.opus_encoder_ctl
        fn.restype = ctypes.c_int
        # Fixed parameters only — see the comment above.
        fn.argtypes = [ctypes.c_void_p, ctypes.c_int]
        self._fn = fn

    def set(self, name: str, value: int) -> None:
        ctypes = self._ctypes
        code = self._fn(self._state, _CTL[f"set_{name}"], ctypes.c_int32(int(value)))
        if code != 0:
            raise OpusUnavailable(f"opus_encoder_ctl(set_{name}={value}) failed with {code}")

    def get(self, name: str) -> int:
        ctypes = self._ctypes
        out = ctypes.c_int32()
        code = self._fn(self._state, _CTL[f"get_{name}"], ctypes.byref(out))
        if code != 0:
            raise OpusUnavailable(f"opus_encoder_ctl(get_{name}) failed with {code}")
        return out.value


# ─── Encoder ─────────────────────────────────────────────────────────
class OpusFrameEncoder:
    """One-frame-in, one-packet-out Opus encoder built on ``opuslib``.

    Used by the non-WebRTC paths (fallback feed, cloud mixdown, tests). The
    WebRTC path uses aiortc's encoder configured by
    :func:`install_aiortc_opus_profile` with the same :class:`OpusProfile`.

    ``opuslib`` is a ctypes binding, so a missing native ``libopus`` raises
    :class:`OpusUnavailable` rather than ``ImportError`` — which is the
    realistic failure on a fresh Windows box.
    """

    def __init__(self, profile: OpusProfile = DEFAULT_PROFILE) -> None:
        self.profile = profile
        self._encoder = self._make_encoder(profile)
        self._ctl = _EncoderCtl(self._encoder.encoder_state)
        self._configure(profile)

    @staticmethod
    def _make_encoder(profile: OpusProfile):
        try:
            import opuslib
        except Exception as exc:  # ImportError, or OSError when libopus is absent
            raise OpusUnavailable(
                "opuslib/libopus is not available — install the `opuslib` "
                "package and the native libopus shared library."
            ) from exc
        return opuslib.Encoder(profile.samplerate, profile.channels, profile.application)

    def _configure(self, profile: OpusProfile) -> None:
        # Bitrate first, so libopus sizes the LBRR redundancy against the
        # right target when FEC is switched on.
        self._ctl.set("bitrate", profile.bitrate)
        self._ctl.set("vbr", 1 if profile.vbr else 0)
        self._ctl.set("vbr_constraint", 1 if profile.vbr_constraint else 0)
        self._ctl.set("complexity", profile.complexity)
        self._ctl.set("inband_fec", 1 if profile.inband_fec else 0)
        self._ctl.set("packet_loss_perc", profile.packet_loss_perc)
        self._ctl.set("dtx", 1 if profile.dtx else 0)
        self._ctl.set("signal", _SIGNALS.get(profile.signal, OPUS_AUTO))

    # ── Encode ───────────────────────────────────────────────────────
    def encode(self, pcm: Any) -> bytes:
        """Encode exactly one 20 ms frame of interleaved int16 PCM."""
        data = pcm if isinstance(pcm, (bytes, bytearray)) else float_to_int16_bytes(pcm)
        expected = self.profile.bytes_per_frame
        if len(data) != expected:
            raise ValueError(
                f"expected exactly one {self.profile.frame_ms}ms frame "
                f"({expected} bytes of int16 x{self.profile.channels}), got {len(data)}"
            )
        return self._encoder.encode(bytes(data), self.profile.samples_per_frame)

    def set_packet_loss_perc(self, perc: int) -> None:
        """Retune FEC strength from observed RTCP loss (0-100)."""
        self._ctl.set("packet_loss_perc", max(0, min(100, int(perc))))

    def settings(self) -> dict:
        """What libopus reports it is *actually* doing.

        Read back from the encoder rather than echoed from the profile, so a
        setting that silently failed to apply shows up here instead of in a
        church's headphones.
        """
        return {
            "bitrate": self._ctl.get("bitrate"),
            "inband_fec": self._ctl.get("inband_fec"),
            "packet_loss_perc": self._ctl.get("packet_loss_perc"),
            "vbr": self._ctl.get("vbr"),
            "vbr_constraint": self._ctl.get("vbr_constraint"),
            "complexity": self._ctl.get("complexity"),
            "dtx": self._ctl.get("dtx"),
            "signal": self._ctl.get("signal"),
            "lookahead_samples": self._ctl.get("lookahead"),
        }

    @property
    def lookahead_ms(self) -> float:
        """Encoder algorithmic delay, in ms."""
        return self._ctl.get("lookahead") / (self.profile.samplerate / 1000.0)

    @property
    def bitrate(self) -> int:
        return self._ctl.get("bitrate")


# ─── aiortc integration ──────────────────────────────────────────────
def install_aiortc_opus_profile(profile: OpusProfile = DEFAULT_PROFILE) -> bool:
    """Force aiortc's built-in Opus encoder onto ``profile``.

    aiortc hard-codes 96 kbps / ``application=voip`` / no FEC in
    ``aiortc.codecs.opus.OpusEncoder.__init__``. This wraps that constructor
    so every encoder aiortc creates afterwards is re-configured. It must be
    called **before** the first ``RTCPeerConnection`` negotiates audio.

    Idempotent, and returns ``False`` (rather than raising) if aiortc is not
    installed, so a backend without the audio-monitor extras still starts.
    """
    try:
        from aiortc.codecs import opus as _opus
    except Exception:
        return False

    if getattr(_opus.OpusEncoder, "_paio_profile_installed", False):
        _opus.OpusEncoder._paio_profile = profile
        return True

    original_init = _opus.OpusEncoder.__init__

    def _patched_init(self, *args, **kwargs):
        original_init(self, *args, **kwargs)
        prof = getattr(type(self), "_paio_profile", profile)
        try:
            self.codec.bit_rate = prof.bitrate
            # PyAV merges into the options dict; assigning a fresh dict keeps
            # aiortc's own keys we do not override (there are none today, but
            # merging is the safer contract).
            merged = dict(getattr(self.codec, "options", None) or {})
            merged.update(prof.ffmpeg_options())
            self.codec.options = merged
        except Exception as exc:
            # A PyAV/FFmpeg build without these AVOptions must not stop the
            # stream — it just runs at aiortc's defaults, which is audible
            # but not fatal. Log loudly so an install engineer can see it.
            print(
                f"[audio_monitor] could not apply Opus profile to aiortc "
                f"({exc}); falling back to aiortc defaults (96k/voip/no-FEC)",
                flush=True,
            )

    _opus.OpusEncoder.__init__ = _patched_init
    _opus.OpusEncoder._paio_profile = profile
    _opus.OpusEncoder._paio_profile_installed = True
    return True


def apply_profile_to_sdp(sdp: str, profile: OpusProfile = DEFAULT_PROFILE) -> str:
    """Rewrite the Opus ``a=fmtp`` line in ``sdp`` to advertise ``profile``.

    aiortc emits a bare ``a=fmtp:<pt> minptime=10;useinbandfec=1``. Browsers
    take ``stereo=1`` and ``maxaveragebitrate`` from the *remote* description,
    so without this the operator's Chromium decodes our stereo stream as if it
    were mono-hinted and may negotiate us down in bitrate.

    Only touches Opus payload types; every other line is passed through
    untouched.
    """
    lines = sdp.split("\n")
    opus_payloads = set()
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("a=rtpmap:") and "opus/48000" in stripped.lower():
            opus_payloads.add(stripped.split(":", 1)[1].split(" ", 1)[0])

    if not opus_payloads:
        return sdp

    wanted = profile.fmtp_params()
    out = []
    seen_fmtp = set()
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("a=fmtp:"):
            payload = stripped.split(":", 1)[1].split(" ", 1)[0]
            if payload in opus_payloads:
                existing = stripped.split(" ", 1)[1] if " " in stripped else ""
                params = {}
                for kv in existing.split(";"):
                    if "=" in kv:
                        k, v = kv.split("=", 1)
                        params[k.strip()] = v.strip()
                params.update(wanted)
                merged = ";".join(f"{k}={v}" for k, v in params.items())
                out.append(f"a=fmtp:{payload} {merged}")
                seen_fmtp.add(payload)
                continue
        out.append(line)

    # An rtpmap with no fmtp at all: synthesise one directly after it.
    missing = opus_payloads - seen_fmtp
    if missing:
        rebuilt = []
        for line in out:
            rebuilt.append(line)
            stripped = line.strip()
            if stripped.startswith("a=rtpmap:"):
                payload = stripped.split(":", 1)[1].split(" ", 1)[0]
                if payload in missing:
                    rebuilt.append(f"a=fmtp:{payload} {profile.fmtp_line()}")
        out = rebuilt

    return "\n".join(out)
