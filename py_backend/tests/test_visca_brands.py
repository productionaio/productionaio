"""Golden vectors for the per-brand VISCA dialects.

Every byte asserted here comes from a vendor document, not from our own code:
Datavideo's *PTZ and Block Camera Control Protocol* Rev 2.7 (Sep 2025) and
Datavideo's shipped Q-SYS control module V1.0.2 (Oct 2025). That is the point
of the file — it pins the frames to the source, so a refactor that "cleans up"
an opcode fails here instead of in a sanctuary.

The two behaviours worth the most attention:

* **The speed ceiling**, because getting it wrong is silent. A camera handed
  speed 24 when its documented maximum is 18 either clamps (and the top of the
  operator's slider does nothing) or returns a syntax error the UDP transport
  swallows. Neither shows up as a bug report; both show up as "the camera feels
  wrong".
* **The tracking and preset-speed opcodes**, because getting those wrong is not
  silent enough. ``81 01 06 01 0p FF`` — PAIO's original preset-speed frame —
  is a *truncated Pan-tiltDrive* on a Datavideo camera. The failure mode isn't
  "nothing happens", it's "the camera moves".

Run with:
    cd py_backend && python3 -m unittest discover -s tests -v
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from modules import visca_brands  # noqa: E402
from modules.visca_brands import (  # noqa: E402
    BRAND_BIRDDOG,
    BRAND_DATAVIDEO,
    BRAND_FOMAKO,
    BRAND_GENERIC,
    BRAND_PTZOPTICS,
    DATAVIDEO_DVIP_ONLY_MODELS,
    DATAVIDEO_VISCA_MODELS,
)


def hexf(frame):
    """Render a frame the way the protocol PDFs do, for readable failures."""
    return ' '.join(f'{b:02X}' for b in frame)


class TestBrandNormalization(unittest.TestCase):
    """The brand tag is an on-disk contract; unknown input must never throw."""

    def test_known_tags_round_trip(self):
        for tag in (BRAND_GENERIC, BRAND_PTZOPTICS, BRAND_BIRDDOG,
                    BRAND_FOMAKO, BRAND_DATAVIDEO):
            self.assertEqual(visca_brands.normalize(tag), tag)

    def test_absent_brand_is_generic(self):
        # This is the backward-compatibility guarantee for every workspace
        # saved before the brand field existed.
        for absent in (None, '', '   '):
            self.assertEqual(visca_brands.normalize(absent), BRAND_GENERIC)

    def test_unknown_brand_falls_back_rather_than_raising(self):
        self.assertEqual(visca_brands.normalize('Canon'), BRAND_GENERIC)
        self.assertEqual(visca_brands.normalize('{{corrupt}}'), BRAND_GENERIC)

    def test_case_and_spelling_variants(self):
        self.assertEqual(visca_brands.normalize('DataVideo'), BRAND_DATAVIDEO)
        self.assertEqual(visca_brands.normalize(' Data-Video '), BRAND_DATAVIDEO)
        self.assertEqual(visca_brands.normalize('PTZ Optics'), BRAND_PTZOPTICS)

    def test_generic_profile_for_missing_brand(self):
        profile = visca_brands.get_profile(None)
        self.assertEqual(profile.brand, BRAND_GENERIC)
        self.assertEqual(profile.pan_speed_max, 0x18)


class TestDatavideoSpeedClamp(unittest.TestCase):
    """Rev 2.7: pan VV and tilt WW are both 01h-12h. Not 0x18. Not 0x14."""

    def setUp(self):
        self.dv = visca_brands.get_profile(BRAND_DATAVIDEO)
        self.generic = visca_brands.get_profile(BRAND_GENERIC)

    def test_ceilings(self):
        self.assertEqual(self.dv.pan_speed_max, 0x12)
        self.assertEqual(self.dv.tilt_speed_max, 0x12)

    def test_above_ceiling_clamps_to_18(self):
        for requested in (19, 20, 24, 100):
            self.assertEqual(self.dv.clamp_pan_speed(requested), 18)
            self.assertEqual(self.dv.clamp_tilt_speed(requested), 18)

    def test_in_range_passes_through_unscaled(self):
        # Clamping, not rescaling — 1..18 must mean exactly what it says, or
        # every muscle-memory speed an operator has learned shifts underfoot.
        for requested in range(1, 19):
            self.assertEqual(self.dv.clamp_pan_speed(requested), requested)
            self.assertEqual(self.dv.clamp_tilt_speed(requested), requested)

    def test_zero_and_negative_floor_at_one(self):
        self.assertEqual(self.dv.clamp_pan_speed(0), 1)
        self.assertEqual(self.dv.clamp_pan_speed(-5), 1)

    def test_other_brands_keep_24(self):
        for tag in (BRAND_GENERIC, BRAND_PTZOPTICS, BRAND_BIRDDOG, BRAND_FOMAKO):
            profile = visca_brands.get_profile(tag)
            self.assertEqual(profile.clamp_pan_speed(24), 24, msg=tag)
            self.assertEqual(profile.clamp_tilt_speed(24), 24, msg=tag)

    def test_unknown_brand_is_not_clamped_to_datavideo(self):
        # A typo in a saved profile must not silently halve someone's PTZOptics.
        self.assertEqual(visca_brands.get_profile('datvideo').clamp_pan_speed(24), 24)


class TestTrackingVectors(unittest.TestCase):
    """Datavideo AI tracking: 81 0A 11 54 02 FF on, 03 FF off."""

    def test_datavideo_tracking_on(self):
        frame = visca_brands.get_profile(BRAND_DATAVIDEO).tracking_frame(True)
        self.assertEqual(hexf(frame), '81 0A 11 54 02 FF')

    def test_datavideo_tracking_off(self):
        frame = visca_brands.get_profile(BRAND_DATAVIDEO).tracking_frame(False)
        self.assertEqual(hexf(frame), '81 0A 11 54 03 FF')

    def test_datavideo_is_not_the_ptzoptics_convention(self):
        # The distinction the brand tag exists to make. 04 3F on a Datavideo
        # camera is CAM_Memory, i.e. preset store/recall — the opposite of a
        # no-op if it were ever parsed.
        dv = visca_brands.get_profile(BRAND_DATAVIDEO).tracking_frame(True)
        po = visca_brands.get_profile(BRAND_PTZOPTICS).tracking_frame(True)
        self.assertNotEqual(dv, po)
        self.assertEqual(hexf(po), '81 01 04 3F 01 01 FF')

    def test_generic_keeps_the_pre_brand_frame(self):
        # Behaviour for every camera already in the field must not change.
        profile = visca_brands.get_profile(BRAND_GENERIC)
        self.assertEqual(hexf(profile.tracking_frame(True)), '81 01 04 3F 01 01 FF')
        self.assertEqual(hexf(profile.tracking_frame(False)), '81 01 04 3F 01 00 FF')


class TestPresetSpeedVectors(unittest.TestCase):

    def test_generic_uses_sony_cam_preset_speed(self):
        frame = visca_brands.get_profile(BRAND_GENERIC).preset_speed_frame(0x0C)
        self.assertEqual(hexf(frame), '81 01 06 24 0C FF')

    def test_datavideo_uses_the_7e_extension(self):
        # 7D is the "all presets" target of the global cap form.
        frame = visca_brands.get_profile(BRAND_DATAVIDEO).preset_speed_frame(0x0C)
        self.assertEqual(hexf(frame), '81 01 7E 01 0B 7D 0C FF')

    def test_datavideo_preset_speed_is_clamped_too(self):
        frame = visca_brands.get_profile(BRAND_DATAVIDEO).preset_speed_frame(24)
        self.assertEqual(hexf(frame), '81 01 7E 01 0B 7D 12 FF')

    def test_no_brand_emits_the_pan_tilt_drive_opcode(self):
        # Regression guard for the frame this work removed: 81 01 06 01 0p FF
        # is Pan-tiltDrive with two of its four parameter bytes missing.
        for tag in (BRAND_GENERIC, BRAND_PTZOPTICS, BRAND_BIRDDOG,
                    BRAND_FOMAKO, BRAND_DATAVIDEO):
            frame = visca_brands.get_profile(tag).preset_speed_frame(8)
            self.assertNotEqual(frame[:4], bytes([0x81, 0x01, 0x06, 0x01]), msg=tag)


class TestDatavideoTrackingOptions(unittest.TestCase):
    """Vendor extras, verbatim from Datavideo's Q-SYS runtime.lua."""

    def setUp(self):
        self.dv = visca_brands.get_profile(BRAND_DATAVIDEO)

    def test_tracking_speed(self):
        self.assertEqual(hexf(self.dv.tracking_option_frame('speed', 'slow')),
                         '81 0A 0F 01 05 02 FF')
        self.assertEqual(hexf(self.dv.tracking_option_frame('speed', 'mid')),
                         '81 0A 0F 01 05 01 FF')
        self.assertEqual(hexf(self.dv.tracking_option_frame('speed', 'fast')),
                         '81 0A 0F 01 05 00 FF')

    def test_framing_size(self):
        self.assertEqual(hexf(self.dv.tracking_option_frame('framing', 'full')),
                         '81 0A 0F 01 00 00 FF')
        self.assertEqual(hexf(self.dv.tracking_option_frame('framing', 'half')),
                         '81 0A 0F 01 00 01 FF')
        self.assertEqual(hexf(self.dv.tracking_option_frame('framing', 'closeup')),
                         '81 0A 0F 01 00 02 FF')

    def test_subject_placement(self):
        self.assertEqual(hexf(self.dv.tracking_option_frame('placement', 'left')),
                         '81 0A 0F 01 07 00 FF')
        self.assertEqual(hexf(self.dv.tracking_option_frame('placement', 'center')),
                         '81 0A 0F 01 07 01 FF')
        self.assertEqual(hexf(self.dv.tracking_option_frame('placement', 'right')),
                         '81 0A 0F 01 07 02 FF')

    def test_subject_select(self):
        self.assertEqual(hexf(self.dv.tracking_option_frame('select', 'prev')),
                         '81 0A 11 A3 02 FF')
        self.assertEqual(hexf(self.dv.tracking_option_frame('select', 'next')),
                         '81 0A 11 A3 03 FF')
        self.assertEqual(hexf(self.dv.tracking_option_frame('select', 'confirm')),
                         '81 0A 11 A3 04 FF')

    def test_spelling_variants_accepted(self):
        self.assertEqual(self.dv.tracking_option_frame('placement', 'centre'),
                         self.dv.tracking_option_frame('placement', 'center'))
        self.assertEqual(self.dv.tracking_option_frame('framing', 'close_up'),
                         self.dv.tracking_option_frame('framing', 'closeup'))

    def test_unknown_value_is_none_not_a_guess(self):
        self.assertIsNone(self.dv.tracking_option_frame('speed', 'turbo'))
        self.assertIsNone(self.dv.tracking_option_frame('nonsense', 'slow'))

    def test_other_brands_expose_nothing(self):
        # We have no vendor bytes for these, and inventing them is exactly the
        # "advertise a capability we haven't implemented" failure the audio
        # capability layer exists to prevent.
        for tag in (BRAND_GENERIC, BRAND_PTZOPTICS, BRAND_BIRDDOG, BRAND_FOMAKO):
            profile = visca_brands.get_profile(tag)
            self.assertEqual(profile.tracking_options, ())
            self.assertIsNone(profile.tracking_option_frame('speed', 'slow'), msg=tag)


class TestDatavideoModelTables(unittest.TestCase):
    """The PTC line splits by generation, and the UI copy depends on it."""

    def test_dvip_and_visca_lists_are_disjoint(self):
        self.assertEqual(set(DATAVIDEO_VISCA_MODELS) & set(DATAVIDEO_DVIP_ONLY_MODELS),
                         set())

    def test_ptc_150_is_dvip_only(self):
        self.assertIn('PTC-150', DATAVIDEO_DVIP_ONLY_MODELS)
        self.assertIn('PTC-150T', DATAVIDEO_DVIP_ONLY_MODELS)
        self.assertNotIn('PTC-150', DATAVIDEO_VISCA_MODELS)

    def test_tracking_capable_models_are_listed_as_visca(self):
        for model in ('PTC-145', 'PTC-285', 'PTC-305', 'PTC-325'):
            self.assertIn(model, DATAVIDEO_VISCA_MODELS)

    def test_hint_names_models_on_both_sides(self):
        # The copy is the feature: "unreachable" alone sends the operator
        # chasing a network fault that doesn't exist.
        hint = visca_brands.DATAVIDEO_DVIP_HINT
        self.assertIn('PTC-150', hint)
        self.assertIn('DVIP', hint)
        self.assertIn('PTC-305', hint)


if __name__ == '__main__':
    unittest.main()
