"""Adapter registry, and the async-core / sync-facade seam ``main.py`` uses.

``dispatch_command`` cannot be imported in a test — ``main.py`` binds ZMQ at
module scope — so what is tested here is everything it depends on: the
registry that turns ``{"kind": "x32", "ip": …}`` into an adapter, the broker
rule that keeps two of them off one desk, and the blocking facade that lets a
REP loop drive an asyncio adapter without awaiting anything.

Run with:
    cd py_backend && python3 -m unittest discover -s tests
"""

import asyncio
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(
    os.path.dirname(os.path.abspath(__file__)))))

from modules.audio import (  # noqa: E402
    Confidence, ConsoleBroker, ConsoleRuntime, MINUS_INF, QuAdapter,
    SyncConsole, Target, X32Adapter, adapter_names, build_console,
    console_for, create_console, describe_adapters, json_dumps,
    release_console,
)

from .stubs.x32_stub import X32Stub, instant, stub_factory  # noqa: E402


class RegistryTests(unittest.TestCase):

    def setUp(self):
        self.broker = ConsoleBroker()

    def test_the_x32_is_registered_under_every_family_name(self):
        for name in ("x32", "m32", "x32rack", "x32compact", "x32producer",
                     "x32core", "m32r", "m32c"):
            with self.subTest(name=name):
                self.assertIn(name, adapter_names())
                console = build_console(name, "10.0.7.42")
                self.assertIsInstance(console, X32Adapter)

    def test_describe_collapses_aliases_for_the_install_ui(self):
        """One entry per adapter, not per alias — the install UI offers boards,
        and ``m32``/``qu-32`` are spellings rather than choices."""
        described = describe_adapters()
        keys = [entry["key"] for entry in described]
        self.assertEqual(sorted(keys), sorted(set(keys)))
        self.assertLess(len(described), len(adapter_names()))

        by_key = {entry["key"]: entry for entry in described}
        self.assertIn("x32", by_key)
        self.assertEqual(by_key["x32"]["default_port"], 10023)
        # The slot-contention fact belongs in front of the install engineer,
        # not in a docstring they will never open.
        self.assertIn("/xremote", by_key["x32"]["notes"])

        self.assertIn("qu", by_key)
        self.assertEqual(by_key["qu"]["default_port"], 51325)
        self.assertEqual(by_key["qu"]["vendor"], "Allen & Heath")
        # Same reasoning: the Qu allows exactly one MIDI connection
        # mixer-wide, and the engineer needs to know that before they wonder
        # why their laptop's MIDI tool stopped working.
        self.assertIn("one", by_key["qu"]["notes"])
        self.assertIn("51326", by_key["qu"]["notes"])

    def test_the_qu_is_registered_under_every_family_name(self):
        for name in ("qu", "qu16", "qu-16", "qu24", "qu-24", "qu32", "qu-32",
                     "qupac", "qu-pac", "qusb", "qu-sb"):
            with self.subTest(name=name):
                self.assertIn(name, adapter_names())
                console = build_console(name, "10.0.7.51")
                self.assertIsInstance(console, QuAdapter)
                self.assertEqual(console.port, 51325)

    def test_two_boards_at_one_address_are_two_adapters(self):
        """The broker keys on the adapter class as well as the endpoint. A
        church that re-addresses an X32 to a Qu's old IP must not get the
        wrong protocol back out of the cache."""
        x32 = create_console("x32", "10.0.7.50", broker=self.broker)
        qu_console = create_console("qu", "10.0.7.50", broker=self.broker)
        self.assertIsNot(x32, qu_console)
        self.assertIsInstance(qu_console, QuAdapter)
        self.assertEqual(len(self.broker), 2)

    def test_the_default_port_is_filled_in(self):
        self.assertEqual(build_console("x32", "10.0.7.42").port, 10023)
        self.assertEqual(build_console("x32", "10.0.7.42", 10024).port, 10024)

    def test_an_unknown_kind_names_the_ones_that_exist(self):
        with self.assertRaises(ValueError) as ctx:
            build_console("behringer-wing", "10.0.7.42")
        self.assertIn("x32", str(ctx.exception))

    def test_creating_the_same_desk_twice_returns_one_adapter(self):
        """A re-issued MIXER_CONNECT must not open a second /xremote slot."""
        first = create_console("x32", "10.0.7.42", broker=self.broker)
        second = create_console("m32", "10.0.7.42", broker=self.broker)
        self.assertIs(first, second)
        self.assertEqual(len(self.broker), 1)

    def test_different_desks_get_different_adapters(self):
        first = create_console("x32", "10.0.7.42", broker=self.broker)
        second = create_console("x32", "10.0.7.43", broker=self.broker)
        self.assertIsNot(first, second)
        self.assertEqual(len(self.broker), 2)

    def test_lookup_and_release(self):
        console = create_console("x32", "10.0.7.42", broker=self.broker)
        self.assertIs(console_for("x32", "10.0.7.42", broker=self.broker),
                      console)
        release_console(console, broker=self.broker)
        self.assertIsNone(console_for("x32", "10.0.7.42", broker=self.broker))


class SyncFacadeTests(unittest.TestCase):
    """The seam ``dispatch_command`` sits on: blocking calls, one async loop.

    A real :class:`ConsoleRuntime` thread, a real adapter, and a stub socket.
    Everything here is called the way the REP loop calls it — synchronously,
    from another thread, with no await in sight.
    """

    def setUp(self):
        self.stub = X32Stub()
        self.runtime = ConsoleRuntime(thread_name="audio-io-test")
        self.assertTrue(self.runtime.start())
        self.addCleanup(self.runtime.stop)
        adapter = X32Adapter(endpoint="192.0.2.32:10023",
                             transport_factory=stub_factory(self.stub),
                             sleep_fn=instant)
        self.console = SyncConsole(adapter, self.runtime)

    def settle_connect_sweep(self, timeout: float = 10.0) -> None:
        """Block until the connect-time reconcile sweep has finished landing.

        ``connect()`` returns with ~240 bulk GETs still queued, and their
        replies fold into the mirror as CONFIRMED. A value written before they
        land is therefore racing them — the desk answers a GET issued *before*
        the write, and the mirror takes the pre-write reading. See the
        known-race note in this suite's PR: it is a real defect in the adapter,
        not in the facade, and these tests should not be the place it shows up
        intermittently.

        Draining first is what makes the assertions below about the sync
        facade — the thing this class exists to test — rather than about who
        won a race on the loop thread.
        """
        async def _drained() -> bool:
            adapter = self.console.console
            for _ in range(200000):
                if not adapter._urgent and not adapter._bulk:
                    for _ in range(50):      # let in-flight replies land
                        await asyncio.sleep(0)
                    return True
                await asyncio.sleep(0)
            return False

        self.assertTrue(self.runtime.call(_drained(), timeout=timeout),
                        "the connect sweep never drained")

    def test_connect_and_write_from_the_calling_thread(self):
        info = self.console.connect()
        self.addCleanup(self.console.disconnect)
        self.assertEqual(info.model, "X32")
        self.assertTrue(self.console.is_connected())

        receipt = self.console.set_fader(Target("ch", 1), -12.0)
        self.assertTrue(receipt.accepted)
        with self.assertRaises(TypeError):
            bool(receipt)

    def test_reads_do_not_enter_the_loop(self):
        """Mirror lookups. Hopping threads for a dict access would add latency
        to the one path that has none."""
        self.console.connect()
        self.addCleanup(self.console.disconnect)
        self.settle_connect_sweep()
        self.console.set_fader(Target("ch", 1), -12.0)
        reading = self.console.get_fader(Target("ch", 1))
        self.assertIs(reading.confidence, Confidence.OPTIMISTIC)
        self.assertLessEqual(abs(reading.value + 12.0),
                             self.console.console.fader_quantisation_db(
                                 Target("ch", 1)))

    def test_a_mute_is_verified_across_the_thread_boundary(self):
        self.console.connect()
        self.addCleanup(self.console.disconnect)
        receipt = self.console.set_mute(Target("ch", 1), True)
        self.assertTrue(receipt.verified)
        self.assertIs(self.console.get_mute(Target("ch", 1)).value, True)

    def test_the_snapshot_survives_the_json_boundary(self):
        """``JSON.parse`` rejects ``-Infinity``; the renderer would crash the
        first time an operator pulled a fader to the bottom."""
        self.console.connect()
        self.addCleanup(self.console.disconnect)
        self.console.set_fader(Target("ch", 1), MINUS_INF)
        wire = json_dumps(self.console.state_snapshot())
        self.assertNotIn("Infinity", wire)
        self.assertNotIn("NaN", wire)

    def test_capabilities_come_back_as_plain_strings(self):
        self.console.connect()
        self.addCleanup(self.console.disconnect)
        caps = self.console.capabilities()
        self.assertIn("fader", caps)
        self.assertIn("scene_recall", caps)
        # Not advertised in phase 1 — the headamp mapping is undiscoverable.
        self.assertNotIn("preamp_gain", caps)
        self.assertNotIn("phantom", caps)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
