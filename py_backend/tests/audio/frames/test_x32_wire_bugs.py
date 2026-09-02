"""Regression tests for the six wire defects in the salvaged X32 client.

``x32-reconciliation.md`` §1.3 catalogues six ways ``modules/x32_client.py``
puts the wrong bytes on the wire. Every one of them fails **silently**: the
socket accepts the datagram, the console either ignores it or applies something
else, and no exception, log line or return value ever says so. That is what
makes them worth a file of their own — nothing except a test can notice.

Each class below is named for its letter in the reconciliation, states what the
old code did, and asserts the frames layer cannot do it again.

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
    GOLDEN_METERS_6, MeterBlobError, parse_meter_blob, parse_meters_message,
)
from modules.audio.frames.x32_osc import (  # noqa: E402
    KNOWN_TYPOS, NORMALIZED_WIRE_TYPES, PARAM_TYPES, UnknownParameterError,
    WireValueError, decode, encode, meters_request, param_type,
    validate_param_value,
)
from modules.audio.frames.x32_values import (  # noqa: E402
    LEVEL_STEPS_FADER, LEVEL_STEPS_SEND, METER_MAX_FLOAT, PARAM_RANGES,
    logf_to_value, value_to_linf, value_to_logf,
)


class BugAEngineeringUnitsOnTheWire(unittest.TestCase):
    """(a) Every ``,f`` EQ/gate/dyn write sent engineering units.

    ``set_eq(ch, 2, 'f', 3000.0)`` put ``3000.0`` on a wire that carries [0, 1].
    The console clamped to 1.0 and set the band to 20 kHz. ``set_gate(ch,
    'thr', -40.0)`` clamped to 0.0 and set −80 dB. Both directions were wrong:
    the parser then cached the console's normalized reply as if it were Hz.
    """

    #: The exact calls from #62 that used to succeed.
    ENGINEERING_WRITES = (
        ("/ch/01/eq/2/f", 3000.0),      # Hz
        ("/ch/01/eq/2/g", 6.0),         # dB
        ("/ch/01/eq/2/q", 2.0),         # Q
        ("/ch/01/gate/thr", -40.0),     # dB
        ("/ch/01/gate/range", 40.0),    # dB
        ("/ch/01/gate/attack", 60.0),   # ms
        ("/ch/01/gate/hold", 100.0),    # ms
        ("/ch/01/gate/release", 250.0), # ms
        ("/ch/01/dyn/thr", -20.0),      # dB
        ("/ch/01/dyn/mgain", 6.0),      # dB
        ("/ch/01/dyn/attack", 10.0),    # ms
        ("/ch/01/dyn/release", 150.0),  # ms
        ("/ch/01/preamp/hpf", 100.0),   # Hz
    )

    def test_every_engineering_unit_write_is_rejected(self):
        for address, value in self.ENGINEERING_WRITES:
            with self.subTest(address=address, value=value):
                with self.assertRaises(WireValueError):
                    validate_param_value(address, value)

    def test_the_normalized_equivalent_is_accepted(self):
        for address, _value in self.ENGINEERING_WRITES:
            with self.subTest(address=address):
                self.assertEqual(validate_param_value(address, 0.5), 0.5)

    def test_eq_gate_and_dyn_are_all_normalized_wire_types(self):
        for address, _value in self.ENGINEERING_WRITES:
            with self.subTest(address=address):
                self.assertIn(param_type(address), NORMALIZED_WIRE_TYPES)

    def test_three_kilohertz_is_not_three_thousand_on_the_wire(self):
        """The specific miss: 3 kHz is ~0.73, and 3000.0 clamps to 20 kHz."""
        kind, low, high, unit = PARAM_RANGES["eq/f"]
        self.assertEqual((kind, unit), ("logf", "Hz"))
        norm = value_to_logf(3000.0, low, high)
        self.assertAlmostEqual(norm, 0.7254, places=3)
        self.assertAlmostEqual(logf_to_value(norm, low, high), 3000.0, places=6)
        # What the old code actually achieved:
        self.assertAlmostEqual(logf_to_value(1.0, low, high), 20000.0)

    def test_minus_forty_db_gate_threshold_is_not_minus_eighty(self):
        kind, low, high, unit = PARAM_RANGES["gate/thr"]
        self.assertEqual((kind, unit), ("linf", "dB"))
        self.assertAlmostEqual(value_to_linf(-40.0, low, high), 0.5)
        # Clamping -40.0 to the wire range gives 0.0, which is -80 dB.
        self.assertEqual(low, -80.0)

    def test_faders_are_also_guarded(self):
        """Faders escaped the bug only because #62's API was 0-1 end to end."""
        with self.assertRaises(WireValueError):
            validate_param_value("/ch/01/mix/fader", -6.0)
        with self.assertRaises(WireValueError):
            validate_param_value("/dca/1/fader", 10.0)


class BugBMeterEndianness(unittest.TestCase):
    """(b) The meter blob was parsed big-endian, samples and count alike.

    ``struct.unpack_from('>i', blob, 0)`` for the count and ``'>f'`` for every
    sample. Byte-swapped float32s land at the extremes and the clamp that
    followed pinned them to a plausible mix of 0.0 and 1.0.
    """

    def test_the_golden_vector_decodes_little_endian(self):
        blob = parse_meters_message(GOLDEN_METERS_6)
        self.assertAlmostEqual(blob.levels[0], 9.603329999663401e-06, places=12)
        self.assertAlmostEqual(blob.levels[1], 0.9999998211860657, places=12)
        self.assertEqual(blob.levels[2], 1.0)
        self.assertAlmostEqual(blob.levels[3], 3.981071472480835e-07, places=12)

    def test_big_endian_gives_minus_1_3e37(self):
        """The number that proves which way round it is."""
        self.assertAlmostEqual(
            struct.unpack_from(">f", GOLDEN_METERS_6, 24)[0] / 1e37,
            -1.3053828541693228, places=9)

    def test_the_parser_refuses_big_endian_samples(self):
        swapped = bytearray(GOLDEN_METERS_6[20:])
        for offset in range(4, len(swapped), 4):
            swapped[offset:offset + 4] = swapped[offset:offset + 4][::-1]
        with self.assertRaises(MeterBlobError):
            parse_meter_blob(bytes(swapped), bank=6)

    def test_the_parser_refuses_a_big_endian_count(self):
        swapped = bytearray(GOLDEN_METERS_6[20:])
        swapped[0:4] = swapped[0:4][::-1]
        with self.assertRaises(MeterBlobError):
            parse_meter_blob(bytes(swapped), bank=6)

    def test_no_clamp_at_unity_hides_clipping(self):
        payload = struct.pack("<i", 1) + struct.pack("<f", 4.0)
        blob = parse_meter_blob(payload, strict_count=False)
        self.assertEqual(blob.levels, (4.0,))
        self.assertEqual(METER_MAX_FLOAT, 8.0)


class BugCMeterSubscriptionShape(unittest.TestCase):
    """(c) Meters were polled as a bare ``/meters/1`` GET at 20 Hz.

    The documented form is a 10-second subscription: address ``/meters`` with
    the bank as a **string** argument. A 20 Hz poll of the wrong address either
    gets nothing back or re-arms a subscription 200 times a second.
    """

    def test_the_request_is_addressed_to_slash_meters(self):
        message = decode(meters_request(1))
        self.assertEqual(message.address, "/meters")
        self.assertNotEqual(message.address, "/meters/1")

    def test_the_bank_travels_as_a_string_argument(self):
        message = decode(meters_request(1))
        self.assertEqual(len(message.args), 1)
        self.assertIsInstance(message.args[0], str)
        self.assertIn("meters/1", message.args[0])

    def test_the_type_tag_starts_with_s(self):
        self.assertIn(b",s", meters_request(1))

    def test_the_old_bare_poll_is_not_what_we_build(self):
        """``encode('/meters/1')`` is still expressible — it just is not this."""
        self.assertNotEqual(meters_request(1), encode("/meters/1"))
        self.assertEqual(decode(encode("/meters/1")).args, ())

    def test_the_reference_worked_example_is_reproduced_byte_for_byte(self):
        self.assertEqual(
            meters_request(6, 16),
            bytes.fromhex(
                "2f6d6574657273002c7369002f6d65746572732f3600000000000010"))


class BugDDynRatioIsAnEnum(unittest.TestCase):
    """(d) ``dyn/ratio`` was sent as a float, carrying ratios where indices go.

    Spec: ``enum int [0…11]`` over {1.1, 1.3, 1.5, 2.0, 2.5, 3.0, 4.0, 5.0,
    7.0, 10, 20, 100}. #62 sent ``float(value)`` and its simulator drew from
    ``[2, 3, 4, 6, 8]`` as though those were ratios. Wrong type *and* wrong
    semantics: index 4 is 2.5:1.
    """

    def test_the_wire_type_is_enum_not_float(self):
        self.assertEqual(param_type("/ch/01/dyn/ratio"), "enum")
        self.assertNotIn(param_type("/ch/01/dyn/ratio"), NORMALIZED_WIRE_TYPES)

    def test_a_float_ratio_is_rejected(self):
        for ratio in (4.0, 2.0, 1.1, 100.0):
            with self.subTest(ratio=ratio):
                with self.assertRaises(WireValueError):
                    validate_param_value("/ch/01/dyn/ratio", ratio)

    def test_an_index_is_accepted(self):
        self.assertEqual(validate_param_value("/ch/01/dyn/ratio", 6), 6)

    def test_the_simulator_values_would_have_meant_the_wrong_ratios(self):
        """#62's ``[2, 3, 4, 6, 8]`` as indices are not the ratios it intended."""
        from modules.audio.frames.x32_osc import dyn_ratio_value
        self.assertEqual(
            [dyn_ratio_value(i) for i in (2, 3, 4, 6, 8)],
            [1.5, 2.0, 2.5, 4.0, 7.0])

    def test_the_encoder_will_not_quietly_take_a_bool(self):
        with self.assertRaises(WireValueError):
            validate_param_value("/ch/01/dyn/ratio", True)


class BugEDynGainDoesNotExist(unittest.TestCase):
    """(e) ``/ch/XX/dyn/gain`` is not an address. Makeup gain is ``mgain``.

    ``grep -c "dyn/gain"`` against the FW-4.06 reference returns 0.
    ``set_dyn(ch, 'gain', …)`` was a permanent silent no-op and the parser
    waited for a reply that never came — the ``send_raw_visca`` pattern again.
    """

    def test_dyn_gain_raises(self):
        with self.assertRaises(UnknownParameterError):
            param_type("/ch/01/dyn/gain")
        with self.assertRaises(UnknownParameterError):
            validate_param_value("/ch/01/dyn/gain", 0.5)

    def test_the_error_names_the_leaf_that_does_exist(self):
        with self.assertRaises(UnknownParameterError) as caught:
            param_type("/ch/17/dyn/gain")
        self.assertIn("mgain", str(caught.exception))

    def test_dyn_mgain_is_the_real_one(self):
        self.assertEqual(param_type("/ch/01/dyn/mgain"), "linf")
        self.assertIn("dyn/mgain", PARAM_TYPES)
        self.assertNotIn("dyn/gain", PARAM_TYPES)

    def test_mix_mute_is_the_other_plausible_non_address(self):
        """There is no ``mute`` leaf either; it is ``on``, and inverted."""
        self.assertEqual(KNOWN_TYPOS["mix/mute"], "mix/on")
        with self.assertRaises(UnknownParameterError):
            param_type("/ch/01/mix/mute")

    def test_an_unknown_leaf_never_silently_succeeds(self):
        for address in ("/ch/01/dyn/makeup", "/ch/01/gate/threshold",
                        "/ch/01/eq/2/freq"):
            with self.subTest(address=address):
                with self.assertRaises(UnknownParameterError):
                    validate_param_value(address, 0.5)


class BugFTimeConstantTypes(unittest.TestCase):
    """(f) Gate/dyn time constants were sent as ``int(value)``.

    ``attack`` is ``linf [0, 120] ms``, ``hold`` and ``release`` are ``logf``,
    ``range`` is ``linf [3, 60] dB``. #62 sent ints for all of them, and its
    defaults (``attack: 0, hold: 0, release: 2``) read as enum indices rather
    than the milliseconds the fields want.
    """

    def test_attack_and_range_are_linf_not_int(self):
        self.assertEqual(param_type("/ch/01/gate/attack"), "linf")
        self.assertEqual(param_type("/ch/01/gate/range"), "linf")
        self.assertEqual(param_type("/ch/01/dyn/attack"), "linf")

    def test_hold_and_release_are_logf_not_int(self):
        for address in ("/ch/01/gate/hold", "/ch/01/gate/release",
                        "/ch/01/dyn/hold", "/ch/01/dyn/release"):
            with self.subTest(address=address):
                self.assertEqual(param_type(address), "logf")

    def test_the_out_of_range_default_is_rejected(self):
        """#62's ``release: 2``, verbatim. 2 is not a point on a [0, 1] wire."""
        with self.assertRaises(WireValueError):
            validate_param_value("/ch/01/gate/release", 2)
        with self.assertRaises(WireValueError):
            validate_param_value("/ch/01/dyn/release", 2)

    def test_the_in_range_defaults_mean_something_other_than_zero_ms(self):
        """``attack: 0`` and ``hold: 0`` are inside [0, 1], so range cannot
        catch them — but 0.0 on the wire is the bottom of each field's own
        range, and for ``hold`` that is 0.02 ms, not 0.
        """
        attack_low = PARAM_RANGES["gate/attack"][1]
        self.assertEqual(attack_low, 0.0)  # here 0.0 happens to mean 0 ms
        hold_low, hold_high = PARAM_RANGES["gate/hold"][1:3]
        self.assertEqual((hold_low, hold_high), (0.02, 2000.0))
        self.assertAlmostEqual(logf_to_value(0.0, hold_low, hold_high), 0.02)
        # …and a caller who wanted 0 ms of hold cannot have it at all.
        self.assertGreater(logf_to_value(0.0, hold_low, hold_high), 0.0)

    def test_sixty_milliseconds_of_attack_is_a_half_on_the_wire(self):
        kind, low, high, unit = PARAM_RANGES["gate/attack"]
        self.assertEqual((kind, low, high, unit), ("linf", 0.0, 120.0, "ms"))
        self.assertAlmostEqual(value_to_linf(60.0, low, high), 0.5)

    def test_release_of_two_means_five_milliseconds_not_two(self):
        """``release: 2`` on the wire is out of range; 2 ms is not even legal.

        The ``logf`` range starts at 5 ms, so the intent was unreachable and
        the byte sent was a clamp to the top of the scale — 4 seconds.
        """
        low, high = PARAM_RANGES["gate/release"][1:3]
        self.assertEqual((low, high), (5.0, 4000.0))
        with self.assertRaises(WireValueError):
            validate_param_value("/ch/01/gate/release", 2)
        self.assertAlmostEqual(logf_to_value(1.0, low, high), 4000.0)


class ScaleFamilySeparation(unittest.TestCase):
    """(j) Bus sends and channel faders shared one converter.

    Invisible while everything was normalized end to end; wrong the moment dB
    enters, which is what the abstraction's contract requires.
    """

    def test_the_two_scales_are_distinct_constants(self):
        self.assertEqual(LEVEL_STEPS_FADER, 1024)
        self.assertEqual(LEVEL_STEPS_SEND, 161)
        self.assertNotEqual(LEVEL_STEPS_FADER, LEVEL_STEPS_SEND)

    def test_a_send_and_a_fader_do_not_share_a_step_count(self):
        from modules.audio.frames.x32_values import level_steps_for
        self.assertEqual(level_steps_for("/ch/01/mix/fader"), LEVEL_STEPS_FADER)
        self.assertEqual(level_steps_for("/ch/01/mix/05/level"),
                         LEVEL_STEPS_SEND)


if __name__ == "__main__":
    unittest.main()
