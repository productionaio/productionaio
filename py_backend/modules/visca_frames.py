"""In-house VISCA command frame builders.

Why this module exists
----------------------
The bundled ``visca-over-ip==0.5.1`` package packs multi-bit values into a
single byte where VISCA requires two zero-padded nibbles, so every one of its
"direct" setters is malformed on the wire::

    library:  81 01 04 4B 00 00 {v:02x} FF     (1 byte short)
    spec:     81 01 04 4B 00 00 0p 0q   FF

and ``set_white_balance_temperature`` uses the R-Gain opcode (``04 43``)
instead of ``CAM_ColorTemp`` (``04 20``) outright. See the Phase 0 section of
``ptz-capability-research.md`` §1.5.

Every builder here returns a complete VISCA payload — address byte through
``0xFF`` terminator — and is covered by a golden-vector unit test in
``py_backend/tests/test_visca_frames.py``. Nothing in this module touches a
socket; framing for VISCA-over-IP (the 8-byte Sony header and the sequence
number) is the transport's job, in ``visca_client.send_visca_frame``.

Scope note: these are the *generic / Sony-family* opcodes, which PTZOptics,
Fomako and BirdDog all implement. Documented per-brand divergences are called
out in the relevant docstring rather than branched on — the app has no camera
brand field yet, and adding one is Phase 1 work.
"""

from typing import Iterable, Optional, Union

# ---------------------------------------------------------------------------
# Primitives
# ---------------------------------------------------------------------------

TERMINATOR = 0xFF

# Message type bytes (the byte after the address byte)
_TYPE_COMMAND = 0x01
_TYPE_INQUIRY = 0x09

# Speed limits documented by PTZOptics and Fomako alike.
PAN_SPEED_MAX = 0x18   # 24
TILT_SPEED_MAX = 0x14  # 20 — note the app currently clamps tilt to 24, out of spec
ZOOM_SPEED_MAX = 0x07
FOCUS_SPEED_MAX = 0x07

# CAM_ColorTemp direct: 0x00 = 2500K, one step per 100K, 0x37 = 8000K.
KELVIN_MIN = 2500
KELVIN_MAX = 8000
KELVIN_STEP = 100


def address_byte(address: int = 1) -> int:
    """VISCA address byte for camera `address` (1-7) — ``0x80 | address``."""
    if not 1 <= address <= 7:
        raise ValueError(f"VISCA address must be 1-7, got {address}")
    return 0x80 | address


def nibbles(value: int, width: int = 2) -> bytes:
    """Encode `value` as `width` zero-padded nibble bytes.

    This is the encoding the bundled library gets wrong::

        nibbles(0x1A)     -> b'\\x01\\x0a'
        nibbles(0x1234, 4) -> b'\\x01\\x02\\x03\\x04'
    """
    if width < 1:
        raise ValueError("width must be >= 1")
    ceiling = (1 << (4 * width)) - 1
    if not 0 <= value <= ceiling:
        raise ValueError(f"value {value} does not fit in {width} nibbles (0-{ceiling})")
    return bytes((value >> (4 * (width - 1 - i))) & 0x0F for i in range(width))


def _flatten(parts: Iterable[Union[int, bytes, bytearray]]) -> bytes:
    out = bytearray()
    for part in parts:
        if isinstance(part, int):
            if not 0 <= part <= 0xFF:
                raise ValueError(f"byte {part} out of range")
            out.append(part)
        else:
            out.extend(part)
    return bytes(out)


def command(*payload: Union[int, bytes, bytearray], address: int = 1) -> bytes:
    """Build ``8x 01 <payload> FF``."""
    return bytes([address_byte(address), _TYPE_COMMAND]) + _flatten(payload) + bytes([TERMINATOR])


def inquiry(*payload: Union[int, bytes, bytearray], address: int = 1) -> bytes:
    """Build ``8x 09 <payload> FF``."""
    return bytes([address_byte(address), _TYPE_INQUIRY]) + _flatten(payload) + bytes([TERMINATOR])


def _clamp(value: int, low: int, high: int) -> int:
    return max(low, min(high, int(value)))


def describe_visca_error(status_code: Optional[int]) -> str:
    """Human-readable text for a VISCA error status byte.

    The bundled library's ``ViscaException`` raises ``KeyError`` inside its own
    constructor for status bytes outside its table, so callers cannot rely on
    ``exc.description`` — use this instead.
    """
    return {
        0x01: "message length error",
        0x02: "syntax error — the camera did not recognise this command",
        0x03: "command buffer full — VISCA has only two command sockets; slow down",
        0x04: "command cancelled",
        0x05: "no socket",
        0x41: "command not executable — the camera is likely in Full Auto; "
              "switch to Manual or the matching Priority mode first",
    }.get(status_code, f"unknown VISCA error status {status_code}")


# ---------------------------------------------------------------------------
# Movement — Pan/Tilt, Zoom, Focus
# ---------------------------------------------------------------------------

_PAN_DIR = {"left": 0x01, "right": 0x02, "stop": 0x03}
_TILT_DIR = {"up": 0x01, "down": 0x02, "stop": 0x03}


def pan_tilt_drive(pan_direction: str = "stop", tilt_direction: str = "stop",
                   pan_speed: int = 1, tilt_speed: int = 1, address: int = 1) -> bytes:
    """``Pan_tiltDrive`` — ``8x 01 06 01 VV WW pp tt FF``.

    Pan and tilt speeds are genuinely independent bytes on the wire; this is
    the builder the Phase 1 separate pan-speed / tilt-speed sliders drive.

    :param pan_direction: 'left' | 'right' | 'stop'
    :param tilt_direction: 'up' | 'down' | 'stop'
    :param pan_speed: 1-24 (0x01-0x18), clamped
    :param tilt_speed: 1-20 (0x01-0x14), clamped — PTZOptics and Fomako both
        document tilt max as 0x14, not 0x18
    """
    pan_direction = (pan_direction or "stop").lower()
    tilt_direction = (tilt_direction or "stop").lower()
    if pan_direction not in _PAN_DIR:
        raise ValueError(f"pan_direction must be one of {sorted(_PAN_DIR)}, got {pan_direction!r}")
    if tilt_direction not in _TILT_DIR:
        raise ValueError(f"tilt_direction must be one of {sorted(_TILT_DIR)}, got {tilt_direction!r}")
    return command(
        0x06, 0x01,
        _clamp(pan_speed, 1, PAN_SPEED_MAX),
        _clamp(tilt_speed, 1, TILT_SPEED_MAX),
        _PAN_DIR[pan_direction],
        _TILT_DIR[tilt_direction],
        address=address,
    )


def pan_tilt_stop(address: int = 1) -> bytes:
    """``Pan_tiltDrive Stop`` — ``8x 01 06 01 01 01 03 03 FF``."""
    return pan_tilt_drive("stop", "stop", 1, 1, address=address)


def zoom_variable(direction: str, speed: int, address: int = 1) -> bytes:
    """``CAM_Zoom`` variable — ``8x 01 04 07 2p FF`` (tele) / ``3p`` (wide).

    :param direction: 'in'/'tele' or 'out'/'wide'
    :param speed: 0-7, clamped
    """
    direction = (direction or "").lower()
    if direction in ("in", "tele"):
        high = 0x20
    elif direction in ("out", "wide"):
        high = 0x30
    else:
        raise ValueError(f"zoom direction must be in/tele or out/wide, got {direction!r}")
    return command(0x04, 0x07, high | _clamp(speed, 0, ZOOM_SPEED_MAX), address=address)


def zoom_stop(address: int = 1) -> bytes:
    """``CAM_Zoom Stop`` — ``8x 01 04 07 00 FF``."""
    return command(0x04, 0x07, 0x00, address=address)


_FOCUS_MODES = {
    "auto": (0x38, 0x02),
    "manual": (0x38, 0x03),
    "auto_manual": (0x38, 0x10),   # toggle
    "one_push": (0x18, 0x01),      # one-push AF trigger
    "infinity": (0x18, 0x02),
}


def focus_mode(mode: str, address: int = 1) -> bytes:
    """``CAM_Focus`` mode — auto ``04 38 02``, manual ``04 38 03``,
    auto/manual toggle ``04 38 10``, one-push trigger ``04 18 01``,
    infinity ``04 18 02``."""
    key = (mode or "").lower()
    if key not in _FOCUS_MODES:
        raise ValueError(f"focus mode must be one of {sorted(_FOCUS_MODES)}, got {mode!r}")
    return command(0x04, *_FOCUS_MODES[key], address=address)


def focus_drive(direction: str, speed: int, address: int = 1) -> bytes:
    """``CAM_Focus`` variable drive — ``8x 01 04 08 2p FF`` (far) / ``3p`` (near).

    The focus speed nibble is the control that has no UI today (the backend
    hard-codes 4); Phase 1 adds the slider that feeds it.

    :param direction: 'near' or 'far'
    :param speed: 0-7, clamped
    """
    direction = (direction or "").lower()
    if direction == "far":
        high = 0x20
    elif direction == "near":
        high = 0x30
    else:
        raise ValueError(f"focus direction must be near or far, got {direction!r}")
    return command(0x04, 0x08, high | _clamp(speed, 0, FOCUS_SPEED_MAX), address=address)


def focus_stop(address: int = 1) -> bytes:
    """``CAM_Focus Stop`` — ``8x 01 04 08 00 FF``."""
    return command(0x04, 0x08, 0x00, address=address)


# ---------------------------------------------------------------------------
# Exposure — AE mode, iris, gain, shutter, brightness
# ---------------------------------------------------------------------------

AE_MODES = {
    "auto": 0x00,            # Full Auto
    "manual": 0x03,
    "shutter_priority": 0x0A,
    "iris_priority": 0x0B,
    "bright": 0x0D,
}


def ae_mode(mode: str, address: int = 1) -> bytes:
    """``CAM_AE`` — ``8x 01 04 39 0p FF``.

    Iris, gain and shutter direct-sets are all rejected with "command not
    executable" while the camera is in Full Auto, so this is the gate in front
    of every exposure control.
    """
    key = (mode or "").lower()
    if key not in AE_MODES:
        raise ValueError(f"AE mode must be one of {sorted(AE_MODES)}, got {mode!r}")
    return command(0x04, 0x39, AE_MODES[key], address=address)


def iris_direct(value: int, address: int = 1) -> bytes:
    """``CAM_Iris Direct`` — ``8x 01 04 4B 00 00 0p 0q FF``.

    `value` is the camera's iris step, not an f-number: 0 is closed and the
    open end is model-dependent (0x11 = 17 on many Sony-family bodies,
    18 steps F1.8-F11 + closed on Fomako's 4K body).
    """
    return command(0x04, 0x4B, 0x00, 0x00, nibbles(_clamp(value, 0, 0xFF), 2), address=address)


def iris_reset(address: int = 1) -> bytes:
    """``CAM_Iris Reset`` — ``8x 01 04 0B 00 FF``."""
    return command(0x04, 0x0B, 0x00, address=address)


def iris_up(address: int = 1) -> bytes:
    """``CAM_Iris Up`` (one step more open) — ``8x 01 04 0B 02 FF``."""
    return command(0x04, 0x0B, 0x02, address=address)


def iris_down(address: int = 1) -> bytes:
    """``CAM_Iris Down`` (one step more closed) — ``8x 01 04 0B 03 FF``."""
    return command(0x04, 0x0B, 0x03, address=address)


def iris_auto(enabled: bool, address: int = 1) -> bytes:
    """Auto-iris on/off, expressed as an AE mode change.

    VISCA has no standalone auto-iris toggle. ``True`` selects Full Auto;
    ``False`` selects **Iris Priority**, which hands the operator the iris while
    leaving shutter and gain automatic — the mode a volunteer actually wants
    when they reach for an iris slider. Use :func:`ae_mode` for full control.
    """
    return ae_mode("auto" if enabled else "iris_priority", address=address)


def gain_direct(value: int, address: int = 1) -> bytes:
    """``CAM_Gain Direct`` — ``8x 01 04 4C 00 00 0p 0q FF``.

    Generic / Fomako form (Fomako documents pq = 0-14). **PTZOptics' own
    VISCA-over-IP sheet documents ``04 0C 00 00 0p 0q`` instead** — an unusual
    reuse of the relative-command opcode. Unverified against hardware; see
    ``ptz-capability-research.md`` Appendix B. Not branched on here because the
    app has no camera brand field yet.
    """
    return command(0x04, 0x4C, 0x00, 0x00, nibbles(_clamp(value, 0, 0xFF), 2), address=address)


def gain_reset(address: int = 1) -> bytes:
    """``CAM_Gain Reset`` — ``8x 01 04 0C 00 FF``."""
    return command(0x04, 0x0C, 0x00, address=address)


def gain_limit(value: int, address: int = 1) -> bytes:
    """``CAM_GainLimit`` — ``8x 01 04 2C 0p FF``."""
    return command(0x04, 0x2C, _clamp(value, 0, 0x0F), address=address)


def gain_auto(enabled: bool, address: int = 1) -> bytes:
    """Auto-gain on/off, expressed as an AE mode change.

    VISCA exposes no standalone AGC toggle: gain is only directly settable in
    Manual AE. ``True`` selects Full Auto, ``False`` selects Manual.
    """
    return ae_mode("auto" if enabled else "manual", address=address)


def shutter_direct(value: int, address: int = 1) -> bytes:
    """``CAM_Shutter Direct`` — ``8x 01 04 4A 00 00 0p 0q FF``.

    `value` is the camera's shutter step index (0-21 on Sony-family bodies),
    not a fraction of a second.
    """
    return command(0x04, 0x4A, 0x00, 0x00, nibbles(_clamp(value, 0, 0xFF), 2), address=address)


def shutter_reset(address: int = 1) -> bytes:
    """``CAM_Shutter Reset`` — ``8x 01 04 0A 00 FF``."""
    return command(0x04, 0x0A, 0x00, address=address)


def shutter_auto(enabled: bool, address: int = 1) -> bytes:
    """Auto-shutter on/off, expressed as an AE mode change.

    ``True`` selects Full Auto; ``False`` selects **Shutter Priority**, leaving
    iris and gain automatic while the operator sets shutter.
    """
    return ae_mode("auto" if enabled else "shutter_priority", address=address)


def brightness_direct(value: int, address: int = 1) -> bytes:
    """``CAM_Bright Direct`` — ``8x 01 04 4D 00 00 0p 0q FF``.

    Only effective in Bright AE mode (``04 39 0D``).
    """
    return command(0x04, 0x4D, 0x00, 0x00, nibbles(_clamp(value, 0, 0xFF), 2), address=address)


def aperture_direct(value: int, address: int = 1) -> bytes:
    """``CAM_Aperture Direct`` (sharpness) — ``8x 01 04 42 00 00 0p 0q FF``."""
    return command(0x04, 0x42, 0x00, 0x00, nibbles(_clamp(value, 0, 0xFF), 2), address=address)


def aperture_reset(address: int = 1) -> bytes:
    """``CAM_Aperture Reset`` — ``8x 01 04 02 00 FF``."""
    return command(0x04, 0x02, 0x00, address=address)


# ---------------------------------------------------------------------------
# White balance
# ---------------------------------------------------------------------------

WB_MODES = {
    "auto": 0x00,
    "indoor": 0x01,
    "outdoor": 0x02,
    "one_push": 0x03,
    "auto_tracing": 0x04,   # ATW
    "manual": 0x05,
    "color_temperature": 0x20,
}


def wb_mode(mode: str, address: int = 1) -> bytes:
    """``CAM_WB`` — ``8x 01 04 35 pp FF``.

    Note ``color_temperature`` is ``0x20``, a full byte rather than a nibble —
    select it before sending :func:`wb_kelvin`.
    """
    key = (mode or "").lower()
    if key not in WB_MODES:
        raise ValueError(f"WB mode must be one of {sorted(WB_MODES)}, got {mode!r}")
    return command(0x04, 0x35, WB_MODES[key], address=address)


def wb_one_push_trigger(address: int = 1) -> bytes:
    """``CAM_WB One Push Trigger`` — ``8x 01 04 10 05 FF``."""
    return command(0x04, 0x10, 0x05, address=address)


def kelvin_to_step(kelvin: int) -> int:
    """Snap a Kelvin value onto the ``CAM_ColorTemp`` step index.

    0x00 = 2500K, one step per 100K, 0x37 = 8000K. Out-of-range values are
    clamped rather than rejected — a volunteer mid-service should never get a
    validation error for dragging a slider one notch too far.
    """
    clamped = _clamp(kelvin, KELVIN_MIN, KELVIN_MAX)
    return int(round((clamped - KELVIN_MIN) / KELVIN_STEP))


def step_to_kelvin(step: int) -> int:
    """Inverse of :func:`kelvin_to_step` — for echoing the applied value back."""
    return KELVIN_MIN + _clamp(step, 0, 0x37) * KELVIN_STEP


def wb_color_temp_direct(step: int, address: int = 1) -> bytes:
    """``CAM_ColorTemp Direct`` — ``8x 01 04 20 0p 0q FF``.

    Takes the raw step index. This is the opcode the bundled library gets
    wrong: its ``set_white_balance_temperature`` emits ``04 43 00 20 vv``,
    which is **R-Gain**, not colour temperature.
    """
    return command(0x04, 0x20, nibbles(_clamp(step, 0, 0xFF), 2), address=address)


def wb_kelvin(kelvin: int, address: int = 1) -> bytes:
    """``CAM_ColorTemp Direct`` addressed in Kelvin (2500-8000K, 100K steps).

    Fomako models colour temperature as a discrete ``04 35 XX`` enum instead of
    this scalar; that divergence is a per-brand adapter concern (Phase 1+).
    """
    return wb_color_temp_direct(kelvin_to_step(kelvin), address=address)


def wb_color_temp_reset(address: int = 1) -> bytes:
    """``CAM_ColorTemp Reset`` — ``8x 01 04 20 00 FF``."""
    return command(0x04, 0x20, 0x00, address=address)


def wb_red_gain_direct(value: int, address: int = 1) -> bytes:
    """``CAM_RGain Direct`` — ``8x 01 04 43 00 00 0p 0q FF``."""
    return command(0x04, 0x43, 0x00, 0x00, nibbles(_clamp(value, 0, 0xFF), 2), address=address)


def wb_red_gain_reset(address: int = 1) -> bytes:
    """``CAM_RGain Reset`` — ``8x 01 04 03 00 FF``."""
    return command(0x04, 0x03, 0x00, address=address)


def wb_blue_gain_direct(value: int, address: int = 1) -> bytes:
    """``CAM_BGain Direct`` — ``8x 01 04 44 00 00 0p 0q FF``."""
    return command(0x04, 0x44, 0x00, 0x00, nibbles(_clamp(value, 0, 0xFF), 2), address=address)


def wb_blue_gain_reset(address: int = 1) -> bytes:
    """``CAM_BGain Reset`` — ``8x 01 04 04 00 FF``.

    The bundled library's ``decrease_blue_gain`` sends ``04 03 03`` — R-Gain
    down — which is the same class of copy-paste error.
    """
    return command(0x04, 0x04, 0x00, address=address)
