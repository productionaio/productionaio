"""X32 meter blob decoding — the mixed-endian golden vector.

Golden vector: the FW-4.06 reference's own ``/meters/6`` reply, byte for byte.
Decoded correctly it is four channel-strip readings for channel 17. Decoded
with one ``struct`` format character changed it is ``-1.3e+37``, which is the
assertion this file exists for. That single test is the one that would have
caught the defect in the salvaged client, where a silent console reads as a
meter bridge pinned at full scale and nothing anywhere says otherwise.

Run with:
    cd py_backend && python3 -m unittest discover -s tests -v
"""

import os
import struct
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(
    os.path.dirname(os.path.abspath(__file__))))))

from modules.audio.frames.x32_meters import (  # noqa: E402
    BANK_FLOAT_COUNTS, FLOAT32_BANKS, GOLDEN_METERS_6, MeterBlobError,
    PACKED_BANKS, bank_from_address, parse_meter_blob, parse_meters_message,
)
from modules.audio.frames.x32_osc import decode, encode  # noqa: E402
from modules.audio.frames.x32_values import METER_MAX_FLOAT, MINUS_INF  # noqa: E402

#: What the reference says channel 17's four strip meters are, in order:
#: post gain/trim, gate, dyn gain reduction, post-fade.
GOLDEN_LEVELS_LE = (
    9.603329999663401e-06,
    0.9999998211860657,
    1.0,
    3.981071472480835e-07,
)

#: The blob payload on its own — count field first, samples after — which is
#: what the OSC decoder hands to the blob parser.
GOLDEN_BLOB = GOLDEN_METERS_6[20:]


class GoldenVectorTests(unittest.TestCase):
    """The reference's worked example, decoded the documented way."""

    def test_the_vector_is_the_documented_bytes(self):
        self.assertEqual(len(GOLDEN_METERS_6), 40)
        self.assertEqual(GOLDEN_METERS_6[:12], b"/meters/6\x00\x00\x00")
        self.assertEqual(GOLDEN_METERS_6[12:16], b",b\x00\x00")

    def test_outer_blob_size_is_big_endian(self):
        """20 bytes: the 4-byte count plus four 4-byte samples."""
        self.assertEqual(struct.unpack_from(">i", GOLDEN_METERS_6, 16)[0], 20)

    def test_inner_count_is_little_endian(self):
        self.assertEqual(struct.unpack_from("<i", GOLDEN_METERS_6, 20)[0], 4)

    def test_decodes_to_four_physically_sensible_values(self):
        blob = parse_meters_message(GOLDEN_METERS_6)
        self.assertEqual(blob.bank, 6)
        self.assertEqual(len(blob), 4)
        for got, expected in zip(blob.levels, GOLDEN_LEVELS_LE):
            self.assertAlmostEqual(got, expected, places=12)

    def test_every_sample_is_inside_the_consoles_range(self):
        blob = parse_meters_message(GOLDEN_METERS_6)
        for i, level in enumerate(blob.levels):
            with self.subTest(sample=i):
                self.assertGreaterEqual(level, 0.0)
                self.assertLessEqual(level, METER_MAX_FLOAT)

    def test_dbfs_conversion(self):
        blob = parse_meters_message(GOLDEN_METERS_6)
        dbfs = blob.dbfs
        self.assertAlmostEqual(dbfs[0], -100.35, places=2)
        self.assertAlmostEqual(dbfs[1], 0.0, places=5)
        self.assertAlmostEqual(dbfs[2], 0.0, places=9)
        self.assertAlmostEqual(dbfs[3], -128.0, places=2)

    def test_full_scale_sample_is_reported_as_clipping(self):
        self.assertEqual(parse_meters_message(GOLDEN_METERS_6).clipping, (2,))

    def test_blob_parsed_directly_matches(self):
        blob = parse_meter_blob(GOLDEN_BLOB, bank=6)
        self.assertEqual(blob.levels, parse_meters_message(GOLDEN_METERS_6).levels)


class BigEndianIsTheBugTests(unittest.TestCase):
    """The assertion. One format character apart, and nothing raises on its own."""

    def test_big_endian_samples_are_minus_1_3e37(self):
        """The specific number the salvaged client's parser produced."""
        first = struct.unpack_from(">f", GOLDEN_METERS_6, 24)[0]
        self.assertAlmostEqual(first / 1e37, -1.3053828541693228, places=9)
        self.assertLess(first, -1e37)

    def test_no_big_endian_sample_resembles_the_real_one(self):
        be = struct.unpack_from(">4f", GOLDEN_METERS_6, 24)
        for i, (wrong, right) in enumerate(zip(be, GOLDEN_LEVELS_LE)):
            with self.subTest(sample=i):
                self.assertNotAlmostEqual(wrong, right, places=6)

    def test_two_big_endian_samples_are_outside_any_possible_meter_range(self):
        be = struct.unpack_from(">4f", GOLDEN_METERS_6, 24)
        self.assertLess(be[0], 0.0)
        self.assertLess(be[1], 0.0)
        self.assertGreater(be[3], METER_MAX_FLOAT)

    def test_a_clamp_would_make_the_bug_invisible(self):
        """Why this needs a test at all: max(0, min(1, v)) tidies it away.

        The clamp does not just lose precision, it inverts the picture: the
        channel that is actually at full scale reads silent, and the one that
        is actually 120 dB down reads pinned. Nothing raises, nothing logs.
        """
        be = struct.unpack_from(">4f", GOLDEN_METERS_6, 24)
        clamped = [max(0.0, min(1.0, v)) for v in be]
        # Sample 1 is really ~1.0 (hot) and clamps to 0.0 (silent)…
        self.assertAlmostEqual(GOLDEN_LEVELS_LE[1], 1.0, places=6)
        self.assertEqual(clamped[1], 0.0)
        # …and sample 3 is really ~4e-07 (silent) and clamps to 1.0 (pinned).
        self.assertLess(GOLDEN_LEVELS_LE[3], 1e-6)
        self.assertEqual(clamped[3], 1.0)

    def test_parser_rejects_byte_swapped_samples(self):
        swapped = bytearray(GOLDEN_BLOB)
        for offset in range(4, len(swapped), 4):
            swapped[offset:offset + 4] = swapped[offset:offset + 4][::-1]
        with self.assertRaises(MeterBlobError):
            parse_meter_blob(bytes(swapped), bank=6)

    def test_parser_rejects_a_big_endian_count_field(self):
        swapped = bytearray(GOLDEN_BLOB)
        swapped[0:4] = swapped[0:4][::-1]
        with self.assertRaises(MeterBlobError):
            parse_meter_blob(bytes(swapped), bank=6)


class BankTests(unittest.TestCase):
    def test_banks_zero_to_fourteen_are_float32(self):
        self.assertEqual(FLOAT32_BANKS, frozenset(range(0, 15)))
        self.assertEqual(sorted(BANK_FLOAT_COUNTS), list(range(0, 15)))

    def test_documented_sample_counts(self):
        """From the reference's own bank list."""
        self.assertEqual(BANK_FLOAT_COUNTS[0], 70)
        self.assertEqual(BANK_FLOAT_COUNTS[1], 96)
        self.assertEqual(BANK_FLOAT_COUNTS[2], 49)
        self.assertEqual(BANK_FLOAT_COUNTS[6], 4)
        self.assertEqual(BANK_FLOAT_COUNTS[14], 80)

    def test_packed_banks_are_refused_rather_than_half_decoded(self):
        """15 and 16 pack two shorts per word; float32 would invent the values."""
        self.assertEqual(PACKED_BANKS, frozenset({15, 16}))
        for bank in (15, 16):
            with self.subTest(bank=bank):
                with self.assertRaises(MeterBlobError):
                    parse_meter_blob(GOLDEN_BLOB, bank=bank)

    def test_wrong_sample_count_for_the_bank_is_caught(self):
        """/meters/1 returns 96 floats; four is a decode or request bug."""
        with self.assertRaises(MeterBlobError):
            parse_meter_blob(GOLDEN_BLOB, bank=1)

    def test_strict_count_can_be_waived(self):
        blob = parse_meter_blob(GOLDEN_BLOB, bank=1, strict_count=False)
        self.assertEqual(len(blob), 4)

    def test_bank_from_address(self):
        self.assertEqual(bank_from_address("/meters/6"), 6)
        self.assertEqual(bank_from_address("/meters/13"), 13)
        self.assertIsNone(bank_from_address("/meters"))
        self.assertIsNone(bank_from_address("/ch/01/mix/fader"))


class MalformedBlobTests(unittest.TestCase):
    def test_truncated_blob(self):
        with self.assertRaises(MeterBlobError):
            parse_meter_blob(GOLDEN_BLOB[:10], bank=6, strict_count=False)

    def test_empty_blob(self):
        with self.assertRaises(MeterBlobError):
            parse_meter_blob(b"", bank=6)

    def test_nan_sample(self):
        payload = struct.pack("<i", 1) + struct.pack("<f", float("nan"))
        with self.assertRaises(MeterBlobError):
            parse_meter_blob(payload, strict_count=False)

    def test_sample_above_headroom(self):
        payload = struct.pack("<i", 1) + struct.pack("<f", 9.0)
        with self.assertRaises(MeterBlobError):
            parse_meter_blob(payload, strict_count=False)

    def test_headroom_itself_is_accepted_not_clamped(self):
        """8.0 is +18 dBFS and legal; clamping at 1.0 is how clipping hides."""
        payload = struct.pack("<i", 2) + struct.pack("<2f", 1.0, 8.0)
        blob = parse_meter_blob(payload, strict_count=False)
        self.assertEqual(blob.levels, (1.0, 8.0))
        self.assertGreater(blob.dbfs[1], 18.0)

    def test_silence_reads_as_minus_inf_not_zero_db(self):
        payload = struct.pack("<i", 1) + struct.pack("<f", 0.0)
        blob = parse_meter_blob(payload, strict_count=False)
        self.assertEqual(blob.dbfs, (MINUS_INF,))

    def test_non_meter_address_is_refused(self):
        with self.assertRaises(MeterBlobError):
            parse_meters_message(encode("/ch/01/mix/fader", 0.75))

    def test_meter_address_without_a_blob_is_refused(self):
        with self.assertRaises(MeterBlobError):
            parse_meters_message(encode("/meters/6", 1.0))


class RoundTripTests(unittest.TestCase):
    def test_a_bank_we_build_ourselves_decodes_back(self):
        levels = tuple(i / 100.0 for i in range(96))
        payload = struct.pack("<i", 96) + struct.pack("<96f", *levels)
        datagram = encode("/meters/1", payload)
        # Sanity: the OSC layer put the size on big-endian.
        self.assertEqual(struct.unpack_from(">i", datagram, 16)[0], len(payload))
        blob = parse_meters_message(datagram)
        self.assertEqual(blob.bank, 1)
        self.assertEqual(len(blob), 96)
        for got, expected in zip(blob.levels, levels):
            self.assertAlmostEqual(got, expected, places=6)

    def test_osc_layer_and_blob_layer_disagree_about_endianness_on_purpose(self):
        """Big-endian outer, little-endian inner. Both, in one datagram."""
        payload = struct.pack("<i", 4) + struct.pack("<4f", 0.1, 0.2, 0.3, 0.4)
        datagram = encode("/meters/6", payload)
        self.assertEqual(decode(datagram).args[0], payload)
        self.assertEqual(struct.unpack_from(">i", datagram, 16)[0], 20)
        self.assertEqual(struct.unpack_from("<i", datagram, 20)[0], 4)


if __name__ == "__main__":
    unittest.main()
