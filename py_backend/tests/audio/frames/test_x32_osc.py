"""X32 OSC codec, addressing and subscription shapes.

Golden vector: the FW-4.06 reference's own ``/meters`` request hex dump, which
:func:`meters_request` must reproduce byte for byte.

Run with:
    cd py_backend && python3 -m unittest discover -s tests -v
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(
    os.path.dirname(os.path.abspath(__file__))))))

from modules.audio.frames.x32_osc import (  # noqa: E402
    AddressError, DYN_RATIO_VALUES, MUTED_ON_WIRE, OUTPUT_POS_NAMES,
    OUTPUT_SECTIONS, OUTPUT_SRC_NAMES, OscDecodeError, OscEncodeError,
    SEND_TAP_NAMES, UNMUTED_ON_WIRE, UnknownParameterError, WireValueError,
    decode, dyn_ratio_index, dyn_ratio_value, encode, encode_get,
    index_segment, meters_request, mute_to_wire, output_address,
    output_pos_index, output_src_for_bus, output_src_index, param_type,
    send_tap_address, send_tap_index, strip_address, tap_pair_for_bus,
    validate_param_value, wire_to_mute, xremote,
)

#: The reference's worked example, p.16, verbatim:
#:     /meters~,si~/meters/6~~~16
#: A 10-second subscription to channel 17's strip meters.
GOLDEN_METERS_REQUEST = bytes.fromhex(
    "2f6d6574657273002c7369002f6d65746572732f3600000000000010"
)


class EncodeTests(unittest.TestCase):
    def test_get_form_carries_no_type_tag(self):
        """Address only, 4-byte padded. A bare ',' gets no reply from the desk."""
        self.assertEqual(encode("/info"), b"/info\x00\x00\x00")
        self.assertEqual(encode_get("/xremote"), b"/xremote\x00\x00\x00\x00")

    def test_address_is_padded_to_four_bytes_with_at_least_one_null(self):
        # "/ch/01/mix/on" is 13 bytes → 16 with padding, never 13 or 14.
        raw = encode("/ch/01/mix/on")
        self.assertEqual(len(raw) % 4, 0)
        self.assertEqual(raw, b"/ch/01/mix/on\x00\x00\x00")
        # An address whose length is already a multiple of 4 still gains 4.
        self.assertEqual(encode("/abc"), b"/abc\x00\x00\x00\x00")

    def test_float_and_int_are_big_endian(self):
        self.assertEqual(encode("/abc", 1.0)[-4:], b"\x3f\x80\x00\x00")
        self.assertEqual(encode("/abc", 1)[-4:], b"\x00\x00\x00\x01")

    def test_type_tag_matches_argument_order(self):
        raw = encode("/meters", "/meters/6", 16)
        self.assertIn(b",si\x00", raw)

    def test_string_arguments_are_null_padded(self):
        raw = encode("/ch/01/config/name", "Pulpit")
        self.assertEqual(len(raw) % 4, 0)
        self.assertTrue(raw.endswith(b"Pulpit\x00\x00"))

    def test_bool_is_refused(self):
        """``isinstance(True, int)`` is True; a bool on the wire is a bug."""
        with self.assertRaises(OscEncodeError):
            encode("/ch/01/mix/on", True)

    def test_relative_address_is_refused(self):
        with self.assertRaises(OscEncodeError):
            encode("ch/01/mix/fader", 0.75)


class DecodeTests(unittest.TestCase):
    def test_round_trip(self):
        raw = encode("/ch/03/mix/fader", 0.7498)
        message = decode(raw)
        self.assertEqual(message.address, "/ch/03/mix/fader")
        self.assertAlmostEqual(message.args[0], 0.7498, places=6)

    def test_mixed_argument_round_trip(self):
        message = decode(encode("/node", "ch/01", 7, 0.5))
        self.assertEqual(message.address, "/node")
        self.assertEqual(message.args[0], "ch/01")
        self.assertEqual(message.args[1], 7)
        self.assertAlmostEqual(message.args[2], 0.5)

    def test_unpacks_as_address_and_args(self):
        address, args = decode(encode("/dca/1/fader", 0.5))
        self.assertEqual(address, "/dca/1/fader")
        self.assertEqual(len(args), 1)

    def test_get_form_decodes_to_no_args(self):
        self.assertEqual(decode(encode("/info")).args, ())

    def test_blob_size_field_is_big_endian(self):
        """OSC says so — and it is the *only* big-endian field in a meter reply."""
        raw = encode("/meters/6", b"\x01\x02\x03\x04")
        self.assertIn(b"\x00\x00\x00\x04", raw)
        self.assertEqual(decode(raw).args[0], b"\x01\x02\x03\x04")

    def test_truncated_argument_raises_rather_than_returning_nothing(self):
        """#62 swallowed every exception into ``(None, [])``.

        That turns a framing bug into a listener that appears to see no
        traffic, which is indistinguishable from a quiet console.
        """
        with self.assertRaises(OscDecodeError):
            decode(encode("/abc", 1.0)[:-2])

    def test_garbage_raises(self):
        with self.assertRaises(OscDecodeError):
            decode(b"\x01\x02\x03")
        with self.assertRaises(OscDecodeError):
            decode(b"/abc\x00\x00\x00\x00" + b"xyz\x00")


class PaddingTests(unittest.TestCase):
    """Per-node index padding — reference §addressing, and #62 got this right."""

    def test_two_digit_nodes(self):
        self.assertEqual(index_segment("ch", 1), "01")
        self.assertEqual(index_segment("ch", 32), "32")
        self.assertEqual(index_segment("bus", 7), "07")
        self.assertEqual(index_segment("mtx", 6), "06")

    def test_dca_is_single_digit(self):
        """The address the same PDF documents two contradictory ways."""
        self.assertEqual(index_segment("dca", 1), "1")
        self.assertEqual(index_segment("dca", 8), "8")
        self.assertEqual(strip_address("dca", 3, "fader"), "/dca/3/fader")
        self.assertEqual(strip_address("dca", 3, "on"), "/dca/3/on")

    def test_dca_has_no_mix_segment(self):
        """``/dca/1/mix/fader`` is the wrong one of the two documented forms."""
        self.assertEqual(strip_address("dca", 1, "fader"), "/dca/1/fader")
        self.assertNotEqual(strip_address("dca", 1, "fader"), "/dca/1/mix/fader")

    def test_headamp_is_three_digit_and_zero_based(self):
        self.assertEqual(index_segment("headamp", 0), "000")
        self.assertEqual(index_segment("headamp", 3), "003")
        self.assertEqual(index_segment("headamp", 127), "127")

    def test_unknown_node_is_refused_not_guessed(self):
        """A guessed address is a silent no-op; the console never complains."""
        with self.assertRaises(AddressError):
            index_segment("grp", 1)
        with self.assertRaises(AddressError):
            strip_address("mutegrp", 2, "on")

    def test_out_of_range_index_is_refused(self):
        for node, index in (("ch", 33), ("ch", 0), ("dca", 9), ("bus", 17),
                            ("mtx", 7), ("headamp", 128)):
            with self.subTest(node=node, index=index):
                with self.assertRaises(AddressError):
                    index_segment(node, index)

    def test_full_addresses(self):
        self.assertEqual(strip_address("ch", 1, "mix", "fader"),
                         "/ch/01/mix/fader")
        self.assertEqual(strip_address("bus", 16, "mix", "on"),
                         "/bus/16/mix/on")
        self.assertEqual(strip_address("main", None, "st", "mix", "fader"),
                         "/main/st/mix/fader")

    def test_unindexed_node_without_index_is_refused(self):
        with self.assertRaises(AddressError):
            strip_address("ch", None, "mix", "fader")


class MuteInversionTests(unittest.TestCase):
    """The leaf is ``/mix/on`` and ``on`` means audible. 0 is muted."""

    def test_write_direction(self):
        self.assertEqual(mute_to_wire(True), 0)
        self.assertEqual(mute_to_wire(False), 1)
        self.assertEqual(MUTED_ON_WIRE, 0)
        self.assertEqual(UNMUTED_ON_WIRE, 1)

    def test_read_direction(self):
        self.assertTrue(wire_to_mute(0))
        self.assertFalse(wire_to_mute(1))

    def test_round_trip_both_ways(self):
        for muted in (True, False):
            with self.subTest(muted=muted):
                self.assertIs(wire_to_mute(mute_to_wire(muted)), muted)

    def test_the_inversion_is_not_the_identity(self):
        """The assertion that would fail if someone 'simplified' this away."""
        self.assertNotEqual(mute_to_wire(True), 1)
        self.assertNotEqual(mute_to_wire(False), 0)

    def test_float_replies_from_the_console_still_read_correctly(self):
        self.assertTrue(wire_to_mute(0.0))
        self.assertFalse(wire_to_mute(1.0))


class SubscriptionTests(unittest.TestCase):
    def test_golden_meters_request_matches_the_reference_hex(self):
        """Byte for byte against the reference's own worked example."""
        self.assertEqual(meters_request(6, 16), GOLDEN_METERS_REQUEST)

    def test_meters_request_is_addressed_to_slash_meters(self):
        message = decode(meters_request(1))
        self.assertEqual(message.address, "/meters")

    def test_meters_request_names_the_bank_as_a_string(self):
        message = decode(meters_request(1))
        self.assertEqual(message.args[0], "/meters/1")
        self.assertIsInstance(message.args[0], str)

    def test_time_factor_is_appended_as_an_int_when_given(self):
        message = decode(meters_request(1, time_factor=4))
        self.assertEqual(message.args, ("/meters/1", 4))

    def test_bank_string_spelling_is_selectable(self):
        """Deferred to hardware: the reference writes it both ways."""
        self.assertEqual(decode(meters_request(1)).args[0], "/meters/1")
        self.assertEqual(
            decode(meters_request(1, leading_slash=False)).args[0], "meters/1")

    def test_out_of_range_bank_is_refused(self):
        with self.assertRaises(AddressError):
            meters_request(17)

    def test_xremote_is_the_bare_get_form(self):
        self.assertEqual(xremote(), b"/xremote\x00\x00\x00\x00")


class ParamTypeTests(unittest.TestCase):
    def test_levels(self):
        self.assertEqual(param_type("/ch/01/mix/fader"), "level")
        self.assertEqual(param_type("/dca/1/fader"), "level")
        self.assertEqual(param_type("/ch/01/mix/05/level"), "level")
        self.assertEqual(param_type("/ch/01/mix/mlevel"), "level")

    def test_band_index_is_stripped(self):
        self.assertEqual(param_type("/ch/01/eq/2/f"), "logf")
        self.assertEqual(param_type("/ch/01/eq/4/g"), "linf")
        self.assertEqual(param_type("/ch/01/eq/1/q"), "logf")

    def test_main_strips_its_bus_letter(self):
        self.assertEqual(param_type("/main/st/mix/fader"), "level")
        self.assertEqual(param_type("/main/m/mix/on"), "enum")

    def test_unknown_leaf_raises(self):
        with self.assertRaises(UnknownParameterError):
            param_type("/ch/01/dyn/wobble")


class DynRatioEnumTests(unittest.TestCase):
    def test_table_matches_the_reference(self):
        self.assertEqual(
            DYN_RATIO_VALUES,
            (1.1, 1.3, 1.5, 2.0, 2.5, 3.0, 4.0, 5.0, 7.0, 10.0, 20.0, 100.0))

    def test_index_four_is_two_point_five_to_one(self):
        """The specific index drift #62's simulator encoded."""
        self.assertEqual(dyn_ratio_value(4), 2.5)
        self.assertNotEqual(dyn_ratio_value(4), 4.0)

    def test_four_to_one_is_index_six(self):
        self.assertEqual(dyn_ratio_index(4.0), 6)

    def test_round_trip_every_detent(self):
        for i, ratio in enumerate(DYN_RATIO_VALUES):
            with self.subTest(index=i):
                self.assertEqual(dyn_ratio_index(ratio), i)
                self.assertEqual(dyn_ratio_value(i), ratio)

    def test_ratio_without_a_detent_is_refused(self):
        with self.assertRaises(WireValueError):
            dyn_ratio_index(6.0)

    def test_index_out_of_range_is_refused(self):
        for bad in (-1, 12, 100):
            with self.subTest(index=bad):
                with self.assertRaises(WireValueError):
                    dyn_ratio_value(bad)


class ValidationTests(unittest.TestCase):
    def test_normalized_values_pass(self):
        self.assertEqual(validate_param_value("/ch/01/eq/2/f", 0.5), 0.5)
        self.assertEqual(validate_param_value("/ch/01/gate/thr", 0.0), 0.0)
        self.assertEqual(validate_param_value("/ch/01/mix/fader", 1.0), 1.0)

    def test_enum_accepts_int_index_and_label(self):
        self.assertEqual(validate_param_value("/ch/01/dyn/ratio", 6), 6)
        self.assertEqual(validate_param_value("/ch/01/gate/mode", "GATE"), "GATE")

    def test_string_leaf(self):
        self.assertEqual(
            validate_param_value("/ch/01/config/name", "Pulpit"), "Pulpit")
        with self.assertRaises(WireValueError):
            validate_param_value("/ch/01/config/name", 3)


class OutputPatchTests(unittest.TestCase):
    """``/outputs`` is the one node whose index is not the second segment."""

    def test_output_address_puts_the_section_first(self):
        self.assertEqual(output_address("main", 1, "src"),
                         "/outputs/main/01/src")
        self.assertEqual(output_address("rec", 2, "pos"),
                         "/outputs/rec/02/pos")

    def test_strip_address_cannot_build_an_output(self):
        """Which is why :func:`output_address` exists rather than a special
        case inside ``strip_address``."""
        self.assertNotEqual(strip_address("outputs", 1, "src"),
                            "/outputs/main/01/src")

    def test_unknown_sections_and_indices_are_refused(self):
        with self.assertRaises(AddressError):
            output_address("dante", 1, "src")
        with self.assertRaises(AddressError):
            output_address("rec", 3, "src")       # rec is [01…02]
        with self.assertRaises(AddressError):
            output_address("main", 0, "src")

    def test_every_output_leaf_has_a_parameter_type(self):
        for section in OUTPUT_SECTIONS:
            for leaf in ("src", "pos"):
                with self.subTest(section=section, leaf=leaf):
                    param_type(output_address(section, 1, leaf))

    def test_the_source_list_expands_to_the_documented_ceiling(self):
        """The reference gives the source list as prose and the range as
        ``[0…76]`` separately. Expanding the prose in order yielding exactly
        77 entries is the only corroboration the document offers — so it is
        asserted, and every plan step that uses it is marked derived.
        """
        self.assertEqual(len(OUTPUT_SRC_NAMES), 77)
        self.assertEqual(OUTPUT_SRC_NAMES[0], "OFF")
        self.assertEqual(OUTPUT_SRC_NAMES[-1], "Talkback")
        self.assertEqual(output_src_index("Main L"), 1)
        self.assertEqual(output_src_for_bus(1), 4)
        self.assertEqual(output_src_for_bus(16), 19)
        self.assertEqual(output_src_index("Matrix 1"), 20)
        self.assertEqual(output_src_index("DirectOut Ch 01"), 26)

    def test_an_unknown_source_raises_rather_than_defaulting(self):
        with self.assertRaises(WireValueError):
            output_src_index("MixBus 17")
        with self.assertRaises(WireValueError):
            output_src_for_bus(0)

    def test_the_tap_positions_are_quoted_not_derived(self):
        self.assertEqual(len(OUTPUT_POS_NAMES), 9)
        self.assertEqual(output_pos_index("PRE"), 6)
        self.assertEqual(output_pos_index("POST"), 8)
        with self.assertRaises(WireValueError):
            output_pos_index("PREFADE")


class SendTapTests(unittest.TestCase):
    """The tap leaf lives on the odd bus of each pair, and moves both."""

    def test_the_leaf_is_on_the_odd_bus(self):
        self.assertEqual(send_tap_address("ch", 1, 16), "/ch/01/mix/15/type")
        self.assertEqual(send_tap_address("ch", 1, 15), "/ch/01/mix/15/type")
        self.assertEqual(send_tap_address("bus", 3, 2), "/bus/03/mix/01/type")

    def test_the_pair_is_reported_so_a_plan_can_warn_about_it(self):
        self.assertEqual(tap_pair_for_bus(16), (15, 16))
        self.assertEqual(tap_pair_for_bus(15), (15, 16))
        self.assertEqual(tap_pair_for_bus(1), (1, 2))
        with self.assertRaises(AddressError):
            tap_pair_for_bus(17)

    def test_tap_indices(self):
        self.assertEqual(SEND_TAP_NAMES,
                         ("IN/LC", "<-EQ", "EQ->", "PRE", "POST", "GRP"))
        self.assertEqual(send_tap_index("PRE"), 3)
        self.assertEqual(send_tap_index("POST"), 4)
        with self.assertRaises(WireValueError):
            send_tap_index("PREFADER")

    def test_the_tap_leaf_is_typed_as_an_enum(self):
        self.assertEqual(param_type("/ch/01/mix/15/type"), "enum")
        self.assertEqual(validate_param_value("/ch/01/mix/15/type", 3), 3)
        with self.assertRaises(WireValueError):
            validate_param_value("/ch/01/mix/15/type", 3.0)


if __name__ == "__main__":
    unittest.main()
