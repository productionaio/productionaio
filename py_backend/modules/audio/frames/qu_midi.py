"""MIDI-on-TCP wire format for Allen & Heath Qu-16 / Qu-24 / Qu-32 / Pac / SB.

**Nothing here touches a socket.** Bytes in, bytes out, plus the rules that
decide whether those bytes mean what the caller thinks.

Ported from the Bitfocus `companion-module-allenheath-qu`_ parameter map (MIT),
which is itself written against A&H's own *Qu Mixer MIDI Protocol V1.9+ Iss.2*.
Deliberately **not** ported from Qu-You (closed-source A&H app, no licence to
lift from) or from DigiMixer's ``QuSeries`` (a different, undocumented protocol
on TCP 51326 that we do not speak — see :data:`QU_APP_PORTS`).

The grammar, once
-----------------
Raw MIDI bytes on a TCP stream to port :data:`QU_MIDI_PORT`. Almost every mix
parameter is an NRPN quartet::

    BN 63 CH      NRPN MSB  — CH is the *strip*
    BN 62 ID      NRPN LSB  — ID is the *parameter*
    BN 06 VA      Data Entry MSB — VA is the value
    BN 26 VX      Data Entry LSB — VX is the parameter's index

where ``N`` is the mixer's MIDI channel. Note the ordering is the mirror of
A&H's SQ, where the MSB carries a source block and the LSB carries the strip;
the two protocols look alike and are not, which is why nothing in this module
is shared with a future ``sq_midi.py``.

Mutes are **not** NRPN on Qu — they are Note On/Off, velocity ``>= 0x40``
meaning muted (:func:`velocity_to_mute`). On SQ the same operation is an NRPN.
Reading across the two families is how you write a mute that unmutes.

Supported scope and provenance
------------------------------
Qu MIDI Protocol V1.9+ ISS.2 is the reference:
https://www.allen-heath.com/content/uploads/2023/06/Qu_MIDI_Protocol_V1.9.pdf
The 2026-09-13 corrections use its input address base (p.3), nonzero unmute
velocity (p.5) and send pre/post values (p.6). Mix destination indices 00..06
are documented; additional destinations remain outside this adapter's scope.
The intermediate fader taper still needs reconciliation against the Qu table.

SysEx building is limited to discovery. This does NOT block remote shutdown:
that command uses NRPN 5F (p.8). QuAdapter._send_raw accepts only complete
supported messages and refuses fragments, concatenation and running status.
The generic byte builders here must never be treated as authorization.
Scenes always include Bank Select before Program Change. No meters are read.

.. _companion-module-allenheath-qu:
   https://github.com/bitfocus/companion-module-allenheath-qu
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple

from ..base import DB_MAX, DB_MIN, MINUS_INF

__all__ = [
    "QU_MIDI_PORT",
    "QU_APP_PORTS",
    "QuMidiError",
    "QuFrameError",
    "QuDeniedOpcode",
    "QuHandshakeError",
    "QuStreamError",
    "STATUS_NOTE_OFF",
    "STATUS_NOTE_ON",
    "STATUS_CONTROL_CHANGE",
    "STATUS_PROGRAM_CHANGE",
    "ACTIVE_SENSE",
    "SYSTEM_RESET",
    "CC_BANK_SELECT_MSB",
    "CC_BANK_SELECT_LSB",
    "CC_DATA_ENTRY_MSB",
    "CC_DATA_ENTRY_LSB",
    "CC_DATA_INCREMENT",
    "CC_DATA_DECREMENT",
    "CC_NRPN_MSB",
    "CC_NRPN_LSB",
    "PARAM_SOURCE",
    "PARAM_PAN",
    "PARAM_FADER",
    "PARAM_SEND_LEVEL",
    "PARAM_SEND_TAP",
    "PARAM_PAFL",
    "PARAM_SEND_ASSIGN",
    "FADER_INDEX",
    "MUTE_VELOCITY_THRESHOLD",
    "MUTE_VELOCITY_ON",
    "MUTE_VELOCITY_OFF",
    "SCENE_MIN",
    "SCENE_MAX",
    "control_change",
    "note_on",
    "note_off",
    "nrpn",
    "mute_frame",
    "mute_to_velocity",
    "velocity_to_mute",
    "fader_frame",
    "send_level_frame",
    "send_tap_frame",
    "send_assign_frame",
    "scene_recall",
    "active_sense",
    "FADER_TAPER",
    "FADER_BYTE_MIN",
    "FADER_BYTE_MAX",
    "db_to_fader_byte",
    "fader_byte_to_db",
    "fader_quantisation_db",
    "SEND_DESTINATIONS",
    "send_index",
    "TAP_PRE",
    "TAP_POST",
    "tap_value",
    "SYSEX_HEADER",
    "SYSEX_ALL_CALL_TARGET",
    "OPCODE_ALL_CALL",
    "OPCODE_ALL_CALL_REPLY",
    "OPCODE_END_SYNC",
    "SYSEX_ALLOWED_OPCODES",
    "sysex",
    "all_call",
    "BOX_IDS",
    "HandshakeReply",
    "parse_all_call_reply",
    "is_end_sync",
    "MidiMessage",
    "NrpnEvent",
    "MidiStreamParser",
]

#: The documented MIDI-over-TCP control port. One connection mixer-wide.
QU_MIDI_PORT = 51325

#: Qu-Pad / Qu-You / Qu-Control / Mixing Station speak an undocumented protocol
#: on these, with meters on the UDP one. **We never open them.** They are a
#: different socket on a different budget — eight app slots the church's
#: volunteers are already using — and coexistence is the whole reason the
#: documented MIDI port is the integration path.
QU_APP_PORTS: Tuple[int, ...] = (51326, 51324)


# =====================================================================
#  Errors
# =====================================================================

class QuMidiError(Exception):
    """Base for everything this module raises."""


class QuFrameError(QuMidiError):
    """A frame could not be built — a byte out of range, usually.

    Raised rather than clamped. A MIDI data byte is seven bits, and a value
    that overflowed into the status range would not be a wrong parameter, it
    would be a *different message*: 0x80 in a data slot is a Note Off.
    """


class QuDeniedOpcode(QuMidiError):
    """A SysEx opcode outside the discovery-only allow-list."""


class QuHandshakeError(QuMidiError):
    """An All-Call reply would not parse, or named a mixer we do not know."""


class QuStreamError(QuMidiError):
    """The inbound MIDI byte stream desynced past what the parser can recover."""


# =====================================================================
#  MIDI status bytes and the controllers the Qu uses
# =====================================================================

STATUS_NOTE_OFF = 0x80
STATUS_NOTE_ON = 0x90
STATUS_CONTROL_CHANGE = 0xB0
STATUS_PROGRAM_CHANGE = 0xC0

#: The mixer emits one every ~300 ms when idle, and closes the socket after
#: 12 s of silence from us once we have sent our first. See
#: ``modules.audio.qu.ACTIVE_SENSE_INTERVAL_S``.
ACTIVE_SENSE = 0xFE
#: MIDI System Reset. We never send it; it is on the adapter's deny list.
SYSTEM_RESET = 0xFF

CC_BANK_SELECT_MSB = 0x00
CC_BANK_SELECT_LSB = 0x20
CC_DATA_ENTRY_MSB = 0x06
CC_DATA_ENTRY_LSB = 0x26
CC_DATA_INCREMENT = 0x60
CC_DATA_DECREMENT = 0x61
CC_NRPN_LSB = 0x62
CC_NRPN_MSB = 0x63

#: NRPN parameter IDs, quoted from the protocol document's own capability list.
#: Hexadecimal, as everything in that document is — it states the ``0x`` prefix
#: is dropped for brevity, and its worked examples (mute velocity ``40``, unity
#: fader ``62``) only reconcile as hex.
PARAM_SOURCE = 0x12          # USB return / channel source switch
PARAM_PAN = 0x16             # pan / balance — *not implemented*, see below
PARAM_FADER = 0x17
PARAM_SEND_LEVEL = 0x20
PARAM_SEND_TAP = 0x50        # pre/post-fade send tap
PARAM_PAFL = 0x51
PARAM_SEND_ASSIGN = 0x55

#: ``VX`` for the strip's own fader. Quoted: "Fader is ID=17, VX=07".
#:
#: Pan is not implemented in this phase, although the Qu documents its map.
FADER_INDEX = 0x07

#: Note velocity at or above this means **muted**. Quoted.
MUTE_VELOCITY_THRESHOLD = 0x40
MUTE_VELOCITY_ON = 0x7F
MUTE_VELOCITY_OFF = 0x3F  # Qu protocol p.5: velocity zero is ignored

#: Scene slots the desk holds. All 100 fit inside Bank 1, which is why
#: :func:`scene_recall` always selects bank zero rather than computing one.
SCENE_MIN = 1
SCENE_MAX = 100


def _data_byte(value: int, what: str) -> int:
    """Validate a 7-bit MIDI data byte.

    Not clamped. An out-of-range value here is a bug in the caller's address
    arithmetic, and clamping it would put a real message on a real desk at a
    plausible wrong address.
    """
    if isinstance(value, bool) or not isinstance(value, int):
        raise QuFrameError(f"{what} must be an int, got {value!r}")
    if not 0 <= value <= 0x7F:
        raise QuFrameError(
            f"{what} is {value} — MIDI data bytes are 7-bit [0x00, 0x7F]; "
            f"anything above would be read as a status byte")
    return value


def _channel(channel: int) -> int:
    """Validate the mixer's MIDI channel, 0-based on the wire.

    Never defaulted. The channel arrives in the All-Call reply and differs per
    desk — hard-coding it is the documented way to talk confidently to nothing.
    """
    if isinstance(channel, bool) or not isinstance(channel, int):
        raise QuFrameError(f"MIDI channel must be an int, got {channel!r}")
    if not 0 <= channel <= 0x0F:
        raise QuFrameError(
            f"MIDI channel {channel} outside [0, 15]; it comes from the "
            f"All-Call reply, so a value outside this means the handshake was "
            f"misparsed rather than that the desk is unusual")
    return channel


# =====================================================================
#  Channel-voice builders
# =====================================================================

def control_change(channel: int, controller: int, value: int) -> bytes:
    """``BN cc vv``. No running status: three bytes, every time.

    Running status would save a byte per message on a link whose budget is not
    remotely tight, and costs a whole class of desync bug on a stream we
    reconnect to at arbitrary points.
    """
    return bytes((STATUS_CONTROL_CHANGE | _channel(channel),
                  _data_byte(controller, "controller"),
                  _data_byte(value, "controller value")))


def note_on(channel: int, note: int, velocity: int) -> bytes:
    """``9N nn vv``."""
    return bytes((STATUS_NOTE_ON | _channel(channel),
                  _data_byte(note, "note"),
                  _data_byte(velocity, "velocity")))


def note_off(channel: int, note: int, velocity: int = 0x00) -> bytes:
    """``8N nn vv``."""
    return bytes((STATUS_NOTE_OFF | _channel(channel),
                  _data_byte(note, "note"),
                  _data_byte(velocity, "velocity")))


def nrpn(channel: int, strip: int, param: int, value: int, index: int) -> bytes:
    """The four-message NRPN quartet, in the document's order.

    ``BN 63 CH`` / ``BN 62 ID`` / ``BN 06 VA`` / ``BN 26 VX``. The MSB carries
    the *strip* and the LSB the *parameter*, which is the opposite way round
    from A&H's SQ. Emitted as one byte string because the four are meaningless
    apart and must never be interleaved with another parameter's quartet.
    """
    return b"".join((
        control_change(channel, CC_NRPN_MSB, _data_byte(strip, "strip")),
        control_change(channel, CC_NRPN_LSB, _data_byte(param, "parameter")),
        control_change(channel, CC_DATA_ENTRY_MSB, _data_byte(value, "value")),
        control_change(channel, CC_DATA_ENTRY_LSB, _data_byte(index, "index")),
    ))


def mute_to_velocity(muted: bool) -> int:
    """``True`` → ``0x7F``. The polarity lives here and at no call site."""
    return MUTE_VELOCITY_ON if muted else MUTE_VELOCITY_OFF


def velocity_to_mute(velocity: int) -> bool:
    """``>= 0x40`` means **muted**.

    A threshold rather than an equality because the document states the rule as
    a threshold: any velocity in the top half mutes. Testing ``== 0x7F`` would
    read a desk-originated ``0x40`` as unmuted, which is a mute that unmutes.
    """
    return _data_byte(int(velocity), "velocity") >= MUTE_VELOCITY_THRESHOLD


def mute_frame(channel: int, strip: int, muted: bool) -> bytes:
    """A mute as the Qu takes it: Note On, velocity carrying the state.

    Note On for both states, not Note On/Note Off — the document's rule is
    about the velocity, and a Note Off would be a key release rather than an
    unmute.
    """
    return note_on(channel, _data_byte(strip, "strip"), mute_to_velocity(muted))


# =====================================================================
#  Fader taper (design doc §2: dB is the normalized unit)
# =====================================================================

#: ``(byte, dB)`` anchors for the 7-bit fader, lowest first.
#:
#: Three of these are **quoted** for the Qu: ``0x00`` is −∞, ``0x62`` is unity,
#: ``0x7F`` is +10 dB. The interior is A&H's audio-taper level table — the same
#: curve their SQ MIDI Protocol Issue 5 prints as "Approximate Audio Taper
#: Level Values", converted from that table's 1-based "External MIDI" column to
#: the 0-based byte — and it is **derived**, not quoted for the Qu.
#:
#: It reconciles with the SQ document's own exact worked examples to within one
#: step: SQ audio taper puts −12 dB at ``0x3B`` (59) where this table gives 60,
#: −20 dB at 46.5 where this gives 47, and −24 dB at 40.5 where this gives 41.
#: One step is ~0.6 dB through that region, which is the resolution the Qu
#: research note quotes for this fader anyway.
#:
#: The bottom anchor is ours: A&H's table stops at −40 dB and then drops
#: straight to −∞, so everything below −40 is a linear extrapolation onto this
#: layer's :data:`~modules.audio.base.DB_MIN` floor. That is the widest gap on
#: the scale and therefore the number :func:`fader_quantisation_db` reports —
#: see the docstring there for why the worst case rather than the useful one.
FADER_TAPER: Tuple[Tuple[int, float], ...] = (
    (1, DB_MIN),      # −90 dB. Extrapolated; A&H's table stops at −40.
    (15, -40.0),
    (31, -30.0),
    (47, -20.0),
    (63, -10.0),
    (79, -5.0),
    (98, 0.0),        # quoted: "0 dB = 62"
    (115, 5.0),
    (127, DB_MAX),    # quoted: 7F is +10 dB
)

#: The lowest byte that is a level rather than "off". ``0x00`` is −∞.
FADER_BYTE_MIN = 1
FADER_BYTE_MAX = 0x7F


def fader_byte_to_db(value: int) -> float:
    """7-bit fader byte → dB. ``0x00`` → ``-inf``.

    ``-inf`` rather than −90 because the mirror needs "off" to compare and sort
    below every real value, and because on this desk byte zero really is the
    bottom of the throw rather than a very quiet level.
    """
    byte = _data_byte(int(value), "fader byte")
    if byte == 0:
        return MINUS_INF
    if byte <= FADER_TAPER[0][0]:
        return FADER_TAPER[0][1]
    for (lo_byte, lo_db), (hi_byte, hi_db) in zip(FADER_TAPER, FADER_TAPER[1:]):
        if byte <= hi_byte:
            span = hi_byte - lo_byte
            return lo_db + (byte - lo_byte) * (hi_db - lo_db) / span
    return FADER_TAPER[-1][1]


def db_to_fader_byte(db: float) -> int:
    """dB → 7-bit fader byte, snapped to the nearest detent.

    ``-inf`` and anything at or below :data:`~modules.audio.base.DB_MIN` that
    is *explicitly* −∞ becomes ``0x00``; a merely very quiet finite request
    floors at byte 1 instead, so "parked at the bottom of the throw" stays
    distinguishable from "off". Out-of-range values clamp rather than wrap: a
    UI that sends +12 lands at the ceiling, not at silence.
    """
    value = float(db)
    if math.isnan(value):
        raise QuFrameError("fader dB is NaN")
    if value == MINUS_INF:
        return 0
    if value <= FADER_TAPER[0][1]:
        return FADER_BYTE_MIN
    if value >= FADER_TAPER[-1][1]:
        return FADER_BYTE_MAX
    for (lo_byte, lo_db), (hi_byte, hi_db) in zip(FADER_TAPER, FADER_TAPER[1:]):
        if value <= hi_db:
            span = hi_db - lo_db
            byte = lo_byte + (value - lo_db) * (hi_byte - lo_byte) / span
            return max(FADER_BYTE_MIN, min(FADER_BYTE_MAX, int(round(byte))))
    return FADER_BYTE_MAX


def fader_quantisation_db() -> float:
    """Widest half-gap between adjacent fader detents, across the whole scale.

    ``AudioConsole.fader_quantisation_db`` takes a target and no dB value, so
    it has to answer for the whole range — and this range is emphatically not
    uniform. Through the useful −40…−10 dB region a step is ~0.6 dB; below
    −40 dB fourteen steps carry fifty, and quoting the near-unity figure there
    would make a read-back verification pass reject writes that in fact landed.
    """
    widest = 0.0
    for byte in range(FADER_BYTE_MIN, FADER_BYTE_MAX):
        gap = fader_byte_to_db(byte + 1) - fader_byte_to_db(byte)
        if gap > widest:
            widest = gap
    return widest / 2.0


def fader_frame(channel: int, strip: int, db: float) -> Tuple[bytes, int]:
    """A fader write, and the byte it quantised to.

    The byte comes back so the adapter can put the dB the desk will *actually*
    hold into the receipt. On a 7-bit fader what you asked for and what the
    desk stores differ by up to half a step, and a UI mirroring the request
    rather than the detent fights the operator on every touch.
    """
    byte = db_to_fader_byte(db)
    return (nrpn(channel, strip, PARAM_FADER, byte, FADER_INDEX), byte)


# =====================================================================
#  Send destinations — phase-1 Mix subset
# =====================================================================

#: ``(target kind, index)`` → the ``VX`` that selects it on a send parameter.
#:
#: Qu MIDI Protocol V1.9+ ISS.2 p.6 maps Mix1..9-10 to VX 00..06.
#: Only the existing Mix destinations are enabled in this phase.
#:
#: Qu's mixes are four mono then three stereo. Both legs of a stereo mix are
#: one destination, so Mix 5 and Mix 6 share an index — sending "to Mix 6" and
#: "to Mix 5" are the same write, which is a property of the desk rather than
#: of this table.
SEND_DESTINATIONS: Dict[Tuple[str, int], int] = {
    ("bus", 1): 0,
    ("bus", 2): 1,
    ("bus", 3): 2,
    ("bus", 4): 3,
    ("bus", 5): 4, ("bus", 6): 4,      # Mix 5-6, stereo
    ("bus", 7): 5, ("bus", 8): 5,      # Mix 7-8
    ("bus", 9): 6, ("bus", 10): 6,     # Mix 9-10
}


def send_index(kind: str, index: int) -> int:
    """``("bus", 6)`` → ``4``. Raises for a destination we cannot address.

    Raising rather than falling back to zero: a send that silently went to
    Mix 1 instead of the matrix is the exact silent-success this layer exists
    to prevent, and on a Sunday it is a monitor wedge at full level.
    """
    key = (str(kind), int(index))
    try:
        return SEND_DESTINATIONS[key]
    except KeyError:
        known = ", ".join(f"{k}/{i}" for k, i in sorted(SEND_DESTINATIONS))
        raise QuFrameError(
            f"no Qu send index for {kind}/{index}; this adapter can address "
            f"{known}. Group, Matrix and FX send support is deferred "
            f"until model-specific capabilities and bench behavior are validated") from None


#: Qu MIDI Protocol V1.9+ ISS.2 p.6: Post=00, Pre=01.
TAP_PRE = 0x01
TAP_POST = 0x00


def tap_value(pre_fader: bool) -> int:
    return TAP_PRE if pre_fader else TAP_POST


def send_level_frame(channel: int, strip: int, dst_kind: str, dst_index: int,
                     db: float) -> Tuple[bytes, int]:
    """A send level, and the byte it quantised to.

    Same 7-bit taper as the fader: the document gives one level encoding, not
    a separate coarse one for sends the way the X32 does.
    """
    byte = db_to_fader_byte(db)
    return (nrpn(channel, strip, PARAM_SEND_LEVEL, byte,
                 send_index(dst_kind, dst_index)), byte)


def send_tap_frame(channel: int, strip: int, dst_kind: str, dst_index: int,
                   pre_fader: bool) -> bytes:
    """Pre/post-fade for one send.

    Pre-fade is what a broadcast or remote-operator feed wants: post-fade means
    every move FOH makes changes what the remote operator is mixing.
    """
    return nrpn(channel, strip, PARAM_SEND_TAP, tap_value(pre_fader),
                send_index(dst_kind, dst_index))


def send_assign_frame(channel: int, strip: int, dst_kind: str, dst_index: int,
                      assigned: bool) -> bytes:
    """Send on/off — the assignment, not the level.

    Turning one *off* is how a broadcast feed goes silent, which is why the
    adapter routes it through the same verified-write path as a mute.
    """
    return nrpn(channel, strip, PARAM_SEND_ASSIGN, 0x01 if assigned else 0x00,
                send_index(dst_kind, dst_index))


# =====================================================================
#  Scenes — and the bank-select landmine
# =====================================================================

def scene_recall(channel: int, scene: int) -> bytes:
    """Bank Select MSB, Bank Select LSB, then Program Change. Always all three.

    **This is the only scene builder in the package, and it is why.** The Qu
    ignores a Program Change unless Bank 1 is selected, and it ignores it
    *silently* — the frame is well-formed, the desk accepts it, and nothing
    happens. That failure cannot be found by inspecting the byte you sent, only
    by noticing the scene did not change, which on a Sunday is noticed by the
    congregation.

    So there is deliberately no function here that emits a bare ``CN SS``. The
    order of operations is welded into the one builder rather than left as a
    rule for a caller to remember; ``tests/audio/frames/test_qu_midi.py``
    asserts the module exposes nothing that can emit a Program Change alone.

    All 100 Qu scenes fit inside Bank 1, so the bank is a constant zero rather
    than something computed from the scene number. The −1 is MIDI counting from
    zero where every desk surface counts from one.
    """
    if isinstance(scene, bool) or not isinstance(scene, int):
        raise QuFrameError(f"scene must be an int, got {scene!r}")
    if not SCENE_MIN <= scene <= SCENE_MAX:
        raise QuFrameError(
            f"Qu scene {scene} out of range — the desk holds slots "
            f"{SCENE_MIN}-{SCENE_MAX}")
    return b"".join((
        control_change(channel, CC_BANK_SELECT_MSB, 0x00),
        control_change(channel, CC_BANK_SELECT_LSB, 0x00),
        bytes((STATUS_PROGRAM_CHANGE | _channel(channel), scene - 1)),
    ))


def active_sense() -> bytes:
    """``FE``. Sent on a timer; see the adapter's keepalive loop."""
    return bytes((ACTIVE_SENSE,))


# =====================================================================
#  SysEx — the All-Call handshake, and nothing else
# =====================================================================

#: ``F0 00 00 1A 50 11 01 00`` — manufacturer 00 00 1A (Allen & Heath), then
#: the Qu product bytes. The byte *after* this header is the target: ``0x7F``
#: for a broadcast All-Call, ``0x0N`` for a message addressed to the mixer's
#: MIDI channel.
SYSEX_HEADER = bytes((0xF0, 0x00, 0x00, 0x1A, 0x50, 0x11, 0x01, 0x00))

#: The broadcast target byte. All-Call goes out before we know the channel,
#: which is the whole point of it.
SYSEX_ALL_CALL_TARGET = 0x7F

OPCODE_ALL_CALL = 0x10
OPCODE_ALL_CALL_REPLY = 0x11
OPCODE_END_SYNC = 0x14

#: The only opcode :func:`sysex` will build. Safety tier 1.
#:
#: Only discovery is emitted as SysEx. Remote shutdown is NRPN and is
#: excluded separately by the adapter's raw-message allow-list.
SYSEX_ALLOWED_OPCODES = frozenset({OPCODE_ALL_CALL})


def sysex(opcode: int, target: int, *payload: int) -> bytes:
    """Build one A&H SysEx message. Refuses any opcode we have not allow-listed.

    Every SysEx this package puts on a wire comes through here, and the only
    opcode that survives is the All-Call. See :class:`QuDeniedOpcode`.
    """
    if opcode not in SYSEX_ALLOWED_OPCODES:
        raise QuDeniedOpcode(
            f"SysEx opcode 0x{opcode:02X} is not on the Qu allow-list "
            f"({', '.join(f'0x{o:02X}' for o in sorted(SYSEX_ALLOWED_OPCODES))}). "
            f"Only discovery SysEx is supported")
    body = bytes(_data_byte(b, "sysex payload byte") for b in payload)
    return (SYSEX_HEADER + bytes((_data_byte(target, "sysex target"),
                                  _data_byte(opcode, "sysex opcode")))
            + body + b"\xf7")


def all_call(ipad_flag: int = 0) -> bytes:
    """``F0 00 00 1A 50 11 01 00 7F 10 00 F7`` — the discovery broadcast.

    **``ipad_flag`` stays 0.** Setting it arms a watchdog that demands an Active
    Sense byte within five seconds or the mixer drops the connection, in
    exchange for nothing we want; cleared, we get the ordinary twelve-second
    budget. The argument exists so the *test* for that decision can pass 1 and
    watch it come out in the bytes, not so a caller can turn it on.
    """
    if ipad_flag not in (0, 1):
        raise QuFrameError(f"iPad flag is 0 or 1, got {ipad_flag!r}")
    return sysex(OPCODE_ALL_CALL, SYSEX_ALL_CALL_TARGET, ipad_flag)


#: All-Call reply ``BoxID`` → (model name, matrix?, input channels, mixes).
#:
#: Qu-16 is the outlier and the reason capabilities are computed per box rather
#: than fixed: **no matrix, no audio groups, FX 1-2 only**. It is a reduced
#: capability profile, not a scaling factor, and on it the remote-operator
#: monitor feed has to sacrifice one of the church's monitor sends.
BOX_IDS: Dict[int, Dict[str, Any]] = {
    1: {"model": "Qu-16", "matrix": False, "channels": 16, "mixes": 10,
        "matrices": 0},
    2: {"model": "Qu-24", "matrix": True, "channels": 24, "mixes": 10,
        "matrices": 1},
    3: {"model": "Qu-32", "matrix": True, "channels": 32, "mixes": 10,
        "matrices": 1},
    4: {"model": "Qu-Pac", "matrix": True, "channels": 32, "mixes": 10,
        "matrices": 1},
    5: {"model": "Qu-SB", "matrix": True, "channels": 32, "mixes": 10,
        "matrices": 1},
}


@dataclass(frozen=True)
class HandshakeReply:
    """What the All-Call reply told us. The MIDI channel above all.

    ``midi_channel`` is carried in the reply's target byte and is used for
    every subsequent message. It is a per-desk setting an engineer can change
    from the Utility screen, so it is stored per connection and never
    defaulted — see :func:`_channel`.
    """

    box_id: int
    model: str
    midi_channel: int
    firmware: str
    has_matrix: bool
    channels: int
    mixes: int
    matrices: int
    raw: bytes = b""

    def to_json(self) -> Dict[str, Any]:
        return {
            "box_id": self.box_id,
            "model": self.model,
            "midi_channel": self.midi_channel,
            "firmware": self.firmware,
            "has_matrix": self.has_matrix,
            "channels": self.channels,
            "mixes": self.mixes,
            "matrices": self.matrices,
            "raw": self.raw.hex(),
        }


def parse_all_call_reply(message: bytes) -> HandshakeReply:
    """``F0 …header… 0N 11 <BoxID> <Version…> F7`` → :class:`HandshakeReply`.

    The version is rendered by joining its bytes with dots rather than assumed
    to be two or three of them — the document gives ``<Version>`` without a
    length, and inventing one would put a wrong firmware string in front of an
    engineer who is using it to decide whether their apps will connect.
    """
    raw = bytes(message)
    if not raw.startswith(SYSEX_HEADER) or not raw.endswith(b"\xf7"):
        raise QuHandshakeError(
            f"not a Qu SysEx reply: {raw.hex(' ') or '<empty>'}")
    body = raw[len(SYSEX_HEADER):-1]
    if len(body) < 3:
        raise QuHandshakeError(
            f"All-Call reply is {len(body)} bytes after the header; it needs "
            f"at least a target, an opcode and a BoxID")
    target, opcode, box_id = body[0], body[1], body[2]
    if opcode != OPCODE_ALL_CALL_REPLY:
        raise QuHandshakeError(
            f"expected All-Call reply opcode 0x{OPCODE_ALL_CALL_REPLY:02X}, "
            f"got 0x{opcode:02X}")
    profile = BOX_IDS.get(box_id)
    if profile is None:
        known = ", ".join(
            "0x{:02X} ({})".format(b, prof["model"])
            for b, prof in sorted(BOX_IDS.items()))
        raise QuHandshakeError(f"unknown Qu BoxID 0x{box_id:02X}; known: {known}")
    version_bytes = body[3:]
    firmware = ".".join(str(b) for b in version_bytes) if version_bytes else ""
    return HandshakeReply(
        box_id=box_id,
        model=str(profile["model"]),
        midi_channel=_channel(target & 0x0F),
        firmware=firmware,
        has_matrix=bool(profile["matrix"]),
        channels=int(profile["channels"]),
        mixes=int(profile["mixes"]),
        matrices=int(profile["matrices"]),
        raw=raw,
    )


def is_end_sync(message: bytes) -> bool:
    """True for ``F0 …header… 0N 14 F7`` — the desk finished pushing state.

    The adapter waits for this before reporting ready, so an operator UI does
    not paint a half-synced desk and let someone ride a fader whose position it
    has not learned yet.
    """
    raw = bytes(message)
    if not raw.startswith(SYSEX_HEADER) or not raw.endswith(b"\xf7"):
        return False
    body = raw[len(SYSEX_HEADER):-1]
    return len(body) == 2 and body[1] == OPCODE_END_SYNC


# =====================================================================
#  Inbound: a MIDI byte stream is not a message stream
# =====================================================================

@dataclass(frozen=True)
class MidiMessage:
    """One decoded message. ``channel`` is ``None`` for system messages."""

    status: int
    channel: Optional[int]
    data: bytes
    raw: bytes

    @property
    def is_realtime(self) -> bool:
        return self.status >= 0xF8

    @property
    def is_sysex(self) -> bool:
        return self.status == 0xF0

    def to_json(self) -> Dict[str, Any]:
        return {"status": self.status, "channel": self.channel,
                "data": self.data.hex(), "raw": self.raw.hex()}


@dataclass(frozen=True)
class NrpnEvent:
    """A reassembled NRPN quartet, or a relative increment/decrement.

    ``value`` and ``index`` are ``None`` on an increment/decrement, which the
    desk uses for relative moves and which carry no absolute position.
    """

    channel: int
    strip: int
    param: int
    value: Optional[int] = None
    index: Optional[int] = None
    relative: int = 0          # +1, −1, or 0 for an absolute quartet

    def to_json(self) -> Dict[str, Any]:
        return {"channel": self.channel, "strip": self.strip,
                "param": self.param, "value": self.value,
                "index": self.index, "relative": self.relative}


class MidiStreamParser:
    """Bytes off a TCP socket → whole MIDI messages, then NRPN events.

    TCP gives a byte stream with no message boundaries, so this is not
    optional and it is not trivial:

    * **Real-time bytes may appear anywhere**, including in the middle of a
      SysEx. The Qu emits Active Sense every ~300 ms, so during the desk's
      initial state push — hundreds of NRPN quartets — a naive parser sees
      ``FE`` land between a parameter number and its value and either drops the
      parameter or, worse, reads ``FE`` as the value.
    * **Running status.** The desk may omit a repeated status byte. A parser
      that requires one loses every message after the first in a burst, which
      is precisely the full-sync burst that populates the mirror.
    * **A reconnect starts mid-stream.** The first bytes after a reconnect can
      be the tail of a message we never saw the head of; those are counted in
      :attr:`orphan_bytes` and discarded rather than assembled into a
      plausible wrong message.

    Not thread-safe: it is owned by the single ``audio-io`` loop, exactly like
    the adapter that feeds it.
    """

    #: Data bytes each channel-voice status expects.
    _LENGTHS = {0x80: 2, 0x90: 2, 0xA0: 2, 0xB0: 2, 0xC0: 1, 0xD0: 1, 0xE0: 2}
    #: …and each system-common status.
    _SYSTEM_LENGTHS = {0xF1: 1, 0xF2: 2, 0xF3: 1, 0xF4: 0, 0xF5: 0, 0xF6: 0}

    def __init__(self) -> None:
        self._running_status: Optional[int] = None
        self._pending: List[int] = []
        self._expect = 0
        self._sysex: Optional[bytearray] = None
        #: NRPN accumulator, per MIDI channel.
        self._nrpn: Dict[int, Dict[str, int]] = {}
        #: Bytes discarded because they had no status to belong to.
        self.orphan_bytes = 0
        #: SysEx runs terminated by a status byte rather than ``F7``.
        self.truncated_sysex = 0

    def reset(self) -> None:
        """Forget everything. Called on reconnect, where the stream restarts."""
        self._running_status = None
        self._pending.clear()
        self._expect = 0
        self._sysex = None
        self._nrpn.clear()

    # ── byte stream → messages ──────────────────────────────────────
    def feed(self, data: bytes) -> List[MidiMessage]:
        """One chunk off the socket → the whole messages it completed."""
        out: List[MidiMessage] = []
        for byte in bytes(data):
            message = self._feed_byte(byte)
            if message is not None:
                out.append(message)
        return out

    def _feed_byte(self, byte: int) -> Optional[MidiMessage]:
        if byte >= 0xF8:
            # System real-time. Legal anywhere, including inside a SysEx, and
            # it must not disturb running status or a half-collected message.
            return MidiMessage(status=byte, channel=None, data=b"",
                               raw=bytes((byte,)))

        if byte == 0xF7:
            if self._sysex is None:
                self.orphan_bytes += 1
                return None
            raw = bytes(self._sysex) + b"\xf7"
            self._sysex = None
            return MidiMessage(status=0xF0, channel=None, data=raw, raw=raw)

        if byte >= 0x80:
            if self._sysex is not None:
                # Any status byte terminates an unterminated SysEx. Counted
                # rather than raised: one truncated blob during a reconnect is
                # ordinary, and killing the listener over it would turn a lost
                # message into a lost console.
                self.truncated_sysex += 1
                self._sysex = None
            if byte == 0xF0:
                self._sysex = bytearray((byte,))
                self._running_status = None
                self._pending.clear()
                return None
            self._pending.clear()
            if byte >= 0xF0:
                self._running_status = None       # system common clears it
                self._expect = self._SYSTEM_LENGTHS.get(byte, 0)
                if self._expect == 0:
                    return MidiMessage(status=byte, channel=None, data=b"",
                                       raw=bytes((byte,)))
                self._running_status = byte
                return None
            self._running_status = byte
            self._expect = self._LENGTHS.get(byte & 0xF0, 2)
            return None

        # A data byte.
        if self._sysex is not None:
            self._sysex.append(byte)
            return None
        status = self._running_status
        if status is None:
            self.orphan_bytes += 1
            return None
        self._pending.append(byte)
        if len(self._pending) < self._expect:
            return None
        data = bytes(self._pending)
        self._pending.clear()
        channel = status & 0x0F if status < 0xF0 else None
        if status >= 0xF0:
            self._running_status = None
        return MidiMessage(status=status, channel=channel, data=data,
                           raw=bytes((status,)) + data)

    # ── messages → NRPN events ──────────────────────────────────────
    def nrpn_event(self, message: MidiMessage) -> Optional[NrpnEvent]:
        """Fold one Control Change into the NRPN accumulator.

        Returns an event only on the byte that completes a parameter — the
        Data Entry LSB of an absolute quartet, or an increment/decrement. The
        strip and parameter persist across quartets because the desk may send a
        run of values against one selected parameter, which is exactly how the
        initial state push is shaped.
        """
        if message.status & 0xF0 != STATUS_CONTROL_CHANGE or len(message.data) != 2:
            return None
        channel = message.channel
        if channel is None:
            return None
        controller, value = message.data[0], message.data[1]
        state = self._nrpn.setdefault(channel, {})
        if controller == CC_NRPN_MSB:
            state["strip"] = value
            return None
        if controller == CC_NRPN_LSB:
            state["param"] = value
            return None
        if "strip" not in state or "param" not in state:
            # A Data Entry with no parameter selected. Discarded rather than
            # applied to whatever was selected last: on a reconnect that would
            # write a stranger's value onto a real strip in the mirror.
            return None
        if controller == CC_DATA_ENTRY_MSB:
            state["value"] = value
            return None
        if controller == CC_DATA_ENTRY_LSB:
            if "value" not in state:
                return None
            return NrpnEvent(channel=channel, strip=state["strip"],
                             param=state["param"], value=state.pop("value"),
                             index=value)
        if controller in (CC_DATA_INCREMENT, CC_DATA_DECREMENT):
            return NrpnEvent(
                channel=channel, strip=state["strip"], param=state["param"],
                relative=1 if controller == CC_DATA_INCREMENT else -1)
        return None
