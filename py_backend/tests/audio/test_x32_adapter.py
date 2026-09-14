"""X32 adapter tests — the quirks the shared conformance suite cannot express.

``test_conformance.py`` proves the adapter honours the *contract*. This file
proves it honours the *console*: the 20 ms wire budget, the 5 s ``/xremote``
renewal against a 10 s expiry, the mixed-endian meter blob, the 1024/161 level
split, the enum that is not a float, and the leaf that does not exist.

Several of these are regression tests for named defects in the salvaged
``modules/x32_client.py`` (PR #62), deleted alongside this change. Where that
is so, the defect letter from the reconciliation review is quoted in the test
docstring, because "we fixed it" is worth nothing without "here is the test
that fails if we un-fix it".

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
    BROKER, MINUS_INF, Confidence, ConsoleBroker, ConsoleBusy,
    ConsoleUnreachable, Dynamics, EQBand, MonitorBusConfig, Send, Tap,
    Target, WriteRejected,
)
from modules.audio.frames import x32_values as values  # noqa: E402
from modules.audio.frames.x32_meters import GOLDEN_METERS_6  # noqa: E402
from modules.audio.frames.x32_osc import (  # noqa: E402
    UnknownParameterError, WireValueError, decode, dyn_ratio_index, encode,
)
from modules.audio.x32 import (  # noqa: E402
    FADER_QUANTISATION_DB, GET_REPLY_WINDOW_S, METER_REARM_S,
    MINIMUM_FIRMWARE, MIN_SEND_INTERVAL_S, SEND_QUANTISATION_DB,
    XREMOTE_EXPIRY_S, XREMOTE_INTERVAL_S, FirmwareTooOld, X32Adapter,
    _write_address_of,
)

from .stubs.x32_stub import X32Stub, instant, stub_factory  # noqa: E402


# =====================================================================
#  Test doubles for time
# =====================================================================

class MockClock:
    """A clock that only moves when a test says so."""

    def __init__(self, start: float = 0.0) -> None:
        self.t = start

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float) -> None:
        self.t += seconds


class PacedSleeper:
    """Records what the pacer asked to wait for, and advances a clock by it.

    Nothing here fakes the *interval* — the adapter still computes 20 ms and
    still asks for it. Only the waiting is free, which is what lets a test
    assert the budget without spending it.
    """

    def __init__(self, clock: MockClock) -> None:
        self.clock = clock
        self.waits = []

    async def __call__(self, seconds: float) -> None:
        self.waits.append(seconds)
        self.clock.advance(seconds)
        await asyncio.sleep(0)


class ManualTimer:
    """The adapter's periodic sleeps, fired only when a test moves the clock.

    The keepalive, the meter re-arm and the reconnect backoff are three
    ``while True`` loops on three different periods, and timing them against
    each other needs a scheduler, not a stopwatch. So every sleep registers a
    deadline and blocks; :meth:`advance_to` walks the deadlines in order,
    moving the clock to each one and letting the wire settle in between.

    Nothing here fakes an interval. The adapter still asks for 5.0 seconds and
    still gets woken 5.0 seconds later on the clock the stub timestamps
    arrivals with — the whole schedule is real, and only the waiting is free.
    """

    def __init__(self, clock: MockClock) -> None:
        self.clock = clock
        self.waits = []
        self._deadlines = []

    async def __call__(self, seconds: float) -> None:
        self.waits.append(seconds)
        event = asyncio.Event()
        entry = (self.clock.t + seconds, event)
        self._deadlines.append(entry)
        try:
            await event.wait()
        finally:
            self._deadlines = [e for e in self._deadlines if e is not entry]

    def next_deadline(self):
        return min((d for d, _ in self._deadlines), default=None)

    async def advance_to(self, when: float, settle) -> None:
        """Move the clock to `when`, firing every timer due on the way.

        Settles first: a coroutine spawned a moment ago — the reconnect loop,
        say — has not registered its deadline until it has had a turn, and
        stepping past a deadline that does not exist yet is how a reconnect
        test silently asserts nothing.
        """
        await settle()
        for _ in range(10000):
            nxt = self.next_deadline()
            if nxt is None or nxt > when:
                break
            self.clock.t = nxt
            # Pop before firing: a woken coroutine may not get its turn before
            # the next iteration, and a fired deadline still in the list would
            # be chosen again and again at the same clock value.
            due = [(d, e) for d, e in self._deadlines if d <= self.clock.t]
            self._deadlines = [(d, e) for d, e in self._deadlines
                               if d > self.clock.t]
            for _deadline, event in due:
                event.set()
            await settle()
        else:                                     # pragma: no cover - guard
            raise AssertionError("timers never stopped coming due")
        self.clock.t = max(self.clock.t, when)


async def drain(console, turns: int = 20000) -> None:
    """Let the pacer empty both lanes and every reply land."""
    for _ in range(turns):
        await asyncio.sleep(0)
        if not console._urgent and not console._bulk:
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            if not console._urgent and not console._bulk:
                return
    raise AssertionError("send lanes did not drain")


def addresses(stub: X32Stub):
    return [m.address for m in stub.received]


def writes_to(stub: X32Stub, address: str):
    """Every argument list the stub received *as a write* to `address`."""
    return [list(m.args) for m in stub.received
            if m.address == address and m.args]


# =====================================================================
#  Base fixture
# =====================================================================

class X32TestCase(unittest.IsolatedAsyncioTestCase):
    """One adapter, one stub desk, no sockets and no wall clock."""

    def setUp(self):
        self.clock = MockClock()
        self.pacer_sleeper = PacedSleeper(self.clock)
        self.stub = X32Stub()
        self.transports = []

    def make(self, **kwargs) -> X32Adapter:
        kwargs.setdefault("endpoint", "192.0.2.32:10023")
        kwargs.setdefault("transport_factory",
                          stub_factory(self.stub, self.transports))
        kwargs.setdefault("sleep_fn", instant)
        return X32Adapter(**kwargs)

    def timed(self, **kwargs) -> X32Adapter:
        """An adapter whose periodic timers a test drives by hand.

        The stub shares the clock, so arrival timestamps are on the same
        timeline the schedule is measured against.
        """
        self.timer = ManualTimer(self.clock)
        self.stub.set_clock(self.clock)
        kwargs.setdefault("timer_sleep_fn", self.timer)
        return self.make(**kwargs)

    async def settle(self) -> None:
        """Let the pacer empty both lanes, replies land, and timers re-arm."""
        await drain(self.console)
        for _ in range(20):
            await asyncio.sleep(0)

    async def advance_to(self, when: float) -> None:
        await self.timer.advance_to(when, self.settle)

    async def run_until(self, predicate, turns: int = 20000) -> bool:
        for _ in range(turns):
            if predicate():
                return True
            await asyncio.sleep(0)
        return predicate()

    async def connected(self, **kwargs) -> X32Adapter:
        console = self.make(**kwargs)
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        await drain(console)
        self.stub.received.clear()
        return console


# =====================================================================
#  Discovery and the firmware gate
# =====================================================================

class TestDiscovery(X32TestCase):

    async def test_info_populates_device_info(self):
        console = self.make()
        info = await console.connect()
        self.addAsyncCleanup(console.disconnect)
        self.assertEqual(info.model, "X32")
        self.assertEqual(info.vendor, "Behringer")
        self.assertEqual(info.firmware, "4.06")
        # The whole family shares one 32-channel address space; only the
        # fitted I/O differs, and that is never discoverable from a write.
        self.assertEqual((info.channels, info.buses, info.matrices, info.dcas),
                         (32, 16, 6, 8))

    async def test_midas_model_string_is_recognised(self):
        self.stub.model = "M32R"
        console = self.make()
        info = await console.connect()
        self.addAsyncCleanup(console.disconnect)
        self.assertEqual(info.vendor, "Midas")
        self.assertEqual(info.model, "M32R")

    async def test_firmware_below_4_0_is_refused_at_connect(self):
        """The reference this adapter was written against is FW-4.06.

        Refused rather than degraded: the failure mode of an address that
        moved between firmwares is silence, so a 2.x desk would accept every
        write and apply an arbitrary subset with no error anywhere.
        """
        self.stub.firmware = "2.12"
        console = self.make()
        with self.assertRaises(FirmwareTooOld) as ctx:
            await console.connect()
        self.assertIn("2.12", str(ctx.exception))
        self.assertEqual(ctx.exception.minimum, MINIMUM_FIRMWARE)
        self.assertFalse(console.is_connected())

    async def test_firmware_gate_can_be_lifted_deliberately(self):
        self.stub.firmware = "3.08"
        console = self.make(require_firmware=False)
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        self.assertTrue(console.is_connected())

    async def test_unparseable_firmware_is_refused(self):
        self.stub.firmware = ""
        console = self.make()
        with self.assertRaises(FirmwareTooOld):
            await console.connect()

    async def test_a_desk_that_never_answers_info_raises_unreachable(self):
        self.stub.answer_info = False
        console = self.make()
        with self.assertRaises(ConsoleUnreachable):
            await console.connect(timeout=0.05)
        self.assertFalse(console.is_connected())

    async def test_connect_subscribes_before_it_returns(self):
        """A subscription that starts five seconds late is five seconds of a
        desk moving under us."""
        console = self.make()
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        await drain(console)
        self.assertGreaterEqual(len(self.stub.xremote_at), 1)

    def test_endpoint_parsing(self):
        self.assertEqual(X32Adapter._parse_endpoint("10.0.7.42:10023"),
                         ("10.0.7.42", 10023))
        # The console does not let you move its OSC port, so a missing one is
        # the only value it could have been.
        self.assertEqual(X32Adapter._parse_endpoint("10.0.7.42"),
                         ("10.0.7.42", 10023))
        self.assertEqual(X32Adapter._parse_endpoint(None), ("", 10023))
        with self.assertRaises(ValueError):
            X32Adapter._parse_endpoint("10.0.7.42:not-a-port")


# =====================================================================
#  The send pacer
# =====================================================================

class TestSendPacer(X32TestCase):

    def test_the_20ms_floor_cannot_be_argued_down(self):
        """A caller may be slower than the wire budget, never faster.

        PR #62 had no pacer at all: its connect sweep ran roughly 5,900 msg/s
        against a budget nearer 50, and the console's answer to that is to
        drop the overflow and report nothing (reconciliation defect (g)).
        """
        self.assertEqual(MIN_SEND_INTERVAL_S, 0.020)
        self.assertEqual(self.make()._min_send_interval, MIN_SEND_INTERVAL_S)
        self.assertEqual(self.make(min_send_interval=0.0)._min_send_interval,
                         MIN_SEND_INTERVAL_S)
        self.assertEqual(self.make(min_send_interval=0.005)._min_send_interval,
                         MIN_SEND_INTERVAL_S)
        # Slower is a legitimate choice — a congested WAN link, say.
        self.assertAlmostEqual(
            self.make(min_send_interval=0.100)._min_send_interval, 0.100)

    async def test_every_gap_between_datagrams_is_at_least_the_budget(self):
        console = self.make(sleep_fn=self.pacer_sleeper,
                            pace_clock=self.clock)
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        await drain(console)

        self.assertTrue(self.pacer_sleeper.waits, "the pacer never waited")
        for wait in self.pacer_sleeper.waits:
            self.assertLessEqual(wait, MIN_SEND_INTERVAL_S + 1e-9)
            self.assertGreater(wait, 0.0)
        # Under a clock that only advances by the pacer's own sleeps, every
        # gap is exactly the floor — which is the floor being enforced.
        self.assertAlmostEqual(max(self.pacer_sleeper.waits),
                               MIN_SEND_INTERVAL_S)

    async def test_the_connect_sweep_is_bounded(self):
        """~250 datagrams, not ~2,250.

        PR #62's ``_initial_sync`` issued about 68 GETs per channel — 2,250
        in total, ~118× over budget. The phase-1 sweep reads identity and mix
        only and leaves everything else to deltas and the staggered
        reconcile.
        """
        console = self.make()
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        await drain(console)
        self.assertLess(len(self.stub.received), 300)
        self.assertGreater(len(self.stub.received), 100)

    async def test_an_operator_write_overtakes_a_reconcile_sweep(self):
        """A mute must not queue behind five seconds of bulk GETs."""
        console = self.make()
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        # Do not drain: the connect sweep is still sitting in the bulk lane.
        self.assertTrue(console._bulk)
        pending_bulk = len(console._bulk)
        pending_urgent = len(console._urgent)
        await console.set_fader(Target("ch", 1), -6.0)
        # The write went to the front lane; not one bulk GET moved aside.
        self.assertEqual(len(console._bulk), pending_bulk)
        self.assertEqual(len(console._urgent), pending_urgent + 1)


# =====================================================================
#  /xremote keepalive
# =====================================================================

class TestKeepalive(X32TestCase):

    async def test_xremote_renews_at_five_seconds_and_never_lapses(self):
        """Half the expiry, measured at the desk on a clock the test drives.

        PR #62 renewed at 8 s against a 10 s window (defect (h)). There are no
        acks on UDP, so at that cadence one lost datagram costs the rest of
        the cycle and nothing anywhere says so. At half the window a single
        loss is invisible.
        """
        self.assertEqual(XREMOTE_INTERVAL_S, XREMOTE_EXPIRY_S / 2)

        self.console = console = self.timed()
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        await self.settle()
        await self.advance_to(30.0)

        # 0, 5, 10, 15, 20, 25, 30 — the connect one plus six renewals.
        self.assertGreaterEqual(len(self.stub.xremote_at), 6)
        intervals = self.stub.xremote_intervals()
        self.assertTrue(intervals)
        for gap in intervals:
            self.assertAlmostEqual(gap, XREMOTE_INTERVAL_S)
            self.assertLess(gap, XREMOTE_EXPIRY_S)
        self.assertTrue(self.stub.xremote_alive())
        # …and the renewal is not starved by the ~250-datagram connect sweep
        # sitting in the bulk lane, because it does not queue behind it.
        self.assertGreater(len(self.stub.received), 200)

    async def test_the_keepalive_asks_for_exactly_the_interval(self):
        self.console = console = self.timed()
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        await self.settle()
        await self.advance_to(20.0)
        keepalives = [w for w in self.timer.waits if w == XREMOTE_INTERVAL_S]
        self.assertGreaterEqual(len(keepalives), 4)
        # The only other periodic timer in play is the meter re-arm.
        self.assertEqual(set(self.timer.waits) - {XREMOTE_INTERVAL_S},
                         {METER_REARM_S})

    async def test_the_keepalive_stops_with_the_console(self):
        self.console = console = self.timed()
        await console.connect()
        await self.settle()
        await self.advance_to(12.0)
        await console.disconnect()

        before = len(self.stub.xremote_at)
        await self.advance_to(40.0)
        self.assertEqual(len(self.stub.xremote_at), before)


# =====================================================================
#  Deny list — enforced where frames are built
# =====================================================================

class TestDenyList(X32TestCase):

    def test_the_required_subtrees_are_all_covered(self):
        console = self.make()
        prefixes = {r.address_prefix for r in console.deny_list()}
        for required in ("/-prefs/ip/", "/-usercfg/", "/-action/reboot",
                         "/-action/wipe"):
            self.assertIn(required, prefixes)
        # …and the destructive verbs the FW-4.06 reference actually documents,
        # which is a different list from the one people ask for.
        for real in ("/-action/initall", "/-action/initshow",
                     "/-action/setip", "/-action/formatcard"):
            self.assertIn(real, prefixes)
        for rule in console.deny_list():
            self.assertTrue(rule.reason)

    def test_denied_addresses_are_refused_when_the_frame_is_built(self):
        """Not only on ``send_raw`` — on every frame the adapter builds.

        A deny list that guards the escape hatch alone is a list the
        adapter's own code walks around. ``_frame`` is the single point every
        outbound datagram passes through, and it checks before it encodes.
        """
        console = self.make()
        for address in ("/-prefs/ip/addr/0", "/-prefs/ip/dhcp",
                        "/-usercfg/1/name", "/-action/reboot",
                        "/-action/wipe", "/-action/initall",
                        "/-stat/lock", "/showdump"):
            with self.subTest(address=address):
                with self.assertRaises(WriteRejected):
                    console._frame(address, 1)
                with self.assertRaises(WriteRejected):
                    console._get_frame(address)

    def test_the_deny_check_runs_before_value_validation(self):
        """So a dangerous address cannot be reported as merely a bad value."""
        console = self.make()
        with self.assertRaises(WriteRejected):
            console._frame("/-prefs/ip/addr/0", "not-an-int")

    def test_goscene_survives_the_action_rules(self):
        """The deny rules name verbs, not the whole ``/-action`` subtree —
        scene recall is the one we need."""
        console = self.make()
        self.assertIsNone(console.is_denied("/-action/goscene"))
        self.assertIsNotNone(console.is_denied("/-action/initshow"))

    def test_an_undocumented_leaf_has_no_frame(self):
        """``dyn/gain`` is PR #62's defect (e): plausible, and absent from the
        reference. A write there is accepted by the socket and applied by
        nothing."""
        console = self.make()
        with self.assertRaises(UnknownParameterError):
            console._frame("/ch/01/dyn/gain", 0.5)
        with self.assertRaises(UnknownParameterError):
            console._get_frame("/ch/01/dyn/gain")

    def test_engineering_units_cannot_reach_a_normalized_leaf(self):
        """Defect (a), the largest one: ``linf``/``logf``/``level`` all carry
        a float in [0, 1] and the console clamps anything else."""
        console = self.make()
        with self.assertRaises(WireValueError):
            console._frame("/ch/01/eq/2/f", 3000.0)
        with self.assertRaises(WireValueError):
            console._frame("/ch/01/gate/thr", -40.0)


# =====================================================================
#  Addresses and wire values
# =====================================================================

class TestWireValues(X32TestCase):

    async def test_dca_uses_the_single_digit_no_mix_address(self):
        console = await self.connected()
        await console.set_fader(Target("dca", 2), -6.0)
        await console.set_mute(Target("dca", 2), True)
        await drain(console)
        seen = addresses(self.stub)
        self.assertIn("/dca/2/fader", seen)
        self.assertIn("/dca/2/on", seen)
        self.assertNotIn("/dca/2/mix/fader", seen)
        self.assertNotIn("/dca/02/fader", seen)

    async def test_mute_true_puts_zero_on_the_wire(self):
        """The leaf is ``mix/on`` and ``on`` means audible."""
        console = await self.connected()
        await console.set_mute(Target("ch", 1), True)
        await drain(console)
        self.assertEqual(writes_to(self.stub, "/ch/01/mix/on"), [[0]])

        self.stub.received.clear()
        await console.set_mute(Target("ch", 1), False)
        await drain(console)
        self.assertEqual(writes_to(self.stub, "/ch/01/mix/on"), [[1]])

    async def test_main_lr_addresses_through_st(self):
        console = await self.connected()
        await console.set_fader(Target("main", 0), 0.0)
        await drain(console)
        self.assertIn("/main/st/mix/fader", addresses(self.stub))

    async def test_faders_and_sends_do_not_share_a_converter(self):
        """1024 detents on a fader, 161 on a send — defect (j).

        Invisible while everything is normalized end to end, and wrong the
        moment dB enters the picture, which is exactly what the contract
        requires.
        """
        console = await self.connected()
        await console.set_fader(Target("ch", 1), -20.5)
        await console.set_send(Target("ch", 1), Target("bus", 16), db=-20.5)
        await drain(console)

        fader = writes_to(self.stub, "/ch/01/mix/fader")[0][0]
        send = writes_to(self.stub, "/ch/01/mix/16/level")[0][0]
        self.assertAlmostEqual(fader, values.db_to_level(-20.5, 1024), places=6)
        self.assertAlmostEqual(send, values.db_to_level(-20.5, 161), places=6)
        self.assertNotAlmostEqual(fader, send, places=6)

    async def test_send_on_and_level_are_both_written(self):
        console = await self.connected()
        await console.set_send(Target("ch", 3), Target("bus", 16),
                               db=-6.0, on=True)
        await drain(console)
        self.assertEqual(writes_to(self.stub, "/ch/03/mix/16/on"), [[1]])
        self.assertTrue(writes_to(self.stub, "/ch/03/mix/16/level"))

    async def test_send_tap_writes_the_odd_bus_of_the_pair(self):
        """X32 taps move in pairs and only the odd bus carries the leaf.

        ``/ch/01/mix/16/type`` is not an error the console reports; it is a
        write into a leaf that does not exist.
        """
        console = await self.connected()
        await console.set_send(Target("ch", 1), Target("bus", 16),
                               db=-6.0, tap=Tap.PRE_FADER)
        await drain(console)
        self.assertEqual(writes_to(self.stub, "/ch/01/mix/15/type"), [[3]])
        self.assertNotIn("/ch/01/mix/16/type", addresses(self.stub))

    async def test_eq_goes_on_the_wire_normalized(self):
        """Defect (a) in the direction that matters most.

        ``set_eq_band(ch, 2, 3 kHz)`` must not put ``3000.0`` on the wire.
        PR #62 did, the console clamped it to 1.0, and the band landed at
        20 kHz with nothing anywhere reporting a problem.
        """
        console = await self.connected()
        await console.set_eq_band(
            Target("ch", 1), 2,
            EQBand(freq_hz=3000.0, gain_db=-4.0, q=2.0, type="peq"))
        await drain(console)

        freq = writes_to(self.stub, "/ch/01/eq/2/f")[0][0]
        gain = writes_to(self.stub, "/ch/01/eq/2/g")[0][0]
        q = writes_to(self.stub, "/ch/01/eq/2/q")[0][0]
        for value in (freq, gain, q):
            self.assertGreaterEqual(value, 0.0)
            self.assertLessEqual(value, 1.0)
        self.assertAlmostEqual(freq, values.value_to_logf(3000.0, 20.0, 20000.0),
                               places=6)
        self.assertAlmostEqual(
            values.logf_to_value(freq, 20.0, 20000.0), 3000.0, places=3)
        # Q's range is *descending* — 10.0 down to 0.3 — and a converter that
        # assumes min < max lands on the wrong end of the control.
        self.assertAlmostEqual(values.logf_to_value(q, 10.0, 0.3), 2.0, places=3)
        self.assertEqual(writes_to(self.stub, "/ch/01/eq/2/type"), [[2]])  # PEQ

    async def test_eq_band_range_is_enforced_per_node(self):
        console = await self.connected()
        with self.assertRaises(WriteRejected):
            await console.set_eq_band(Target("ch", 1), 5,
                                      EQBand(freq_hz=1000.0, gain_db=0.0, q=1.0))
        # A bus has six bands where a channel has four.
        await console.set_eq_band(Target("bus", 1), 6,
                                  EQBand(freq_hz=1000.0, gain_db=0.0, q=1.0))

    async def test_dyn_ratio_is_an_enum_index_not_a_float(self):
        """Defect (d). Index 4 is 2.5:1, not 4:1."""
        console = await self.connected()
        await console.set_compressor(
            Target("ch", 1), Dynamics(threshold_db=-18.0, ratio=4.0))
        await drain(console)
        sent = writes_to(self.stub, "/ch/01/dyn/ratio")
        self.assertEqual(sent, [[dyn_ratio_index(4.0)]])
        self.assertIsInstance(sent[0][0], int)
        self.assertNotIsInstance(sent[0][0], float)

    async def test_an_off_detent_ratio_snaps_and_the_receipt_says_where(self):
        console = await self.connected()
        receipt = await console.set_compressor(
            Target("ch", 1), Dynamics(threshold_db=-18.0, ratio=4.4))
        await drain(console)
        self.assertEqual(receipt.value.ratio, 4.0)

    async def test_makeup_gain_addresses_mgain(self):
        """Defect (e): ``dyn/gain`` appears zero times in the reference."""
        console = await self.connected()
        await console.set_compressor(
            Target("ch", 1), Dynamics(threshold_db=-18.0, makeup_db=6.0))
        await drain(console)
        seen = addresses(self.stub)
        self.assertIn("/ch/01/dyn/mgain", seen)
        self.assertNotIn("/ch/01/dyn/gain", seen)
        self.assertEqual(self.stub.errors, [])

    async def test_gate_and_comp_thresholds_use_their_own_ranges(self):
        """A gate reaches −80 dB; a compressor stops at −60."""
        console = await self.connected()
        await console.set_gate(Target("ch", 1),
                               Dynamics(threshold_db=-40.0, type="gate"))
        await console.set_compressor(Target("ch", 1),
                                     Dynamics(threshold_db=-40.0))
        await drain(console)
        gate = writes_to(self.stub, "/ch/01/gate/thr")[0][0]
        comp = writes_to(self.stub, "/ch/01/dyn/thr")[0][0]
        self.assertAlmostEqual(values.linf_to_value(gate, -80.0, 0.0), -40.0,
                               places=4)
        self.assertAlmostEqual(values.linf_to_value(comp, -60.0, 0.0), -40.0,
                               places=4)
        self.assertNotAlmostEqual(gate, comp, places=4)

    async def test_channel_names_truncate_to_twelve_and_say_so(self):
        console = await self.connected()
        receipt = await console.set_channel_name(Target("ch", 1),
                                                 "Worship Leader")
        await drain(console)
        self.assertEqual(receipt.value, "Worship Lead")
        self.assertEqual(writes_to(self.stub, "/ch/01/config/name"),
                         [["Worship Lead"]])

    async def test_the_dB_floor_is_reported_as_minus_ninety_not_off(self):
        """Level 0.0 really is −oo on the desk, and −90 dB quantises onto it.

        Reporting ``-inf`` for a finite request would make "parked at the
        bottom" indistinguishable from "off", which is a distinction the
        mirror's whole confidence model exists to preserve.
        """
        console = await self.connected()
        await console.set_fader(Target("ch", 1), -90.0)
        self.assertEqual(console.get_fader(Target("ch", 1)).value, -90.0)
        await console.set_fader(Target("ch", 1), float("-inf"))
        self.assertEqual(console.get_fader(Target("ch", 1)).value,
                         float("-inf"))

    def test_fader_quantisation_is_the_worst_case_not_the_unity_case(self):
        """0.02 dB near unity, 0.235 at the bottom — and the tolerance has to
        answer for the whole range, because it is asked without a dB value."""
        console = self.make()
        step = console.fader_quantisation_db(Target("ch", 1))
        self.assertAlmostEqual(step, FADER_QUANTISATION_DB)
        self.assertGreater(step, values.quantisation_db(0.0, 1024))
        for db in (-90.0, -80.0, -61.0, -40.0, -20.0, -6.0, 0.0, 10.0):
            with self.subTest(db=db):
                self.assertLessEqual(values.quantisation_db(db, 1024),
                                     step + 1e-9)
        # Sends are six and a half times coarser, which is why they never
        # share this number.
        self.assertGreater(SEND_QUANTISATION_DB, step * 5)

    async def test_a_dca_has_no_pan_and_says_so(self):
        console = await self.connected()
        with self.assertRaises(WriteRejected):
            await console.set_pan(Target("dca", 1), 0.5)

    async def test_a_send_to_the_wrong_destination_space_is_refused(self):
        console = await self.connected()
        with self.assertRaises(WriteRejected):
            await console.set_send(Target("ch", 1), Target("mtx", 1), db=-6.0)
        with self.assertRaises(WriteRejected):
            await console.set_send(Target("bus", 1), Target("bus", 2), db=-6.0)
        # …and the pairs that do exist are fine.
        await console.set_send(Target("ch", 1), Target("bus", 1), db=-6.0)
        await console.set_send(Target("bus", 1), Target("mtx", 1), db=-6.0)


# =====================================================================
#  Read-back reply correlation
# =====================================================================

class TestReadBackCorrelation(X32TestCase):
    """A read-back must be answered by *its own* reply, not the next one.

    OSC over UDP has no request id, so a GET and its reply are correlated only
    by time. The adapter used to ignore even that: any datagram at the address
    resolved the oldest waiter. The connect-time reconcile sweep issues a GET
    for every leaf on the desk — including the mute leaf — and at the wire
    budget those replies are still arriving seconds later. One of them landing
    between a mute write and that write's read-back GET made the read-back
    "verify" the value the desk held *before* the write.

    That is a silent, safety-relevant lie: ``set_mute(False)`` returning a
    CONFIRMED ``muted=True``. It reproduced on CPython 3.11 and not on 3.14 —
    the two schedule the pacer a different number of loop turns apart — so
    these tests inject the stale reply by hand rather than trusting either
    interpreter's ordering to expose it.
    """

    MUTE_ADDRESS = "/ch/01/mix/on"

    def _inject_stale_reply_on_write(self, console, value):
        """Land a reply carrying `value` the instant the write hits the wire.

        This is the race window, forced open: the write has just been sent, so
        the read-back's GET is registered but still queued behind the pacer's
        20 ms gap, and its waiter has not been armed. A desk answering an
        earlier GET at that exact moment is ordinary UDP, not a pathology.
        """
        transport = self.transports[-1]
        original_send = transport.send
        witnessed = []

        def racing_send(data):
            original_send(data)
            message = decode(data)
            if message.address == self.MUTE_ADDRESS and message.args:
                witnessed.append(bool(console._pending.get(self.MUTE_ADDRESS)))
                transport.deliver(encode(self.MUTE_ADDRESS, value))

        transport.send = racing_send
        return witnessed

    async def test_a_stale_reply_cannot_confirm_a_mute_write(self):
        """The regression. ``set_mute(False)`` must never read back muted."""
        console = await self.connected()
        target = Target("ch", 1)
        await console.set_mute(target, True)
        await drain(console)

        # 0 is ``mix/on`` off — the desk muted, which is what it held before
        # the unmute below. This is the reply that used to win.
        witnessed = self._inject_stale_reply_on_write(console, 0)
        receipt = await console.set_mute(target, False)
        await drain(console)

        self.assertEqual(witnessed, [True],
                         "the stale reply did not land inside the race window "
                         "— this test is no longer testing anything")
        self.assertIs(console.get_mute(target).value, False)
        self.assertIs(console.get_mute(target).confidence, Confidence.CONFIRMED)
        self.assertTrue(receipt.verified)

    async def test_the_same_holds_for_the_mute_direction(self):
        """Muting must not be confirmed by a stale *unmuted* reply either."""
        console = await self.connected()
        target = Target("ch", 1)
        await console.set_mute(target, False)
        await drain(console)

        witnessed = self._inject_stale_reply_on_write(console, 1)
        receipt = await console.set_mute(target, True)
        await drain(console)

        self.assertEqual(witnessed, [True])
        self.assertIs(console.get_mute(target).value, True)
        self.assertTrue(receipt.verified)

    async def test_an_unarmed_waiter_still_feeds_the_mirror(self):
        """Refusing to *correlate* a datagram is not refusing to *read* it.

        A delta the adapter declines to treat as its own reply is still news
        from the desk, and dropping it would trade a read-back bug for a
        mirror that misses another operator's changes.
        """
        console = await self.connected()
        target = Target("ch", 1)
        transport = self.transports[-1]
        transport.deliver(self.stub.delta(self.MUTE_ADDRESS, 0))
        await drain(console)
        self.assertIs(console.get_mute(target).value, True)
        self.assertIs(console.get_mute(target).confidence, Confidence.CONFIRMED)

    async def test_a_read_back_survives_the_sweep_it_overtakes(self):
        """End to end, with the real sweep still draining underneath it.

        No injection: this is the shipping connect path, where the bug was
        found. ``connected()`` drains first, so this drives a second console
        and writes while the sweep is genuinely mid-flight.
        """
        console = self.make()
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        target = Target("ch", 1)
        self.assertTrue(console._bulk, "the sweep already drained — the race "
                                       "window this test needs is not open")
        await console.set_mute(target, True)
        self.assertIs(console.get_mute(target).value, True)
        await console.set_mute(target, False)
        self.assertIs(console.get_mute(target).value, False)


# =====================================================================
#  The connect sweep versus the operator
# =====================================================================

class TestSweepPrecedence(X32TestCase):
    """The connect sweep must never revert a write the operator just made.

    ``connect()`` returns with ~240 bulk GETs still queued — five seconds of
    them at the 20 ms wire budget. Every one of those asked the desk for a
    value *before* the operator touched anything, and every one of their
    replies is, on the wire, byte-for-byte a ``/xremote`` delta: same
    address, same type tag, same float. Nothing in the datagram says which it
    is.

    So the adapter used to fold them all into the mirror as CONFIRMED, and a
    fader moved in the first few seconds after connect snapped back to the
    desk's pre-connect value — at the one confidence the UI does not grey
    out, so the operator saw a solid, wrong number and no warning. PR #73
    found this while fixing its sibling and left it: closing it needs an
    issued-at generation per leaf, and a decision about which datagram wins.

    The decision these tests pin down: **a reply that cannot possibly reflect
    a write we have already committed to loses.** A datagram we have nothing
    outstanding to explain still wins, because that one really is another
    operator — which is the second half of this class and the thing that must
    not regress to buy the first half.
    """

    FADER = "/ch/01/mix/fader"
    MUTE = "/ch/01/mix/on"

    async def _sweeping(self) -> X32Adapter:
        """A console whose connect sweep is still in flight, as shipped."""
        console = self.make()
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        self.assertTrue(console._bulk,
                        "the sweep already drained — the window these tests "
                        "need is not open")
        return console

    def _unanswered_gets(self, address) -> int:
        """How many bare-address GETs the *desk* has taken and not answered.

        Read off the stub rather than the adapter's own bookkeeping, so the
        premise of these tests survives being pointed at an adapter that has
        no such bookkeeping — which is the only way they can fail on the code
        they are regression tests for.
        """
        return sum(1 for m in self.stub.received
                   if m.address == address and not m.args)

    async def _sweep_gets_stuck_on(self, console, address) -> None:
        """Let the sweep's GET for `address` reach the desk, and hold the reply.

        A leaf that has been asked and not yet answered is the ordinary state
        of all ~240 sweep leaves for five seconds after ``connect()``. Held
        with the stub's ``silent_addresses`` rather than a patched transport,
        so the GET genuinely went out and genuinely is owed an answer — the
        test then chooses when that answer lands.
        """
        self.stub.silent_addresses.add(address)
        self.assertTrue(
            await self.run_until(lambda: self._unanswered_gets(address) == 1),
            f"the sweep never reached {address} — nothing is outstanding, so "
            f"there is no race left to lose")

    def _answer_when_the_write_is_sent(self, console, address, value):
        """Release the held reply as the operator's write reaches the wire.

        Order matters and this is the honest one: the sweep asked first, so
        the desk answers it first. The reply therefore lands *after* the
        write is on the wire and *before* the read-back's own GET is — which
        is a plain in-order exchange, not a reordered one, and is exactly the
        interleave that used to lose.
        """
        transport = self.transports[-1]
        original_send = transport.send
        witnessed = []

        def racing_send(data):
            original_send(data)
            message = decode(data)
            if message.address == address and message.args:
                witnessed.append(self._unanswered_gets(address))
                transport.deliver(encode(address, value))

        transport.send = racing_send
        return witnessed

    # ── the regression ──────────────────────────────────────────────
    async def test_a_sweep_reply_cannot_revert_a_fader_move(self):
        """The measurement from #73's follow-up list, now an assertion.

            immediately after set_fader:  optimistic -11.99
            after sweep fully drains:     confirmed  -inf     ← reverted

        No patching at all: the sweep's GET is genuinely outstanding, the
        operator moves the fader, and the desk answers the older question.
        """
        console = await self._sweeping()
        target = Target("ch", 1)
        await self._sweep_gets_stuck_on(console, self.FADER)

        await console.set_fader(target, -11.99)
        self.assertEqual(console.get_fader(target).confidence,
                         Confidence.OPTIMISTIC)

        # 0.0 is the fader's cold value — ``-inf`` dB, and what the desk
        # answers a GET issued before anybody wrote to this leaf.
        self.assertEqual(self._unanswered_gets(self.FADER), 1,
                         "nothing is outstanding at this leaf — the reply "
                         "below would be an ordinary delta, not a stale echo")
        self.transports[-1].deliver(encode(self.FADER, 0.0))
        await drain(console)

        reading = console.get_fader(target)
        self.assertNotEqual(reading.value, MINUS_INF,
                            "the connect sweep reverted the operator's fader")
        self.assertAlmostEqual(reading.value, -11.99,
                               delta=FADER_QUANTISATION_DB)
        self.assertEqual(console.stale_replies_dropped, 1)

    async def test_a_sweep_reply_cannot_revert_a_mute(self):
        """Same shape, on the leaf where being wrong is a hot mic.

            after verified unmute : False confirmed
            after late stale reply: True  confirmed   ← flipped back

        The desk is silent on this leaf for the whole test, which is the
        ordinary UDP case the read-back is written to survive: the reply was
        lost. So the read-back cannot rescue the mirror here, and what the
        operator is left looking at is whatever the stale reply did to it.
        """
        console = await self._sweeping()
        target = Target("ch", 1)
        await self._sweep_gets_stuck_on(console, self.MUTE)

        # 0 is ``mix/on`` off: the desk muted, which is what it held before
        # the unmute. This is the reply that used to win.
        witnessed = self._answer_when_the_write_is_sent(console, self.MUTE, 0)
        receipt = await console.set_mute(target, False)
        await drain(console)

        self.assertEqual(witnessed, [1],
                         "the stale reply did not land with the sweep's GET "
                         "outstanding — this test is no longer testing "
                         "anything")
        self.assertIs(console.get_mute(target).value, False,
                      "the connect sweep re-muted a channel the operator had "
                      "just unmuted")
        self.assertTrue(receipt.accepted)
        self.assertFalse(receipt.verified,
                         "the desk never answered the read-back, so nothing "
                         "corroborated this write and the receipt must say so")
        self.assertEqual(console.stale_replies_dropped, 1)

    async def test_the_whole_sweep_draining_leaves_the_write_standing(self):
        """No injection: the shipping connect path, all 237 GETs of it.

        The narrow tests above force the one interleave that loses. This one
        forces nothing and asserts the operator-visible claim end to end —
        which also makes it the test that catches the cheap wrong fix in the
        other direction. Suppress a little too eagerly and the sweep stops
        populating the mirror at all; that shows up here, not above.
        """
        console = await self._sweeping()
        target = Target("ch", 1)
        await console.set_fader(target, -11.99)
        await drain(console)
        self.assertFalse(console._bulk)
        self.assertAlmostEqual(console.get_fader(target).value, -11.99,
                               delta=FADER_QUANTISATION_DB)
        self.assertEqual(console.get_fader(Target("ch", 9)).confidence,
                         Confidence.CONFIRMED,
                         "the sweep stopped populating leaves nobody wrote to")

    # ── the half that must not regress ──────────────────────────────
    async def test_an_external_delta_still_lands_confirmed(self):
        """Mixing Station moved the fader. That is news, and it wins.

        The cheap way to pass every test above is to stop believing the desk
        during a sweep. That would trade a revert for a mirror that silently
        misses every other operator on the network, which is worse: the
        revert at least eventually reconciles.
        """
        console = await self.connected()
        target = Target("ch", 1)
        await console.set_fader(target, -11.99)
        await drain(console)

        self.transports[-1].deliver(self.stub.delta(self.FADER, 0.5))
        await drain(console)

        reading = console.get_fader(target)
        self.assertEqual(reading.confidence, Confidence.CONFIRMED)
        self.assertNotAlmostEqual(reading.value, -11.99,
                                  delta=FADER_QUANTISATION_DB)
        self.assertEqual(console.stale_replies_dropped, 0,
                         "an unsolicited delta was mistaken for our own "
                         "stale reply")

    async def test_an_external_delta_lands_confirmed_mid_sweep_too(self):
        """Including while the sweep is still draining underneath it.

        The sweep is the situation the guard exists for, so it is also the
        situation where suppressing another operator would be easiest to miss.
        """
        console = await self._sweeping()
        target = Target("ch", 2)
        address = "/ch/02/mix/fader"
        await console.set_fader(Target("ch", 1), -11.99)   # a write elsewhere

        self.transports[-1].deliver(self.stub.delta(address, 0.5))
        await drain(console)
        self.assertEqual(console.get_fader(target).confidence,
                         Confidence.CONFIRMED)

    async def test_an_external_delta_wins_on_the_very_leaf_we_wrote(self):
        """Once our own outstanding GETs are accounted for, the desk wins again.

        The guard is not "distrust this leaf for a while". It spends one
        outstanding GET per datagram, and the moment there is nothing left
        that could explain a datagram as our own stale echo, the desk is
        authoritative again — even on a leaf we just wrote.
        """
        console = await self._sweeping()
        target = Target("ch", 1)
        await self._sweep_gets_stuck_on(console, self.FADER)
        await console.set_fader(target, -11.99)
        self.transports[-1].deliver(encode(self.FADER, 0.0))
        await drain(console)
        self.assertEqual(console.stale_replies_dropped, 1)

        self.stub.silent_addresses.discard(self.FADER)
        self.transports[-1].deliver(self.stub.delta(self.FADER, 0.75))
        await drain(console)
        reading = console.get_fader(target)
        self.assertEqual(reading.confidence, Confidence.CONFIRMED)
        self.assertNotAlmostEqual(reading.value, -11.99,
                                  delta=FADER_QUANTISATION_DB)
        self.assertEqual(console.stale_replies_dropped, 1,
                         "the delta after the stale reply was dropped too — "
                         "the guard is suppressing the leaf, not the echo")

    # ── the machinery, pinned directly ──────────────────────────────
    async def test_a_get_is_stamped_when_it_is_sent_not_when_it_is_queued(self):
        """The generation a GET carries is the desk's, not the queue's.

        The urgent lane overtakes the bulk one and the pacer may already be
        holding a popped frame, so queue order is not send order. A GET
        stamped at queue time would claim to have been asked after a write
        that in fact reaches the desk later.
        """
        console = await self.connected()
        address = self.FADER
        self.assertEqual(console._wire_generation.get(address, 0), 0)

        await console.set_fader(Target("ch", 1), -11.99)
        # Queued, therefore committed — but not yet on the wire.
        self.assertEqual(console._generation[address], 1)
        self.assertEqual(console._wire_generation.get(address, 0), 0)
        await drain(console)
        self.assertEqual(console._wire_generation[address], 1)

    async def test_a_get_that_was_never_answered_stops_suppressing(self):
        """A reply that never comes must not blind its leaf forever.

        UDP loses datagrams and the desk answers some GETs with silence. An
        outstanding record with nothing to retire it would make every later
        datagram at that leaf look like our own echo.
        """
        clock = MockClock()
        console = await self.connected(pace_clock=clock,
                                       sleep_fn=self.pacer_sleeper)
        self.pacer_sleeper.clock = clock
        address = self.FADER
        console._register_get(address)
        console._bump_generation(address)
        self.assertTrue(console._inflight[address])

        clock.advance(GET_REPLY_WINDOW_S + 0.001)
        self.transports[-1].deliver(self.stub.delta(address, 0.5))
        await drain(console)
        self.assertEqual(console.get_fader(Target("ch", 1)).confidence,
                         Confidence.CONFIRMED)
        self.assertNotIn(address, console._inflight)

    async def test_a_reconnect_does_not_blind_the_next_sweep(self):
        """Generations only count up, so a dropped write could strand a leaf.

        A write queued but never sent leaves the committed generation ahead
        of the wire's. Carried across a reconnect, every reply to the *next*
        connect sweep would look stale and that leaf would never populate
        again. Teardown catches the wire generation up for exactly this.
        """
        console = await self.connected()
        address = self.FADER
        console._bump_generation(address)          # a write that never went out
        self.assertGreater(console._generation[address],
                           console._wire_generation.get(address, 0))
        await console._shutdown_transport()
        self.assertEqual(console._wire_generation[address],
                         console._generation[address])
        self.assertEqual(console._inflight, {})

    async def test_the_frame_classifier_reads_the_console_s_own_rule(self):
        """Args means write, no args means GET — and only writes bump."""
        console = await self.connected()
        self.assertIsNone(_write_address_of(encode(self.FADER)))
        self.assertEqual(_write_address_of(encode(self.FADER, 0.5)), self.FADER)
        # ``/xremote`` carries nothing, so it is not a write to anything.
        self.assertIsNone(_write_address_of(encode("/xremote")))


# =====================================================================
#  Reads, deltas and read-back
# =====================================================================

class TestMirror(X32TestCase):

    async def test_reads_never_touch_the_wire(self):
        console = await self.connected()
        target = Target("ch", 1)
        for getter in (console.get_fader, console.get_mute, console.get_pan,
                       console.get_channel_name, console.get_gain,
                       console.get_phantom):
            getter(target)
        console.get_send(target, Target("bus", 1))
        console.get_eq_band(target, 1)
        self.assertEqual(self.stub.received, [])

    async def test_a_delta_from_another_client_lands_confirmed(self):
        """The desk pushes *other* clients' changes and never our own, which
        is the entire reason ``OPTIMISTIC`` exists."""
        console = await self.connected()
        transport = self.transports[-1]
        transport.deliver(self.stub.delta("/ch/01/mix/fader", 0.75))
        await asyncio.sleep(0)
        reading = console.get_fader(Target("ch", 1))
        self.assertIs(reading.confidence, Confidence.CONFIRMED)
        # Snapped to the 1024-step grid on the way in — 0.75 is not a detent,
        # so the honest value is the nearest one the desk can actually hold.
        expected = values.level_to_db(values.quantise_level(0.75, 1024))
        self.assertAlmostEqual(reading.value, expected, places=9)
        self.assertAlmostEqual(reading.value, values.level_to_db(0.75),
                               delta=console.fader_quantisation_db(
                                   Target("ch", 1)))

    async def test_a_mute_delta_is_inverted_on_the_way_in(self):
        console = await self.connected()
        transport = self.transports[-1]
        transport.deliver(self.stub.delta("/ch/02/mix/on", 0))
        await asyncio.sleep(0)
        self.assertIs(console.get_mute(Target("ch", 2)).value, True)
        transport.deliver(self.stub.delta("/ch/02/mix/on", 1))
        await asyncio.sleep(0)
        self.assertIs(console.get_mute(Target("ch", 2)).value, False)

    async def test_a_send_delta_merges_rather_than_replacing(self):
        console = await self.connected()
        transport = self.transports[-1]
        transport.deliver(self.stub.delta("/ch/01/mix/16/on", 1))
        await asyncio.sleep(0)
        transport.deliver(self.stub.delta("/ch/01/mix/16/level", 0.5))
        await asyncio.sleep(0)
        send = console.get_send(Target("ch", 1), Target("bus", 16)).value
        self.assertIsInstance(send, Send)
        self.assertTrue(send.on)
        self.assertAlmostEqual(send.db, values.level_to_db(0.5), places=6)

    async def test_a_mute_is_verified_by_read_back(self):
        """Tier 3. A fader ride is fire-and-forget; a hot mic is not."""
        console = await self.connected()
        receipt = await console.set_mute(Target("ch", 1), True)
        self.assertTrue(receipt.accepted)
        self.assertTrue(receipt.verified)
        self.assertIs(console.get_mute(Target("ch", 1)).confidence,
                      Confidence.CONFIRMED)

    async def test_a_fader_is_not_verified(self):
        console = await self.connected()
        receipt = await console.set_fader(Target("ch", 1), -12.0)
        self.assertTrue(receipt.accepted)
        self.assertFalse(receipt.verified)
        self.assertIs(console.get_fader(Target("ch", 1)).confidence,
                      Confidence.OPTIMISTIC)

    async def test_a_send_on_read_back_verifies_despite_float32(self):
        """The wire carries float32, so level ``96/160`` returns as
        ``0.60000002384`` and naively converts to −5.999999 dB.

        Compared against the −6.0 that was written, that is a disagreement on
        every correct write. Snapping the read-back to the console's own step
        grid is what makes verification mean something.
        """
        console = await self.connected()
        receipt = await console.set_send(Target("ch", 1), Target("bus", 16),
                                         db=-6.0, on=True)
        self.assertTrue(receipt.accepted)
        self.assertTrue(receipt.verified, receipt.reason)
        self.assertEqual(receipt.value.db, -6.0)

    async def test_a_fader_delta_snaps_to_the_console_step_grid(self):
        console = await self.connected()
        transport = self.transports[-1]
        import struct
        # What a real desk echoes: the float32 of the level we wrote.
        level32 = struct.unpack("<f", struct.pack("<f", 966 / 1023.0))[0]
        transport.deliver(self.stub.delta("/ch/01/mix/fader", level32))
        await asyncio.sleep(0)
        self.assertEqual(console.get_fader(Target("ch", 1)).value,
                         values.level_to_db(966 / 1023.0))

    async def test_a_silent_desk_leaves_the_write_accepted_but_unverified(self):
        """On UDP a lost command is indistinguishable from a rejected one, so
        the honest receipt says accepted and not verified — never False."""
        console = await self.connected()
        self.stub.silent_addresses.add("/ch/01/mix/on")
        receipt = await console.set_mute(Target("ch", 1), True)
        self.assertTrue(receipt.accepted)
        self.assertFalse(receipt.verified)
        self.assertIn("read-back", receipt.reason)
        with self.assertRaises(TypeError):
            bool(receipt)

    async def test_a_staggered_refresh_reads_only_what_the_mirror_holds(self):
        console = await self.connected()
        await console.set_fader(Target("ch", 5), -10.0)
        await drain(console)
        self.stub.received.clear()
        await console.refresh(mode="staggered")
        await drain(console)
        self.assertIn("/ch/05/mix/fader", addresses(self.stub))
        self.assertLess(len(self.stub.received), 100)


# =====================================================================
#  Meters
# =====================================================================

class TestMeters(X32TestCase):

    async def test_meters_are_requested_as_a_subscription_not_a_poll(self):
        """Defect (c): PR #62 polled a bare ``/meters/1`` GET at 20 Hz.

        The address is ``/meters`` with the bank as a *string argument*, and
        the result is a ten-second subscription.
        """
        console = await self.connected()
        handle = await console.subscribe_meters(("strip",), 10.0,
                                                lambda frame: None)
        self.addAsyncCleanup(console.unsubscribe, handle)
        await drain(console)
        requests = [m for m in self.stub.received if m.address == "/meters"]
        self.assertTrue(requests)
        self.assertEqual(requests[0].args[0], "/meters/6")
        self.assertNotIn("/meters/6", addresses(self.stub))
        self.assertTrue(self.stub.meters_alive(6))

    async def test_the_subscription_is_rearmed_before_it_expires(self):
        """``/meters`` lasts ten seconds. Re-arm at eight, never poll."""
        self.assertLess(METER_REARM_S, 10.0)
        self.console = console = self.timed()
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        handle = await console.subscribe_meters(("strip",), 10.0,
                                                lambda frame: None)
        self.addAsyncCleanup(console.unsubscribe, handle)
        await self.settle()

        # Step to just before each expiry and check the desk still has us.
        for moment in (7.9, 15.9, 23.9, 31.9):
            await self.advance_to(moment)
            self.assertTrue(self.stub.meters_alive(6),
                            f"meter subscription lapsed before {moment}s")

        rearms = [m for m in self.stub.received if m.address == "/meters"]
        self.assertGreaterEqual(len(rearms), 4)

    async def test_the_golden_blob_decodes_little_endian(self):
        """Defect (b), the one that reads a silent console as a meter bridge
        at full scale.

        The blob's outer size is big-endian because OSC says so; the count and
        every sample inside it are little-endian because the console dumps
        native memory onto the wire. This is the reference's own ``/meters/6``
        example, delivered through the real listener.
        """
        console = await self.connected()
        frames = []
        handle = await console.subscribe_meters(("strip",), 10.0, frames.append)
        self.addAsyncCleanup(console.unsubscribe, handle)
        await drain(console)

        self.transports[-1].deliver(GOLDEN_METERS_6)
        await asyncio.sleep(0)

        self.assertEqual(len(frames), 1)
        frame = frames[0]
        self.assertEqual(frame.bank, "meters/6")
        self.assertEqual(len(frame.values), 4)
        # Little-endian: 9.6e-06, 0.99999982, 1.0, 3.98e-07.
        self.assertAlmostEqual(frame.values[1], 0.0, places=4)
        self.assertAlmostEqual(frame.values[2], 0.0, places=6)
        self.assertLess(frame.values[0], -90.0)
        # Big-endian would put -1.3e+37 in the first slot, and no clamp
        # anywhere in this path would hide that.
        for value in frame.values:
            self.assertGreater(value, -1000.0)

    async def test_meter_headroom_is_not_clamped_at_unity(self):
        """X32 meter floats run to 8.0 (≈ +18 dBFS). Clamping at 0 dBFS hides
        clipping from the one operator who could do something about it."""
        console = await self.connected()
        frames = []
        handle = await console.subscribe_meters(("strip",), 10.0, frames.append)
        self.addAsyncCleanup(console.unsubscribe, handle)
        await drain(console)

        self.transports[-1].deliver(
            self.stub.meter_blob(6, (0.0, 1.0, 8.0, 2.0)))
        await asyncio.sleep(0)
        values_out = frames[-1].values
        self.assertEqual(values_out[0], float("-inf"))
        self.assertAlmostEqual(values_out[1], 0.0, places=6)
        self.assertGreater(values_out[2], 18.0)
        self.assertGreater(values_out[3], 0.0)

    async def test_packed_banks_are_refused_rather_than_misread(self):
        """Banks 15 and 16 pack pairs of shorts, not float32s."""
        console = await self.connected()
        for bank in (15, 16):
            with self.subTest(bank=bank):
                with self.assertRaises(WriteRejected):
                    await console.subscribe_meters((bank,), 10.0,
                                                   lambda frame: None)

    async def test_unsubscribing_stops_the_rearm_and_the_callbacks(self):
        console = await self.connected()
        frames = []
        handle = await console.subscribe_meters(("strip",), 10.0, frames.append)
        await drain(console)
        await console.unsubscribe(handle)
        self.assertEqual(console.meter_tasks_running, 0)

        self.transports[-1].deliver(GOLDEN_METERS_6)
        await asyncio.sleep(0)
        self.assertEqual(frames, [])


# =====================================================================
#  Scenes and the monitor bus
# =====================================================================

class TestScenesAndMonitorBus(X32TestCase):

    async def test_goscene_is_zero_based_on_the_wire(self):
        console = await self.connected()
        await console.recall_scene(3, confirm=True)
        await drain(console)
        self.assertEqual(self.stub.scene_recalls, [2])

    async def test_a_scene_recall_needs_confirmation(self):
        console = await self.connected()
        with self.assertRaises(WriteRejected):
            await console.recall_scene(1)
        self.assertEqual(self.stub.scene_recalls, [])

    async def test_an_out_of_range_scene_is_refused(self):
        console = await self.connected()
        with self.assertRaises(WriteRejected):
            await console.recall_scene(101, confirm=True)

    async def test_the_monitor_plan_is_a_dry_run(self):
        console = await self.connected()
        plan = console.plan_monitor_source(MonitorBusConfig())
        self.assertTrue(plan.supported)
        self.assertTrue(plan.steps)
        self.assertEqual(self.stub.received, [])
        # The derived output-source index has to be checked once on hardware,
        # and printing it is how that happens.
        self.assertTrue(any(step.derived for step in plan.steps))
        self.assertTrue(any("derived" in w for w in plan.warnings))
        self.assertIn("verify on hardware", plan.describe())

    async def test_the_plan_warns_that_taps_move_in_pairs(self):
        console = await self.connected()
        plan = console.plan_monitor_source(MonitorBusConfig(index=16))
        self.assertTrue(any("pairs" in w for w in plan.warnings))
        tap_steps = [s for s in plan.steps if s.operation == "set_send_tap"]
        self.assertEqual(len(tap_steps), 1)
        self.assertEqual(tap_steps[0].detail["leaf_bus"], 15)

    async def test_a_stereo_lr_source_patches_left_and_right(self):
        """Main LR is a pair. Patching Main L to both legs gives the church a
        mono broadcast feed that looks right everywhere except in the room."""
        console = await self.connected()
        plan = console.plan_monitor_source(
            MonitorBusConfig(source="lr", dest_index=(3, 4)))
        await console.apply_monitor_plan(plan)
        await drain(console)
        self.assertEqual(writes_to(self.stub, "/outputs/main/03/src"), [[1]])
        self.assertEqual(writes_to(self.stub, "/outputs/main/04/src"), [[2]])
        # No bus to name or tap when the source is the main mix.
        self.assertEqual(writes_to(self.stub, "/bus/16/config/name"), [])

    async def test_a_matrix_source_is_addressable(self):
        console = await self.connected()
        plan = console.plan_monitor_source(
            MonitorBusConfig(source="matrix", index=2))
        await console.apply_monitor_plan(plan)
        await drain(console)
        self.assertEqual(writes_to(self.stub, "/outputs/main/01/src"), [[21]])

    async def test_an_unknown_destination_yields_an_unsupported_plan(self):
        console = await self.connected()
        plan = console.plan_monitor_source(
            MonitorBusConfig(destination="dante"))
        self.assertFalse(plan.supported)
        self.assertIn("dante", plan.reason)
        with self.assertRaises(WriteRejected):
            await console.apply_monitor_plan(plan)

    async def test_applying_the_plan_patches_the_outputs(self):
        console = await self.connected()
        plan = console.plan_monitor_source(MonitorBusConfig())
        await console.apply_monitor_plan(plan)
        await drain(console)
        # MixBus 16 is source index 19 in the reference's ordered list.
        self.assertEqual(writes_to(self.stub, "/outputs/main/01/src"), [[19]])
        self.assertEqual(writes_to(self.stub, "/outputs/main/02/src"), [[19]])
        self.assertEqual(writes_to(self.stub, "/outputs/main/01/pos"), [[8]])
        self.assertEqual(writes_to(self.stub, "/bus/16/config/name"),
                         [["REMOTE"]])
        self.assertEqual(writes_to(self.stub, "/ch/01/mix/15/type"), [[3]])
        self.assertEqual(self.stub.errors, [])

    async def test_the_monitor_bus_is_reasserted_after_a_scene_recall(self):
        """A recall overwrites every unsafed parameter — our REMOTE bus and
        its output patch included — and scene safes can be neither read nor
        set over OSC. So the plan is re-asserted, not assumed to have
        survived. This is defect (k): PR #62 could not even detect it.
        """
        console = await self.connected()
        plan = console.plan_monitor_source(MonitorBusConfig())
        await console.apply_monitor_plan(plan)
        await drain(console)
        self.stub.received.clear()

        events = []
        console.set_event_sink(lambda name, data: events.append(name))
        await console.recall_scene(2, confirm=True)
        await drain(console)

        self.assertEqual(self.stub.scene_recalls, [1])
        self.assertEqual(writes_to(self.stub, "/outputs/main/01/src"), [[19]])
        self.assertEqual(writes_to(self.stub, "/bus/16/config/name"),
                         [["REMOTE"]])
        self.assertIn("console_monitor_reasserted", events)

    async def test_no_plan_means_nothing_to_reassert(self):
        console = await self.connected()
        await console.recall_scene(1, confirm=True)
        await drain(console)
        self.assertEqual(writes_to(self.stub, "/outputs/main/01/src"), [])


# =====================================================================
#  Reconnect
# =====================================================================

class TestReconnect(X32TestCase):

    async def test_a_lost_transport_demotes_the_mirror_without_clearing_it(self):
        """Connection loss is a state transition, not an exception (§8).

        The operator keeps seeing the desk they had with every control greyed,
        which beats an empty surface by a distance mid-service.
        """
        console = await self.connected(auto_reconnect=False)
        await console.set_fader(Target("ch", 1), -12.0)
        self.transports[-1].drop_connection()

        self.assertFalse(console.is_connected())
        reading = console.get_fader(Target("ch", 1))
        self.assertIsNotNone(reading.value)
        self.assertIs(reading.confidence, Confidence.STALE)

    async def test_reconnect_retries_on_a_backoff_and_recovers(self):
        self.console = console = self.timed()
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        await self.settle()

        self.stub.go_away()
        self.transports[-1].drop_connection()
        self.assertFalse(console.is_connected())

        # 0.5, then 1.0, then 2.0 — a bounded backoff, not a tight retry.
        await self.advance_to(4.0)
        self.assertGreaterEqual(console.reconnect_attempts, 2)
        self.assertFalse(console.is_connected())

        self.stub.come_back()
        await self.advance_to(20.0)
        self.assertTrue(console.is_connected())
        # A reconnect builds a new socket rather than reviving a dead one.
        self.assertGreater(len(self.transports), 1)
        # …and the desk is subscribed again.
        self.assertTrue(self.stub.xremote_alive())

    async def test_reconnect_refills_the_mirror(self):
        self.console = console = self.timed()
        await console.connect()
        self.addAsyncCleanup(console.disconnect)
        await self.settle()
        self.stub.state["/ch/01/config/name"] = "Pulpit"

        self.stub.go_away()
        self.transports[-1].drop_connection()
        self.stub.come_back()
        await self.advance_to(10.0)

        self.assertTrue(console.is_connected())
        reading = console.get_channel_name(Target("ch", 1))
        self.assertEqual(reading.value, "Pulpit")
        self.assertIs(reading.confidence, Confidence.CONFIRMED)

    async def test_disconnect_stops_a_reconnect_in_flight(self):
        self.console = console = self.timed()
        await console.connect()
        await self.settle()

        self.stub.go_away()
        self.transports[-1].drop_connection()
        await self.advance_to(1.0)
        self.assertGreaterEqual(console.reconnect_attempts, 1)

        await console.disconnect()
        self.stub.come_back()
        attempts = console.reconnect_attempts
        await self.advance_to(60.0)
        self.assertEqual(console.reconnect_attempts, attempts)
        self.assertFalse(console.is_connected())

    async def test_auto_reconnect_can_be_switched_off(self):
        console = await self.connected(auto_reconnect=False)
        self.transports[-1].drop_connection()
        for _ in range(100):
            await asyncio.sleep(0)
        self.assertEqual(console.reconnect_attempts, 0)


# =====================================================================
#  Broker
# =====================================================================

class TestBroker(X32TestCase):

    def test_two_adapters_cannot_hold_the_same_desk(self):
        """Four ``/xremote`` slots, and X32-Edit plus a volunteer's tablet
        already want two of them. PAIO is one venue-side connection that fans
        out, never one per operator."""
        broker = ConsoleBroker()
        first = self.make(broker=broker)
        broker.register(first)
        second = self.make(broker=broker)
        with self.assertRaises(ConsoleBusy):
            broker.register(second)

    def test_the_broker_key_is_the_endpoint(self):
        self.assertEqual(self.make(endpoint="10.0.7.42:10023").broker_key,
                         "X32Adapter@10.0.7.42:10023")

    def test_the_process_wide_broker_is_available(self):
        self.assertIsInstance(BROKER, ConsoleBroker)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
