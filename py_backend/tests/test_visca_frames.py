"""Golden-vector tests for modules/visca_frames.py.

Every expected value here is written out as the literal hex string from the
VISCA spec / the PTZOptics and Fomako command sheets, so a regression shows up
as a byte diff rather than as silence on the wire. That is the whole point:
the bugs this module exists to fix (a one-byte-short iris value, an R-Gain
opcode masquerading as colour temperature) were both invisible without a
byte-level assertion.

Run with:
    cd py_backend && python3 -m unittest discover -s tests -v
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from modules import visca_frames as vf  # noqa: E402


def hexs(frame: bytes) -> str:
    """Render a frame the way the command sheets print it: '81 01 04 07 27 FF'."""
    return ' '.join(f'{b:02X}' for b in frame)


class TestPrimitives(unittest.TestCase):
    def test_nibbles_splits_into_zero_padded_nibbles(self):
        self.assertEqual(vf.nibbles(0x1A), b'\x01\x0A')
        self.assertEqual(vf.nibbles(0x00), b'\x00\x00')
        self.assertEqual(vf.nibbles(0xFF), b'\x0F\x0F')
        self.assertEqual(vf.nibbles(0x1234, 4), b'\x01\x02\x03\x04')

    def test_nibbles_rejects_overflow(self):
        with self.assertRaises(ValueError):
            vf.nibbles(0x100, 2)
        with self.assertRaises(ValueError):
            vf.nibbles(-1, 2)

    def test_address_byte(self):
        self.assertEqual(vf.address_byte(1), 0x81)
        self.assertEqual(vf.address_byte(7), 0x87)
        with self.assertRaises(ValueError):
            vf.address_byte(0)
        with self.assertRaises(ValueError):
            vf.address_byte(8)

    def test_command_and_inquiry_envelopes(self):
        self.assertEqual(hexs(vf.command(0x04, 0x07, 0x00)), '81 01 04 07 00 FF')
        self.assertEqual(hexs(vf.inquiry(0x04, 0x4B)), '81 09 04 4B FF')
        self.assertEqual(hexs(vf.command(0x04, 0x07, 0x00, address=3)), '83 01 04 07 00 FF')

    def test_describe_visca_error(self):
        self.assertIn('not executable', vf.describe_visca_error(0x41))
        self.assertIn('buffer full', vf.describe_visca_error(0x03))
        # Unknown codes must not raise — the library's own exception class does.
        self.assertIn('unknown', vf.describe_visca_error(0x7E))
        self.assertIn('unknown', vf.describe_visca_error(None))


class TestPanTilt(unittest.TestCase):
    """Pan_tiltDrive — 8x 01 06 01 VV WW pp tt FF (pp: 01 L / 02 R / 03 stop,
    tt: 01 up / 02 down / 03 stop)."""

    def test_left_at_max_pan_speed(self):
        self.assertEqual(hexs(vf.pan_tilt_drive('left', 'stop', 24, 1)),
                         '81 01 06 01 18 01 01 03 FF')

    def test_right(self):
        self.assertEqual(hexs(vf.pan_tilt_drive('right', 'stop', 12, 1)),
                         '81 01 06 01 0C 01 02 03 FF')

    def test_up_and_down(self):
        self.assertEqual(hexs(vf.pan_tilt_drive('stop', 'up', 1, 20)),
                         '81 01 06 01 01 14 03 01 FF')
        self.assertEqual(hexs(vf.pan_tilt_drive('stop', 'down', 1, 20)),
                         '81 01 06 01 01 14 03 02 FF')

    def test_diagonal_carries_independent_speeds(self):
        """The two speed bytes are separate on the wire — this is what the
        Phase 1 independent pan-speed / tilt-speed sliders drive."""
        self.assertEqual(hexs(vf.pan_tilt_drive('left', 'up', 24, 8)),
                         '81 01 06 01 18 08 01 01 FF')
        self.assertEqual(hexs(vf.pan_tilt_drive('right', 'down', 3, 19)),
                         '81 01 06 01 03 13 02 02 FF')

    def test_stop(self):
        self.assertEqual(hexs(vf.pan_tilt_stop()), '81 01 06 01 01 01 03 03 FF')

    def test_speed_clamps_to_spec_limits(self):
        """Pan tops out at 0x18 (24); tilt at 0x14 (20) — the app currently
        clamps tilt to 24, which is out of spec on PTZOptics and Fomako."""
        frame = vf.pan_tilt_drive('left', 'up', 99, 99)
        self.assertEqual(frame[4], 0x18)
        self.assertEqual(frame[5], 0x14)
        frame = vf.pan_tilt_drive('left', 'up', 0, -5)
        self.assertEqual(frame[4], 0x01)
        self.assertEqual(frame[5], 0x01)

    def test_rejects_swapped_axes(self):
        with self.assertRaises(ValueError):
            vf.pan_tilt_drive('up', 'stop', 1, 1)
        with self.assertRaises(ValueError):
            vf.pan_tilt_drive('stop', 'left', 1, 1)


class TestZoom(unittest.TestCase):
    """CAM_Zoom — tele variable 2p, wide variable 3p, stop 00."""

    def test_tele_variable(self):
        self.assertEqual(hexs(vf.zoom_variable('in', 7)), '81 01 04 07 27 FF')
        self.assertEqual(hexs(vf.zoom_variable('tele', 0)), '81 01 04 07 20 FF')

    def test_wide_variable(self):
        self.assertEqual(hexs(vf.zoom_variable('out', 3)), '81 01 04 07 33 FF')
        self.assertEqual(hexs(vf.zoom_variable('wide', 7)), '81 01 04 07 37 FF')

    def test_stop(self):
        self.assertEqual(hexs(vf.zoom_stop()), '81 01 04 07 00 FF')

    def test_speed_clamped_to_7(self):
        self.assertEqual(hexs(vf.zoom_variable('in', 99)), '81 01 04 07 27 FF')

    def test_rejects_unknown_direction(self):
        with self.assertRaises(ValueError):
            vf.zoom_variable('sideways', 3)


class TestFocus(unittest.TestCase):
    """CAM_Focus — mode 04 38 xx / 04 18 xx, variable drive 04 08 2p (far) /
    3p (near)."""

    def test_modes(self):
        self.assertEqual(hexs(vf.focus_mode('auto')), '81 01 04 38 02 FF')
        self.assertEqual(hexs(vf.focus_mode('manual')), '81 01 04 38 03 FF')
        self.assertEqual(hexs(vf.focus_mode('auto_manual')), '81 01 04 38 10 FF')
        self.assertEqual(hexs(vf.focus_mode('one_push')), '81 01 04 18 01 FF')
        self.assertEqual(hexs(vf.focus_mode('infinity')), '81 01 04 18 02 FF')

    def test_mode_matches_the_bytes_the_app_already_ships(self):
        """These three are the payloads send_visca_focus_command has always
        built by hand — the builder must reproduce them exactly, because the
        transport fix is what finally puts them on the wire."""
        self.assertEqual(vf.focus_mode('auto'), bytes([0x81, 0x01, 0x04, 0x38, 0x02, 0xFF]))
        self.assertEqual(vf.focus_mode('manual'), bytes([0x81, 0x01, 0x04, 0x38, 0x03, 0xFF]))
        self.assertEqual(vf.focus_mode('one_push'), bytes([0x81, 0x01, 0x04, 0x18, 0x01, 0xFF]))

    def test_variable_drive(self):
        self.assertEqual(hexs(vf.focus_drive('near', 5)), '81 01 04 08 35 FF')
        self.assertEqual(hexs(vf.focus_drive('far', 2)), '81 01 04 08 22 FF')
        self.assertEqual(hexs(vf.focus_drive('near', 7)), '81 01 04 08 37 FF')

    def test_stop(self):
        self.assertEqual(hexs(vf.focus_stop()), '81 01 04 08 00 FF')

    def test_rejects_unknown(self):
        with self.assertRaises(ValueError):
            vf.focus_mode('nope')
        with self.assertRaises(ValueError):
            vf.focus_drive('sideways', 3)


class TestIris(unittest.TestCase):
    """CAM_Iris — direct 04 4B 00 00 0p 0q, reset/up/down 04 0B 00/02/03."""

    def test_direct_uses_two_zero_padded_nibbles(self):
        """The bug this module exists for: the library emits
        '04 4B 00 00 11' (one byte short) for the same value."""
        self.assertEqual(hexs(vf.iris_direct(0x11)), '81 01 04 4B 00 00 01 01 FF')
        self.assertEqual(hexs(vf.iris_direct(0x0A)), '81 01 04 4B 00 00 00 0A FF')
        self.assertEqual(hexs(vf.iris_direct(0)), '81 01 04 4B 00 00 00 00 FF')
        self.assertEqual(hexs(vf.iris_direct(0xFF)), '81 01 04 4B 00 00 0F 0F FF')

    def test_relative(self):
        self.assertEqual(hexs(vf.iris_reset()), '81 01 04 0B 00 FF')
        self.assertEqual(hexs(vf.iris_up()), '81 01 04 0B 02 FF')
        self.assertEqual(hexs(vf.iris_down()), '81 01 04 0B 03 FF')

    def test_auto_maps_to_ae_mode(self):
        self.assertEqual(hexs(vf.iris_auto(True)), '81 01 04 39 00 FF')
        self.assertEqual(hexs(vf.iris_auto(False)), '81 01 04 39 0B FF')


class TestAeMode(unittest.TestCase):
    def test_all_modes(self):
        self.assertEqual(hexs(vf.ae_mode('auto')), '81 01 04 39 00 FF')
        self.assertEqual(hexs(vf.ae_mode('manual')), '81 01 04 39 03 FF')
        self.assertEqual(hexs(vf.ae_mode('shutter_priority')), '81 01 04 39 0A FF')
        self.assertEqual(hexs(vf.ae_mode('iris_priority')), '81 01 04 39 0B FF')
        self.assertEqual(hexs(vf.ae_mode('bright')), '81 01 04 39 0D FF')

    def test_rejects_unknown(self):
        with self.assertRaises(ValueError):
            vf.ae_mode('program')


class TestGain(unittest.TestCase):
    """CAM_Gain — direct 04 4C 00 00 0p 0q, reset 04 0C 00, limit 04 2C 0p."""

    def test_direct(self):
        self.assertEqual(hexs(vf.gain_direct(0x0E)), '81 01 04 4C 00 00 00 0E FF')
        self.assertEqual(hexs(vf.gain_direct(0x2A)), '81 01 04 4C 00 00 02 0A FF')

    def test_reset_and_limit(self):
        self.assertEqual(hexs(vf.gain_reset()), '81 01 04 0C 00 FF')
        self.assertEqual(hexs(vf.gain_limit(4)), '81 01 04 2C 04 FF')

    def test_auto_maps_to_ae_mode(self):
        self.assertEqual(hexs(vf.gain_auto(True)), '81 01 04 39 00 FF')
        self.assertEqual(hexs(vf.gain_auto(False)), '81 01 04 39 03 FF')


class TestShutter(unittest.TestCase):
    """CAM_Shutter — direct 04 4A 00 00 0p 0q (the library emits two bytes
    short: '04 4A 00 vv')."""

    def test_direct(self):
        self.assertEqual(hexs(vf.shutter_direct(0x15)), '81 01 04 4A 00 00 01 05 FF')
        self.assertEqual(hexs(vf.shutter_direct(0)), '81 01 04 4A 00 00 00 00 FF')

    def test_reset(self):
        self.assertEqual(hexs(vf.shutter_reset()), '81 01 04 0A 00 FF')

    def test_auto_maps_to_ae_mode(self):
        self.assertEqual(hexs(vf.shutter_auto(True)), '81 01 04 39 00 FF')
        self.assertEqual(hexs(vf.shutter_auto(False)), '81 01 04 39 0A FF')


class TestBrightnessAndAperture(unittest.TestCase):
    def test_brightness_direct(self):
        self.assertEqual(hexs(vf.brightness_direct(0x2B)), '81 01 04 4D 00 00 02 0B FF')

    def test_aperture_direct(self):
        self.assertEqual(hexs(vf.aperture_direct(0x06)), '81 01 04 42 00 00 00 06 FF')
        self.assertEqual(hexs(vf.aperture_reset()), '81 01 04 02 00 FF')


class TestWhiteBalance(unittest.TestCase):
    def test_modes(self):
        self.assertEqual(hexs(vf.wb_mode('auto')), '81 01 04 35 00 FF')
        self.assertEqual(hexs(vf.wb_mode('indoor')), '81 01 04 35 01 FF')
        self.assertEqual(hexs(vf.wb_mode('outdoor')), '81 01 04 35 02 FF')
        self.assertEqual(hexs(vf.wb_mode('one_push')), '81 01 04 35 03 FF')
        self.assertEqual(hexs(vf.wb_mode('auto_tracing')), '81 01 04 35 04 FF')
        self.assertEqual(hexs(vf.wb_mode('manual')), '81 01 04 35 05 FF')
        self.assertEqual(hexs(vf.wb_mode('color_temperature')), '81 01 04 35 20 FF')

    def test_one_push_trigger(self):
        self.assertEqual(hexs(vf.wb_one_push_trigger()), '81 01 04 10 05 FF')

    def test_kelvin_uses_colortemp_opcode_not_r_gain(self):
        """The library sends '04 43 00 20 vv' for this — 04 43 is R-Gain.
        The correct opcode is CAM_ColorTemp, 04 20."""
        frame = vf.wb_kelvin(5600)
        self.assertEqual(frame[2:4], b'\x04\x20')
        self.assertNotEqual(frame[2:4], b'\x04\x43')

    def test_kelvin_golden_vectors(self):
        # 0x00 = 2500K, one step per 100K, 0x37 = 8000K
        self.assertEqual(hexs(vf.wb_kelvin(2500)), '81 01 04 20 00 00 FF')
        self.assertEqual(hexs(vf.wb_kelvin(3200)), '81 01 04 20 00 07 FF')
        self.assertEqual(hexs(vf.wb_kelvin(5600)), '81 01 04 20 01 0F FF')
        self.assertEqual(hexs(vf.wb_kelvin(6500)), '81 01 04 20 02 08 FF')
        self.assertEqual(hexs(vf.wb_kelvin(8000)), '81 01 04 20 03 07 FF')

    def test_kelvin_snaps_and_clamps_rather_than_rejecting(self):
        self.assertEqual(vf.wb_kelvin(5637), vf.wb_kelvin(5600))
        self.assertEqual(vf.wb_kelvin(999), vf.wb_kelvin(2500))
        self.assertEqual(vf.wb_kelvin(99999), vf.wb_kelvin(8000))

    def test_kelvin_step_roundtrip(self):
        for k in range(vf.KELVIN_MIN, vf.KELVIN_MAX + 1, vf.KELVIN_STEP):
            self.assertEqual(vf.step_to_kelvin(vf.kelvin_to_step(k)), k)

    def test_colortemp_reset(self):
        self.assertEqual(hexs(vf.wb_color_temp_reset()), '81 01 04 20 00 FF')

    def test_rb_gain_direct(self):
        self.assertEqual(hexs(vf.wb_red_gain_direct(0x80)), '81 01 04 43 00 00 08 00 FF')
        self.assertEqual(hexs(vf.wb_blue_gain_direct(0xFF)), '81 01 04 44 00 00 0F 0F FF')

    def test_rb_gain_reset_use_distinct_opcodes(self):
        """The library's decrease_blue_gain sends 04 03 03 — R-Gain down."""
        self.assertEqual(hexs(vf.wb_red_gain_reset()), '81 01 04 03 00 FF')
        self.assertEqual(hexs(vf.wb_blue_gain_reset()), '81 01 04 04 00 FF')


class TestFrameShapeInvariants(unittest.TestCase):
    """Cross-cutting guards that apply to every builder."""

    def _all_frames(self):
        return [
            vf.pan_tilt_drive('left', 'up', 10, 10), vf.pan_tilt_stop(),
            vf.zoom_variable('in', 4), vf.zoom_variable('out', 4), vf.zoom_stop(),
            vf.focus_mode('auto'), vf.focus_mode('manual'), vf.focus_mode('one_push'),
            vf.focus_drive('near', 4), vf.focus_drive('far', 4), vf.focus_stop(),
            vf.iris_direct(0x0C), vf.iris_reset(), vf.iris_up(), vf.iris_down(),
            vf.iris_auto(True), vf.iris_auto(False),
            vf.ae_mode('manual'),
            vf.gain_direct(0x0A), vf.gain_reset(), vf.gain_limit(3),
            vf.gain_auto(True), vf.gain_auto(False),
            vf.shutter_direct(0x0A), vf.shutter_reset(),
            vf.shutter_auto(True), vf.shutter_auto(False),
            vf.brightness_direct(0x0A), vf.aperture_direct(0x0A), vf.aperture_reset(),
            vf.wb_mode('auto'), vf.wb_one_push_trigger(), vf.wb_kelvin(5600),
            vf.wb_color_temp_reset(),
            vf.wb_red_gain_direct(0x40), vf.wb_blue_gain_direct(0x40),
            vf.wb_red_gain_reset(), vf.wb_blue_gain_reset(),
        ]

    def test_every_frame_is_well_formed(self):
        for frame in self._all_frames():
            with self.subTest(frame=hexs(frame)):
                self.assertIsInstance(frame, bytes)
                self.assertEqual(frame[0], 0x81, 'address byte')
                self.assertEqual(frame[1], 0x01, 'command type byte')
                self.assertEqual(frame[-1], 0xFF, 'terminator')
                # 0xFF is the terminator and must not appear mid-payload.
                self.assertNotIn(0xFF, frame[:-1])

    def test_no_builder_can_emit_cam_memory_set(self):
        """Fix A guard rail. 04 3F 01 pp is CAM_Memory *Set* — it overwrites a
        stored preset with the current position. The tracking toggle used to
        send 04 3F 01 01. Nothing in this module may ever produce it, and
        there is deliberately no preset-store builder here: presets stay on the
        library's save_preset/recall_preset path."""
        for frame in self._all_frames():
            with self.subTest(frame=hexs(frame)):
                self.assertNotIn(b'\x04\x3F', frame)

    def test_direct_setters_are_two_bytes_longer_than_the_library_emits(self):
        """Regression guard for §1.5: each direct setter carries a 2-nibble
        value, so the frame is 9 bytes, not the library's 8."""
        for frame in (vf.iris_direct(1), vf.gain_direct(1), vf.shutter_direct(1),
                      vf.brightness_direct(1), vf.aperture_direct(1),
                      vf.wb_red_gain_direct(1), vf.wb_blue_gain_direct(1)):
            with self.subTest(frame=hexs(frame)):
                self.assertEqual(len(frame), 9)
                self.assertEqual(frame[4:6], b'\x00\x00')
                self.assertLessEqual(frame[6], 0x0F)
                self.assertLessEqual(frame[7], 0x0F)


if __name__ == '__main__':
    unittest.main()
