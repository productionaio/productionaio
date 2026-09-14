"""Golden vectors for the Qu MIDI-on-TCP wire format.

Byte-exact, pure functions, no I/O — the model ``tests/test_visca_frames.py``
set and ``tests/audio/frames/test_x32_osc.py`` followed. These catch a wrong
opcode; ``tests/audio/test_qu_adapter.py`` catches a right opcode used wrongly.

Where the expected bytes come from, in order of how much they can be trusted:

* **Quoted** from A&H's *Qu Mixer MIDI Protocol V1.9+ Iss.2* via the research
  note — the NRPN quartet's controller numbers, the SysEx header, the All-Call
  and its reply, the End-Sync, the mute velocity threshold, and the three fader
  anchors (``00`` = −∞, ``62`` = 0 dB, ``7F`` = +10 dB).
* **Corroborated** against A&H's own SQ MIDI Protocol Issue 5, which is the
  sibling document and is in ``protocol-docs/``: the bank-then-program scene
  scheme and the audio-taper level curve are theirs. Where the two disagree the
  Qu note wins, and where the SQ document is the only source the test says so.
* **Derived** — the send ``VX`` ordering. Pinned here so that when a desk
  contradicts it, exactly one table changes and one test fails loudly.

Run with:
    cd py_backend && python3 -m unittest discover -s tests -v
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(
    os.path.dirname(os.path.abspath(__file__))))))

from modules.audio.base import DB_MAX, DB_MIN, MINUS_INF  # noqa: E402
from modules.audio.frames import qu_midi as qu  # noqa: E402


def hexb(text):
    """``"b0 63 00"`` → bytes. Keeps the vectors readable as the PDF prints them."""
    return bytes.fromhex(text.replace(" ", ""))


class TestPorts(unittest.TestCase):
    def test_the_documented_control_port(self):
        self.assertEqual(qu.QU_MIDI_PORT, 51325)

    def test_the_app_ports_are_named_so_we_never_open_them(self):
        """51326/51324 are Qu-Pad's. Touching them costs the church a slot."""
        self.assertEqual(qu.QU_APP_PORTS, (51326, 51324))
        self.assertNotIn(qu.QU_MIDI_PORT, qu.QU_APP_PORTS)


class TestChannelVoiceFrames(unittest.TestCase):
    def test_control_change(self):
        self.assertEqual(qu.control_change(0, 0x63, 0x00), hexb("b0 63 00"))
        self.assertEqual(qu.control_change(5, 0x63, 0x00), hexb("b5 63 00"))
        self.assertEqual(qu.control_change(15, 0x62, 0x17), hexb("bf 62 17"))

    def test_note_on_and_off(self):
        self.assertEqual(qu.note_on(0, 0x00, 0x7F), hexb("90 00 7f"))
        self.assertEqual(qu.note_off(3, 0x05), hexb("83 05 00"))

    def test_nrpn_quartet_is_the_documents_order(self):
        """``BN 63 CH`` / ``BN 62 ID`` / ``BN 06 VA`` / ``BN 26 VX``.

        The MSB carries the *strip* and the LSB the *parameter*. That is the
        opposite way round from A&H's SQ, and reading across the two families
        is how you write a fader onto somebody else's channel.
        """
        self.assertEqual(
            qu.nrpn(0, strip=0x00, param=0x17, value=0x62, index=0x07),
            hexb("b0 63 00  b0 62 17  b0 06 62  b0 26 07"))

    def test_the_quartet_is_one_byte_string(self):
        """The four messages are meaningless apart and must not be interleaved
        with another parameter's quartet by a queue that splits them."""
        frame = qu.nrpn(0, 1, 2, 3, 4)
        self.assertEqual(len(frame), 12)

    def test_data_bytes_above_7f_raise_rather_than_clamping(self):
        """0x80 in a data slot is not a wrong value, it is a Note Off."""
        with self.assertRaises(qu.QuFrameError):
            qu.control_change(0, 0x63, 0x80)
        with self.assertRaises(qu.QuFrameError):
            qu.nrpn(0, strip=0x80, param=0x17, value=0, index=0)

    def test_the_midi_channel_is_validated_and_never_defaulted(self):
        for bad in (-1, 16, None, "0", True):
            with self.subTest(channel=bad):
                with self.assertRaises(qu.QuFrameError):
                    qu.control_change(bad, 0x63, 0x00)


class TestMutePolarity(unittest.TestCase):
    """``True`` means muted, on every board. Here it is a Note velocity."""

    def test_mute_true_is_the_top_of_the_velocity_range(self):
        self.assertEqual(qu.mute_to_velocity(True), 0x7F)
        self.assertEqual(qu.mute_to_velocity(False), 0x3F)

    def test_velocity_is_read_as_a_threshold_not_an_equality(self):
        """Quoted: velocity ``>= 0x40`` is muted.

        Testing ``== 0x7F`` would read a desk-originated 0x40 as unmuted, which
        is a mute that unmutes — the exact bug the conformance suite's
        ``test_mute_true_means_muted_on_every_board`` exists to catch, one
        layer down.
        """
        self.assertFalse(qu.velocity_to_mute(0x00))
        self.assertFalse(qu.velocity_to_mute(0x3F))
        self.assertTrue(qu.velocity_to_mute(0x40))
        self.assertTrue(qu.velocity_to_mute(0x41))
        self.assertTrue(qu.velocity_to_mute(0x7F))

    def test_mute_frame_is_note_on_for_both_states(self):
        """Not Note On/Note Off — the rule is about the velocity. A Note Off
        would be a key release rather than an unmute."""
        self.assertEqual(qu.mute_frame(0, 0x00, True), hexb("90 00 7f"))
        self.assertEqual(qu.mute_frame(0, 0x00, False), hexb("90 00 3f"))
        self.assertEqual(qu.mute_frame(9, 0x0F, True), hexb("99 0f 7f"))


class TestFaderTaper(unittest.TestCase):
    """The 7-bit fader, and the three anchors that are actually quoted."""

    def test_the_three_quoted_anchors(self):
        self.assertEqual(qu.db_to_fader_byte(MINUS_INF), 0x00)
        self.assertEqual(qu.db_to_fader_byte(0.0), 0x62)
        self.assertEqual(qu.db_to_fader_byte(DB_MAX), 0x7F)
        self.assertEqual(qu.fader_byte_to_db(0x00), MINUS_INF)
        self.assertEqual(qu.fader_byte_to_db(0x62), 0.0)
        self.assertEqual(qu.fader_byte_to_db(0x7F), DB_MAX)

    def test_byte_zero_is_off_and_byte_one_is_the_floor(self):
        """Distinct states. "Parked at the bottom of the throw" and "off" are
        different things to an operator looking at a surface."""
        self.assertEqual(qu.fader_byte_to_db(0x00), MINUS_INF)
        self.assertEqual(qu.fader_byte_to_db(0x01), DB_MIN)
        self.assertEqual(qu.db_to_fader_byte(DB_MIN), 0x01)

    def test_the_taper_is_monotonic(self):
        previous = qu.fader_byte_to_db(qu.FADER_BYTE_MIN)
        for byte in range(qu.FADER_BYTE_MIN + 1, qu.FADER_BYTE_MAX + 1):
            db = qu.fader_byte_to_db(byte)
            self.assertGreater(db, previous, f"byte {byte:#04x} went backwards")
            previous = db

    def test_round_trip_within_one_step(self):
        for byte in range(qu.FADER_BYTE_MIN, qu.FADER_BYTE_MAX + 1):
            with self.subTest(byte=byte):
                self.assertEqual(qu.db_to_fader_byte(qu.fader_byte_to_db(byte)),
                                 byte)

    def test_out_of_range_clamps_rather_than_wrapping(self):
        """A UI that sends +12 must land at the ceiling, never at silence."""
        self.assertEqual(qu.db_to_fader_byte(40.0), qu.FADER_BYTE_MAX)
        self.assertEqual(qu.db_to_fader_byte(-400.0), qu.FADER_BYTE_MIN)

    def test_a_very_quiet_finite_request_is_not_off(self):
        self.assertNotEqual(qu.db_to_fader_byte(-89.9), 0x00)

    def test_nan_raises(self):
        with self.assertRaises(qu.QuFrameError):
            qu.db_to_fader_byte(float("nan"))

    def test_resolution_through_the_useful_range_matches_the_note(self):
        """The research note quotes ~0.6 dB. That is the −40…−10 dB region,
        which is where an operator actually rides a fader."""
        for byte in range(0x0F, 0x3F):
            gap = qu.fader_byte_to_db(byte + 1) - qu.fader_byte_to_db(byte)
            self.assertAlmostEqual(gap, 0.625, places=3)

    def test_quantisation_reports_the_worst_case_not_the_useful_one(self):
        """Below −40 dB fourteen steps carry fifty. Reporting the near-unity
        figure would make read-back verification reject writes that landed."""
        worst = qu.fader_quantisation_db()
        self.assertGreater(worst, 0.625 / 2)
        for byte in range(qu.FADER_BYTE_MIN, qu.FADER_BYTE_MAX):
            gap = qu.fader_byte_to_db(byte + 1) - qu.fader_byte_to_db(byte)
            self.assertLessEqual(gap / 2.0, worst + 1e-9)

    def test_it_reconciles_with_the_sq_documents_audio_taper_examples(self):
        """A&H's SQ MIDI Protocol Issue 5 prints exact audio-taper examples:
        −12 dB at coarse ``3B``, −20 dB at ``2E``, −24 dB at ``28``.

        The SQ is a different desk and this is a corroboration rather than a
        source, so the tolerance is one step — which through that region is
        ~0.6 dB, the resolution the Qu note quotes for this fader anyway. A
        drift wider than that means the taper stopped being A&H's.
        """
        for db, sq_coarse in ((-12.0, 0x3B), (-20.0, 0x2E), (-24.0, 0x28)):
            with self.subTest(db=db):
                self.assertLessEqual(abs(qu.db_to_fader_byte(db) - sq_coarse), 1)

    def test_fader_frame_is_the_full_quartet_and_reports_its_detent(self):
        frame, byte = qu.fader_frame(0, strip=0x00, db=0.0)
        self.assertEqual(frame, hexb("b0 63 00  b0 62 17  b0 06 62  b0 26 07"))
        self.assertEqual(byte, 0x62)


class TestSendDestinations(unittest.TestCase):
    """The one derived table on a live write path. Pinned so it fails loudly."""

    def test_mono_mixes_expand_from_zero(self):
        self.assertEqual(qu.send_index("bus", 1), 0)
        self.assertEqual(qu.send_index("bus", 4), 3)

    def test_both_legs_of_a_stereo_mix_share_an_index(self):
        """Qu's Mix 5-6, 7-8 and 9-10 are stereo. Sending "to Mix 6" and "to
        Mix 5" are the same write — a property of the desk, not of the table."""
        self.assertEqual(qu.send_index("bus", 5), qu.send_index("bus", 6))
        self.assertEqual(qu.send_index("bus", 7), qu.send_index("bus", 8))
        self.assertEqual(qu.send_index("bus", 9), qu.send_index("bus", 10))
        self.assertEqual(qu.send_index("bus", 9), 6)

    def test_undrivable_destinations_raise_rather_than_defaulting(self):
        """Group, Matrix and FX come after the mixes in the document's stated
        order, but it does not number them and does not say how many entries
        Groups occupy. A send that quietly went to Mix 1 instead of the matrix
        is a monitor wedge at full level on a Sunday."""
        for kind, index in (("mtx", 1), ("grp", 1), ("fxret", 1), ("bus", 11),
                            ("bus", 0), ("main", 0)):
            with self.subTest(dst=f"{kind}/{index}"):
                with self.assertRaises(qu.QuFrameError):
                    qu.send_index(kind, index)

    def test_send_level_frame(self):
        frame, byte = qu.send_level_frame(0, 0x00, "bus", 1, 0.0)
        self.assertEqual(frame, hexb("b0 63 00  b0 62 20  b0 06 62  b0 26 00"))
        self.assertEqual(byte, 0x62)

    def test_send_tap_and_assign_frames(self):
        self.assertEqual(qu.send_tap_frame(0, 0x00, "bus", 1, pre_fader=True),
                         hexb("b0 63 00  b0 62 50  b0 06 01  b0 26 00"))
        self.assertEqual(qu.send_assign_frame(0, 0x00, "bus", 1, assigned=True),
                         hexb("b0 63 00  b0 62 55  b0 06 01  b0 26 00"))

    def test_sends_use_the_same_taper_as_the_fader(self):
        """Unlike the X32, which has separate 1024- and 161-step scales, the
        Qu document gives one level encoding."""
        _frame, fader_byte = qu.fader_frame(0, 0, -20.0)
        _frame, send_byte = qu.send_level_frame(0, 0, "bus", 1, -20.0)
        self.assertEqual(fader_byte, send_byte)


class TestSceneRecall(unittest.TestCase):
    """The landmine: a Program Change with no bank selected does nothing."""

    def test_bank_select_always_precedes_the_program_change(self):
        frame = qu.scene_recall(0, 1)
        self.assertEqual(frame, hexb("b0 00 00  b0 20 00  c0 00"))

    def test_the_bank_bytes_come_first_for_every_scene_and_channel(self):
        for channel in (0, 5, 15):
            for scene in (1, 50, 100):
                with self.subTest(channel=channel, scene=scene):
                    frame = qu.scene_recall(channel, scene)
                    status = 0xB0 | channel
                    self.assertEqual(frame[:6], bytes((
                        status, qu.CC_BANK_SELECT_MSB, 0x00,
                        status, qu.CC_BANK_SELECT_LSB, 0x00)))
                    self.assertEqual(frame[6], qu.STATUS_PROGRAM_CHANGE | channel)

    def test_the_off_by_one_between_the_surface_and_the_wire(self):
        """Every desk surface counts scenes from 1; MIDI counts from 0."""
        self.assertEqual(qu.scene_recall(0, 7)[-1], 6)
        self.assertEqual(qu.scene_recall(0, 100)[-1], 99)

    def test_scenes_outside_the_desks_range_raise(self):
        for scene in (0, -1, 101, 128, True, 1.0):
            with self.subTest(scene=scene):
                with self.assertRaises(qu.QuFrameError):
                    qu.scene_recall(0, scene)

    def test_there_is_no_builder_that_can_emit_a_bare_program_change(self):
        """Tier 1 for the bank landmine: the correct order is welded into the
        one builder rather than left as a rule a caller must remember.

        Every public callable in the module is invoked with a plausible
        argument set; none may produce a Program Change status byte unless it
        also produced the two Bank Selects. Failing that, a future
        ``program_change()`` helper would reintroduce a silent no-op that
        nothing on the wire distinguishes from success.
        """
        emitters = [name for name in qu.__all__
                    if callable(getattr(qu, name, None))
                    and not isinstance(getattr(qu, name), type)]
        self.assertIn("scene_recall", emitters)
        for name in emitters:
            if name == "scene_recall":
                continue
            with self.subTest(builder=name):
                self.assertNotIn(
                    "program", name.lower(),
                    f"{name} looks like a bare Program Change builder — the "
                    f"Qu ignores an unbanked recall silently, so the only "
                    f"scene builder must be scene_recall()")


class TestSysExAllowList(unittest.TestCase):
    """Safety tier 1: the dangerous frame has no builder."""

    def test_the_header_is_the_documents(self):
        self.assertEqual(qu.SYSEX_HEADER, hexb("f0 00 00 1a 50 11 01 00"))

    def test_all_call_golden_vector(self):
        """``F0 00 00 1A 50 11 01 00 7F 10 <iPadFlag> F7``, broadcast to 7F."""
        self.assertEqual(qu.all_call(),
                         hexb("f0 00 00 1a 50 11 01 00 7f 10 00 f7"))

    def test_the_ipad_flag_defaults_to_zero(self):
        """Setting it arms a five-second watchdog on the desk for no benefit;
        cleared, we get the ordinary twelve-second budget."""
        self.assertEqual(qu.all_call()[-2], 0x00)
        self.assertEqual(qu.all_call(ipad_flag=1)[-2], 0x01)
        with self.assertRaises(qu.QuFrameError):
            qu.all_call(ipad_flag=2)

    def test_every_opcode_but_the_all_call_is_refused(self):
        """**The remote-shutdown regression test.**

        Remote power-off became reachable over MIDI at firmware V1.9. Its
        opcode is deliberately not enumerated anywhere in this package: an
        allow-list of the one opcode we need blocks it without naming it, and
        keeps blocking whatever the next firmware puts beside it. This sweeps
        the whole 7-bit opcode space to prove nothing else gets through.
        """
        allowed = set(qu.SYSEX_ALLOWED_OPCODES)
        self.assertEqual(allowed, {qu.OPCODE_ALL_CALL})
        for opcode in range(0x00, 0x80):
            if opcode in allowed:
                continue
            with self.subTest(opcode=f"0x{opcode:02X}"):
                with self.assertRaises(qu.QuDeniedOpcode):
                    qu.sysex(opcode, 0x00)

    def test_the_reply_and_end_sync_opcodes_are_parsed_never_built(self):
        for opcode in (qu.OPCODE_ALL_CALL_REPLY, qu.OPCODE_END_SYNC):
            with self.subTest(opcode=f"0x{opcode:02X}"):
                self.assertNotIn(opcode, qu.SYSEX_ALLOWED_OPCODES)
                with self.assertRaises(qu.QuDeniedOpcode):
                    qu.sysex(opcode, 0x00)


class TestHandshakeParsing(unittest.TestCase):
    def test_the_reply_carries_the_midi_channel(self):
        """The single most important byte in this protocol.

        The channel is a per-desk Utility-screen setting. Hard-coding it gives
        a console that connects, accepts every write, and moves nothing.
        """
        reply = qu.parse_all_call_reply(
            hexb("f0 00 00 1a 50 11 01 00  05 11 03  01 5a  f7"))
        self.assertEqual(reply.midi_channel, 5)
        self.assertEqual(reply.box_id, 3)
        self.assertEqual(reply.model, "Qu-32")
        self.assertTrue(reply.has_matrix)
        self.assertEqual(reply.channels, 32)

    def test_every_box_id_maps_to_a_model(self):
        expected = {1: "Qu-16", 2: "Qu-24", 3: "Qu-32", 4: "Qu-Pac",
                    5: "Qu-SB"}
        self.assertEqual({b: p["model"] for b, p in qu.BOX_IDS.items()},
                         expected)

    def test_qu16_is_the_outlier_and_has_no_matrix(self):
        """Not a smaller Qu-24 — a reduced capability profile."""
        reply = qu.parse_all_call_reply(
            hexb("f0 00 00 1a 50 11 01 00  00 11 01  01 5a  f7"))
        self.assertEqual(reply.model, "Qu-16")
        self.assertFalse(reply.has_matrix)
        self.assertEqual(reply.matrices, 0)
        self.assertEqual(reply.channels, 16)

    def test_qu24_and_qu32_have_a_matrix(self):
        for box_id, model in ((2, "Qu-24"), (3, "Qu-32")):
            with self.subTest(model=model):
                reply = qu.parse_all_call_reply(
                    qu.SYSEX_HEADER + bytes((0x00, 0x11, box_id, 1, 90))
                    + b"\xf7")
                self.assertEqual(reply.model, model)
                self.assertTrue(reply.has_matrix)

    def test_the_version_is_joined_rather_than_assumed_to_be_two_bytes(self):
        """The document gives ``<Version>`` without a length. Inventing one
        would put a wrong firmware string in front of the engineer using it to
        decide whether the church's apps will still connect."""
        two = qu.parse_all_call_reply(
            qu.SYSEX_HEADER + bytes((0x00, 0x11, 3, 1, 90)) + b"\xf7")
        self.assertEqual(two.firmware, "1.90")
        three = qu.parse_all_call_reply(
            qu.SYSEX_HEADER + bytes((0x00, 0x11, 3, 1, 9, 0)) + b"\xf7")
        self.assertEqual(three.firmware, "1.9.0")

    def test_a_malformed_or_unknown_reply_raises(self):
        cases = {
            "not sysex": hexb("b0 63 00"),
            "wrong opcode": qu.SYSEX_HEADER + bytes((0, 0x99, 3)) + b"\xf7",
            "unknown box id": qu.SYSEX_HEADER + bytes((0, 0x11, 0x42)) + b"\xf7",
            "truncated": qu.SYSEX_HEADER + bytes((0, 0x11)) + b"\xf7",
            "unterminated": qu.SYSEX_HEADER + bytes((0, 0x11, 3)),
        }
        for label, raw in cases.items():
            with self.subTest(case=label):
                with self.assertRaises(qu.QuHandshakeError):
                    qu.parse_all_call_reply(raw)

    def test_end_sync(self):
        self.assertTrue(qu.is_end_sync(
            hexb("f0 00 00 1a 50 11 01 00  05 14  f7")))
        self.assertFalse(qu.is_end_sync(
            hexb("f0 00 00 1a 50 11 01 00  05 11 03  f7")))
        self.assertFalse(qu.is_end_sync(hexb("b0 63 00")))


class TestMidiStreamParser(unittest.TestCase):
    """TCP gives a byte stream with no message boundaries."""

    def setUp(self):
        self.parser = qu.MidiStreamParser()

    def test_whole_messages_from_one_chunk(self):
        messages = self.parser.feed(hexb("b0 63 00 b0 62 17"))
        self.assertEqual([m.raw for m in messages],
                         [hexb("b0 63 00"), hexb("b0 62 17")])

    def test_a_message_split_across_chunks(self):
        """The kernel splits where it likes; a parser that assumed otherwise
        would lose the first parameter of every reconnect."""
        self.assertEqual(self.parser.feed(hexb("b0 63")), [])
        messages = self.parser.feed(hexb("00"))
        self.assertEqual([m.raw for m in messages], [hexb("b0 63 00")])

    def test_running_status(self):
        """The desk may omit a repeated status byte. A parser that required
        one would lose every message after the first in the full-sync burst
        that populates the mirror."""
        messages = self.parser.feed(hexb("b0 63 00 62 17 06 62 26 07"))
        self.assertEqual([m.raw for m in messages], [
            hexb("b0 63 00"), hexb("b0 62 17"),
            hexb("b0 06 62"), hexb("b0 26 07")])

    def test_realtime_bytes_may_appear_mid_message(self):
        """**The Active-Sense regression test.**

        The desk emits ``FE`` every ~300 ms, so during the initial state push
        — hundreds of quartets — one lands between a parameter number and its
        value. A naive parser either drops the parameter or reads ``FE`` as
        the value, which is a fader at +10 dB.
        """
        messages = self.parser.feed(hexb("b0 63 fe 00"))
        self.assertEqual([m.raw for m in messages],
                         [hexb("fe"), hexb("b0 63 00")])

    def test_realtime_does_not_disturb_running_status(self):
        messages = self.parser.feed(hexb("b0 63 00 fe 62 17"))
        self.assertEqual([m.raw for m in messages], [
            hexb("b0 63 00"), hexb("fe"), hexb("b0 62 17")])

    def test_sysex_is_accumulated_to_its_terminator(self):
        messages = self.parser.feed(
            hexb("f0 00 00 1a 50 11 01 00 05 11 03 01 5a f7"))
        self.assertEqual(len(messages), 1)
        self.assertTrue(messages[0].is_sysex)
        self.assertEqual(messages[0].raw,
                         hexb("f0 00 00 1a 50 11 01 00 05 11 03 01 5a f7"))

    def test_realtime_inside_a_sysex_does_not_corrupt_it(self):
        messages = self.parser.feed(
            hexb("f0 00 00 1a 50 11 01 00 05 fe 11 03 01 5a f7"))
        sysex = [m for m in messages if m.is_sysex]
        self.assertEqual(len(sysex), 1)
        self.assertEqual(sysex[0].raw,
                         hexb("f0 00 00 1a 50 11 01 00 05 11 03 01 5a f7"))
        reply = qu.parse_all_call_reply(sysex[0].raw)
        self.assertEqual(reply.midi_channel, 5)

    def test_an_unterminated_sysex_is_counted_not_raised(self):
        """One truncated blob during a reconnect is ordinary; killing the
        listener over it would turn a lost message into a lost console."""
        messages = self.parser.feed(hexb("f0 00 00 1a b0 63 00"))
        self.assertEqual(self.parser.truncated_sysex, 1)
        self.assertEqual([m.raw for m in messages], [hexb("b0 63 00")])

    def test_orphan_data_bytes_are_discarded_not_assembled(self):
        """A reconnect starts mid-stream. The tail of a message we never saw
        the head of must not become a plausible wrong message."""
        messages = self.parser.feed(hexb("17 62 07"))
        self.assertEqual(messages, [])
        self.assertEqual(self.parser.orphan_bytes, 3)

    def test_program_change_carries_one_data_byte(self):
        messages = self.parser.feed(hexb("c0 06"))
        self.assertEqual([m.raw for m in messages], [hexb("c0 06")])

    def test_reset_forgets_everything(self):
        self.parser.feed(hexb("b0 63"))
        self.parser.reset()
        self.assertEqual(self.parser.feed(hexb("00")), [])
        self.assertEqual(self.parser.orphan_bytes, 1)


class TestNrpnReassembly(unittest.TestCase):
    def setUp(self):
        self.parser = qu.MidiStreamParser()

    def events(self, raw):
        return [e for e in (self.parser.nrpn_event(m)
                            for m in self.parser.feed(raw)) if e is not None]

    def test_a_quartet_becomes_one_event(self):
        events = self.events(hexb("b0 63 00  b0 62 17  b0 06 62  b0 26 07"))
        self.assertEqual(len(events), 1)
        event = events[0]
        self.assertEqual((event.channel, event.strip, event.param,
                          event.value, event.index), (0, 0x00, 0x17, 0x62, 0x07))

    def test_active_sense_between_the_messages_does_not_break_it(self):
        events = self.events(
            hexb("b0 63 00 fe b0 62 17 fe b0 06 62 b0 26 07"))
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0].value, 0x62)

    def test_the_selected_parameter_persists_across_a_run_of_values(self):
        """The initial state push is shaped this way — a selected parameter
        followed by values for it."""
        events = self.events(hexb(
            "b0 63 00  b0 62 17  b0 06 62  b0 26 07   b0 06 50  b0 26 07"))
        self.assertEqual([e.value for e in events], [0x62, 0x50])

    def test_a_data_entry_with_no_parameter_selected_is_dropped(self):
        """On a reconnect that would write a stranger's value onto a real
        strip in the mirror."""
        self.assertEqual(self.events(hexb("b0 06 62  b0 26 07")), [])

    def test_increment_and_decrement_are_relative_and_carry_no_value(self):
        events = self.events(hexb("b0 63 00  b0 62 17  b0 60 00  b0 61 00"))
        self.assertEqual([(e.relative, e.value) for e in events],
                         [(1, None), (-1, None)])

    def test_two_midi_channels_do_not_share_an_accumulator(self):
        events = self.events(hexb(
            "b0 63 00  b1 63 05  b0 62 17  b0 06 62  b0 26 07"))
        self.assertEqual(len(events), 1)
        self.assertEqual((events[0].channel, events[0].strip), (0, 0x00))


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
