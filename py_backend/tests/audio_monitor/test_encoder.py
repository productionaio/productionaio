"""Opus profile and encoder tests, including golden vectors.

The golden fixture (``golden/opus_128k_stereo_20ms.json``) pins a short
synthetic PCM burst to the exact bytes libopus produced for it under
:data:`DEFAULT_PROFILE`. Regenerate it with ``golden/generate_opus_golden.py``
only when the profile deliberately changes.

Byte-exact Opus output is stable for a given libopus build but **not** across
libopus versions, so the comparison is version-aware: an exact match is
required when the runtime libopus matches the one recorded in the fixture,
and structural assertions plus a decode round-trip are used otherwise. Both
paths would catch the failure that actually matters — the encoder silently
running at the wrong bitrate, application or FEC setting.
"""

import base64
import hashlib
import json
import math
import os

import numpy as np
import pytest

from modules.audio_monitor.encoder import (
    DEFAULT_PROFILE,
    FALLBACK_PROFILE,
    OpusFrameEncoder,
    OpusProfile,
    OpusUnavailable,
    apply_profile_to_sdp,
    describe_packet,
    float_to_int16_bytes,
)

GOLDEN_PATH = os.path.join(os.path.dirname(__file__), "golden", "opus_128k_stereo_20ms.json")


@pytest.fixture(scope="module")
def golden():
    with open(GOLDEN_PATH) as handle:
        return json.load(handle)


@pytest.fixture
def encoder():
    try:
        return OpusFrameEncoder(DEFAULT_PROFILE)
    except OpusUnavailable as exc:
        pytest.skip(f"libopus unavailable: {exc}")


def runtime_libopus_version():
    try:
        import opuslib.api.info
        return opuslib.api.info.get_version_string().decode("utf-8")
    except Exception:
        return None


# ─── Profile ─────────────────────────────────────────────────────────
def test_default_profile_matches_the_architecture_doc():
    """48 kHz stereo, 128 kbps, 20 ms frames, FEC on — research doc §2."""
    p = DEFAULT_PROFILE
    assert p.samplerate == 48000
    assert p.channels == 2
    assert p.bitrate == 128_000
    assert p.frame_ms == 20
    assert p.inband_fec is True
    assert p.application == "audio"      # not "voip" — this is a music bus
    assert p.dtx is False                # a quiet-but-live bus must keep sending


def test_frame_geometry():
    assert DEFAULT_PROFILE.samples_per_frame == 960
    assert DEFAULT_PROFILE.bytes_per_frame == 960 * 2 * 2
    assert FALLBACK_PROFILE.samples_per_frame == 960
    assert FALLBACK_PROFILE.bytes_per_frame == 960 * 1 * 2


def test_wire_bandwidth_matches_the_docs_quoted_figure():
    """The doc quotes ~0.15 Mbps upstream including RTP/SRTP overhead."""
    assert DEFAULT_PROFILE.approx_wire_kbps == pytest.approx(148.0, abs=1.0)
    assert FALLBACK_PROFILE.approx_wire_kbps < 90.0


def test_fallback_profile_is_the_poor_network_tier():
    assert FALLBACK_PROFILE.bitrate == 64_000
    assert FALLBACK_PROFILE.channels == 1
    assert FALLBACK_PROFILE.inband_fec is True


def test_fmtp_params_advertise_stereo_fec_and_bitrate():
    params = DEFAULT_PROFILE.fmtp_params()
    assert params["stereo"] == "1"
    assert params["sprop-stereo"] == "1"
    assert params["useinbandfec"] == "1"
    assert params["usedtx"] == "0"
    assert params["maxaveragebitrate"] == "128000"
    line = DEFAULT_PROFILE.fmtp_line()
    assert "stereo=1" in line and "useinbandfec=1" in line


def test_mono_fallback_advertises_mono():
    assert FALLBACK_PROFILE.fmtp_params()["stereo"] == "0"


def test_ffmpeg_options_are_what_pyav_expects():
    """These are the AVOptions pushed onto aiortc's encoder."""
    opts = DEFAULT_PROFILE.ffmpeg_options()
    assert opts["application"] == "audio"
    assert opts["fec"] == "1"
    assert opts["frame_duration"] == "20"
    assert opts["packet_loss"] == "10"
    assert opts["vbr"] == "constrained"


# ─── PCM conversion ──────────────────────────────────────────────────
def test_float_to_int16_round_trips():
    block = np.array([[0.0, 0.5], [-0.5, 1.0]], dtype=np.float32)
    raw = float_to_int16_bytes(block)
    assert len(raw) == 8
    back = np.frombuffer(raw, dtype="<i2")
    assert list(back) == [0, 16384, -16384, 32767]


def test_float_to_int16_clips_instead_of_wrapping():
    """A wrapped sample is a full-scale click in someone's headphones."""
    block = np.array([[2.0, -2.0]], dtype=np.float32)
    back = np.frombuffer(float_to_int16_bytes(block), dtype="<i2")
    assert list(back) == [32767, -32767]


def test_float_to_int16_passes_int16_through_untouched():
    block = np.array([[100, -100]], dtype=np.int16)
    assert float_to_int16_bytes(block) == block.tobytes()


# ─── TOC decoding ────────────────────────────────────────────────────
def test_describe_packet_decodes_a_celt_fullband_stereo_toc():
    # config 31 (CELT fullband 20 ms), stereo bit set, one frame.
    packet = bytes([(31 << 3) | (1 << 2) | 0, 0x00])
    info = describe_packet(packet)
    assert info["mode"] == "CELT"
    assert info["bandwidth"] == "fullband"
    assert info["frame_ms"] == 20
    assert info["channels"] == 2
    assert info["frames_per_packet"] == 1


def test_describe_packet_decodes_a_mono_silk_toc():
    packet = bytes([(1 << 3) | 0 | 0, 0x00])       # SILK narrowband 20 ms, mono
    info = describe_packet(packet)
    assert info["mode"] == "SILK"
    assert info["channels"] == 1
    assert info["frame_ms"] == 20


def test_describe_packet_rejects_an_empty_packet():
    with pytest.raises(ValueError):
        describe_packet(b"")


# ─── Encoder behaviour ───────────────────────────────────────────────
def test_encoder_actually_applies_the_profile(encoder):
    """Read back from libopus, not from our own dataclass.

    This is the test that catches a CTL layer that silently fails — which is
    exactly what opuslib's own property setters do on Apple Silicon.
    """
    settings = encoder.settings()
    assert settings["bitrate"] == 128_000
    assert settings["inband_fec"] == 1
    assert settings["packet_loss_perc"] == 10
    assert settings["vbr"] == 1
    assert settings["vbr_constraint"] == 1
    assert settings["complexity"] == 10
    assert settings["dtx"] == 0
    assert settings["signal"] == 3002              # OPUS_SIGNAL_MUSIC


def test_encoder_lookahead_is_small(encoder):
    """Opus adds only a handful of ms of algorithmic delay per endpoint."""
    assert 0 < encoder.lookahead_ms <= 10.0


def test_encoder_rejects_a_wrong_sized_frame(encoder):
    with pytest.raises(ValueError, match="exactly one 20ms frame"):
        encoder.encode(b"\x00" * 100)


def test_packet_loss_percentage_is_retunable(encoder):
    encoder.set_packet_loss_perc(35)
    assert encoder.settings()["packet_loss_perc"] == 35
    encoder.set_packet_loss_perc(500)               # clamped, not rejected
    assert encoder.settings()["packet_loss_perc"] == 100


def test_encoding_silence_produces_a_valid_stereo_20ms_packet(encoder):
    packet = encoder.encode(b"\x00" * DEFAULT_PROFILE.bytes_per_frame)
    info = describe_packet(packet)
    assert info["channels"] == 2
    assert info["frame_ms"] == 20
    assert info["frames_per_packet"] == 1


def test_mono_fallback_profile_encodes():
    try:
        enc = OpusFrameEncoder(FALLBACK_PROFILE)
    except OpusUnavailable as exc:
        pytest.skip(f"libopus unavailable: {exc}")
    packet = enc.encode(b"\x00" * FALLBACK_PROFILE.bytes_per_frame)
    assert describe_packet(packet)["channels"] == 1
    assert enc.settings()["bitrate"] == 64_000


def test_bitrate_averages_out_at_the_target(encoder, golden):
    """50 packets/s of real audio should land near 128 kbps."""
    frames = [base64.b64decode(f) for f in golden["pcm_frames_b64"]]
    packets = [encoder.encode(f) for f in frames]
    mean_bytes = sum(len(p) for p in packets) / len(packets)
    kbps = mean_bytes * 8 * (1000 / DEFAULT_PROFILE.frame_ms) / 1000
    assert 90 < kbps < 170, f"mean {kbps:.0f} kbps is nowhere near the 128k target"


# ─── Golden vectors ──────────────────────────────────────────────────
def test_golden_fixture_records_the_current_profile(golden):
    """A profile change must be a deliberate fixture regeneration."""
    recorded = golden["profile"]
    assert recorded["bitrate"] == DEFAULT_PROFILE.bitrate
    assert recorded["channels"] == DEFAULT_PROFILE.channels
    assert recorded["samplerate"] == DEFAULT_PROFILE.samplerate
    assert recorded["frame_ms"] == DEFAULT_PROFILE.frame_ms
    assert recorded["application"] == DEFAULT_PROFILE.application
    assert recorded["inband_fec"] == DEFAULT_PROFILE.inband_fec
    assert recorded["complexity"] == DEFAULT_PROFILE.complexity
    assert recorded["signal"] == DEFAULT_PROFILE.signal


def test_golden_input_pcm_is_intact(golden):
    frames = [base64.b64decode(f) for f in golden["pcm_frames_b64"]]
    assert all(len(f) == DEFAULT_PROFILE.bytes_per_frame for f in frames)
    assert hashlib.sha256(b"".join(frames)).hexdigest() == golden["pcm_sha256"]


def test_golden_pcm_burst_encodes_to_the_known_opus_bytes(encoder, golden):
    """The headline golden-vector check: known PCM in, known Opus out."""
    frames = [base64.b64decode(f) for f in golden["pcm_frames_b64"]]
    expected = [base64.b64decode(p) for p in golden["opus_packets_b64"]]
    produced = [encoder.encode(f) for f in frames]

    runtime = runtime_libopus_version()
    if runtime == golden["libopus_version"]:
        assert produced == expected, (
            "Opus output changed under the same libopus version — the encoder "
            "configuration drifted. Do not regenerate the fixture to silence "
            "this; find what changed."
        )
        assert hashlib.sha256(b"".join(produced)).hexdigest() == golden["opus_sha256"]
        return

    # Different libopus: bytes legitimately differ, so assert the properties
    # that must hold regardless of version.
    assert len(produced) == len(expected)
    for got, want in zip(produced, expected):
        got_info, want_info = describe_packet(got), describe_packet(want)
        assert got_info["channels"] == want_info["channels"] == 2
        assert got_info["frame_ms"] == want_info["frame_ms"] == 20
        assert got_info["frames_per_packet"] == 1
        # Size within 40% of the recorded packet: catches a bitrate or
        # application change without demanding byte equality.
        assert 0.6 * len(want) < len(got) < 1.4 * len(want)


def test_golden_packets_decode_back_to_the_original_level(golden):
    """Version-independent proof the packets are real, coherent audio."""
    opuslib = pytest.importorskip("opuslib")
    decoder = opuslib.Decoder(DEFAULT_PROFILE.samplerate, DEFAULT_PROFILE.channels)
    packets = [base64.b64decode(p) for p in golden["opus_packets_b64"]]
    frames = [base64.b64decode(f) for f in golden["pcm_frames_b64"]]

    decoded = b"".join(
        decoder.decode(p, DEFAULT_PROFILE.samples_per_frame) for p in packets
    )
    assert len(decoded) == len(b"".join(frames))

    def level(raw):
        arr = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
        return 20 * math.log10(max(1e-9, float(np.sqrt(np.mean(arr * arr)))))

    # Skip the first frame: the encoder's lookahead means it decodes quieter.
    tail = DEFAULT_PROFILE.bytes_per_frame
    assert level(decoded[tail:]) == pytest.approx(level(b"".join(frames)[tail:]), abs=2.0)


def test_golden_packet_descriptions_are_self_consistent(golden):
    for entry, encoded in zip(golden["packet_descriptions"], golden["opus_packets_b64"]):
        assert describe_packet(base64.b64decode(encoded)) == entry


# ─── SDP munging ─────────────────────────────────────────────────────
BASE_SDP = "\n".join([
    "v=0",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111 0",
    "a=rtpmap:111 opus/48000/2",
    "a=fmtp:111 minptime=10;useinbandfec=1",
    "a=rtpmap:0 PCMU/8000",
    "a=sendonly",
])


def test_sdp_munging_adds_stereo_and_bitrate_to_the_opus_fmtp():
    out = apply_profile_to_sdp(BASE_SDP, DEFAULT_PROFILE)
    fmtp = [l for l in out.split("\n") if l.startswith("a=fmtp:111")][0]
    assert "stereo=1" in fmtp
    assert "sprop-stereo=1" in fmtp
    assert "maxaveragebitrate=128000" in fmtp
    assert "useinbandfec=1" in fmtp
    assert "minptime=10" in fmtp, "pre-existing parameters must be preserved"


def test_sdp_munging_leaves_other_codecs_alone():
    out = apply_profile_to_sdp(BASE_SDP, DEFAULT_PROFILE)
    assert "a=rtpmap:0 PCMU/8000" in out
    assert "a=fmtp:0" not in out
    assert "a=sendonly" in out


def test_sdp_munging_synthesises_a_missing_fmtp_line():
    sdp = "\n".join([
        "v=0",
        "m=audio 9 UDP/TLS/RTP/SAVPF 111",
        "a=rtpmap:111 opus/48000/2",
        "a=sendonly",
    ])
    out = apply_profile_to_sdp(sdp, DEFAULT_PROFILE)
    lines = out.split("\n")
    assert lines[2] == "a=rtpmap:111 opus/48000/2"
    assert lines[3].startswith("a=fmtp:111 ")
    assert "stereo=1" in lines[3]


def test_sdp_without_opus_is_returned_unchanged():
    sdp = "v=0\nm=audio 9 UDP/TLS/RTP/SAVPF 0\na=rtpmap:0 PCMU/8000"
    assert apply_profile_to_sdp(sdp, DEFAULT_PROFILE) == sdp


def test_sdp_munging_respects_a_custom_profile():
    profile = OpusProfile(name="test", bitrate=48_000, channels=1, inband_fec=False)
    out = apply_profile_to_sdp(BASE_SDP, profile)
    fmtp = [l for l in out.split("\n") if l.startswith("a=fmtp:111")][0]
    assert "stereo=0" in fmtp
    assert "maxaveragebitrate=48000" in fmtp
    assert "useinbandfec=0" in fmtp
