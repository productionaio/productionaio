#!/usr/bin/env python3
"""Regenerate the Opus golden-vector fixture.

Run from the repo root with the audio extras installed::

    python py_backend/tests/audio_monitor/golden/generate_opus_golden.py

The fixture pins a short synthetic PCM burst to the exact Opus bytes libopus
produces for it under :data:`~modules.audio_monitor.encoder.DEFAULT_PROFILE`.
The input PCM is stored verbatim rather than re-synthesised at test time, so
the vector stays golden even if this generator changes.

Regenerate only when the profile itself deliberately changes — not to make a
failing test pass. A byte mismatch under the *same* libopus version means the
encoder configuration moved, which is exactly what the test is watching for.
"""

import base64
import hashlib
import json
import math
import os
import sys

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from modules.audio_monitor.encoder import (  # noqa: E402
    DEFAULT_PROFILE,
    OpusFrameEncoder,
    describe_packet,
    float_to_int16_bytes,
)

FRAMES = 3
OUT_PATH = os.path.join(os.path.dirname(__file__), "opus_128k_stereo_20ms.json")


def synth_burst(profile, frames=FRAMES):
    """A deterministic stereo burst: 440 Hz left, 660 Hz right, with attack.

    The 5 ms attack ramp gives the encoder a transient to deal with, so the
    vector exercises more than steady-state tone coding.
    """
    total = profile.samples_per_frame * frames
    attack = profile.samplerate // 200          # 5 ms
    samples = []
    for n in range(total):
        env = min(1.0, n / float(attack))
        left = 0.5 * env * math.sin(2 * math.pi * 440.0 * n / profile.samplerate)
        right = 0.25 * env * math.sin(2 * math.pi * 660.0 * n / profile.samplerate)
        samples.append((left, right))
    return samples


def main() -> int:
    import opuslib.api.info

    profile = DEFAULT_PROFILE
    pcm_frames = []
    burst = synth_burst(profile)
    per_frame = profile.samples_per_frame
    for i in range(FRAMES):
        chunk = burst[i * per_frame:(i + 1) * per_frame]
        pcm_frames.append(float_to_int16_bytes(chunk))

    encoder = OpusFrameEncoder(profile)
    packets = [encoder.encode(frame) for frame in pcm_frames]

    fixture = {
        "_comment": (
            "Golden vectors for the WAN audio-monitor Opus profile. Regenerate "
            "with generate_opus_golden.py only when the profile deliberately "
            "changes. See test_encoder.py for how version drift is handled."
        ),
        "libopus_version": opuslib.api.info.get_version_string().decode("utf-8"),
        "profile": {
            "name": profile.name,
            "bitrate": profile.bitrate,
            "channels": profile.channels,
            "samplerate": profile.samplerate,
            "frame_ms": profile.frame_ms,
            "application": profile.application,
            "inband_fec": profile.inband_fec,
            "packet_loss_perc": profile.packet_loss_perc,
            "vbr": profile.vbr,
            "vbr_constraint": profile.vbr_constraint,
            "signal": profile.signal,
            "complexity": profile.complexity,
            "dtx": profile.dtx,
        },
        "pcm_frames_b64": [base64.b64encode(f).decode("ascii") for f in pcm_frames],
        "pcm_sha256": hashlib.sha256(b"".join(pcm_frames)).hexdigest(),
        "opus_packets_b64": [base64.b64encode(p).decode("ascii") for p in packets],
        "opus_sha256": hashlib.sha256(b"".join(packets)).hexdigest(),
        "packet_descriptions": [describe_packet(p) for p in packets],
    }

    with open(OUT_PATH, "w") as handle:
        json.dump(fixture, handle, indent=2, sort_keys=True)
        handle.write("\n")

    print(f"wrote {OUT_PATH}")
    print(f"  libopus {fixture['libopus_version']}")
    print(f"  packet sizes: {[len(p) for p in packets]}")
    print(f"  toc: {[d['toc'] for d in fixture['packet_descriptions']]}")
    print(f"  first packet: {fixture['packet_descriptions'][0]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
