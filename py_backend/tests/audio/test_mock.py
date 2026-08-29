"""MockConsole: does it honour the base contract, and does it lie correctly?

The conformance suite (``test_conformance.py``) already runs the whole contract
against six MockConsole profiles. This module tests the parts that are specific
to the mock — that each board's quirk is actually simulated, so an adapter PR
that gets the quirk wrong fails here rather than on hardware in a service.

It also covers the pieces of the base class that need a concrete adapter to
exercise: the broker, the hand-off path, scene confirmation, and the sync
facade over the audio-io thread.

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
    MINUS_INF, Capability, ConfigurationRequired, Confidence, ConsoleBroker,
    ConsoleBusy, ConsoleHandedOff, ConsoleRuntime, ConsoleUnreachable,
    MonitorBusConfig, NotSynced, SyncConsole, Target, UnsupportedOperation,
    WriteRejected, json_dumps,
)
from modules.audio.mock import MockConsole, MockQuirks  # noqa: E402


CH1 = Target("ch", 1)
BUS1 = Target("bus", 1)


class MockTestCase(unittest.IsolatedAsyncioTestCase):
    def tearDown(self):
        # The desk registry is class-level, like the real single-connection
        # constraint it models. Never let one test's desk leak into the next.
        MockConsole._OPEN_DESKS.clear()

    async def connected(self, console):
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        return console


class TestBaseContract(MockTestCase):
    def test_mock_implements_every_abstract_method(self):
        self.assertEqual(MockConsole.__abstractmethods__, frozenset())
        MockConsole()  # must be instantiable

    def test_default_profile_is_coherent(self):
        self.assertEqual(MockConsole().capability_problems(), ())

    async def test_connect_populates_the_mirror_from_the_desk(self):
        console = await self.connected(MockConsole())
        # connect() runs a full refresh; a getter must never do the round trip.
        self.assertIs(console.get_scene_names().confidence, Confidence.CONFIRMED)
        self.assertEqual(console.refresh_calls[0][1], "full")

    async def test_events_reach_the_sink(self):
        events = []
        console = MockConsole()
        console.set_event_sink(lambda name, data: events.append((name, data)))
        await self.connected(console)
        await console.set_fader(CH1, -20.0)
        names = [n for n, _ in events]
        self.assertIn("console_connected", names)
        self.assertIn("console_state", names)

    async def test_a_failing_event_sink_cannot_fail_a_write(self):
        console = MockConsole()
        console.set_event_sink(lambda name, data: 1 / 0)
        await self.connected(console)
        receipt = await console.set_fader(CH1, -20.0)
        self.assertTrue(receipt.accepted)

    async def test_push_delta_promotes_an_optimistic_entry(self):
        console = await self.connected(MockConsole.x32())
        await console.set_fader(CH1, -20.0)
        self.assertIs(console.get_fader(CH1).confidence, Confidence.OPTIMISTIC)
        console.push_delta(("ch", 1, "fader"), -20.0)
        self.assertIs(console.get_fader(CH1).confidence, Confidence.CONFIRMED)


class TestX32Quirks(MockTestCase):
    """OSC over UDP: no NAK, and the desk never echoes your own writes."""

    async def test_writes_stay_optimistic_because_nothing_comes_back(self):
        console = await self.connected(MockConsole.x32())
        await console.set_fader(CH1, -20.0)
        # X32 pushes your change to *other* /xremote clients, never to you. If
        # the UI waited for confirmation the fader would never move.
        self.assertIs(console.get_fader(CH1).confidence, Confidence.OPTIMISTIC)

    async def test_mute_is_verified_by_a_get_on_the_same_address(self):
        console = await self.connected(MockConsole.x32())
        receipt = await console.set_mute(CH1, True)
        self.assertTrue(receipt.accepted)
        self.assertTrue(receipt.verified)

    async def test_without_a_get_a_verified_write_says_so_rather_than_pretending(self):
        console = await self.connected(MockConsole(
            quirks=MockQuirks(write_acknowledges=False, echoes_own_writes=False,
                              supports_readback=False)))
        receipt = await console.set_mute(CH1, True)
        self.assertTrue(receipt.accepted)
        self.assertFalse(receipt.verified)
        self.assertIn("read-back unavailable", receipt.reason)

    async def test_a_lost_packet_is_indistinguishable_from_a_rejected_one(self):
        console = await self.connected(MockConsole.x32(
            quirks=MockQuirks(write_acknowledges=False, echoes_own_writes=False,
                              supports_readback=False, packet_loss=1.0)))
        receipt = await console.set_fader(CH1, -20.0)
        # The receipt says accepted, because that is all UDP can tell us.
        self.assertTrue(receipt.accepted)
        self.assertEqual(len(console.dropped), 1)
        self.assertNotIn(("ch", 1, "fader"), console.desk)
        # Only the TTL will ever reveal it.
        self.assertIs(console.get_fader(CH1).confidence, Confidence.OPTIMISTIC)

    async def test_packet_loss_is_seeded_and_therefore_reproducible(self):
        quirks = dict(write_acknowledges=False, echoes_own_writes=False,
                      packet_loss=0.5, seed=7)
        runs = []
        for _ in range(2):
            console = await self.connected(
                MockConsole.x32(quirks=MockQuirks(**quirks)))
            for db in range(-30, -10):
                await console.set_fader(CH1, float(db))
            runs.append(len(console.dropped))
            MockConsole._OPEN_DESKS.clear()
        self.assertEqual(runs[0], runs[1])


class TestQuQuirks(MockTestCase):
    """One MIDI connection mixer-wide, 7-bit faders, and no matrix at all."""

    async def test_the_desk_refuses_a_second_connection(self):
        first = await self.connected(
            MockConsole.qu16(name="a", endpoint="a", desk_id="qu"))
        second = MockConsole.qu16(name="b", endpoint="b", desk_id="qu")
        # A *different* failure from the broker refusing a second adapter:
        # this is the mixer itself saying no.
        with self.assertRaises(ConsoleUnreachable) as ctx:
            await second.connect()
        self.assertIn("one connection mixer-wide", str(ctx.exception))
        self.assertFalse(second.is_connected())
        self.assertTrue(first.is_connected())

    async def test_the_slot_is_released_on_disconnect(self):
        first = MockConsole.qu16(name="a", endpoint="a", desk_id="qu")
        await first.connect()
        await first.disconnect()
        second = MockConsole.qu16(name="b", endpoint="b", desk_id="qu")
        await self.connected(second)
        self.assertTrue(second.is_connected())

    async def test_seven_bit_faders_quantise_and_the_ui_is_told(self):
        console = await self.connected(MockConsole.qu16())
        receipt = await console.set_fader(CH1, -20.5)
        # Surface the quantised value back so the fader does not fight the
        # operator — the receipt carries what the desk actually holds.
        self.assertNotEqual(receipt.value, -20.5)
        self.assertLessEqual(abs(receipt.value - (-20.5)), 0.6)
        self.assertEqual(console.get_fader(CH1).value, receipt.value)

    async def test_minus_inf_is_never_quantised_into_a_real_level(self):
        console = await self.connected(MockConsole.qu16())
        await console.set_fader(CH1, MINUS_INF)
        self.assertEqual(console.get_fader(CH1).value, MINUS_INF)

    async def test_qu16_has_no_matrix_and_says_so(self):
        console = await self.connected(MockConsole.qu16())
        with self.assertRaises(UnsupportedOperation) as ctx:
            await console.set_fader(Target("mtx", 1), -10.0)
        self.assertEqual(ctx.exception.capability, Capability.MATRIX)
        self.assertIn("Qu-16", ctx.exception.to_json()["board"])

    async def test_the_monitor_plan_says_what_the_fallback_costs(self):
        console = await self.connected(MockConsole.qu16())
        plan = console.plan_monitor_source(MonitorBusConfig(source="matrix"))
        self.assertFalse(plan.supported)
        self.assertIn("no matrix", plan.reason)
        self.assertTrue(any("monitor send" in w for w in plan.warnings))
        with self.assertRaises(WriteRejected):
            await console.apply_monitor_plan(plan)


class TestSqQuirks(MockTestCase):
    """No handshake, an unreadable fader law, and no processing over MIDI."""

    async def test_writes_are_blocked_until_the_fader_law_is_configured(self):
        console = await self.connected(MockConsole.sq())
        self.assertEqual([f.key for f in console.missing_config()], ["fader_law"])
        with self.assertRaises(ConfigurationRequired) as ctx:
            await console.set_fader(CH1, -20.0)
        self.assertIn("fader_law", str(ctx.exception))
        # No safe default exists: guessing puts every fader in the wrong place
        # and nothing on the wire will tell you.
        self.assertIn("MIDI cannot read",
                      ctx.exception.to_json()["fields"][0]["reason"])

    async def test_configuring_it_unblocks_writes(self):
        console = await self.connected(
            MockConsole.sq(config={"fader_law": "linear_taper"}))
        self.assertEqual(console.missing_config(), ())
        receipt = await console.set_fader(CH1, -20.0)
        self.assertTrue(receipt.accepted)

    async def test_eq_is_unsupported_but_points_at_the_vendor_app(self):
        console = await self.connected(
            MockConsole.sq(config={"fader_law": "linear_taper"}))
        from modules.audio import EQBand
        with self.assertRaises(UnsupportedOperation) as ctx:
            await console.set_eq_band(CH1, 1, EQBand(1000.0, 0.0, 1.0))
        app = ctx.exception.vendor_app
        self.assertIsNotNone(app)
        self.assertEqual(app.name, "SQ MixPad")
        # SQ is the board where this bites: iPad-only, so the remote operator
        # needs a tablet or a Mixing Station desktop licence.
        self.assertEqual(sorted(app.platforms), ["ipados"])
        self.assertIn(51325, app.console_ports)
        # The UI renders a button from this, never a fake EQ curve.
        self.assertIn("MixPad", ctx.exception.to_json()["vendor_app"]["name"])


class TestClQlQuirks(MockTestCase):
    """The one board where the hybrid is exclusive rather than additive."""

    async def test_the_editor_evicts_us_silently(self):
        console = await self.connected(MockConsole.clql())
        await console.set_fader(CH1, -20.0)
        console.simulate_editor_connect()
        # Our socket is gone before we can react — detection runs after the
        # console has already dropped us.
        self.assertFalse(console.is_connected())
        self.assertIs(console.get_fader(CH1).confidence, Confidence.STALE)

    async def test_reconnect_is_refused_while_the_editor_holds_the_desk(self):
        console = MockConsole.clql()
        await console.connect()
        console.simulate_editor_connect()
        with self.assertRaises(ConsoleUnreachable):
            await console.connect()
        console.simulate_editor_disconnect()
        await self.connected(console)
        self.assertTrue(console.is_connected())

    async def test_the_probe_is_inferential_and_says_so(self):
        console = await self.connected(MockConsole.clql())
        reading = await console.is_editor_active()
        self.assertIs(reading.confidence, Confidence.UNKNOWN)
        console.simulate_editor_connect()
        reading = await console.is_editor_active()
        self.assertTrue(reading.value)
        # Inferential, never authoritative — and never used to gate a write.
        self.assertIs(reading.confidence, Confidence.OPTIMISTIC)

    async def test_a_board_nothing_can_block_answers_confidently(self):
        console = await self.connected(MockConsole.qu16())
        reading = await console.is_editor_active()
        self.assertIs(reading.value, False)
        self.assertIs(reading.confidence, Confidence.CONFIRMED)

    def test_partial_dynamics_coexists_with_the_vendor_route(self):
        caps = MockConsole.clql().capabilities()
        self.assertIn(Capability.COMP_PARTIAL, caps)
        self.assertIn(Capability.COMP_VIA_VENDOR_APP, caps)
        self.assertNotIn(Capability.COMP, caps)
        self.assertEqual(MockConsole.clql().capability_problems(), ())

    def test_the_editor_descriptor_warns_that_it_evicts_us(self):
        app = MockConsole.clql().vendor_app_for(Capability.COMP_VIA_VENDOR_APP)
        self.assertTrue(app.evicts_us)


class TestTfQuirks(MockTestCase):
    """Self-describing, and carrying a show-file hazard."""

    async def test_capabilities_grow_at_connect(self):
        console = MockConsole.tf()
        before = console.capabilities()
        self.assertNotIn(Capability.GAIN_FINDER, before)
        await self.connected(console)
        after = console.capabilities()
        self.assertIn(Capability.GAIN_FINDER, after)
        self.assertIn(Capability.EQ_VIA_VENDOR_APP, after)
        self.assertEqual(console.capability_problems(), ())

    async def test_the_editor_descriptor_carries_the_data_sync_hazard(self):
        console = await self.connected(MockConsole.tf())
        app = console.vendor_app_for(Capability.EQ_VIA_VENDOR_APP)
        # Data Sync defaults to PC → Console; Connect at the wrong moment
        # overwrites the church's entire show file.
        self.assertIn("show file", app.hazard)
        self.assertIn("CONSOLE → PC", app.launch_hint)


class TestSafety(MockTestCase):
    async def test_send_raw_records_an_allowed_payload_when_enabled(self):
        console = await self.connected(MockConsole(allow_raw=True))
        receipt = await console.send_raw("/ch/01/mix/fader")
        self.assertTrue(receipt.accepted)
        self.assertEqual(console.raw_sent, ["/ch/01/mix/fader"])

    async def test_a_denied_payload_never_reaches_the_transport(self):
        console = await self.connected(MockConsole(allow_raw=True))
        with self.assertRaises(WriteRejected):
            await console.send_raw("/-prefs/ip/addr")
        with self.assertRaises(WriteRejected):
            await console.send_raw(bytes.fromhex("F000001A5011017F00"))
        self.assertEqual(console.raw_sent, [])

    def test_the_deny_list_names_the_frames_with_no_builder(self):
        names = {rule.name for rule in MockConsole().deny_list()}
        self.assertEqual(names, {
            "x32_prefs_ip", "x32_stat_lock", "x32_showdump",
            "qu_remote_shutdown"})


class TestScenes(MockTestCase):
    async def test_recall_requires_confirmation(self):
        console = await self.connected(MockConsole())
        with self.assertRaises(WriteRejected) as ctx:
            await console.recall_scene(1)
        self.assertIn("every unsafed parameter", str(ctx.exception))
        receipt = await console.recall_scene(1, confirm=True)
        self.assertTrue(receipt.accepted)

    async def test_store_requires_confirmation(self):
        console = await self.connected(MockConsole())
        with self.assertRaises(WriteRejected):
            await console.store_scene(4, "New")
        await console.store_scene(4, "New", confirm=True)
        names = {s.index: s.name for s in console.desk[("scenes",)]}
        self.assertEqual(names[4], "New")

    async def test_a_blank_scene_is_refused_rather_than_failing_silently(self):
        console = await self.connected(MockConsole())
        with self.assertRaises(WriteRejected) as ctx:
            await console.recall_scene(3, confirm=True)
        self.assertIn("blank", str(ctx.exception))

    async def test_an_index_outside_the_consoles_list_is_refused(self):
        console = await self.connected(MockConsole())
        with self.assertRaises(WriteRejected):
            await console.recall_scene(99, confirm=True)
        with self.assertRaises(WriteRejected):
            await console.recall_scene(0, confirm=True)

    async def test_recall_reasserts_the_monitor_plan(self):
        console = await self.connected(MockConsole())
        plan = console.plan_monitor_source(MonitorBusConfig())
        await console.apply_monitor_plan(plan)
        self.assertEqual(len(console.monitor_applications), 1)
        await console.recall_scene(1, confirm=True)
        # goscene overwrites every unsafed parameter, including the REMOTE bus
        # and its output patch, and scene safes cannot be read over OSC.
        self.assertEqual(len(console.monitor_applications), 2)


class TestHandOff(MockTestCase):
    async def test_hand_off_drops_cleanly_and_greys_the_surface(self):
        console = await self.connected(MockConsole())
        await console.set_fader(CH1, -20.0)
        await console.hand_off("operator opened X32-Edit")
        self.assertTrue(console.is_handed_off())
        self.assertFalse(console.is_connected())
        self.assertIs(console.get_fader(CH1).confidence, Confidence.STALE)

    async def test_writes_while_handed_off_say_why(self):
        console = await self.connected(MockConsole())
        await console.hand_off("operator opened X32-Edit")
        with self.assertRaises(ConsoleHandedOff) as ctx:
            await console.set_fader(CH1, -20.0)
        self.assertIn("X32-Edit", str(ctx.exception))

    async def test_take_back_reconnects_and_reasserts_the_monitor_plan(self):
        console = await self.connected(MockConsole())
        await console.apply_monitor_plan(
            console.plan_monitor_source(MonitorBusConfig()))
        await console.hand_off()
        await console.take_back()
        self.assertTrue(console.is_connected())
        self.assertFalse(console.is_handed_off())
        # Editor may have recalled a scene and blown the plan away.
        self.assertEqual(len(console.monitor_applications), 2)

    async def test_hand_off_emits_an_event_with_a_reason(self):
        events = []
        console = MockConsole()
        console.set_event_sink(lambda name, data: events.append((name, data)))
        await self.connected(console)
        await console.hand_off("volunteer opened MixPad")
        handed = [d for n, d in events if n == "console_handed_off"]
        self.assertEqual(handed[0]["reason"], "volunteer opened MixPad")


class TestBroker(MockTestCase):
    async def test_a_second_adapter_for_one_desk_is_refused(self):
        broker = ConsoleBroker()
        first = MockConsole(endpoint="10.0.7.42:10023", broker=broker)
        second = MockConsole(endpoint="10.0.7.42:10023", broker=broker)
        await first.connect()
        self.addAsyncCleanup(first.disconnect)
        with self.assertRaises(ConsoleBusy) as ctx:
            await second.connect()
        self.assertIn("share this adapter", str(ctx.exception))

    async def test_the_endpoint_is_released_on_disconnect(self):
        broker = ConsoleBroker()
        first = MockConsole(endpoint="10.0.7.42:10023", broker=broker)
        await first.connect()
        await first.disconnect()
        self.assertEqual(len(broker), 0)
        second = MockConsole(endpoint="10.0.7.42:10023", broker=broker)
        await second.connect()
        self.addAsyncCleanup(second.disconnect)

    def test_acquire_returns_the_same_adapter_twice(self):
        broker = ConsoleBroker()
        key = "MockConsole@10.0.7.42:10023"
        made = []

        def factory():
            console = MockConsole(endpoint="10.0.7.42:10023", broker=broker)
            made.append(console)
            return console

        first = broker.acquire(key, factory)
        second = broker.acquire(key, factory)
        self.assertIs(first, second)
        self.assertEqual(len(made), 1)

    async def test_a_failed_connect_does_not_hold_the_endpoint(self):
        broker = ConsoleBroker()
        console = MockConsole.clql(endpoint="10.0.7.9:49280", broker=broker)
        console.simulate_editor_connect()
        with self.assertRaises(ConsoleUnreachable):
            await console.connect()
        self.assertEqual(len(broker), 0)

    def test_consoles_without_an_endpoint_do_not_collide(self):
        # Two throwaway consoles in a test must not fight over one key. The
        # references are held deliberately: the fallback is object identity,
        # and the broker holds a reference for as long as a key is claimed.
        first, second = MockConsole(), MockConsole()
        self.assertNotEqual(first.broker_key, second.broker_key)


class TestSyncFacade(unittest.TestCase):
    """The blocking side, as ``dispatch_command`` sees it.

    ``main.py`` is a blocking ZMQ REP loop and must stay one, so everything
    below runs on the calling thread while the console lives on ``audio-io``.
    """

    def setUp(self):
        self.runtime = ConsoleRuntime()
        self.runtime.start()
        self.addCleanup(self.runtime.stop)
        self.addCleanup(MockConsole._OPEN_DESKS.clear)

    def test_round_trip_through_the_audio_io_thread(self):
        facade = SyncConsole(MockConsole(), self.runtime)
        info = facade.connect()
        self.addCleanup(facade.disconnect)
        self.assertEqual(info.model, "MockConsole")
        self.assertTrue(facade.is_connected())

        receipt = facade.set_fader(Target("ch", 1), -20.0)
        self.assertTrue(receipt.accepted)
        self.assertEqual(facade.get_fader(Target("ch", 1)).value, -20.0)

    def test_reads_do_not_need_the_loop_at_all(self):
        # Reads are mirror lookups; hopping threads for a dict access would add
        # latency to the one path that has none.
        console = MockConsole()
        facade = SyncConsole(console, self.runtime)
        reading = facade.get_fader(Target("ch", 1))
        self.assertIs(reading.confidence, Confidence.UNKNOWN)

    def test_a_slow_console_returns_not_synced_rather_than_stalling_ipc(self):
        console = MockConsole(quirks=MockQuirks(latency_s=0.5))
        facade = SyncConsole(console, self.runtime, timeout=0.05)
        facade.runtime.call(console.connect(), timeout=5.0)
        self.addCleanup(lambda: self.runtime.call(console.disconnect(), timeout=5.0))
        with self.assertRaises(NotSynced):
            facade.set_fader(Target("ch", 1), -20.0)

    def test_the_state_snapshot_is_json_safe(self):
        facade = SyncConsole(MockConsole(), self.runtime)
        facade.connect()
        self.addCleanup(facade.disconnect)
        facade.set_fader(Target("ch", 1), MINUS_INF)
        wire = json_dumps(facade.state_snapshot())
        self.assertNotIn("Infinity", wire)
        self.assertIsNone(
            json.loads(wire)["entries"]["ch/1/fader"]["value"])

    def test_capabilities_serialize_as_plain_strings_for_the_renderer(self):
        facade = SyncConsole(MockConsole.sq(), self.runtime)
        self.assertIn("eq_via_vendor_app", facade.capabilities())
        self.assertNotIn("eq", facade.capabilities())

    def test_runtime_start_and_stop_are_idempotent(self):
        self.assertTrue(self.runtime.start())
        self.runtime.stop()
        self.runtime.stop()
        self.assertFalse(self.runtime.is_running())

    def test_submitting_to_a_stopped_runtime_raises(self):
        from modules.audio import ConsoleError
        runtime = ConsoleRuntime()
        console = MockConsole()
        with self.assertRaises(ConsoleError):
            runtime.call(console.connect())


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
