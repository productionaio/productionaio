"""Per-brand VISCA behaviour profiles.

VISCA is a family of dialects, not a standard. The core drive/zoom/preset
opcodes are shared, but every vendor bolts its own extensions on top and at
least one — Datavideo — narrows a *documented* parameter range. Sending a
PTZOptics-flavoured frame to a Datavideo camera is not a no-op: it is either a
syntax error or, worse, a valid-but-different command.

This module is the single place that knows which dialect a camera speaks. It
holds **no sockets and no state** — it maps a brand tag to frames and limits,
and :mod:`visca_client` does the talking. That split is deliberate: the frames
below are the golden vectors the tests assert against, so a regression shows up
as a byte diff rather than as a camera that quietly stops moving.

Brand tags are also the reason this is a table and not an ``if brand ==``
sprinkled through the client. The known-wrong behaviours we are correcting for
(see ``ptz-datavideo-research.md`` §5) are:

* **Speed ceiling.** Datavideo documents pan *and* tilt speed as ``01``–``12h``
  (1–18) in the Rev 2.7 protocol PDF, and Datavideo's own shipped Q-SYS module
  hard-clamps both to 18. PAIO clamped everything to 24, so the top quarter of
  the speed slider was out of spec on every PTC model.
* **Preset speed.** ``81 01 06 24 pp FF`` is the Sony/PTZOptics CAM_PresetSpeed
  opcode. Datavideo does not implement it; its equivalent lives in the
  proprietary ``7E 01`` extension family. Sending the Sony form is harmless but
  useless; sending the *older* PAIO form (``81 01 06 01 0p FF``) was actively
  dangerous, because ``01 06 01`` is Pan-tiltDrive and a truncated drive
  command can be parsed as a move.
* **Tracking.** Datavideo's AI tracking is ``81 0A 11 54 02/03 FF``, not the
  PTZOptics ``81 01 04 3F 01 xx FF`` convention.

Model generation matters more than brand for Datavideo specifically: a PTC-305
and a PTC-150 differ from each other more than a PTC-305 differs from a
PTZOptics, because the PTC-150's Ethernet port speaks DVIP and not VISCA-over-IP
at all. :data:`DATAVIDEO_DVIP_ONLY_MODELS` exists so the UI can say that out
loud instead of letting the operator watch a connection time out.

Byte sources: Datavideo *PTZ and Block Camera Control Protocol* Rev 2.7
(Sep 2025) and Datavideo's *PTC Series Q-SYS control module* V1.0.2 (Oct 2025).
Both are vendor-authored; nothing here is reverse-engineered.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, Optional, Tuple

# ─── Brand tags ───────────────────────────────────────────────────────
# These strings are the on-disk contract. They appear in saved profiles
# (config.json) and must stay stable — see normalize() for the aliases we
# accept on the way in.

BRAND_GENERIC = 'generic'
BRAND_PTZOPTICS = 'ptzoptics'
BRAND_BIRDDOG = 'birddog'
BRAND_FOMAKO = 'fomako'
BRAND_DATAVIDEO = 'datavideo'

#: Order matters — this is what the brand picker renders, generic first so the
#: default is also the safe answer for anyone who doesn't know their brand.
BRAND_CHOICES: Tuple[Tuple[str, str], ...] = (
    (BRAND_GENERIC, 'Generic VISCA'),
    (BRAND_PTZOPTICS, 'PTZOptics'),
    (BRAND_BIRDDOG, 'BirdDog'),
    (BRAND_FOMAKO, 'Fomako'),
    (BRAND_DATAVIDEO, 'Datavideo'),
)

_ALIASES = {
    '': BRAND_GENERIC,
    'none': BRAND_GENERIC,
    'other': BRAND_GENERIC,
    'visca': BRAND_GENERIC,
    'sony': BRAND_GENERIC,
    'ptz optics': BRAND_PTZOPTICS,
    'ptz-optics': BRAND_PTZOPTICS,
    'bird dog': BRAND_BIRDDOG,
    'bird-dog': BRAND_BIRDDOG,
    'data video': BRAND_DATAVIDEO,
    'data-video': BRAND_DATAVIDEO,
}


def normalize(brand: Optional[str]) -> str:
    """Coerce any stored/user-supplied brand value to a known tag.

    Absent, blank, or unrecognised values become :data:`BRAND_GENERIC`. This is
    what keeps the workspace save format backward-compatible: profiles written
    before the brand field existed simply have no key, and every camera in them
    behaves exactly as it did before.
    """
    if not brand:
        return BRAND_GENERIC
    key = str(brand).strip().lower()
    key = _ALIASES.get(key, key)
    return key if key in _PROFILES else BRAND_GENERIC


# ─── Preset-speed strategies ──────────────────────────────────────────

PRESET_SPEED_SONY = 'sony_cam_preset_speed'      # 81 01 06 24 pp FF
PRESET_SPEED_DATAVIDEO = 'datavideo_7e_01_0b'    # 81 01 7E 01 0B 7D pp FF
PRESET_SPEED_UNSUPPORTED = 'unsupported'         # no frame — call is a no-op

# ─── Tracking strategies ──────────────────────────────────────────────

TRACKING_PTZOPTICS = 'ptzoptics_04_3f'           # 81 01 04 3F 01 01/00 FF
TRACKING_DATAVIDEO = 'datavideo_0a_11_54'        # 81 0A 11 54 02/03 FF
TRACKING_UNSUPPORTED = 'unsupported'


@dataclass(frozen=True)
class BrandProfile:
    """Everything :mod:`visca_client` needs to know about one dialect."""

    brand: str
    label: str

    #: Highest legal pan/tilt speed parameter. Sony and PTZOptics document
    #: 24 pan / 20 tilt; PAIO has always sent 24/24 and no PTZOptics user has
    #: reported a problem, so generic keeps that. Datavideo is 18/18.
    pan_speed_max: int = 0x18
    tilt_speed_max: int = 0x18

    #: Highest preset slot the camera will store to. Datavideo documents
    #: 0-127, same as everyone else, but the PTC-150 reserves 81-88 for
    #: "Group Play" — that model can't reach us over VISCA anyway.
    preset_max: int = 127

    preset_speed_strategy: str = PRESET_SPEED_SONY
    tracking_strategy: str = TRACKING_PTZOPTICS

    #: Optional vendor extras the UI may expose when the brand supports them.
    #: Empty for every brand whose extension set we haven't verified.
    tracking_options: Tuple[str, ...] = field(default_factory=tuple)

    def clamp_pan_speed(self, speed: int) -> int:
        return max(1, min(self.pan_speed_max, int(speed)))

    def clamp_tilt_speed(self, speed: int) -> int:
        return max(1, min(self.tilt_speed_max, int(speed)))

    def clamp_preset_speed(self, speed: int) -> int:
        """Preset-recall speed shares the pan ceiling on every brand we support."""
        return max(1, min(self.pan_speed_max, int(speed)))

    # ── Frame builders ────────────────────────────────────────────────
    # Each returns None when the brand has no such command, which the client
    # reports as an explicit no-op rather than firing a frame into the void.

    def preset_speed_frame(self, speed: int) -> Optional[bytes]:
        spd = self.clamp_preset_speed(speed)
        if self.preset_speed_strategy == PRESET_SPEED_SONY:
            # CAM_PresetSpeed — Sony/PTZOptics/Lumens.
            return bytes([0x81, 0x01, 0x06, 0x24, spd, 0xFF])
        if self.preset_speed_strategy == PRESET_SPEED_DATAVIDEO:
            # Datavideo proprietary global preset-speed cap. 0x7D selects the
            # "all presets" target; the per-preset form puts the preset number
            # there instead. Rev 2.7 §"Preset Speed".
            return bytes([0x81, 0x01, 0x7E, 0x01, 0x0B, 0x7D, spd, 0xFF])
        return None

    def tracking_frame(self, enabled: bool) -> Optional[bytes]:
        if self.tracking_strategy == TRACKING_PTZOPTICS:
            return bytes([0x81, 0x01, 0x04, 0x3F, 0x01,
                          0x01 if enabled else 0x00, 0xFF])
        if self.tracking_strategy == TRACKING_DATAVIDEO:
            return bytes([0x81, 0x0A, 0x11, 0x54,
                          0x02 if enabled else 0x03, 0xFF])
        return None

    def tracking_option_frame(self, option: str, value: str) -> Optional[bytes]:
        """Build a vendor tracking-extras frame, or None if unsupported.

        ``option`` must be one of :attr:`tracking_options`; ``value`` is one of
        the tokens listed for it in :data:`_DATAVIDEO_TRACKING_OPTIONS`.
        """
        if option not in self.tracking_options:
            return None
        if self.brand != BRAND_DATAVIDEO:
            return None
        spec = _DATAVIDEO_TRACKING_OPTIONS.get(option)
        if not spec:
            return None
        prefix, values = spec
        param = values.get(str(value).strip().lower())
        if param is None:
            return None
        return bytes(prefix + [param, 0xFF])


# ─── Datavideo tracking extras ────────────────────────────────────────
# Lifted verbatim from Datavideo's shipped Q-SYS module (PTC-285 & 305,
# runtime.lua). Vendor-authored bytes; PTC-145/285/305/325 only — models
# without onboard AI tracking answer these with a syntax error, which is why
# they stay behind the brand tag *and* an explicit user action.
#
# option -> (frame prefix, {token: parameter byte})

_DATAVIDEO_TRACKING_OPTIONS: Dict[str, Tuple[list, Dict[str, int]]] = {
    # 81 0A 0F 01 05 02/01/00 FF — how aggressively the camera chases.
    'speed': ([0x81, 0x0A, 0x0F, 0x01, 0x05],
              {'slow': 0x02, 'mid': 0x01, 'medium': 0x01, 'fast': 0x00}),

    # 81 0A 0F 01 00 00/01/02 FF — how tight the auto-framing crops.
    'framing': ([0x81, 0x0A, 0x0F, 0x01, 0x00],
                {'full': 0x00, 'half': 0x01, 'closeup': 0x02, 'close_up': 0x02}),

    # 81 0A 0F 01 07 00/01/02 FF — where the subject sits in frame.
    'placement': ([0x81, 0x0A, 0x0F, 0x01, 0x07],
                  {'left': 0x00, 'center': 0x01, 'centre': 0x01, 'right': 0x02}),

    # 81 0A 11 A3 02/03/04 FF — cycle between detected people and lock on.
    'select': ([0x81, 0x0A, 0x11, 0xA3],
               {'prev': 0x02, 'previous': 0x02, 'next': 0x03, 'confirm': 0x04}),
}

DATAVIDEO_TRACKING_OPTIONS: Tuple[str, ...] = tuple(_DATAVIDEO_TRACKING_OPTIONS)


# ─── Profiles ─────────────────────────────────────────────────────────

_GENERIC = BrandProfile(
    brand=BRAND_GENERIC,
    label='Generic VISCA',
)

_PROFILES: Dict[str, BrandProfile] = {
    BRAND_GENERIC: _GENERIC,
    BRAND_PTZOPTICS: BrandProfile(
        brand=BRAND_PTZOPTICS,
        label='PTZOptics',
    ),
    BRAND_BIRDDOG: BrandProfile(
        brand=BRAND_BIRDDOG,
        label='BirdDog',
    ),
    BRAND_FOMAKO: BrandProfile(
        brand=BRAND_FOMAKO,
        label='Fomako',
    ),
    BRAND_DATAVIDEO: BrandProfile(
        brand=BRAND_DATAVIDEO,
        label='Datavideo',
        # Rev 2.7: pan VV and tilt WW are both 01h-12h.
        pan_speed_max=0x12,
        tilt_speed_max=0x12,
        preset_speed_strategy=PRESET_SPEED_DATAVIDEO,
        tracking_strategy=TRACKING_DATAVIDEO,
        tracking_options=DATAVIDEO_TRACKING_OPTIONS,
    ),
}


def get_profile(brand: Optional[str]) -> BrandProfile:
    """Return the profile for ``brand``, falling back to generic."""
    return _PROFILES[normalize(brand)]


# ─── Datavideo model generations ──────────────────────────────────────
# The PTC line splits by generation, not by brand. Everything from the
# PTC-145 generation on lists "Sony Visca" (UDP 52381) in its own web UI; the
# PTC-150 generation exposes only DVIP on TCP/UDP 5002, which PAIO does not
# speak. The 140 family is genuinely ambiguous: the current spec sheet claims
# VISCA-over-IP, the shipped E7 manual documents only DVIP.

DATAVIDEO_VISCA_MODELS: Tuple[str, ...] = (
    'PTC-140', 'PTC-145', 'PTC-155', 'PTC-205',
    'PTC-280', 'PTC-285', 'PTC-300', 'PTC-305', 'PTC-325',
)

DATAVIDEO_DVIP_ONLY_MODELS: Tuple[str, ...] = ('PTC-150', 'PTC-150T')

#: Copy shown when a camera tagged Datavideo doesn't answer on VISCA UDP.
#: Deliberately names models on both sides — "check your network" is useless
#: advice when the real answer is "this model cannot work".
DATAVIDEO_DVIP_HINT = (
    "No VISCA-over-IP response on UDP 52381. If this is a PTC-150 or PTC-150T, "
    "that model speaks DVIP (Datavideo's own protocol) instead of VISCA, and "
    "Production AIO doesn't support DVIP yet. VISCA-over-IP models that do "
    "work: PTC-140, PTC-145, PTC-155, PTC-205, PTC-280, PTC-285, PTC-300, "
    "PTC-305, PTC-325 — on those, check that \"Sony Visca\" is enabled in the "
    "camera's web UI and that the port matches."
)
