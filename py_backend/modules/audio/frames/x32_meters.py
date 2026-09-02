"""X32 meter-blob parser — the mixed-endian one.

This is the single most consequential wire fact in the protocol, and it is
the one both PyPI OSC libraries and PR #62's client get wrong::

    /meters/6 ~~~ , b ~~ [int1 BE] [int2 LE] [float32 LE] …
                          ↑ blob     ↑ float   ↑ the samples
                          bytes      count

The **outer OSC blob size is big-endian**, because OSC says so. **Everything
inside the blob is little-endian**, because the console dumps native x86 memory
straight onto the wire for throughput. Reading the contents big-endian does not
raise, does not warn, and does not produce garbage that looks like garbage — it
produces float32s at the extremes, which any sane ``max(0, min(1, v))`` clamp
then pins to a tidy mix of 0.0 and 1.0. A silent console reads as a meter
bridge at full scale, and nothing anywhere says otherwise.

Which is why :data:`GOLDEN_METERS_6` exists. It is the reference's own worked
example, byte for byte. Decoded little-endian it gives four physically sensible
channel-strip values; decoded big-endian its first sample is ``-1.3e+37``. That
number is the assertion — a float no audio meter can produce, sitting one
``struct`` format character away.

Banks 0–14 are plain float32 arrays and are what this module parses. Banks 15
and 16 are **not**: they pack pairs of little-endian ``short``s into each
32-bit word (RTA dB × 256, and the comp/automix set). :func:`parse_meter_blob`
refuses them rather than returning 25 nonsense floats where 50 RTA bins belong.

Contact for hardware verification: admin@productionaio.com.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass
from typing import Dict, Optional, Tuple

from .x32_osc import decode
from .x32_values import METER_MAX_FLOAT, meter_float_to_dbfs

__all__ = [
    "GOLDEN_METERS_6",
    "FLOAT32_BANKS",
    "PACKED_BANKS",
    "BANK_FLOAT_COUNTS",
    "BANK_DESCRIPTIONS",
    "MeterBlobError",
    "MeterBlob",
    "parse_meter_blob",
    "parse_meters_message",
    "bank_from_address",
]

#: The FW-4.06 reference's own ``/meters/6`` reply, verbatim — a full OSC
#: message, address through samples. Channel 17's four strip meters: post
#: gain/trim, gate, dyn gain reduction, post-fade.
#:
#: Little-endian: ``9.60e-06, 0.99999982, 1.0, 3.98e-07``.
#: Big-endian:    ``-1.3e+37`` and worse.
GOLDEN_METERS_6 = bytes.fromhex(
    "2f6d65746572732f360000002c62000000000014"
    "04000000fd1d2137fdff7f3f0000803f6ebbd534"
)

#: Meter banks whose blob payload is a flat little-endian float32 array.
FLOAT32_BANKS = frozenset(range(0, 15))

#: Banks that pack two little-endian shorts per 32-bit word instead. Parsing
#: these as float32 halves the sample count and invents the values.
PACKED_BANKS = frozenset({15, 16})

#: How many float32 samples each bank returns, per the reference. A blob whose
#: count disagrees is a decode bug or a firmware difference, not a short read.
BANK_FLOAT_COUNTS: Dict[int, int] = {
    0: 70,
    1: 96,
    2: 49,
    3: 22,
    4: 82,
    5: 27,
    6: 4,
    7: 16,
    8: 6,
    9: 32,
    10: 32,
    11: 5,
    12: 4,
    13: 48,
    14: 80,
}

BANK_DESCRIPTIONS: Dict[int, str] = {
    0: "METERS page: 32 ch, 8 auxin, 8 fxrtn, 16 bus, 6 mtx",
    1: "METERS/channel: 32 ch, 32 gate GR, 32 dyn GR",
    2: "METERS/mix bus: 16 bus, 6 mtx, LR, M/C and their GR",
    3: "METERS/aux-fx: 6 aux sends, 8 auxin, 8 fxrtn",
    4: "METERS/in-out: 32 ch, 8 auxin, 16 out, 16 P16, 6 aux, 2 AES, 2 mon",
    5: "Surface VU: 16 channel, 8 group, LR, M/C",
    6: "Channel strip: post gain/trim, gate, dyn GR, post-fade",
    7: "Bus sends 1-16",
    8: "Matrix sends 1-6",
    9: "FX send and return, 4 per slot × 8 slots",
    10: "Effects (dual/stereo de-esser, stereo fair compressor)",
    11: "Monitor: mon L, mon R, talk A/B, thr/GR, osc tone",
    12: "Recorder: rec in L/R, playback L/R",
    13: "METERS page: 32 ch, 8 auxin, 8 fxrtn",
    14: "Effects (precision limiter, combinator, stereo fair compressor)",
    15: "RTA and GEQ — 100 packed shorts, NOT float32",
    16: "Comp and automix — packed, NOT float32",
}


class MeterBlobError(ValueError):
    """A meter blob could not be parsed as a float32 bank."""


@dataclass(frozen=True)
class MeterBlob:
    """One decoded meter bank.

    ``levels`` are the raw linear floats as sent — **not clamped at 1.0**,
    because internal headroom reaches 8.0 (+18 dBFS) and clamping is how
    clipping stops being visible to the person who could do something about it.
    """

    bank: Optional[int]
    levels: Tuple[float, ...]
    #: Size of the blob payload as delivered, count field included.
    byte_length: int

    @property
    def dbfs(self) -> Tuple[float, ...]:
        """The same samples in dBFS, ``-inf`` for silence."""
        return tuple(meter_float_to_dbfs(v) for v in self.levels)

    @property
    def clipping(self) -> Tuple[int, ...]:
        """Indices at or above digital full scale."""
        return tuple(i for i, v in enumerate(self.levels) if v >= 1.0)

    def __len__(self) -> int:
        return len(self.levels)


def parse_meter_blob(blob: bytes, bank: Optional[int] = None,
                     strict_count: bool = True) -> MeterBlob:
    """Parse the *contents* of a ``,b`` meter argument — count first, then samples.

    ``blob`` is what the OSC layer hands back after consuming the big-endian
    blob-size field, so what arrives here starts at the little-endian sample
    count. Both endiannesses are therefore load-bearing across the two layers,
    and :func:`parse_meters_message` is the function that exercises the pair.

    ``strict_count`` cross-checks the sample count against
    :data:`BANK_FLOAT_COUNTS` when ``bank`` is known. Leave it on — a bank that
    returns the wrong number of floats is the loudest available signal that the
    endianness or the request shape is wrong, and it is free.
    """
    if bank is not None:
        if bank in PACKED_BANKS:
            raise MeterBlobError(
                f"/meters/{bank} packs shorts, not float32 "
                f"({BANK_DESCRIPTIONS.get(bank, '')}); parsing it as floats "
                f"would silently halve the sample count"
            )
        if bank not in FLOAT32_BANKS:
            raise MeterBlobError(f"unknown meter bank {bank}")

    data = bytes(blob)
    if len(data) < 4:
        raise MeterBlobError(
            f"meter blob is {len(data)} bytes; need at least 4 for the count"
        )

    # Little-endian from the first byte: this is console memory dumped onto
    # the wire, not OSC. The one big-endian field — the outer blob size — was
    # already consumed by the OSC decoder.
    count = struct.unpack_from("<i", data, 0)[0]

    if count < 0 or count > 4096:
        raise MeterBlobError(
            f"implausible sample count {count} — the count field is "
            f"little-endian, and reading it big-endian gives exactly this"
        )
    expected_bytes = 4 + 4 * count
    if len(data) < expected_bytes:
        raise MeterBlobError(
            f"blob holds {len(data)} bytes but declares {count} floats "
            f"({expected_bytes} needed)"
        )

    if bank is not None and strict_count:
        expected = BANK_FLOAT_COUNTS[bank]
        if count != expected:
            raise MeterBlobError(
                f"/meters/{bank} should return {expected} floats, blob "
                f"declares {count}"
            )

    levels = struct.unpack_from(f"<{count}f", data, 4)

    for i, value in enumerate(levels):
        if value != value:  # NaN
            raise MeterBlobError(f"sample {i} is NaN")
        if not -0.001 <= value <= METER_MAX_FLOAT:
            raise MeterBlobError(
                f"sample {i} is {value!r}, outside the console's "
                f"[0.0, {METER_MAX_FLOAT}] range — the classic symptom of "
                f"decoding the payload big-endian"
            )

    return MeterBlob(bank=bank, levels=tuple(levels), byte_length=len(data))


def bank_from_address(address: str) -> Optional[int]:
    """``"/meters/6"`` → ``6``. ``None`` if the address is not a meter bank."""
    parts = address.strip("/").split("/")
    if len(parts) != 2 or parts[0] != "meters" or not parts[1].isdigit():
        return None
    return int(parts[1])


def parse_meters_message(datagram: bytes, strict_count: bool = True) -> MeterBlob:
    """Decode a whole ``/meters/N`` datagram and parse its blob."""
    message = decode(datagram)
    bank = bank_from_address(message.address)
    if bank is None:
        raise MeterBlobError(f"{message.address!r} is not a meter bank address")
    if len(message.args) != 1 or not isinstance(message.args[0], (bytes, bytearray)):
        raise MeterBlobError(
            f"{message.address} carried {len(message.args)} args; expected a "
            f"single blob"
        )
    return parse_meter_blob(message.args[0], bank=bank, strict_count=strict_count)
