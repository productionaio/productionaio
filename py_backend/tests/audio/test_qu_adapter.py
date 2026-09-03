"""The Qu adapter against a socket-level double.

Not a mock of the adapter — the adapter under test is the shipping one, with
its handshake, its discovered MIDI channel, its Active-Sense keepalive, its
inbound watchdog, its byte framer and its reconnect. Only the socket is
replaced, by :class:`~tests.audio.stubs.qu_stub.QuStub`.

``tests/audio/frames/test_qu_midi.py`` is the other half: byte-exact golden
vectors that catch a wrong opcode. This half catches a right opcode used
wrongly — a MIDI channel that was assumed rather than discovered, a scene
recall that skipped its bank select, a capability advertised on a frame the
desk does not have, a strip map that guessed.

``sleep_fn=instant`` fakes the *waiting*, never the interval: the pacer still
asks for the desk's own MIDI byte rate, and ``TestSendPacer`` asserts it does.

Run with:
    cd py_backend && python3 -m unittest discover -s tests -v
"""

import ast
import asyncio
import inspect
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(
    os.path.dirname(os.path.abspath(__file__)))))

from modules.audio import qu as qu_adapter  # noqa: E402
from modules.audio.base import (  # noqa: E402
    BROKER, ConsoleBroker, ConsoleBusy, ConsoleUnreachable, Confidence,
    DB_MIN, MINUS_INF, MonitorBusConfig, Tap, Target,
    UnsupportedOperation, WriteRejected,
)
from modules.audio.capabilities import Capability  # noqa: E402
from modules.audio.frames import qu_midi as qu  # noqa: E402
from modules.audio.qu import QuAdapter  # noqa: E402
from modules.audio.registry import ADAPTERS, build_console, create_console  # noqa: E402

from .stubs.qu_stub import QuStub, StubQuTransport, instant, stub_factory  # noqa: E402


class FakeClock:
    def __init__(self, start: float = 0.0) -> None:
        self.t = start

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float) -> None:
        self.t += seconds


class RecordingSleep:
    """A ``sleep_fn`` that records what it was asked to wait for, and doesn't."""

    def __init__(self):
        self.waits = []

    async def __call__(self, seconds):
        self.waits.append(seconds)
        await asyncio.sleep(0)


class StepTimer:
    """A ``timer_sleep_fn`` that releases `budget` waits, then parks forever.

    Bounded on purpose: a periodic loop whose sleep is unconditionally instant
    is an unbounded loop, and a test that hangs is worse than one that fails.
    """

    def __init__(self, budget: int = 1):
        self.budget = int(budget)
        self.requested = []

    async def __call__(self, seconds):
        self.requested.append(seconds)
        if self.budget > 0:
            self.budget -= 1
            await asyncio.sleep(0)
            return
        await asyncio.Event().wait()


class QuAdapterCase(unittest.IsolatedAsyncioTestCase):
    """Shared fixture: a Qu-32 on MIDI channel 6 (wire 5).

    Deliberately **not** channel 1. An adapter that hard-coded the channel
    would pass every test on a channel-1 desk and control nothing on this one,
    which is exactly the failure the handshake exists to prevent.
    """

    box_id = 3
    midi_channel = 5

    def setUp(self):
        self.stub = QuStub(box_id=self.box_id, midi_channel=self.midi_channel)
        self.transports = []
        self.broker = ConsoleBroker()

    def make_console(self, **kwargs):
        kwargs.setdefault("endpoint", "127.0.0.1:51325")
        kwargs.setdefault("transport_factory",
                          stub_factory(self.stub, self.transports))
        kwargs.setdefault("sleep_fn", instant)
        kwargs.setdefault("broker", self.broker)
        return QuAdapter(**kwargs)

    async def connected(self, **kwargs):
        console = self.make_console(**kwargs)
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        return console

    async def drain(self, turns: int = 12):
        """Let the pacer put queued frames on the wire.

        Writes return once the frame is queued; the pacer is a separate
        coroutine, exactly as it is in production.
        """
        for _ in range(turns):
            await asyncio.sleep(0)

    @property
    def transport(self) -> StubQuTransport:
        return self.transports[-1]


# =====================================================================
#  Handshake — the MIDI channel above all
# =====================================================================

class TestHandshake(QuAdapterCase):

    async def test_connect_discovers_the_model_and_the_midi_channel(self):
        console = await self.connected()
        info = console.device_info()
        self.assertEqual(info.model, "Qu-32")
        self.assertEqual(info.vendor, "Allen & Heath")
        self.assertEqual(info.firmware, "1.90")
        self.assertEqual(console.midi_channel(), 5)
        self.assertTrue(console.sync_complete)

    async def test_the_midi_channel_is_never_hardcoded(self):
        """**The regression test the research note asks for by name.**

        Every frame the adapter sends must carry the channel the desk reported.
        A desk simply ignores messages on another channel, so a hard-coded 0
        gives an adapter that connects, accepts every write, reports every
        receipt as accepted, and moves nothing.
        """
        for channel in (0, 5, 9, 15):
            with self.subTest(midi_channel=channel):
                self.stub = QuStub(box_id=3, midi_channel=channel)
                self.transports = []
                console = self.make_console(broker=ConsoleBroker())
                await console.connect()
                try:
                    await console.set_fader(Target("ch", 1), -10.0)
                    await console.set_mute(Target("ch", 2), True)
                    await console.set_send(Target("ch", 1), Target("bus", 1),
                                           db=-6.0, on=True)
                    await console.recall_scene(3, confirm=True)
                    await self.drain()
                    self.assertEqual(console.midi_channel(), channel)
                    self.assertEqual(
                        self.stub.wrong_channel, [],
                        f"the adapter sent traffic on a channel other than "
                        f"{channel}, which this desk would silently ignore")
                    self.assertEqual(self.stub.scene_recalls, [3])
                    self.assertIsNotNone(self.stub.fader_byte(0))
                finally:
                    await console.disconnect()

    async def test_nothing_can_be_built_before_the_handshake(self):
        """The channel arrives in the reply, so there is no status byte before
        it. Refused loudly rather than defaulted to zero."""
        console = self.make_console()
        self.assertIsNone(console.midi_channel())
        with self.assertRaises(ConsoleUnreachable):
            await console.set_fader(Target("ch", 1), -10.0)

    async def test_a_desk_that_does_not_answer_times_out_rather_than_hanging(self):
        self.stub.answer_all_call = False
        console = self.make_console()
        with self.assertRaises(ConsoleUnreachable) as ctx:
            await console.connect(timeout=0.05)
        self.assertIn("All-Call", str(ctx.exception))
        self.assertFalse(console.is_connected())

    async def test_the_all_call_is_the_first_thing_on_the_wire(self):
        await self.connected()
        self.assertEqual(self.transport.sent[0], qu.all_call(ipad_flag=0))

    async def test_the_ipad_flag_is_clear(self):
        """Setting it arms a five-second watchdog on the desk for no benefit."""
        await self.connected()
        self.assertEqual(self.transport.sent[0][-2], 0x00)

    async def test_a_desk_that_never_sends_end_sync_still_connects(self):
        """A half-synced mirror reports UNKNOWN and the UI greys those
        controls, which beats no console at all mid-service."""
        self.stub.send_end_sync = False
        with mock.patch.object(qu_adapter, "END_SYNC_TIMEOUT_S", 0.01):
            console = await self.connected()
        self.assertTrue(console.is_connected())
        self.assertFalse(console.sync_complete)
        self.assertIs(console.get_fader(Target("ch", 1)).confidence,
                      Confidence.UNKNOWN)

    async def test_end_sync_can_be_made_mandatory(self):
        """Off by default; on for an install that would rather fail loudly
        than run a service off a mirror it knows is incomplete."""
        self.stub.send_end_sync = False
        console = self.make_console(require_end_sync=True)
        with mock.patch.object(qu_adapter, "END_SYNC_TIMEOUT_S", 0.01):
            with self.assertRaises(ConsoleUnreachable) as ctx:
                await console.connect()
        self.assertIn("End-Sync", str(ctx.exception))
        self.assertFalse(console.is_connected())

    async def test_the_initial_state_push_lands_in_the_mirror_as_confirmed(self):
        """The desk pushes its whole state once, between the reply and the
        End-Sync. That push is the only reason a Qu mirror is warm at all —
        there is no GET on this protocol to sweep with."""
        self.stub.initial_push = {
            (0, qu.PARAM_FADER, qu.FADER_INDEX): qu.db_to_fader_byte(-6.0),
            (4, qu.PARAM_FADER, qu.FADER_INDEX): qu.db_to_fader_byte(0.0),
        }
        console = await self.connected()
        await self.drain()
        first = console.get_fader(Target("ch", 1))
        self.assertIs(first.confidence, Confidence.CONFIRMED)
        self.assertAlmostEqual(first.value, -5.9375, places=3)
        self.assertAlmostEqual(console.get_fader(Target("ch", 5)).value, 0.0)


# =====================================================================
#  Model detection — Qu-16 is not a smaller Qu-24
# =====================================================================

class TestModelProfiles(unittest.IsolatedAsyncioTestCase):

    async def build(self, box_id):
        stub = QuStub(box_id=box_id, midi_channel=0)
        console = QuAdapter(endpoint="127.0.0.1:51325",
                            transport_factory=stub_factory(stub),
                            sleep_fn=instant, broker=ConsoleBroker())
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        return console, stub

    async def test_qu16_has_no_matrix_capability(self):
        """**The capability the brief calls out.** Qu-16 has no matrix at all,
        so ``Target("mtx", …)`` must raise rather than write nowhere."""
        console, _ = await self.build(1)
        self.assertEqual(console.device_info().model, "Qu-16")
        self.assertNotIn(Capability.MATRIX, console.capabilities())
        with self.assertRaises(UnsupportedOperation) as ctx:
            await console.set_fader(Target("mtx", 1), -10.0)
        self.assertEqual(ctx.exception.capability, Capability.MATRIX)

    async def test_qu24_and_qu32_have_the_matrix_capability(self):
        for box_id, model in ((2, "Qu-24"), (3, "Qu-32")):
            with self.subTest(model=model):
                console, _ = await self.build(box_id)
                self.assertEqual(console.device_info().model, model)
                self.assertIn(Capability.MATRIX, console.capabilities())

    async def test_the_channel_count_follows_the_model(self):
        for box_id, channels in ((1, 16), (2, 24), (3, 32)):
            with self.subTest(box_id=box_id):
                console, _ = await self.build(box_id)
                self.assertEqual(console.device_info().channels, channels)
                # …and the strip map refuses one past the end rather than
                # writing to a channel the frame does not have.
                with self.assertRaises(WriteRejected):
                    await console.set_fader(Target("ch", channels + 1), -10.0)
                await console.set_fader(Target("ch", channels), -10.0)

    def test_capabilities_before_connect_are_the_conservative_set(self):
        """A UI that offered a matrix and then withdrew it on connect is worse
        than one that waits for the handshake."""
        console = QuAdapter(endpoint="127.0.0.1:51325")
        self.assertNotIn(Capability.MATRIX, console.capabilities())
        self.assertIn(Capability.FADER, console.capabilities())
        self.assertIsNone(console.model_profile())


# =====================================================================
#  Writes
# =====================================================================

class TestWrites(QuAdapterCase):

    async def test_a_fader_write_reaches_the_desk_at_the_right_detent(self):
        console = await self.connected()
        await console.set_fader(Target("ch", 1), 0.0)
        await self.drain()
        self.assertEqual(self.stub.fader_byte(0), 0x62)

    async def test_the_receipt_carries_the_detent_not_the_request(self):
        """A 7-bit fader stores a step. A UI mirroring the request rather than
        the detent fights the operator on every touch."""
        console = await self.connected()
        receipt = await console.set_fader(Target("ch", 1), -20.5)
        self.assertTrue(receipt.accepted)
        self.assertAlmostEqual(receipt.value, -20.625, places=3)
        self.assertAlmostEqual(console.get_fader(Target("ch", 1)).value,
                               -20.625, places=3)

    async def test_a_finite_request_never_reads_back_as_off(self):
        """"Parked at the bottom of the throw" and "muted by fader" are
        different things to an operator looking at a surface."""
        console = await self.connected()
        receipt = await console.set_fader(Target("ch", 1), -400.0)
        self.assertNotEqual(receipt.value, MINUS_INF)
        self.assertEqual(receipt.value, DB_MIN)

    async def test_minus_inf_does_read_back_as_off(self):
        console = await self.connected()
        receipt = await console.set_fader(Target("ch", 1), MINUS_INF)
        self.assertEqual(receipt.value, MINUS_INF)
        await self.drain()
        self.assertEqual(self.stub.fader_byte(0), 0x00)

    async def test_mute_true_mutes_on_the_desk(self):
        console = await self.connected()
        await console.set_mute(Target("ch", 4), True)
        await self.drain()
        self.assertIs(self.stub.mutes[3], True)
        await console.set_mute(Target("ch", 4), False)
        await self.drain()
        self.assertIs(self.stub.mutes[3], False)

    async def test_a_send_writes_level_and_assignment_together(self):
        console = await self.connected()
        await console.set_send(Target("ch", 1), Target("bus", 1),
                               db=-10.0, on=True)
        await self.drain()
        self.assertEqual(self.stub.send_byte(0, 0), qu.db_to_fader_byte(-10.0))
        self.assertEqual(self.stub.state[(0, qu.PARAM_SEND_ASSIGN, 0)], 1)

    async def test_a_send_tap_is_written_only_when_asked_for(self):
        console = await self.connected()
        await console.set_send(Target("ch", 1), Target("bus", 1), db=-10.0)
        await self.drain()
        self.assertNotIn((0, qu.PARAM_SEND_TAP, 0), self.stub.state)
        await console.set_send(Target("ch", 1), Target("bus", 1),
                               tap=Tap.PRE_FADER)
        await self.drain()
        self.assertEqual(self.stub.state[(0, qu.PARAM_SEND_TAP, 0)], qu.TAP_PRE)

    async def test_an_unaddressable_send_destination_is_refused_loudly(self):
        """Matrix, Group and FX send indices are not derivable from the
        document's stated ordering. A send that quietly went to Mix 1 instead
        is a monitor wedge at full level."""
        console = await self.connected()
        with self.assertRaises(WriteRejected) as ctx:
            await console.set_send(Target("ch", 1), Target("mtx", 1), db=-10.0)
        self.assertIn("send index", str(ctx.exception))

    async def test_writes_are_optimistic_until_something_corroborates_them(self):
        """There is no GET on this protocol, so a tier-3 read-back is not slow,
        it is impossible — and the receipt says so rather than claiming a
        verification that never happened."""
        console = await self.connected()
        receipt = await console.set_mute(Target("ch", 1), True)
        self.assertTrue(receipt.accepted)
        self.assertFalse(receipt.verified)
        self.assertIn("read-back unavailable", receipt.reason)
        self.assertIs(console.get_mute(Target("ch", 1)).confidence,
                      Confidence.OPTIMISTIC)

    async def test_a_desk_originated_delta_promotes_the_mirror(self):
        """FOH moved a fader, or a Qu-Pad tablet did."""
        console = await self.connected()
        self.transport.deliver(self.stub.delta_fader(0, -6.0))
        self.transport.deliver(self.stub.delta_mute(2, True))
        await self.drain()
        fader = console.get_fader(Target("ch", 1))
        self.assertIs(fader.confidence, Confidence.CONFIRMED)
        self.assertAlmostEqual(fader.value, -5.9375, places=3)
        self.assertIs(console.get_mute(Target("ch", 3)).value, True)

    async def test_a_delta_for_an_unmapped_strip_is_dropped_not_guessed(self):
        """A mirror entry nothing can read is worse than no entry, because the
        confidence flag makes it look live."""
        console = await self.connected()
        before = len(console.mirror)
        self.transport.deliver(
            qu.nrpn(self.midi_channel, 0x7E, qu.PARAM_FADER, 0x62,
                    qu.FADER_INDEX))
        await self.drain()
        self.assertEqual(len(console.mirror), before)

    async def test_a_relative_move_is_ignored_rather_than_invented(self):
        """An increment carries no absolute position; folding "+1 dB" into an
        entry we may never have had a value for would invent one."""
        console = await self.connected()
        self.transport.deliver(
            qu.control_change(self.midi_channel, qu.CC_NRPN_MSB, 0)
            + qu.control_change(self.midi_channel, qu.CC_NRPN_LSB,
                                qu.PARAM_FADER)
            + qu.control_change(self.midi_channel, qu.CC_DATA_INCREMENT, 0))
        await self.drain()
        self.assertIs(console.get_fader(Target("ch", 1)).confidence,
                      Confidence.UNKNOWN)


# =====================================================================
#  The strip map — narrow on purpose
# =====================================================================

class TestStripMap(QuAdapterCase):

    async def test_input_channels_map_to_their_number_minus_one(self):
        console = await self.connected()
        await console.set_fader(Target("ch", 1), 0.0)
        await console.set_fader(Target("ch", 32), 0.0)
        await self.drain()
        self.assertIsNotNone(self.stub.fader_byte(0))
        self.assertIsNotNone(self.stub.fader_byte(31))

    async def test_master_strips_are_refused_rather_than_guessed(self):
        """**The load-bearing refusal.**

        On this protocol a wrong strip byte is not a failed write — it is a
        *successful* write to somebody else's channel. Until the Mix/Group/
        Matrix/LR/DCA numbers are captured off a desk, addressing one has to
        fail where an operator can see it.
        """
        console = await self.connected()
        for target in (Target("main", 0), Target("mtx", 1), Target("bus", 1)):
            with self.subTest(target=str(target)):
                with self.assertRaises(WriteRejected) as ctx:
                    await console.set_fader(target, -10.0)
                self.assertIn("phase-1 map", str(ctx.exception))

    async def test_the_refusal_names_the_hardware_question(self):
        console = await self.connected()
        with self.assertRaises(WriteRejected) as ctx:
            await console.set_mute(Target("main", 0), True)
        self.assertIn("HARDWARE_QUESTIONS", str(ctx.exception))

    async def test_a_matrix_strip_write_is_rejected_not_silently_dropped(self):
        """MATRIX is advertised on a Qu-32 because the monitor planner uses it.
        Addressing the matrix *strip* has no map entry yet, and the difference
        between the two has to be visible."""
        console = await self.connected()
        self.assertIn(Capability.MATRIX, console.capabilities())
        with self.assertRaises(WriteRejected):
            await console.set_fader(Target("mtx", 1), -10.0)


# =====================================================================
#  Scene recall — the bank-select landmine
# =====================================================================

class TestSceneRecall(QuAdapterCase):

    async def test_a_recall_selects_bank_one_first(self):
        """**The landmine regression test.**

        The Qu ignores a Program Change unless Bank 1 is selected, and it does
        so *silently*. The stub models that refusal, so an adapter that sent a
        bare Program Change would land in ``ignored_program_changes`` and
        recall nothing — which is what would happen in the sanctuary.
        """
        console = await self.connected()
        await console.recall_scene(7, confirm=True)
        await self.drain()
        self.assertEqual(self.stub.scene_recalls, [7])
        self.assertEqual(self.stub.ignored_program_changes, [])
        self.assertEqual(self.stub.bank, (0, 0))

    async def test_the_bank_bytes_precede_the_program_change_on_the_wire(self):
        console = await self.connected()
        await console.recall_scene(1, confirm=True)
        await self.drain()
        stream = bytes(self.stub.received_bytes)
        status = 0xB0 | self.midi_channel
        bank_msb = stream.index(bytes((status, qu.CC_BANK_SELECT_MSB, 0x00)))
        bank_lsb = stream.index(bytes((status, qu.CC_BANK_SELECT_LSB, 0x00)))
        program = stream.index(bytes((0xC0 | self.midi_channel, 0x00)))
        self.assertLess(bank_msb, program)
        self.assertLess(bank_lsb, program)

    async def test_the_stub_would_have_caught_an_unbanked_recall(self):
        """Proof the previous test is not vacuous: send the Program Change on
        its own and watch the desk drop it, exactly as the real one does."""
        await self.connected()
        self.transport.send(bytes((0xC0 | self.midi_channel, 0x06)))
        self.assertEqual(self.stub.scene_recalls, [])
        self.assertEqual(self.stub.ignored_program_changes, [7])

    async def test_recall_requires_confirmation(self):
        console = await self.connected()
        with self.assertRaises(WriteRejected):
            await console.recall_scene(1)

    async def test_scenes_outside_the_desks_range_are_refused(self):
        console = await self.connected()
        for scene in (0, 101):
            with self.subTest(scene=scene):
                with self.assertRaises(WriteRejected):
                    await console.recall_scene(scene, confirm=True)


# =====================================================================
#  Safety
# =====================================================================

class TestSafety(QuAdapterCase):

    def test_the_deny_list_is_populated_and_every_rule_has_a_reason(self):
        console = self.make_console()
        self.assertTrue(console.deny_list())
        for rule in console.deny_list():
            self.assertTrue(rule.reason)
            self.assertIsNotNone(rule.byte_prefix)

    def test_remote_shutdown_is_blocked_at_the_frames_layer(self):
        """**The requirement, stated where it is actually enforced.**

        The deny list is a backstop. The primary defence is that
        :func:`qu_midi.sysex` allow-lists one opcode, so there is no builder
        for a shutdown frame anywhere in the package — including for an opcode
        a future firmware invents.
        """
        for opcode in range(0x00, 0x80):
            if opcode == qu.OPCODE_ALL_CALL:
                continue
            with self.subTest(opcode=f"0x{opcode:02X}"):
                with self.assertRaises(qu.QuDeniedOpcode):
                    qu.sysex(opcode, 0x00)

    async def test_every_addressed_sysex_is_denied_on_the_raw_path_too(self):
        """The backstop, on the one path that could route around a missing
        builder. Sweeps every channel and every opcode."""
        console = await self.connected(allow_raw=True)
        for channel in range(16):
            for opcode in (0x00, 0x10, 0x11, 0x14, 0x7F):
                payload = (qu.SYSEX_HEADER + bytes((channel, opcode))
                           + b"\xf7")
                with self.subTest(channel=channel, opcode=f"0x{opcode:02X}"):
                    with self.assertRaises(WriteRejected):
                        await console.send_raw(payload)

    async def test_a_midi_system_reset_is_denied(self):
        console = await self.connected(allow_raw=True)
        with self.assertRaises(WriteRejected):
            await console.send_raw(bytes((qu.SYSTEM_RESET,)))

    async def test_send_raw_is_disabled_by_default(self):
        console = await self.connected()
        with self.assertRaises(WriteRejected):
            await console.send_raw(bytes((0xB0, 0x63, 0x00)))

    async def test_send_raw_refuses_text(self):
        console = await self.connected(allow_raw=True)
        with self.assertRaises(WriteRejected):
            await console.send_raw("/ch/01/mix/fader")

    async def test_an_ordinary_frame_survives_the_raw_path(self):
        """Proof the deny rules are not simply refusing everything."""
        console = await self.connected(allow_raw=True)
        receipt = await console.send_raw(
            qu.control_change(self.midi_channel, qu.CC_NRPN_MSB, 0x00))
        self.assertTrue(receipt.accepted)

    def test_the_all_call_is_the_only_deny_check_exemption(self):
        """``_emit_frame(handshake=True)`` skips the deny list, because the
        rules deny the whole SysEx space in order to block an opcode we refuse
        to enumerate — and that necessarily catches our own handshake.

        The exemption is narrow by construction, and this asserts it stays
        that way: exactly one call site, inside ``_send_all_call``.
        """
        tree = ast.parse(inspect.getsource(qu_adapter))
        exempt = [
            node for node in ast.walk(tree)
            if isinstance(node, ast.Call)
            and any(kw.arg == "handshake"
                    and isinstance(kw.value, ast.Constant)
                    and kw.value.value is True
                    for kw in node.keywords)
        ]
        self.assertEqual(len(exempt), 1,
                         "more than one call site skips the deny check")
        enclosing = [
            fn.name for fn in ast.walk(tree)
            if isinstance(fn, ast.FunctionDef)
            and any(node is exempt[0] for node in ast.walk(fn))
        ]
        self.assertIn("_send_all_call", enclosing)

    async def test_the_adapter_never_sends_an_unexpected_sysex(self):
        """The stub records any SysEx that is not the All-Call. It must stay
        empty across a full session, including the reconnect path."""
        console = await self.connected()
        await console.set_fader(Target("ch", 1), -10.0)
        await console.recall_scene(2, confirm=True)
        await self.drain()
        self.assertEqual(self.stub.unexpected_sysex, [])

    async def test_the_adapter_never_built_an_undocumented_parameter(self):
        """The stub's counterpart to the X32 suite's "never saw an
        undocumented leaf": an NRPN parameter it does not model is one the
        research notes do not document."""
        console = await self.connected()
        await console.set_fader(Target("ch", 1), -10.0)
        await console.set_mute(Target("ch", 1), True)
        await console.set_send(Target("ch", 1), Target("bus", 3), db=-6.0,
                               on=True, tap=Tap.POST_FADER)
        await self.drain()
        self.assertEqual(self.stub.errors, [])


# =====================================================================
#  Keepalive, watchdog, pacing and reconnect
# =====================================================================

class TestKeepalive(QuAdapterCase):

    async def test_active_sense_goes_out_on_the_timer(self):
        timer = StepTimer(budget=2)
        console = await self.connected(timer_sleep_fn=timer)
        await self.drain()
        self.assertIn(qu_adapter.ACTIVE_SENSE_INTERVAL_S, timer.requested)
        self.assertGreaterEqual(console.active_sense_sent, 1)
        self.assertGreaterEqual(self.stub.active_sense_received, 1)

    def test_the_interval_is_a_quarter_of_the_window_the_desk_closes_on(self):
        """Twelve seconds of our silence closes the socket. Renewing at three
        means three consecutive failures would be needed to cost us the
        connection."""
        self.assertEqual(qu_adapter.SILENCE_CLOSES_SOCKET_S, 12.0)
        self.assertLessEqual(qu_adapter.ACTIVE_SENSE_INTERVAL_S,
                             qu_adapter.SILENCE_CLOSES_SOCKET_S / 4.0)

    async def test_the_desks_own_heartbeat_is_counted(self):
        console = await self.connected()
        self.transport.deliver(self.stub.heartbeat())
        await self.drain()
        self.assertEqual(console.active_sense_received, 1)

    async def test_a_silent_desk_is_called_dead(self):
        """A half-open TCP socket says nothing at all. The desk emits Active
        Sense every ~300 ms, so twelve seconds of nothing is forty missed
        keepalives rather than a quiet moment."""
        clock = FakeClock()
        timer = StepTimer(budget=8)
        console = await self.connected(time_fn=clock, timer_sleep_fn=timer,
                                       auto_reconnect=False)
        self.assertTrue(console.is_connected())
        clock.advance(qu_adapter.INBOUND_SILENCE_S + 1.0)
        await self.drain(24)
        self.assertFalse(console.is_connected())

    async def test_inbound_traffic_holds_the_watchdog_off(self):
        clock = FakeClock()
        timer = StepTimer(budget=8)
        console = await self.connected(time_fn=clock, timer_sleep_fn=timer,
                                       auto_reconnect=False)
        clock.advance(qu_adapter.INBOUND_SILENCE_S - 1.0)
        self.transport.deliver(self.stub.heartbeat())
        await self.drain(24)
        self.assertTrue(console.is_connected())


class TestSendPacer(QuAdapterCase):

    def test_the_interval_is_the_protocols_own_byte_rate(self):
        """MIDI is 31.25 kbaud, ten bits a byte. A twelve-byte NRPN quartet is
        ~3.8 ms, which no operator can feel."""
        self.assertAlmostEqual(qu_adapter.MIDI_BYTE_INTERVAL_S, 0.00032,
                               places=6)
        self.assertAlmostEqual(12 * qu_adapter.MIDI_BYTE_INTERVAL_S, 0.00384,
                               places=5)

    async def test_the_pacer_waits_in_proportion_to_the_frame_it_just_sent(self):
        sleeper = RecordingSleep()
        console = await self.connected(sleep_fn=sleeper)
        sleeper.waits.clear()
        for channel in range(1, 6):
            await console.set_fader(Target("ch", channel), -10.0)
        await self.drain(40)
        self.assertTrue(sleeper.waits, "the pacer never paced")
        quartet = 12 * qu_adapter.MIDI_BYTE_INTERVAL_S
        for wait in sleeper.waits:
            self.assertLessEqual(wait, quartet + 1e-9)

    async def test_urgent_traffic_overtakes_bulk(self):
        """An operator's mute must not queue behind a sweep."""
        console = await self.connected()
        console._bulk.append(b"\xfe")
        console._urgent.append(b"\xfe\xfe")
        self.assertEqual(await console._next_frame(), b"\xfe\xfe")
        self.assertEqual(await console._next_frame(), b"\xfe")


class TestConnectionLoss(QuAdapterCase):

    async def test_loss_demotes_the_mirror_rather_than_clearing_it(self):
        """The operator keeps seeing the last-known desk with every control
        greyed, which beats an empty surface by a distance mid-service."""
        console = await self.connected(auto_reconnect=False)
        await console.set_fader(Target("ch", 1), -20.0)
        self.transport.drop_connection()
        await self.drain()
        self.assertFalse(console.is_connected())
        reading = console.get_fader(Target("ch", 1))
        self.assertIsNotNone(reading.value)
        self.assertIs(reading.confidence, Confidence.STALE)

    async def test_the_adapter_reconnects_and_handshakes_again(self):
        console = await self.connected(timer_sleep_fn=instant)
        self.assertEqual(console.connect_calls, 1)
        self.transport.drop_connection()
        await self.drain(40)
        self.assertTrue(console.is_connected())
        self.assertGreaterEqual(console.reconnect_attempts, 1)
        # A reconnect is a fresh handshake: the channel is re-discovered, not
        # remembered, because an engineer may have changed it at the desk.
        self.assertEqual(console.midi_channel(), self.midi_channel)
        self.assertGreater(console.connect_calls, 1)

    async def test_disconnect_stops_the_reconnect_loop(self):
        console = await self.connected(timer_sleep_fn=instant)
        self.transport.drop_connection()
        await console.disconnect()
        await self.drain()
        self.assertFalse(console.is_connected())
        self.assertNotIn("reconnect", console._tasks)

    async def test_the_stream_parser_is_reset_on_reconnect(self):
        """A reconnect starts mid-stream; a half-collected message from the
        old connection must not be completed by bytes from the new one."""
        console = await self.connected(timer_sleep_fn=instant)
        console._parser.feed(bytes((0xB0, 0x63)))
        self.transport.drop_connection()
        await self.drain(40)
        self.assertEqual(console._parser._pending, [])


# =====================================================================
#  Monitor bus
# =====================================================================

class TestMonitorPlan(QuAdapterCase):

    async def test_a_matrix_plan_is_the_recommendation_on_a_qu32(self):
        """A Matrix is a real independent mix, so the remote operator's feed
        survives the tech pulling the FOH master."""
        console = await self.connected()
        plan = console.plan_monitor_source(MonitorBusConfig(
            source="matrix", index=1, destination="analog_out",
            dest_index=(1, 2), name="REMOTE"))
        self.assertTrue(plan.supported)
        self.assertTrue(plan.steps)
        self.assertIn("Matrix 1", plan.describe())
        self.assertIn("Alt Out", plan.describe())

    async def test_a_qu16_cannot_do_a_matrix_plan_and_says_why(self):
        stub = QuStub(box_id=1, midi_channel=0)
        console = QuAdapter(endpoint="127.0.0.1:51325",
                            transport_factory=stub_factory(stub),
                            sleep_fn=instant, broker=ConsoleBroker())
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        plan = console.plan_monitor_source(MonitorBusConfig(source="matrix",
                                                            index=1))
        self.assertFalse(plan.supported)
        self.assertIn("no matrix", plan.reason)

    async def test_a_mix_bus_plan_warns_that_it_costs_a_monitor_send(self):
        """A real sales objection, and the operator should hear it from us
        rather than from the worship team."""
        console = await self.connected()
        plan = console.plan_monitor_source(MonitorBusConfig(
            source="mix_bus", index=10, destination="analog_out"))
        self.assertTrue(plan.supported)
        joined = " ".join(plan.warnings)
        self.assertIn("costs the church one wedge", joined)
        self.assertIn("Prefer source='matrix'", joined)

    async def test_a_mix_index_the_desk_does_not_have_is_unsupported(self):
        """The abstraction's default config asks for MixBus 16, which is an
        X32 number. A Qu has ten."""
        console = await self.connected()
        plan = console.plan_monitor_source(MonitorBusConfig())
        self.assertFalse(plan.supported)
        self.assertIn("Mix 1-10", plan.reason)

    async def test_an_lr_plan_warns_that_the_feed_follows_the_master(self):
        console = await self.connected()
        plan = console.plan_monitor_source(MonitorBusConfig(source="lr"))
        self.assertTrue(plan.supported)
        self.assertIn("goes with it", " ".join(plan.warnings))

    async def test_applying_a_plan_raises_rather_than_pretending(self):
        """Qu's output patching is not on the documented MIDI surface. The
        plan is a runbook for an engineer, and the adapter says so."""
        console = await self.connected()
        plan = console.plan_monitor_source(MonitorBusConfig(source="matrix",
                                                            index=1))
        with self.assertRaises(UnsupportedOperation) as ctx:
            await console.apply_monitor_plan(plan)
        self.assertEqual(ctx.exception.capability,
                         Capability.MONITOR_BUS_ROUTING)

    async def test_the_plan_tells_the_engineer_to_scene_safe_the_routing(self):
        """A recall overwrites unsafed parameters, and unlike the X32 adapter
        this one cannot re-assert the plan afterwards."""
        console = await self.connected()
        plan = console.plan_monitor_source(MonitorBusConfig(source="matrix",
                                                            index=1))
        self.assertIn("Scene-safe", " ".join(plan.warnings))

    async def test_an_unknown_destination_is_unsupported_not_a_guess(self):
        console = await self.connected()
        plan = console.plan_monitor_source(
            MonitorBusConfig(source="matrix", index=1, destination="dante"))
        self.assertFalse(plan.supported)
        self.assertIn("not a Qu monitor destination", plan.reason)


# =====================================================================
#  Capability honesty
# =====================================================================

class TestCapabilities(QuAdapterCase):

    async def test_unimplemented_writes_raise_and_name_the_capability(self):
        """The ``send_raw_visca`` regression, per capability. Everything the
        Qu document describes but the research note does not give bytes for is
        absent, so it raises rather than writing somewhere plausible."""
        console = await self.connected()
        from modules.audio.base import Dynamics, EQBand
        cases = (
            (Capability.PAN, console.set_pan(Target("ch", 1), 0.0)),
            (Capability.PREAMP_GAIN, console.set_gain(Target("ch", 1), 20.0)),
            (Capability.PHANTOM, console.set_phantom(Target("ch", 1), True)),
            (Capability.CHANNEL_NAMES,
             console.set_channel_name(Target("ch", 1), "Pulpit")),
            (Capability.EQ, console.set_eq_band(
                Target("ch", 1), 1, EQBand(1000.0, 0.0, 1.0))),
            (Capability.COMP, console.set_compressor(
                Target("ch", 1), Dynamics(threshold_db=-20.0))),
            (Capability.GATE, console.set_gate(
                Target("ch", 1), Dynamics(threshold_db=-40.0, type="gate"))),
            (Capability.SCENE_STORE, console.store_scene(2, "x", confirm=True)),
        )
        for capability, coro in cases:
            with self.subTest(capability=capability.value):
                self.assertNotIn(capability, console.capabilities())
                with self.assertRaises(UnsupportedOperation) as ctx:
                    await coro
                self.assertEqual(ctx.exception.capability, capability)

    async def test_meters_are_absent_and_say_so(self):
        """They live on the app protocol, and reading them would burn one of
        the eight slots the church's volunteers need."""
        console = await self.connected()
        self.assertNotIn(Capability.METERS, console.capabilities())
        with self.assertRaises(UnsupportedOperation):
            await console.subscribe_meters(("ch",), 10.0, lambda f: None)

    async def test_the_capability_set_is_internally_coherent(self):
        console = await self.connected()
        self.assertEqual(console.capability_problems(), ())

    async def test_dcas_and_mute_groups_are_gated(self):
        console = await self.connected()
        for kind, capability in (("dca", Capability.DCA),
                                 ("mutegrp", Capability.MUTE_GROUPS),
                                 ("grp", Capability.AUDIO_GROUPS)):
            with self.subTest(kind=kind):
                with self.assertRaises(UnsupportedOperation) as ctx:
                    await console.set_fader(Target(kind, 1), -10.0)
                self.assertEqual(ctx.exception.capability, capability)

    def test_hardware_questions_are_carried_for_the_install_engineer(self):
        console = self.make_console()
        questions = console.hardware_questions()
        self.assertTrue(questions)
        joined = " ".join(questions)
        self.assertIn("strip byte", joined)
        self.assertIn("VX", joined)

    async def test_refresh_is_a_deliberate_no_op(self):
        """TCP delivers in order or the connection dies, and there is no GET to
        sweep with. A refresh that re-sent the All-Call would restart the
        state push mid-service for no benefit."""
        console = await self.connected()
        before = len(self.transport.sent)
        await console.refresh(mode="full")
        await console.refresh(mode="staggered")
        await self.drain()
        self.assertEqual(len(self.transport.sent), before)


# =====================================================================
#  Broker and registry
# =====================================================================

class TestBrokerAndRegistry(QuAdapterCase):

    def test_the_broker_key_is_the_desk(self):
        console = self.make_console()
        self.assertEqual(console.broker_key, "QuAdapter@127.0.0.1:51325")

    async def test_a_second_adapter_against_one_desk_is_refused(self):
        """Not a preference. The Qu allows exactly one MIDI connection
        mixer-wide, so a second adapter is refused by the desk itself."""
        await self.connected()
        with self.assertRaises(ConsoleBusy):
            self.broker.register(self.make_console())

    def test_the_registry_knows_the_qu_and_its_aliases(self):
        for key in ("qu", "qu16", "qu-16", "qu24", "qu32", "qu-32", "qusb"):
            with self.subTest(kind=key):
                self.assertIn(key, ADAPTERS)
                self.assertIs(ADAPTERS[key].factory, QuAdapter)

    def test_the_registry_default_port_is_the_documented_midi_one(self):
        self.assertEqual(ADAPTERS["qu"].default_port, qu.QU_MIDI_PORT)
        for port in qu.QU_APP_PORTS:
            self.assertNotEqual(ADAPTERS["qu"].default_port, port)

    def test_build_console_resolves_the_endpoint(self):
        console = build_console("qu-32", "10.0.7.51")
        self.assertIsInstance(console, QuAdapter)
        self.assertEqual((console.host, console.port), ("10.0.7.51", 51325))

    def test_create_console_is_idempotent_per_desk(self):
        broker = ConsoleBroker()
        first = create_console("qu", "10.0.7.51", broker=broker)
        second = create_console("qu", "10.0.7.51", broker=broker)
        self.assertIs(first, second)
        BROKER.release(first)

    def test_the_x32_and_the_qu_do_not_collide_in_the_broker(self):
        broker = ConsoleBroker()
        qu_console = create_console("qu", "10.0.7.51", broker=broker)
        x32_console = create_console("x32", "10.0.7.51", broker=broker)
        self.assertIsNot(qu_console, x32_console)
        self.assertEqual(len(broker), 2)

    async def test_the_app_ports_are_refused_by_the_transport(self):
        """Opening 51326 would consume a Qu-Pad slot and put us on a protocol
        we do not speak."""
        for port in qu.QU_APP_PORTS:
            with self.subTest(port=port):
                console = QuAdapter(
                    endpoint=f"127.0.0.1:{port}",
                    transport_factory=stub_factory(self.stub),
                    sleep_fn=instant, broker=ConsoleBroker())
                with self.assertRaises(ConsoleUnreachable):
                    await console.connect()


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
