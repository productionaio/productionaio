"""State-mirror behaviour: confidence, TTL demotion, verification, reconcile.

Time is injected, never slept. A TTL test that sleeps is a slow test that
still only proves one timing; a fake clock proves the boundary exactly.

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
    MINUS_INF, Confidence, StateMirror, json_dumps, values_match,
)


class FakeClock:
    """A clock the test drives, so TTL boundaries are exact rather than racy."""

    def __init__(self, start: float = 0.0) -> None:
        self.t = start

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float) -> None:
        self.t += seconds


class MirrorTestCase(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.mirror = StateMirror(name="test", time_fn=self.clock, default_ttl=3.0)
        self.fader = ("ch", 1, "fader")
        self.mute = ("ch", 1, "mute")


class TestColdMirror(MirrorTestCase):
    def test_read_of_an_unknown_path_never_raises(self):
        reading = self.mirror.get(self.fader)
        self.assertIsNone(reading.value)
        self.assertIs(reading.confidence, Confidence.UNKNOWN)

    def test_unknown_read_carries_the_path_back(self):
        self.assertEqual(self.mirror.get(self.fader).path, self.fader)

    def test_accepts_a_list_as_a_path(self):
        self.mirror.set_confirmed(["ch", 1, "fader"], -10.0)
        self.assertEqual(self.mirror.get(("ch", 1, "fader")).value, -10.0)

    def test_len_and_contains(self):
        self.assertEqual(len(self.mirror), 0)
        self.mirror.set_confirmed(self.fader, -10.0)
        self.assertEqual(len(self.mirror), 1)
        self.assertIn(self.fader, self.mirror)


class TestConfidence(MirrorTestCase):
    def test_confirmed_write(self):
        reading = self.mirror.set_confirmed(self.fader, -20.0, source="x32")
        self.assertIs(reading.confidence, Confidence.CONFIRMED)
        self.assertEqual(reading.source, "x32")
        self.assertEqual(reading.updated_at, 0.0)

    def test_optimistic_write_is_believed_inside_its_ttl(self):
        self.mirror.set_optimistic(self.fader, -20.0, ttl=3.0)
        self.clock.advance(2.9)
        reading = self.mirror.get(self.fader)
        self.assertIs(reading.confidence, Confidence.OPTIMISTIC)
        self.assertTrue(reading.is_usable)

    def test_ttl_expiry_demotes_to_stale_and_keeps_the_value(self):
        self.mirror.set_optimistic(self.fader, -20.0, ttl=3.0)
        self.clock.advance(3.0)
        reading = self.mirror.get(self.fader)
        self.assertIs(reading.confidence, Confidence.STALE)
        # The UI greys the control; it does not blank it.
        self.assertEqual(reading.value, -20.0)
        self.assertFalse(reading.is_usable)
        self.assertTrue(reading.is_known)

    def test_demotion_happens_on_read_even_without_a_sweep(self):
        self.mirror.set_optimistic(self.fader, -20.0, ttl=1.0)
        self.clock.advance(5.0)
        # No expire() call — a caller that never runs the sweep still cannot
        # read an expired optimistic value as if it were live.
        self.assertIs(self.mirror.get(self.fader).confidence, Confidence.STALE)

    def test_expire_returns_what_it_demoted(self):
        self.mirror.set_optimistic(self.fader, -20.0, ttl=1.0)
        self.mirror.set_optimistic(self.mute, True, ttl=10.0)
        self.clock.advance(2.0)
        demoted = self.mirror.expire()
        self.assertEqual(demoted, (self.fader,))
        self.assertIs(self.mirror.get(self.mute).confidence, Confidence.OPTIMISTIC)

    def test_confirmation_clears_the_ttl(self):
        self.mirror.set_optimistic(self.fader, -20.0, ttl=1.0)
        self.mirror.set_confirmed(self.fader, -20.0)
        self.clock.advance(100.0)
        # Corroboration is exactly what the TTL was waiting for.
        self.assertIs(self.mirror.get(self.fader).confidence, Confidence.CONFIRMED)

    def test_confirmed_values_never_go_stale_on_their_own(self):
        self.mirror.set_confirmed(self.fader, -20.0)
        self.clock.advance(3600.0)
        self.assertIs(self.mirror.get(self.fader).confidence, Confidence.CONFIRMED)

    def test_default_ttl_is_used_when_none_given(self):
        self.mirror.set_optimistic(self.fader, -20.0)
        self.clock.advance(3.0)
        self.assertIs(self.mirror.get(self.fader).confidence, Confidence.STALE)

    def test_set_unknown_forgets_the_path(self):
        self.mirror.set_confirmed(self.fader, -20.0)
        self.mirror.set_unknown(self.fader)
        self.assertNotIn(self.fader, self.mirror)
        self.assertIs(self.mirror.get(self.fader).confidence, Confidence.UNKNOWN)


class TestConnectionLoss(MirrorTestCase):
    def test_demote_all_retains_values(self):
        self.mirror.set_confirmed(self.fader, -20.0)
        self.mirror.set_confirmed(self.mute, True)
        demoted = self.mirror.demote_all("connection lost")
        self.assertEqual(set(demoted), {self.fader, self.mute})
        # Connection loss is a state transition, not an exception: the operator
        # keeps seeing the last-known desk with every control greyed.
        self.assertEqual(self.mirror.get(self.fader).value, -20.0)
        self.assertIs(self.mirror.get(self.fader).confidence, Confidence.STALE)

    def test_clear_is_the_nuclear_option(self):
        self.mirror.set_confirmed(self.fader, -20.0)
        self.mirror.clear()
        self.assertEqual(len(self.mirror), 0)

    def test_confidence_counts(self):
        self.mirror.set_confirmed(self.fader, -20.0)
        self.mirror.set_optimistic(self.mute, True, ttl=1.0)
        counts = self.mirror.confidence_counts()
        self.assertEqual(counts["confirmed"], 1)
        self.assertEqual(counts["optimistic"], 1)
        self.clock.advance(2.0)
        self.assertEqual(self.mirror.confidence_counts()["stale"], 1)


class TestValuesMatch(unittest.TestCase):
    def test_minus_inf_matches_itself(self):
        # Plain subtraction would make this nan and compare False.
        self.assertTrue(values_match(MINUS_INF, MINUS_INF))
        self.assertFalse(values_match(MINUS_INF, -90.0))
        self.assertFalse(values_match(-90.0, MINUS_INF, tolerance=1000.0))

    def test_tolerance_covers_quantisation(self):
        # Qu's 7-bit fader is ~0.6 dB near unity; it will never read back what
        # you wrote, and an exact comparison would call every write a failure.
        self.assertTrue(values_match(-20.5, -20.4, tolerance=0.6))
        self.assertFalse(values_match(-20.5, -18.0, tolerance=0.6))

    def test_exact_by_default(self):
        self.assertFalse(values_match(-20.5, -20.4))

    def test_nan_never_matches(self):
        self.assertFalse(values_match(float("nan"), float("nan")))

    def test_non_floats_compare_directly(self):
        self.assertTrue(values_match(True, True))
        self.assertFalse(values_match(True, False))
        self.assertTrue(values_match("Pulpit", "Pulpit"))


class TestReadBackVerification(MirrorTestCase):
    def test_agreement_promotes_and_verifies(self):
        self.mirror.set_optimistic(self.mute, True, ttl=1.0)
        receipt = self.mirror.verify_readback(self.mute, True, True)
        self.assertTrue(receipt.accepted)
        self.assertTrue(receipt.verified)
        self.assertIs(self.mirror.get(self.mute).confidence, Confidence.CONFIRMED)

    def test_disagreement_records_the_consoles_value_not_ours(self):
        self.mirror.set_optimistic(self.mute, True, ttl=1.0)
        receipt = self.mirror.verify_readback(self.mute, True, False)
        self.assertTrue(receipt.accepted)
        self.assertFalse(receipt.verified)
        self.assertIn("read-back disagreed", receipt.reason)
        # The console is the truth; ours was a hope.
        self.assertEqual(self.mirror.get(self.mute).value, False)
        self.assertIs(self.mirror.get(self.mute).confidence, Confidence.CONFIRMED)

    def test_no_readback_available_says_so_rather_than_pretending(self):
        receipt = self.mirror.verify_readback(self.mute, True, None)
        self.assertTrue(receipt.accepted)
        self.assertFalse(receipt.verified)
        self.assertIn("read-back unavailable", receipt.reason)
        # Nothing was learned, so nothing is claimed.
        self.assertIs(self.mirror.get(self.mute).confidence, Confidence.UNKNOWN)

    def test_quantised_readback_still_verifies_within_tolerance(self):
        receipt = self.mirror.verify_readback(
            self.fader, -20.5, -20.4, tolerance=0.6)
        self.assertTrue(receipt.verified)

    def test_promote_if_matching_reports_whether_we_were_right(self):
        self.mirror.set_optimistic(self.fader, -20.0, ttl=1.0)
        self.assertTrue(self.mirror.promote_if_matching(self.fader, -20.0))
        self.mirror.set_optimistic(self.fader, -20.0, ttl=1.0)
        # A disagreeing delta still lands — the console wins — but the caller
        # learns our optimistic value was wrong.
        self.assertFalse(self.mirror.promote_if_matching(self.fader, -6.0))
        self.assertEqual(self.mirror.get(self.fader).value, -6.0)

    def test_promote_on_a_cold_path_is_not_an_agreement(self):
        self.assertFalse(self.mirror.promote_if_matching(self.fader, -20.0))
        self.assertIs(self.mirror.get(self.fader).confidence, Confidence.CONFIRMED)


class TestStaggeredReconcile(MirrorTestCase):
    def setUp(self):
        super().setUp()
        for i in range(1, 6):
            self.mirror.set_confirmed(("ch", i, "fader"), -10.0)

    def test_slice_walks_the_whole_mirror_and_wraps(self):
        seen = []
        for _ in range(3):
            seen.extend(self.mirror.reconcile_slice(2))
        self.assertEqual(len(seen), 6)
        self.assertEqual(len(set(seen)), 5)  # 5 paths, one revisited on wrap

    def test_slice_larger_than_the_mirror_returns_everything_once_round(self):
        self.assertEqual(len(self.mirror.reconcile_slice(5)), 5)

    def test_empty_mirror_and_zero_size_are_no_ops(self):
        self.assertEqual(StateMirror().reconcile_slice(4), ())
        self.assertEqual(self.mirror.reconcile_slice(0), ())

    def test_stale_and_optimistic_path_helpers(self):
        self.mirror.set_optimistic(("ch", 9, "fader"), -3.0, ttl=1.0)
        self.assertEqual(self.mirror.optimistic_paths(), (("ch", 9, "fader"),))
        self.clock.advance(2.0)
        self.assertEqual(self.mirror.stale_paths(), (("ch", 9, "fader"),))


class TestMirrorSerialization(MirrorTestCase):
    def test_to_json_joins_paths_and_scrubs_minus_inf(self):
        self.mirror.set_confirmed(self.fader, MINUS_INF, source="x32")
        payload = json.loads(json_dumps(self.mirror.to_json()))
        entry = payload["entries"]["ch/1/fader"]
        self.assertIsNone(entry["value"])
        self.assertEqual(entry["confidence"], "confirmed")
        self.assertEqual(payload["counts"]["confirmed"], 1)

    def test_snapshot_is_ttl_demoted_as_of_now(self):
        self.mirror.set_optimistic(self.fader, -20.0, ttl=1.0)
        self.clock.advance(2.0)
        snapshot = self.mirror.snapshot()
        self.assertIs(snapshot[self.fader].confidence, Confidence.STALE)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
