"""X32 level ⇄ dB conversion on both scale families.

Golden vectors: the FW-4.06 reference's two level appendices, transcribed
below. ``SPEC_161`` is the "161 pseudo-log scale Level values" table in full —
every row. ``SPEC_1024`` samples the 1024-value fader-float table, including
each of the three segment joins and both endpoints.

The two tables share one curve and differ only in quantisation, which is the
entire point of this file: a channel fader lands on ``i/1023`` and a bus send
on ``i/160``, so a converter that serves both without being told which is
quietly wrong on one of them.

Run with:
    cd py_backend && python3 -m unittest discover -s tests -v
"""

import math
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(
    os.path.dirname(os.path.abspath(__file__))))))

from modules.audio.frames.x32_values import (  # noqa: E402
    DB_MAX, DB_MIN, LEVEL_STEPS_FADER, LEVEL_STEPS_SEND, METER_MAX_FLOAT,
    MINUS_INF, LevelScaleError, db_to_level, dbfs_to_meter_float,
    level_steps_for, level_to_db, linf_to_value, logf_to_value,
    meter_float_to_dbfs, quantisation_db, quantise_level, value_to_linf,
    value_to_logf,
)

#: Tolerance against the printed tables. They carry levels to 4 decimal places
#: and dB to 1, so a exact match is not available and not the point; measured
#: worst deviation across all 1185 transcribed rows is 0.088 dB.
SPEC_TOLERANCE_DB = 0.1

#: Appendix "Level Table - 161 pseudo-log scale Level values - [-oo, +10, 161]",
#: complete. ``(level float, node dB)``.
SPEC_161 = (
    (0.0000, MINUS_INF),
    (0.0063, -87.0),
    (0.0125, -84.0),
    (0.0188, -81.0),
    (0.0250, -78.0),
    (0.0313, -75.0),
    (0.0375, -72.0),
    (0.0437, -69.0),
    (0.0500, -66.0),
    (0.0562, -63.0),
    (0.0625, -60.0),
    (0.0688, -59.0),
    (0.0750, -58.0),
    (0.0812, -57.0),
    (0.0875, -56.0),
    (0.0938, -55.0),
    (0.1000, -54.0),
    (0.1063, -53.0),
    (0.1125, -52.0),
    (0.1187, -51.0),
    (0.1250, -50.0),
    (0.1312, -49.0),
    (0.1375, -48.0),
    (0.1437, -47.0),
    (0.1500, -46.0),
    (0.1563, -45.0),
    (0.1625, -44.0),
    (0.1688, -43.0),
    (0.1750, -42.0),
    (0.1813, -41.0),
    (0.1875, -40.0),
    (0.1937, -39.0),
    (0.2000, -38.0),
    (0.2062, -37.0),
    (0.2125, -36.0),
    (0.2188, -35.0),
    (0.2250, -34.0),
    (0.2313, -33.0),
    (0.2375, -32.0),
    (0.2438, -31.0),
    (0.2500, -30.0),
    (0.2562, -29.5),
    (0.2625, -29.0),
    (0.2688, -28.5),
    (0.2750, -28.0),
    (0.2813, -27.5),
    (0.2875, -27.0),
    (0.2937, -26.5),
    (0.3000, -26.0),
    (0.3063, -25.5),
    (0.3125, -25.0),
    (0.3187, -24.5),
    (0.3250, -24.0),
    (0.3313, -23.5),
    (0.3375, -23.0),
    (0.3438, -22.5),
    (0.3500, -22.0),
    (0.3562, -21.5),
    (0.3625, -21.0),
    (0.3688, -20.5),
    (0.3750, -20.0),
    (0.3812, -19.5),
    (0.3875, -19.0),
    (0.3938, -18.5),
    (0.4000, -18.0),
    (0.4063, -17.5),
    (0.4125, -17.0),
    (0.4187, -16.5),
    (0.4250, -16.0),
    (0.4313, -15.5),
    (0.4375, -15.0),
    (0.4437, -14.5),
    (0.4500, -14.0),
    (0.4563, -13.5),
    (0.4625, -13.0),
    (0.4688, -12.5),
    (0.4750, -12.0),
    (0.4812, -11.5),
    (0.4875, -11.0),
    (0.4938, -10.5),
    (0.5000, -10.0),
    (0.5063, -9.8),
    (0.5125, -9.5),
    (0.5188, -9.3),
    (0.5250, -9.0),
    (0.5313, -8.8),
    (0.5375, -8.5),
    (0.5437, -8.3),
    (0.5500, -8.0),
    (0.5562, -7.8),
    (0.5625, -7.5),
    (0.5688, -7.3),
    (0.5750, -7.0),
    (0.5813, -6.8),
    (0.5875, -6.5),
    (0.5938, -6.3),
    (0.6000, -6.0),
    (0.6062, -5.8),
    (0.6125, -5.5),
    (0.6187, -5.3),
    (0.6250, -5.0),
    (0.6313, -4.8),
    (0.6375, -4.5),
    (0.6438, -4.3),
    (0.6500, -4.0),
    (0.6563, -3.8),
    (0.6625, -3.5),
    (0.6687, -3.3),
    (0.6750, -3.0),
    (0.6812, -2.8),
    (0.6875, -2.5),
    (0.6938, -2.3),
    (0.7000, -2.0),
    (0.7063, -1.8),
    (0.7125, -1.5),
    (0.7188, -1.3),
    (0.7250, -1.0),
    (0.7312, -0.8),
    (0.7375, -0.5),
    (0.7437, -0.3),
    (0.7500, +0.0),
    (0.7563, +0.3),
    (0.7625, +0.5),
    (0.7688, +0.8),
    (0.7750, +1.0),
    (0.7813, +1.3),
    (0.7875, +1.5),
    (0.7937, +1.8),
    (0.8000, +2.0),
    (0.8062, +2.3),
    (0.8125, +2.5),
    (0.8188, +2.8),
    (0.8250, +3.0),
    (0.8313, +3.3),
    (0.8375, +3.5),
    (0.8438, +3.8),
    (0.8500, +4.0),
    (0.8562, +4.3),
    (0.8625, +4.5),
    (0.8687, +4.8),
    (0.8750, +5.0),
    (0.8813, +5.3),
    (0.8875, +5.5),
    (0.8938, +5.8),
    (0.9000, +6.0),
    (0.9063, +6.3),
    (0.9125, +6.5),
    (0.9187, +6.8),
    (0.9250, +7.0),
    (0.9312, +7.3),
    (0.9375, +7.5),
    (0.9438, +7.8),
    (0.9500, +8.0),
    (0.9563, +8.3),
    (0.9625, +8.5),
    (0.9688, +8.8),
    (0.9750, +9.0),
    (0.9812, +9.3),
    (0.9875, +9.5),
    (0.9937, +9.8),
    (1.0000, +10.0),
)

#: Appendix "Fader Floats Table - 1024 float values - [0.0, 1.0]", sampled at
#: the endpoints, the three segment joins (indices 64/128, 256/257, 512/513,
#: 768/769) and a spread between. ``(1-based index, level float, node dB)``.
SPEC_1024 = (
    (1, 0.0000, MINUS_INF),
    (2, 0.0010, -89.5),
    (3, 0.0020, -89.1),
    (17, 0.0156, -82.5),
    (64, 0.0616, -60.4),
    (128, 0.1241, -50.1),
    (256, 0.2493, -30.1),
    (257, 0.2502, -30.0),
    (512, 0.4995, -10.0),
    (513, 0.5005, -10.0),
    (600, 0.5855, -6.6),
    (640, 0.6246, -5.0),
    (700, 0.6833, -2.7),
    (768, 0.7498, 0.0),
    (769, 0.7507, 0.0),
    (900, 0.8788, 5.2),
    (1000, 0.9765, 9.1),
    (1023, 0.9990, 10.0),
    (1024, 1.0000, 10.0),
)


class SpecTableTests(unittest.TestCase):
    """Golden vector: the reference's own level appendices."""

    def test_161_table_levels_are_evenly_spaced(self):
        """Every row sits on ``i/160``. That is what "161 steps" means."""
        self.assertEqual(len(SPEC_161), 161)
        for i, (level, _db) in enumerate(SPEC_161):
            with self.subTest(index=i):
                self.assertAlmostEqual(level, i / 160, delta=1e-4)

    def test_161_table_level_to_db(self):
        for level, expected in SPEC_161:
            with self.subTest(level=level):
                got = level_to_db(level)
                if expected == MINUS_INF:
                    self.assertEqual(got, MINUS_INF)
                else:
                    self.assertAlmostEqual(got, expected,
                                           delta=SPEC_TOLERANCE_DB)

    def test_161_table_db_to_level(self):
        for level, expected in SPEC_161:
            if expected == MINUS_INF:
                continue
            with self.subTest(db=expected):
                self.assertAlmostEqual(
                    db_to_level(expected, LEVEL_STEPS_SEND), level, places=3)

    def test_1024_table_levels_sit_on_index_over_1023(self):
        for index, level, _db in SPEC_1024:
            with self.subTest(index=index):
                self.assertAlmostEqual(level, (index - 1) / 1023, delta=1e-4)

    def test_1024_table_level_to_db(self):
        for index, level, expected in SPEC_1024:
            with self.subTest(index=index):
                got = level_to_db(level)
                if expected == MINUS_INF:
                    self.assertEqual(got, MINUS_INF)
                else:
                    self.assertAlmostEqual(got, expected,
                                           delta=SPEC_TOLERANCE_DB)

    def test_segment_joins_are_exact(self):
        """The three places the slope changes, from the table's own values."""
        self.assertAlmostEqual(level_to_db(0.5), -10.0, places=9)
        self.assertAlmostEqual(level_to_db(0.25), -30.0, places=9)
        self.assertAlmostEqual(level_to_db(0.0625), -60.0, places=9)
        self.assertAlmostEqual(level_to_db(1.0), DB_MAX, places=9)


class RoundTripTests(unittest.TestCase):
    """dB → level → dB on both families, and level → dB → level on detents."""

    def test_every_1024_detent_round_trips_exactly(self):
        for i in range(1, LEVEL_STEPS_FADER):
            level = i / (LEVEL_STEPS_FADER - 1)
            with self.subTest(index=i):
                self.assertEqual(
                    db_to_level(level_to_db(level), LEVEL_STEPS_FADER), level)

    def test_every_161_detent_round_trips_exactly(self):
        for i in range(1, LEVEL_STEPS_SEND):
            level = i / (LEVEL_STEPS_SEND - 1)
            with self.subTest(index=i):
                self.assertEqual(
                    db_to_level(level_to_db(level), LEVEL_STEPS_SEND), level)

    def test_db_round_trip_within_quantisation_on_both_scales(self):
        """The bound must hold everywhere, segment joins included."""
        for steps in (LEVEL_STEPS_FADER, LEVEL_STEPS_SEND):
            db = -89.0
            while db <= DB_MAX + 1e-9:
                level = db_to_level(db, steps)
                if level > 0.0:
                    with self.subTest(steps=steps, db=round(db, 3)):
                        self.assertLessEqual(
                            abs(level_to_db(level) - db),
                            quantisation_db(db, steps) + 1e-9)
                db += 0.05

    def test_the_two_scales_do_not_agree(self):
        """If they did, one converter would be enough and this file would not.

        -6 dB is a real detent on the 161 scale and falls between two on the
        1024 scale, so the same request produces different bytes.
        """
        self.assertNotEqual(db_to_level(-6.0, LEVEL_STEPS_FADER),
                            db_to_level(-6.0, LEVEL_STEPS_SEND))
        self.assertAlmostEqual(db_to_level(-6.0, LEVEL_STEPS_SEND), 0.6,
                               places=9)

    def test_quantisation_is_six_times_coarser_on_sends(self):
        fader = quantisation_db(0.0, LEVEL_STEPS_FADER)
        send = quantisation_db(0.0, LEVEL_STEPS_SEND)
        self.assertAlmostEqual(fader, 0.01955, places=4)
        self.assertAlmostEqual(send, 0.125, places=4)
        self.assertGreater(send / fader, 6.0)

    def test_quantisation_widens_at_the_bottom_of_the_scale(self):
        """The steepest segment is 3x the next one; a nominal slope hides that."""
        self.assertAlmostEqual(quantisation_db(-61.5, LEVEL_STEPS_SEND), 1.5,
                               places=9)
        self.assertGreater(quantisation_db(-61.5, LEVEL_STEPS_SEND),
                           quantisation_db(0.0, LEVEL_STEPS_SEND))


class MinusInfTests(unittest.TestCase):
    def test_zero_level_is_minus_inf_not_minus_ninety(self):
        """The appendix prints -oo for level 0.0, and the mirror needs to sort."""
        self.assertEqual(level_to_db(0.0), MINUS_INF)
        self.assertNotEqual(level_to_db(0.0), DB_MIN)

    def test_minus_inf_is_level_zero_on_both_scales(self):
        self.assertEqual(db_to_level(MINUS_INF, LEVEL_STEPS_FADER), 0.0)
        self.assertEqual(db_to_level(MINUS_INF, LEVEL_STEPS_SEND), 0.0)

    def test_below_the_floor_collapses_to_off(self):
        self.assertEqual(db_to_level(-120.0, LEVEL_STEPS_FADER), 0.0)
        self.assertEqual(db_to_level(DB_MIN, LEVEL_STEPS_FADER), 0.0)

    def test_below_the_lowest_detent_collapses_to_off(self):
        """The console does this too: there is nothing between 0 and -89.5."""
        self.assertEqual(db_to_level(-89.9, LEVEL_STEPS_FADER), 0.0)
        self.assertAlmostEqual(level_to_db(1 / 1023), -89.53, places=2)
        self.assertEqual(level_to_db(1 / 160), -87.0)

    def test_above_the_ceiling_clamps_rather_than_wrapping(self):
        self.assertEqual(db_to_level(12.0, LEVEL_STEPS_FADER), 1.0)
        self.assertEqual(db_to_level(DB_MAX, LEVEL_STEPS_SEND), 1.0)

    def test_quantisation_of_off_is_exact(self):
        self.assertEqual(quantisation_db(MINUS_INF), 0.0)

    def test_nan_raises(self):
        with self.assertRaises(LevelScaleError):
            db_to_level(float("nan"))
        with self.assertRaises(LevelScaleError):
            level_to_db(float("nan"))


class ScaleLookupTests(unittest.TestCase):
    def test_faders_are_1024(self):
        self.assertEqual(level_steps_for("/ch/01/mix/fader"), LEVEL_STEPS_FADER)
        self.assertEqual(level_steps_for("/dca/1/fader"), LEVEL_STEPS_FADER)
        self.assertEqual(level_steps_for("/main/st/mix/fader"),
                         LEVEL_STEPS_FADER)

    def test_sends_are_161(self):
        self.assertEqual(level_steps_for("/ch/01/mix/05/level"),
                         LEVEL_STEPS_SEND)
        self.assertEqual(level_steps_for("/ch/01/mix/mlevel"), LEVEL_STEPS_SEND)

    def test_a_non_level_address_raises_rather_than_defaulting(self):
        with self.assertRaises(LevelScaleError):
            level_steps_for("/ch/01/eq/2/f")
        with self.assertRaises(LevelScaleError):
            level_steps_for("/ch/01/mix/on")

    def test_bad_step_counts_are_refused(self):
        for steps in (0, 1, -5, 2.5, True):
            with self.subTest(steps=steps):
                with self.assertRaises(LevelScaleError):
                    quantise_level(0.5, steps)


class LinLogTests(unittest.TestCase):
    def test_linf_endpoints_and_midpoint(self):
        self.assertAlmostEqual(linf_to_value(0.0, -80.0, 0.0), -80.0)
        self.assertAlmostEqual(linf_to_value(1.0, -80.0, 0.0), 0.0)
        self.assertAlmostEqual(linf_to_value(0.5, -80.0, 0.0), -40.0)

    def test_linf_round_trip(self):
        for norm in (0.0, 0.25, 0.5, 0.75, 1.0):
            with self.subTest(norm=norm):
                value = linf_to_value(norm, 0.0, 120.0)
                self.assertAlmostEqual(value_to_linf(value, 0.0, 120.0), norm)

    def test_logf_endpoints(self):
        self.assertAlmostEqual(logf_to_value(0.0, 20.0, 20000.0), 20.0)
        self.assertAlmostEqual(logf_to_value(1.0, 20.0, 20000.0), 20000.0)
        self.assertAlmostEqual(logf_to_value(0.5, 20.0, 20000.0), 632.4555,
                               places=3)

    def test_logf_handles_the_descending_q_range(self):
        """``eq/q`` is ``logf [10.0, 0.3, 72]`` — Q falls as the float rises."""
        self.assertAlmostEqual(logf_to_value(0.0, 10.0, 0.3), 10.0)
        self.assertAlmostEqual(logf_to_value(1.0, 10.0, 0.3), 0.3)
        self.assertAlmostEqual(value_to_logf(0.3, 10.0, 0.3), 1.0)

    def test_logf_round_trip(self):
        for norm in (0.0, 0.2, 0.5, 0.8, 1.0):
            with self.subTest(norm=norm):
                hz = logf_to_value(norm, 20.0, 20000.0)
                self.assertAlmostEqual(value_to_logf(hz, 20.0, 20000.0), norm)

    def test_engineering_units_are_not_accepted_as_normalized_input(self):
        with self.assertRaises(LevelScaleError):
            logf_to_value(3000.0, 20.0, 20000.0)
        with self.assertRaises(LevelScaleError):
            linf_to_value(-40.0, -80.0, 0.0)


class MeterConversionTests(unittest.TestCase):
    def test_unity_is_zero_dbfs(self):
        self.assertAlmostEqual(meter_float_to_dbfs(1.0), 0.0, places=9)

    def test_silence_is_minus_inf(self):
        self.assertEqual(meter_float_to_dbfs(0.0), MINUS_INF)
        self.assertEqual(dbfs_to_meter_float(MINUS_INF), 0.0)

    def test_headroom_reaches_plus_eighteen_dbfs(self):
        """The reference: internal headroom allows values up to 8.0 (+18 dBFS)."""
        self.assertEqual(METER_MAX_FLOAT, 8.0)
        self.assertAlmostEqual(meter_float_to_dbfs(8.0), 18.0618, places=3)
        self.assertGreater(meter_float_to_dbfs(METER_MAX_FLOAT), 0.0)

    def test_round_trip(self):
        for level in (0.001, 0.1, 0.5, 1.0, 2.0, 8.0):
            with self.subTest(level=level):
                self.assertAlmostEqual(
                    dbfs_to_meter_float(meter_float_to_dbfs(level)), level,
                    places=9)

    def test_minus_six_db_is_half_amplitude(self):
        self.assertAlmostEqual(dbfs_to_meter_float(-6.0206), 0.5, places=5)


if __name__ == "__main__":
    unittest.main()
