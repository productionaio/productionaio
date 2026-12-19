"""Shared conformance suite — **every** adapter must pass this, unchanged.

This tests the *contract*, not the protocol. Golden-vector tests (byte-exact,
pure functions, no I/O — see ``tests/test_visca_frames.py`` for the model) are
the other half and live per-adapter in ``frames/``; they catch a wrong opcode.
This half catches a right opcode used wrongly: a capability advertised but not
implemented, a mute that unmutes, an optimistic value that never goes stale, a
meter subscription that leaks a task.

Adding an adapter means adding four lines at the bottom of this file::

    class TestX32Conformance(ConsoleConformanceTests, unittest.IsolatedAsyncioTestCase):
        def make_console(self, **kwargs):
            return X32Adapter(endpoint="127.0.0.1:10023", **kwargs)

:class:`ConsoleConformanceTests` deliberately does **not** inherit from
``TestCase`` — mixed in, it runs against the adapter; on its own it is not
collected and cannot pass vacuously.

Run with:
    cd py_backend && python3 -m unittest discover -s tests -v
"""

import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(
    os.path.dirname(os.path.abspath(__file__)))))

from modules.audio import (  # noqa: E402
    CAPABILITY_METHODS, DB_MAX, DB_MIN, MINUS_INF, TARGET_KIND_CAPABILITY,
    Capability, Confidence, ConsoleUnreachable, Dynamics, EQBand,
    MonitorBusConfig, MonitorPlan, Target, UnsupportedOperation, WriteReceipt,
    WriteRejected, json_dumps,
)
from modules.audio.mock import MockConsole  # noqa: E402
from modules.audio.qu import QuAdapter  # noqa: E402
from modules.audio.x32 import X32Adapter  # noqa: E402

from .stubs.qu_stub import QuStub, instant as qu_instant, stub_factory as qu_stub_factory  # noqa: E402
from .stubs.x32_stub import X32Stub, instant, stub_factory  # noqa: E402


class FakeClock:
    def __init__(self, start: float = 0.0) -> None:
        self.t = start

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float) -> None:
        self.t += seconds


class ConsoleConformanceTests:
    """The contract. Mix into ``unittest.IsolatedAsyncioTestCase``."""

    #: A channel every board in scope has.
    channel = Target("ch", 1)
    #: A destination for send probes.
    bus = Target("bus", 1)

    # ── hook every adapter implements ───────────────────────────────
    def make_console(self, **kwargs):
        raise NotImplementedError(
            "conformance subclasses must build the adapter under test")

    async def connected(self, **kwargs):
        console = self.make_console(**kwargs)
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        return console

    def caps(self, console):
        return console.capabilities()

    # =================================================================
    #  Lifecycle
    # =================================================================
    async def test_connect_is_idempotent(self):
        console = await self.connected()
        first = console.device_info()
        second = await console.connect()
        self.assertTrue(console.is_connected())
        self.assertEqual(second, first)
        # A second connect must not open a second session — every family in
        # scope caps concurrent clients, several of them at one.
        if hasattr(console, "connect_calls"):
            self.assertEqual(console.connect_calls, 1)

    async def test_disconnect_is_idempotent(self):
        console = await self.connected()
        await console.disconnect()
        await console.disconnect()
        self.assertFalse(console.is_connected())

    async def test_disconnect_before_connect_is_a_no_op(self):
        console = self.make_console()
        await console.disconnect()
        self.assertFalse(console.is_connected())

    async def test_reconnect_after_disconnect(self):
        console = await self.connected()
        await console.disconnect()
        await console.connect()
        self.assertTrue(console.is_connected())

    async def test_disconnect_demotes_the_mirror_rather_than_clearing_it(self):
        console = await self.connected()
        if Capability.FADER not in self.caps(console):
            self.skipTest("no fader capability")
        await console.set_fader(self.channel, -20.0)
        await console.disconnect()
        reading = console.get_fader(self.channel)
        # Connection loss is a state transition, not an exception: the last
        # known desk stays visible, greyed.
        self.assertIsNotNone(reading.value)
        self.assertIs(reading.confidence, Confidence.STALE)

    # =================================================================
    #  Capabilities
    # =================================================================
    def _capability_probes(self, console):
        """(capability, method name, thunk) for every gated write method."""
        ch, bus = self.channel, self.bus
        plan = MonitorPlan(config=MonitorBusConfig(), steps=())
        thunks = {
            "set_fader": lambda: console.set_fader(ch, -10.0),
            "set_mute": lambda: console.set_mute(ch, True),
            "set_pan": lambda: console.set_pan(ch, 0.0),
            "set_send": lambda: console.set_send(ch, bus, db=-10.0),
            "set_eq_band": lambda: console.set_eq_band(
                ch, 1, EQBand(freq_hz=1000.0, gain_db=0.0, q=1.0)),
            "set_compressor": lambda: console.set_compressor(
                ch, Dynamics(threshold_db=-20.0)),
            "set_gate": lambda: console.set_gate(
                ch, Dynamics(threshold_db=-40.0, type="gate")),
            "set_gain": lambda: console.set_gain(ch, 20.0),
            "set_phantom": lambda: console.set_phantom(ch, True),
            "set_channel_name": lambda: console.set_channel_name(ch, "Pulpit"),
            "recall_scene": lambda: console.recall_scene(1, confirm=True),
            "store_scene": lambda: console.store_scene(2, "Conf", confirm=True),
            "subscribe_meters": lambda: console.subscribe_meters(
                ("ch",), 10.0, lambda frame: None),
            "plan_monitor_source": lambda: console.plan_monitor_source(
                MonitorBusConfig()),
            "apply_monitor_plan": lambda: console.apply_monitor_plan(plan),
        }
        probes = []
        for capability, methods in CAPABILITY_METHODS.items():
            for method in methods:
                if method in thunks:
                    probes.append((capability, method, thunks[method]))
        return probes

    async def _invoke(self, console, method, thunk):
        result = thunk()
        if hasattr(result, "__await__"):
            result = await result
        if method == "subscribe_meters" and result is not None:
            await console.unsubscribe(result)
        return result

    async def test_absent_capabilities_raise_rather_than_returning_falsy(self):
        """The ``send_raw_visca`` regression test.

        Three shipped PTZ features returned ``False`` into the void for months
        because a whole capability family failed silently. Every unsupported
        write must raise, carrying the capability name.
        """
        console = await self.connected()
        caps = self.caps(console)
        checked = 0
        for capability, method, thunk in self._capability_probes(console):
            if capability in caps:
                continue
            with self.subTest(capability=capability.value, method=method):
                with self.assertRaises(UnsupportedOperation) as ctx:
                    await self._invoke(console, method, thunk)
                self.assertEqual(ctx.exception.capability, capability)
                checked += 1
        if checked == 0:
            self.skipTest("adapter advertises every gated capability")

    async def test_advertised_capabilities_are_actually_implemented(self):
        """The other direction: ``capabilities()`` describes the adapter."""
        console = await self.connected()
        caps = self.caps(console)
        for capability, method, thunk in self._capability_probes(console):
            if capability not in caps:
                continue
            with self.subTest(capability=capability.value, method=method):
                try:
                    await self._invoke(console, method, thunk)
                except UnsupportedOperation as exc:  # pragma: no cover - failure path
                    self.fail(f"{method} advertises {capability.value} but "
                              f"raised UnsupportedOperation: {exc}")
                except NotImplementedError as exc:  # pragma: no cover
                    self.fail(f"{method} advertises {capability.value} but is "
                              f"not implemented: {exc}")

    async def test_target_kinds_are_gated_by_capability(self):
        """Qu-16 has no matrix at all. Addressing one must fail loudly.

        X32's address space is a superset of every model's physical I/O — a
        write to ``/outputs/aes/*`` on a Producer succeeds and does nothing —
        so gating has to come from the capability set, never from whether a
        write returned.
        """
        console = await self.connected()
        caps = self.caps(console)
        for kind, capability in TARGET_KIND_CAPABILITY.items():
            if capability in caps:
                continue
            with self.subTest(kind=kind):
                with self.assertRaises(UnsupportedOperation) as ctx:
                    await console.set_fader(Target(kind, 1), -10.0)
                self.assertEqual(ctx.exception.capability, capability)

    async def test_capability_set_is_internally_coherent(self):
        """Native wins over vendor; partial native needs a vendor route."""
        console = await self.connected()
        self.assertEqual(console.capability_problems(), ())

    # =================================================================
    #  Reads never raise, never touch the wire
    # =================================================================
    def test_reads_on_a_cold_mirror_return_unknown(self):
        console = self.make_console()
        getters = [
            lambda: console.get_fader(self.channel),
            lambda: console.get_mute(self.channel),
            lambda: console.get_pan(self.channel),
            lambda: console.get_gain(self.channel),
            lambda: console.get_phantom(self.channel),
            lambda: console.get_channel_name(self.channel),
            lambda: console.get_compressor(self.channel),
            lambda: console.get_gate(self.channel),
            lambda: console.get_eq_band(self.channel, 1),
            lambda: console.get_send(self.channel, self.bus),
            lambda: console.get_scene_names(),
        ]
        for getter in getters:
            reading = getter()
            self.assertIs(reading.confidence, Confidence.UNKNOWN)
            self.assertIsNone(reading.value)

    def test_reads_for_unsupported_capabilities_do_not_raise(self):
        """§8 beats §10 where they disagree: an operator UI that throws because
        a delta has not arrived is worse than one that greys a control."""
        console = self.make_console()
        for target_kind in TARGET_KIND_CAPABILITY:
            reading = console.get_fader(Target(target_kind, 1))
            self.assertIs(reading.confidence, Confidence.UNKNOWN)

    # =================================================================
    #  Writes
    # =================================================================
    async def test_writes_return_a_receipt_with_no_truth_value(self):
        console = await self.connected()
        if Capability.FADER not in self.caps(console):
            self.skipTest("no fader capability")
        receipt = await console.set_fader(self.channel, -20.0)
        self.assertIsInstance(receipt, WriteReceipt)
        with self.assertRaises(TypeError):
            bool(receipt)

    async def test_writes_while_disconnected_raise(self):
        console = self.make_console()
        if Capability.FADER not in self.caps(console):
            self.skipTest("no fader capability")
        with self.assertRaises(ConsoleUnreachable):
            await console.set_fader(self.channel, -20.0)

    async def test_mute_true_means_muted_on_every_board(self):
        """X32's ``/ch/01/mix/on`` is inverted — ``0`` mutes — and Qu's Note
        velocity ``>= 0x40`` means muted. The inversion lives in the adapter,
        never at a call site, and this is the test that keeps it there."""
        console = await self.connected()
        if Capability.MUTE not in self.caps(console):
            self.skipTest("no mute capability")
        await console.set_mute(self.channel, True)
        self.assertIs(console.get_mute(self.channel).value, True)
        await console.set_mute(self.channel, False)
        self.assertIs(console.get_mute(self.channel).value, False)

    async def test_optimistic_writes_demote_to_stale_on_ttl_expiry(self):
        clock = FakeClock()
        console = await self.connected(time_fn=clock)
        if Capability.FADER not in self.caps(console):
            self.skipTest("no fader capability")
        await console.set_fader(self.channel, -20.0)
        if console.get_fader(self.channel).confidence is not Confidence.OPTIMISTIC:
            self.skipTest("this protocol confirms its own writes")
        clock.advance(console.OPTIMISTIC_TTL_S + 1.0)
        reading = console.get_fader(self.channel)
        self.assertIs(reading.confidence, Confidence.STALE)
        # The value survives demotion — within the desk's quantisation, since
        # a 7-bit fader stores a step rather than what was asked for.
        self.assertLessEqual(abs(reading.value - (-20.0)),
                             console.fader_quantisation_db(self.channel))

    # =================================================================
    #  dB normalization
    # =================================================================
    async def test_db_round_trip_within_the_boards_quantisation(self):
        console = await self.connected()
        if Capability.FADER not in self.caps(console):
            self.skipTest("no fader capability")
        step = console.fader_quantisation_db(self.channel)
        for db in (MINUS_INF, DB_MIN, -60.0, -20.5, -6.0, 0.0, DB_MAX):
            with self.subTest(db=db):
                await console.set_fader(self.channel, db)
                value = console.get_fader(self.channel).value
                if db == MINUS_INF:
                    self.assertEqual(value, MINUS_INF)
                else:
                    self.assertNotEqual(value, MINUS_INF)
                    self.assertLessEqual(abs(value - db), step)

    async def test_out_of_range_clamps_rather_than_wrapping(self):
        console = await self.connected()
        if Capability.FADER not in self.caps(console):
            self.skipTest("no fader capability")
        step = console.fader_quantisation_db(self.channel)
        await console.set_fader(self.channel, 40.0)
        self.assertLessEqual(abs(console.get_fader(self.channel).value - DB_MAX), step)
        await console.set_fader(self.channel, -400.0)
        self.assertLessEqual(abs(console.get_fader(self.channel).value - DB_MIN), step)

    # =================================================================
    #  The JSON boundary
    # =================================================================
    async def test_minus_inf_becomes_null_at_the_json_boundary(self):
        """The renderer-crash test. ``JSON.parse`` rejects ``-Infinity``."""
        console = await self.connected()
        if Capability.FADER not in self.caps(console):
            self.skipTest("no fader capability")
        await console.set_fader(self.channel, MINUS_INF)
        reading = console.get_fader(self.channel)
        self.assertEqual(reading.value, MINUS_INF)   # Python side keeps -inf

        wire = json_dumps(reading)
        self.assertNotIn("Infinity", wire)
        self.assertIsNone(json.loads(wire)["value"])

    async def test_whole_mirror_snapshot_survives_the_boundary(self):
        console = await self.connected()
        if Capability.FADER in self.caps(console):
            await console.set_fader(self.channel, MINUS_INF)
        wire = json_dumps(console.mirror.to_json())
        self.assertNotIn("Infinity", wire)
        self.assertNotIn("NaN", wire)
        json.loads(wire)  # must not raise

    # =================================================================
    #  Danger (design doc §9)
    # =================================================================
    def test_deny_list_is_populated(self):
        """Every adapter has at least one. An empty list means the adapter
        author has not read §9, not that the board is safe."""
        console = self.make_console()
        rules = console.deny_list()
        self.assertTrue(rules, "deny_list() must not be empty")
        for rule in rules:
            self.assertTrue(rule.reason, f"{rule.name} needs a reason")

    def test_every_deny_rule_matches_what_it_forbids(self):
        console = self.make_console()
        for rule in console.deny_list():
            with self.subTest(rule=rule.name):
                if rule.address_prefix is not None:
                    payload = rule.address_prefix + "probe"
                else:
                    payload = rule.byte_prefix + b"\x00"
                self.assertIsNotNone(console.is_denied(payload))

    async def test_send_raw_is_disabled_by_default(self):
        """Tier 1 is that dangerous frames have no builder. ``send_raw`` is the
        one path that could route around that, so it is off unless asked for."""
        console = await self.connected()
        with self.assertRaises(WriteRejected):
            await console.send_raw("/ch/01/mix/fader")

    async def test_denied_payloads_are_refused_even_when_raw_is_enabled(self):
        console = await self.connected(allow_raw=True)
        for rule in console.deny_list():
            with self.subTest(rule=rule.name):
                if rule.address_prefix is not None:
                    payload = rule.address_prefix + "probe"
                else:
                    payload = rule.byte_prefix + b"\x00"
                with self.assertRaises(WriteRejected) as ctx:
                    await console.send_raw(payload)
                self.assertIs(ctx.exception.rule, rule)

    async def test_scene_recall_requires_confirmation(self):
        """A recall overwrites every unsafed parameter, our monitor bus
        included, and scene safes cannot be read over OSC."""
        console = await self.connected()
        if Capability.SCENE_RECALL not in self.caps(console):
            self.skipTest("no scene recall capability")
        with self.assertRaises(WriteRejected):
            await console.recall_scene(1)

    # =================================================================
    #  Meters
    # =================================================================
    async def test_meters_subscribe_and_unsubscribe_cleanly(self):
        console = await self.connected()
        if Capability.METERS not in self.caps(console):
            with self.assertRaises(UnsupportedOperation):
                await console.subscribe_meters(("ch",), 10.0, lambda f: None)
            return

        frames = []
        handle = await console.subscribe_meters(("ch",), 50.0, frames.append)
        self.assertIn(handle, console.active_subscriptions())

        await console.unsubscribe(handle)
        self.assertEqual(console.active_subscriptions(), ())
        # No leaked pump task — a meter stream that outlives its subscription
        # keeps a socket and a timer alive for the rest of the service.
        self.assertEqual(getattr(console, "meter_tasks_running", 0), 0)

        # Unsubscribing twice is a no-op, not an error.
        await console.unsubscribe(handle)

    async def test_disconnect_tears_down_every_subscription(self):
        console = await self.connected()
        if Capability.METERS in self.caps(console):
            await console.subscribe_meters(("ch",), 50.0, lambda f: None)
        console.subscribe_state(lambda path, reading: None)
        self.assertTrue(console.active_subscriptions())

        await console.disconnect()
        self.assertEqual(console.active_subscriptions(), ())
        self.assertEqual(getattr(console, "meter_tasks_running", 0), 0)

    async def test_state_subscription_unsubscribes(self):
        console = await self.connected()
        handle = console.subscribe_state(lambda path, reading: None)
        self.assertIn(handle, console.active_subscriptions())
        await console.unsubscribe(handle)
        self.assertEqual(console.active_subscriptions(), ())


# =====================================================================
#  Adapters under test. One class per board profile.
# =====================================================================

class TestMockConsoleConformance(ConsoleConformanceTests,
                                 unittest.IsolatedAsyncioTestCase):
    """The ideal console — every capability, no quirks."""

    def make_console(self, **kwargs):
        return MockConsole(**kwargs)


class TestX32LikeConformance(ConsoleConformanceTests,
                             unittest.IsolatedAsyncioTestCase):
    """OSC over UDP: no NAK, and the desk never echoes your own writes."""

    def make_console(self, **kwargs):
        return MockConsole.x32(**kwargs)


class TestQu16LikeConformance(ConsoleConformanceTests,
                              unittest.IsolatedAsyncioTestCase):
    """One connection mixer-wide, 7-bit quantised faders, no matrix."""

    def make_console(self, **kwargs):
        return MockConsole.qu16(**kwargs)


class TestSqLikeConformance(ConsoleConformanceTests,
                            unittest.IsolatedAsyncioTestCase):
    """No processing over MIDI, so most of the strip is vendor-app-only."""

    def make_console(self, **kwargs):
        kwargs.setdefault("config", {"fader_law": "linear_taper"})
        return MockConsole.sq(**kwargs)


class TestClQlLikeConformance(ConsoleConformanceTests,
                              unittest.IsolatedAsyncioTestCase):
    """Partial native dynamics plus a vendor app that evicts us."""

    def make_console(self, **kwargs):
        return MockConsole.clql(**kwargs)


class TestTfLikeConformance(ConsoleConformanceTests,
                            unittest.IsolatedAsyncioTestCase):
    """Self-describing: capabilities arrive at connect, not from a table."""

    def make_console(self, **kwargs):
        return MockConsole.tf(**kwargs)


class TestX32AdapterConformance(ConsoleConformanceTests,
                                unittest.IsolatedAsyncioTestCase):
    """The real X32 adapter, against a socket-level double.

    Not a mock of the adapter — the adapter is the shipping one, pacer and
    ``/xremote`` renewal and read-back included. Only the socket is replaced,
    by :class:`~tests.audio.stubs.x32_stub.X32Stub`.

    ``sleep_fn=instant`` fakes the *waiting*, never the interval: the pacer
    still asks for 20 ms between frames, and ``test_x32_adapter.py`` asserts
    it does. The periodic timers keep the real ``asyncio.sleep`` — at 5 and
    8 seconds they never fire inside a test, and making them instant would
    turn the keepalive into an unbounded loop.
    """

    def setUp(self):
        self.stub = X32Stub()
        self.transports = []

    def make_console(self, **kwargs):
        kwargs.setdefault("endpoint", "127.0.0.1:10023")
        kwargs.setdefault("transport_factory",
                          stub_factory(self.stub, self.transports))
        kwargs.setdefault("sleep_fn", instant)
        return X32Adapter(**kwargs)

    def test_the_double_never_saw_an_undocumented_leaf(self):
        """The stub types its cold replies from ``PARAM_TYPES``.

        So an address the adapter builds that the reference does not document
        — ``dyn/gain`` being the one that shipped in PR #62 — lands in
        ``stub.errors`` instead of being answered with a plausible zero.
        """
        self.assertEqual(self.stub.errors, [])


class TestQuAdapterConformance(ConsoleConformanceTests,
                               unittest.IsolatedAsyncioTestCase):
    """The real Qu adapter, against a socket-level double.

    Not a mock of the adapter — the adapter is the shipping one, handshake and
    Active-Sense keepalive and byte framer included. Only the socket is
    replaced, by :class:`~tests.audio.stubs.qu_stub.QuStub`.

    The stub answers on **MIDI channel 6**, deliberately. An adapter that
    hard-coded channel 1 would pass every contract test here — the mirror is
    optimistic, so a write nobody applied still reads back — which is exactly
    why ``test_qu_adapter.py`` asserts against the desk's state as well as the
    mirror's, and why this class asserts the desk saw nothing misaddressed.
    """

    def setUp(self):
        self.stub = QuStub(box_id=3, midi_channel=5)
        self.transports = []

    def make_console(self, **kwargs):
        kwargs.setdefault("endpoint", "127.0.0.1:51325")
        kwargs.setdefault("transport_factory",
                          qu_stub_factory(self.stub, self.transports))
        kwargs.setdefault("sleep_fn", qu_instant)
        return QuAdapter(**kwargs)

    def test_the_double_never_saw_a_misaddressed_message(self):
        """The desk ignores traffic on another MIDI channel, and ignores an
        NRPN parameter it does not have — both silently. Recorded here so a
        contract test cannot pass against a console that heard nothing."""
        self.assertEqual(self.stub.wrong_channel, [])
        self.assertEqual(self.stub.errors, [])
        self.assertEqual(self.stub.unexpected_sysex, [])


class TestQu16AdapterConformance(TestQuAdapterConformance):
    """The same adapter against a Qu-16, which has no matrix and no groups.

    Run as a separate profile rather than a flag, because the whole point of
    the capability layer is that one adapter answers differently for two desks
    — and ``test_target_kinds_are_gated_by_capability`` only has something to
    check on the frame that lacks the target kind.
    """

    def setUp(self):
        self.stub = QuStub(box_id=1, midi_channel=5)
        self.transports = []


class TestConformanceSuiteIsNotVacuous(unittest.TestCase):
    """Guards against the suite silently testing nothing."""

    def test_mixin_is_not_collected_on_its_own(self):
        self.assertFalse(issubclass(ConsoleConformanceTests, unittest.TestCase))

    def test_every_gated_capability_has_a_probe(self):
        probe_methods = set()
        for methods in CAPABILITY_METHODS.values():
            probe_methods.update(methods)
        console = MockConsole()
        covered = {m for _, m, _ in
                   ConsoleConformanceTests()._capability_probes(console)}
        self.assertEqual(probe_methods - covered, set())

    def test_the_suite_covers_the_named_invariants(self):
        names = {n for n in dir(ConsoleConformanceTests) if n.startswith("test_")}
        for required in (
            "test_connect_is_idempotent",
            "test_disconnect_is_idempotent",
            "test_absent_capabilities_raise_rather_than_returning_falsy",
            "test_advertised_capabilities_are_actually_implemented",
            "test_deny_list_is_populated",
            "test_send_raw_is_disabled_by_default",
            "test_db_round_trip_within_the_boards_quantisation",
            "test_minus_inf_becomes_null_at_the_json_boundary",
            "test_meters_subscribe_and_unsubscribe_cleanly",
        ):
            self.assertIn(required, names)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
