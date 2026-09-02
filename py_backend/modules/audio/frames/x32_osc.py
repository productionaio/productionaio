"""OSC 1.0 codec and address builder for Behringer X32 / Midas M32.

**Nothing here touches a socket.** Bytes in, bytes out, plus the address and
value rules that decide whether those bytes mean what the caller thinks.

The codec is lifted from the salvaged ``modules/x32_client.py`` (PR #62),
which got the framing right and has no third-party dependency: OSC 1.0
4-byte alignment, big-endian scalars, a ``,``-prefixed type tag, and the
address-with-no-type-tag GET form the console accepts. That mattered — the two
OSC libraries on PyPI both mis-handle X32 replies (``python-osc`` silently
discards ``/node`` answers, ``xair-osc`` mis-decodes meters), so building the
~200 lines in-house sidesteps both by construction.

What was *not* lifted is everything above the framing. PR #62's EQ, gate and
dynamics writes put engineering units on a wire that carries normalized floats,
addressed makeup gain at a leaf that does not exist, and sent an enum as a
float. Those paths are absent here on purpose; what replaces them is
:data:`PARAM_TYPES` plus :func:`validate_param_value`, so the same mistake
raises instead of going quietly onto the wire.

Wire facts worth stating once, all from the unofficial FW-4.06 protocol
reference:

* **Scalars are big-endian.** Ints, floats and blob *sizes* alike. The meter
  blob's *contents* are not — see :mod:`.x32_meters`.
* **Mute is inverted.** The X32 leaf is ``/mix/on``, and ``on`` means audible:
  ``0`` is muted, ``1`` is live. Every practical guide has to warn about this.
* **Index padding is per-node.** ``/ch/01``, ``/bus/01``, ``/mtx/01`` are
  two-digit; ``/dca/1`` is single-digit with no ``/mix`` segment; ``/headamp``
  is three. :func:`index_segment` refuses any node it has no rule for rather
  than guessing, because a guessed address is a silent no-op on UDP.
* **``linf``, ``logf`` and ``level`` are all float32 in [0.0, 1.0]** mapped
  onto the parameter's stated range. Writing 3000.0 to an EQ frequency does
  not set 3 kHz; it clamps to 1.0 and sets 20 kHz.

Questions for admin@productionaio.com to settle on hardware before anything
here is trusted in anger are collected in :func:`meters_request`.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple, Union

__all__ = [
    "X32_PORT",
    "OscError",
    "OscDecodeError",
    "OscEncodeError",
    "AddressError",
    "UnknownParameterError",
    "WireValueError",
    "OscMessage",
    "encode",
    "encode_get",
    "decode",
    "index_segment",
    "strip_address",
    "mute_to_wire",
    "wire_to_mute",
    "meters_request",
    "xremote",
    "PARAM_TYPES",
    "NORMALIZED_WIRE_TYPES",
    "DYN_RATIO_VALUES",
    "param_type",
    "validate_param_value",
    "dyn_ratio_index",
    "dyn_ratio_value",
    "OUTPUT_SECTIONS",
    "output_address",
    "OUTPUT_SRC_NAMES",
    "OUTPUT_POS_NAMES",
    "output_src_index",
    "output_src_for_bus",
    "output_pos_index",
    "SEND_TAP_NAMES",
    "send_tap_index",
    "send_tap_address",
    "tap_pair_for_bus",
]

#: The console's OSC port. Fixed; the X32 does not let you move it.
X32_PORT = 10023

OscArg = Union[int, float, str, bytes]


# =====================================================================
#  Errors
# =====================================================================

class OscError(Exception):
    """Base for everything this module raises."""


class OscDecodeError(OscError):
    """A datagram could not be parsed as OSC.

    Raised rather than swallowed. PR #62's parser returned ``(None, [])`` on
    any exception, which turns a framing bug into a listener that quietly sees
    no traffic.
    """


class OscEncodeError(OscError):
    """A message could not be built — unsupported argument type, usually."""


class AddressError(OscError):
    """An address could not be built for the node/index given."""


class UnknownParameterError(OscError):
    """A leaf address is not in :data:`PARAM_TYPES`.

    The reason this is an error and not a shrug: ``/ch/01/dyn/gain`` looks
    entirely plausible and appears zero times in the protocol reference. The
    makeup-gain leaf is ``mgain``. A write to ``gain`` is accepted by the
    socket, acknowledged by nothing, and never applied.
    """


class WireValueError(OscError):
    """A value is not what the wire type for that address accepts."""


# =====================================================================
#  Codec
# =====================================================================

@dataclass(frozen=True)
class OscMessage:
    """A decoded message. ``args`` is empty for the GET form."""

    address: str
    args: Tuple[OscArg, ...] = ()

    def __iter__(self):
        """Unpack as ``address, args`` for callers that prefer the tuple."""
        yield self.address
        yield list(self.args)


def _pad4(raw: bytes) -> bytes:
    """Null-pad to the next 4-byte boundary, always adding at least one null."""
    out = raw + b"\x00"
    while len(out) % 4:
        out += b"\x00"
    return out


def encode(address: str, *args: OscArg) -> bytes:
    """Build an OSC message. With no args this is the GET form.

    The GET form is address-only with *no* type tag — non-standard, and what
    the X32 answers to. A ``,`` with an empty tag list gets no reply.
    """
    if not address.startswith("/"):
        raise OscEncodeError(f"OSC address must start with '/': {address!r}")
    try:
        addr_bytes = _pad4(address.encode("ascii"))
    except UnicodeEncodeError as exc:
        raise OscEncodeError(f"non-ASCII OSC address {address!r}") from exc

    if not args:
        return addr_bytes

    tag = ","
    payload = b""
    for arg in args:
        # bool before int: isinstance(True, int) is True, and a bool on the
        # wire as ,i 1 is almost never what the caller meant.
        if isinstance(arg, bool):
            raise OscEncodeError(
                "bool is not an OSC type; send int 0/1 explicitly "
                "(see mute_to_wire for the mute inversion)"
            )
        if isinstance(arg, float):
            tag += "f"
            payload += struct.pack(">f", arg)
        elif isinstance(arg, int):
            tag += "i"
            payload += struct.pack(">i", arg)
        elif isinstance(arg, str):
            tag += "s"
            try:
                payload += _pad4(arg.encode("ascii"))
            except UnicodeEncodeError as exc:
                raise OscEncodeError(f"non-ASCII OSC string {arg!r}") from exc
        elif isinstance(arg, (bytes, bytearray)):
            tag += "b"
            blob = bytes(arg)
            # Blob size is big-endian even though X32 blob *contents* are not.
            payload += struct.pack(">i", len(blob)) + blob
            while len(payload) % 4:
                payload += b"\x00"
        else:
            raise OscEncodeError(f"unsupported OSC argument type {type(arg).__name__}")

    return addr_bytes + _pad4(tag.encode("ascii")) + payload


def encode_get(address: str) -> bytes:
    """Explicit spelling of the no-type-tag GET form."""
    return encode(address)


def decode(data: bytes) -> OscMessage:
    """Parse one OSC message. Raises :class:`OscDecodeError` on anything odd."""
    if not isinstance(data, (bytes, bytearray)):
        raise OscDecodeError(f"expected bytes, got {type(data).__name__}")
    data = bytes(data)

    end = data.find(b"\x00")
    if end < 0:
        raise OscDecodeError("no null terminator in OSC address")
    try:
        address = data[:end].decode("ascii")
    except UnicodeDecodeError as exc:
        raise OscDecodeError("non-ASCII OSC address") from exc
    offset = end + 1
    while offset % 4:
        offset += 1

    if offset >= len(data):
        return OscMessage(address, ())

    if data[offset:offset + 1] != b",":
        raise OscDecodeError(f"expected ',' type tag at offset {offset}")
    tag_end = data.find(b"\x00", offset)
    if tag_end < 0:
        raise OscDecodeError("unterminated OSC type tag")
    type_tag = data[offset + 1:tag_end].decode("ascii", errors="replace")
    offset = tag_end + 1
    while offset % 4:
        offset += 1

    args: List[OscArg] = []
    for t in type_tag:
        if t in ("f", "i"):
            if offset + 4 > len(data):
                raise OscDecodeError(f"truncated '{t}' argument")
            fmt = ">f" if t == "f" else ">i"
            args.append(struct.unpack_from(fmt, data, offset)[0])
            offset += 4
        elif t == "s":
            s_end = data.find(b"\x00", offset)
            if s_end < 0:
                raise OscDecodeError("unterminated OSC string argument")
            args.append(data[offset:s_end].decode("ascii", errors="replace"))
            offset = s_end + 1
            while offset % 4:
                offset += 1
        elif t == "b":
            if offset + 4 > len(data):
                raise OscDecodeError("truncated blob size")
            size = struct.unpack_from(">i", data, offset)[0]
            offset += 4
            if size < 0 or offset + size > len(data):
                raise OscDecodeError(f"blob size {size} overruns datagram")
            args.append(data[offset:offset + size])
            offset += size
            while offset % 4:
                offset += 1
        else:
            raise OscDecodeError(f"unsupported OSC type tag {t!r}")

    return OscMessage(address, tuple(args))


# =====================================================================
#  Addressing
# =====================================================================

#: Zero-padding width for each indexed node, straight from the reference.
#: ``dca`` at width 1 is the one the same PDF documents two contradictory ways;
#: ``/dca/1/fader`` is correct and ``/dca/1/mix/fader`` is not.
INDEX_WIDTH: Dict[str, int] = {
    "ch": 2,        # /ch/01 … /ch/32
    "auxin": 2,     # /auxin/01 … /auxin/08
    "fxrtn": 2,     # /fxrtn/01 … /fxrtn/08
    "bus": 2,       # /bus/01 … /bus/16
    "mtx": 2,       # /mtx/01 … /mtx/06
    "dca": 1,       # /dca/1 … /dca/8 — single digit, no /mix segment
    "headamp": 3,   # /headamp/000 … /headamp/127
    "outputs": 2,   # /outputs/main/01 …
    "fx": 1,        # /fx/1 … /fx/8
}

#: Highest valid index per node, so a typo'd channel 33 fails here rather than
#: on a console that answers nothing.
INDEX_MAX: Dict[str, int] = {
    "ch": 32,
    "auxin": 8,
    "fxrtn": 8,
    "bus": 16,
    "mtx": 6,
    "dca": 8,
    "headamp": 127,
    "outputs": 16,
    "fx": 8,
}

#: Nodes addressed without an index at all.
UNINDEXED_NODES = frozenset({"main", "config", "meters", "info", "status", "node"})


def index_segment(node: str, index: int) -> str:
    """``("ch", 3) -> "03"``; ``("dca", 3) -> "3"``; ``("headamp", 3) -> "003"``.

    Raises :class:`AddressError` for a node with no padding rule. Refusing is
    the point: the alternative is emitting ``/grp/3/...``, which the console
    accepts at the socket layer and then ignores, and no error ever surfaces.
    """
    if node not in INDEX_WIDTH:
        raise AddressError(
            f"no index-padding rule for node {node!r}; "
            f"known nodes: {', '.join(sorted(INDEX_WIDTH))}"
        )
    if not isinstance(index, int) or isinstance(index, bool):
        raise AddressError(f"index must be an int, got {index!r}")
    ceiling = INDEX_MAX[node]
    floor = 0 if node == "headamp" else 1
    if not floor <= index <= ceiling:
        raise AddressError(
            f"{node} index {index} out of range [{floor}, {ceiling}]"
        )
    return f"{index:0{INDEX_WIDTH[node]}d}"


def strip_address(node: str, index: Any, *leaf: str) -> str:
    """Build ``/node/NN/leaf/leaf``. ``index=None`` for an unindexed node.

    ``strip_address("ch", 1, "mix", "fader")`` → ``"/ch/01/mix/fader"``
    ``strip_address("dca", 3, "fader")``       → ``"/dca/3/fader"``
    ``strip_address("main", None, "st", "mix", "fader")``
                                               → ``"/main/st/mix/fader"``
    """
    if index is None:
        if node not in UNINDEXED_NODES:
            raise AddressError(f"node {node!r} requires an index")
        parts = [node]
    else:
        parts = [node, index_segment(node, index)]
    for segment in leaf:
        if not segment or "/" in segment:
            raise AddressError(f"bad address segment {segment!r}")
        parts.append(segment)
    return "/" + "/".join(parts)


#: Output sections and how many outputs each carries, from the reference's
#: "Output sets (/output) data" tables. ``/outputs`` is the one node whose
#: index is *not* the second segment — the section name comes first — so
#: :func:`strip_address` cannot build it and :func:`output_address` exists.
OUTPUT_SECTIONS: Dict[str, int] = {
    "main": 16,
    "aux": 6,
    "p16": 16,
    "aes": 2,
    "rec": 2,
}


def output_address(section: str, index: int, *leaf: str) -> str:
    """``("main", 1, "src")`` → ``"/outputs/main/01/src"``.

    Refuses an unknown section and an out-of-range index for the same reason
    :func:`index_segment` does: the console answers a wrong output address
    with silence, and a monitor feed patched to nowhere sounds exactly like a
    monitor feed nobody turned up.
    """
    if section not in OUTPUT_SECTIONS:
        raise AddressError(
            f"unknown output section {section!r}; known: "
            f"{', '.join(sorted(OUTPUT_SECTIONS))}"
        )
    if not isinstance(index, int) or isinstance(index, bool):
        raise AddressError(f"output index must be an int, got {index!r}")
    ceiling = OUTPUT_SECTIONS[section]
    if not 1 <= index <= ceiling:
        raise AddressError(
            f"outputs/{section} index {index} out of range [1, {ceiling}]")
    parts = ["outputs", section, f"{index:02d}"]
    for segment in leaf:
        if not segment or "/" in segment:
            raise AddressError(f"bad address segment {segment!r}")
        parts.append(segment)
    return "/" + "/".join(parts)


def _output_src_names() -> Tuple[str, ...]:
    """Expand the reference's ``/outputs/*/src`` enumeration in printed order.

    The reference gives the source list as prose — ``{OFF, Main L, Main R,
    M/C, MixBus 01…16, Matrix 1…6, DirectOut Ch 01…32, DirectOut Aux 1…8,
    DirectOut FX 1L…4R, Monitor L, Monitor R, Talkback}`` — and separately
    states the value range is ``[0…76]``. Expanded in order this produces
    exactly 77 entries, and that arithmetic agreeing with the stated ceiling
    is the only corroboration the document offers. It is therefore *derived*,
    not quoted, and every plan step that uses it is marked ``derived=True`` so
    an install engineer checks it against the desk surface once rather than
    discovering it wrong mid-service.
    """
    names = ["OFF", "Main L", "Main R", "M/C"]
    names += [f"MixBus {i:02d}" for i in range(1, 17)]
    names += [f"Matrix {i}" for i in range(1, 7)]
    names += [f"DirectOut Ch {i:02d}" for i in range(1, 33)]
    names += [f"DirectOut Aux {i}" for i in range(1, 9)]
    names += [f"DirectOut FX {n}{s}" for n in range(1, 5) for s in ("L", "R")]
    names += ["Monitor L", "Monitor R", "Talkback"]
    return tuple(names)


#: Ordered source names for ``/outputs/*/src``. Index into this *is* the wire
#: value. 77 entries, matching the reference's stated ``[0…76]``.
OUTPUT_SRC_NAMES: Tuple[str, ...] = _output_src_names()

#: ``/outputs/*/pos`` — where in the source's chain the output is tapped.
#: Quoted directly: ``int [0…8] representing {IN/LC, IN/LC+M, <-EQ, <-EQ+M,
#: EQ->, EQ->+M, PRE, PRE+M, POST}``. ``PRE`` is index 6, and it is the one
#: that makes a broadcast feed independent of the bus master fader.
OUTPUT_POS_NAMES: Tuple[str, ...] = (
    "IN/LC", "IN/LC+M", "<-EQ", "<-EQ+M", "EQ->", "EQ->+M", "PRE", "PRE+M",
    "POST",
)


def output_src_index(name: str) -> int:
    """``"MixBus 16"`` → ``19``. Raises for a source the console has no slot for."""
    try:
        return OUTPUT_SRC_NAMES.index(name)
    except ValueError:
        raise WireValueError(
            f"{name!r} is not an X32 output source; see OUTPUT_SRC_NAMES"
        ) from None


def output_src_for_bus(bus: int) -> int:
    """MixBus number → its ``/outputs/*/src`` value. ``16`` → ``19``."""
    if not isinstance(bus, int) or isinstance(bus, bool) or not 1 <= bus <= 16:
        raise WireValueError(f"MixBus {bus!r} out of range [1, 16]")
    return output_src_index(f"MixBus {bus:02d}")


def output_pos_index(name: str) -> int:
    """``"PRE"`` → ``6``."""
    try:
        return OUTPUT_POS_NAMES.index(name)
    except ValueError:
        raise WireValueError(
            f"{name!r} is not an X32 output tap position; valid: "
            f"{', '.join(OUTPUT_POS_NAMES)}"
        ) from None


# =====================================================================
#  Send tap — the leaf that only exists on odd buses
# =====================================================================

#: ``/<strip>/mix/[01,03,…15]/type`` — ``enum int [0…5]`` over these. ``PRE``
#: is 3 and ``POST`` is 4.
SEND_TAP_NAMES: Tuple[str, ...] = ("IN/LC", "<-EQ", "EQ->", "PRE", "POST", "GRP")


def send_tap_index(name: str) -> int:
    """``"PRE"`` → ``3``."""
    try:
        return SEND_TAP_NAMES.index(name)
    except ValueError:
        raise WireValueError(
            f"{name!r} is not an X32 send tap; valid: "
            f"{', '.join(SEND_TAP_NAMES)}"
        ) from None


def tap_pair_for_bus(bus: int) -> Tuple[int, int]:
    """The bus pair whose tap moves together. ``16`` → ``(15, 16)``.

    X32 buses are linked odd/even for the pre/post tap, and only the *odd*
    member carries the ``type`` leaf. So setting Bus 16 pre-fader also sets
    Bus 15 pre-fader, on every strip. There is no address that moves one
    without the other, which is why the monitor plan warns about it rather
    than pretending the choice is free.
    """
    if not isinstance(bus, int) or isinstance(bus, bool) or not 1 <= bus <= 16:
        raise AddressError(f"bus {bus!r} out of range [1, 16]")
    odd = bus if bus % 2 else bus - 1
    return (odd, odd + 1)


def send_tap_address(node: str, index: int, bus: int) -> str:
    """Address of the tap leaf governing `bus` on one strip.

    ``("ch", 1, 16)`` → ``"/ch/01/mix/15/type"`` — note the **15**. Building
    ``/ch/01/mix/16/type`` instead is not an error the console reports; it is
    a write into a leaf that does not exist.
    """
    odd, _even = tap_pair_for_bus(bus)
    return strip_address(node, index, "mix", f"{odd:02d}", "type")


# =====================================================================
#  Mute inversion
# =====================================================================

#: What goes on the wire for a muted strip. The leaf is ``on``, so this reads
#: backwards from every UI that calls the same control "mute".
MUTED_ON_WIRE = 0
#: …and for a live one.
UNMUTED_ON_WIRE = 1


def mute_to_wire(muted: bool) -> int:
    """``True`` (silenced) → ``0``. ``False`` (live) → ``1``."""
    return MUTED_ON_WIRE if muted else UNMUTED_ON_WIRE


def wire_to_mute(value: Union[int, float]) -> bool:
    """``0`` → muted. Anything else → live."""
    return int(value) == MUTED_ON_WIRE


# =====================================================================
#  Subscriptions
# =====================================================================

def xremote() -> bytes:
    """The ``/xremote`` subscription frame.

    Expires after 10 s. Re-send at 5 s, not 8: there are no acks on UDP, so a
    single lost datagram at an 8 s cadence drops the subscription for the rest
    of the cycle with nothing to notice it by.
    """
    return encode("/xremote")


def meters_request(bank: int, *params: int, time_factor: Optional[int] = None,
                   leading_slash: bool = True) -> bytes:
    """Build the ``/meters`` subscription frame — ``,s…`` with a bank *string*.

    The reference gives the form as ``/meters ,siii "<bank>" [ints] [tf]`` and
    its worked example is ``/meters ,si "/meters/6" 16`` — a **10 second
    subscription**, not a request/response. PR #62 instead polled a bare
    ``/meters/1`` GET at 20 Hz: wrong address shape, and at best it re-arms a
    subscription two hundred times a second.

    ``time_factor`` sets the interval to ``50ms * time_factor``; values outside
    [1, 99] are treated as 1 by the console. Omitted by default so the
    two-argument call reproduces the reference's worked example byte for byte.

    **Open question for hardware** (admin@productionaio.com): the reference's
    own hex dump carries the bank string *with* a leading slash, which is what
    ``leading_slash=True`` reproduces byte-for-byte, while the prose elsewhere
    writes it as ``meters/1``. Both spellings are buildable here until someone
    puts a desk in front of it; the shape — address ``/meters``, bank as a
    string argument — is the part that is not in doubt.
    """
    if not 0 <= bank <= 16:
        raise AddressError(f"meter bank {bank} out of range [0, 16]")
    name = f"/meters/{bank}" if leading_slash else f"meters/{bank}"
    args: List[OscArg] = [name]
    args.extend(int(p) for p in params)
    if time_factor is not None:
        args.append(int(time_factor))
    return encode("/meters", *args)


# =====================================================================
#  Parameter types — the guard that replaces #62's write paths
# =====================================================================

#: Wire types whose float32 payload is normalized to [0.0, 1.0] and mapped onto
#: the parameter's stated engineering range by the console. Writing Hz, dB or
#: milliseconds to one of these does not fail — it clamps and lands somewhere
#: else entirely. See :mod:`.x32_values` for the conversions.
NORMALIZED_WIRE_TYPES = frozenset({"level", "linf", "logf"})

#: Leaf address → wire type, transcribed from the FW-4.06 reference. Covers the
#: phase-0 surface — levels, mutes, sends, EQ, gate, dynamics, preamp and
#: identity. Suffixed leaves match any strip that carries them. This is a
#: *type* lookup, not an address builder, and deliberately carries no send
#: path; scenes, matrix, automix and headamp leaves get added here as the
#: adapter grows into them.
PARAM_TYPES: Dict[str, str] = {
    # Levels — see x32_values for the 1024/161 split.
    "mix/fader": "level",
    "mix/mlevel": "level",
    "mix/level": "level",
    "fader": "level",
    # Switches and enums.
    "mix/on": "enum",
    "on": "enum",
    "mix/st": "enum",
    "mix/mono": "enum",
    "config/color": "enum",
    # Pan is linf, not a bipolar float.
    "mix/pan": "linf",
    # Send tap. Present on odd buses only — see send_tap_address.
    "mix/type": "enum",
    # Gate.
    "gate/on": "enum",
    "gate/mode": "enum",
    "gate/thr": "linf",
    "gate/range": "linf",
    "gate/attack": "linf",
    "gate/hold": "logf",
    "gate/release": "logf",
    "gate/keysrc": "int",
    "gate/filter/on": "enum",
    "gate/filter/type": "enum",
    "gate/filter/f": "logf",
    # Dynamics. Note `mgain` — there is no `dyn/gain` leaf anywhere in the
    # reference; grep returns zero hits.
    "dyn/on": "enum",
    "dyn/mode": "enum",
    "dyn/det": "enum",
    "dyn/env": "enum",
    "dyn/thr": "linf",
    "dyn/ratio": "enum",
    "dyn/knee": "linf",
    "dyn/mgain": "linf",
    "dyn/attack": "linf",
    "dyn/hold": "logf",
    "dyn/release": "logf",
    "dyn/pos": "enum",
    "dyn/keysrc": "int",
    "dyn/mix": "linf",
    "dyn/auto": "enum",
    "dyn/filter/on": "enum",
    "dyn/filter/type": "enum",
    "dyn/filter/f": "logf",
    # EQ.
    "eq/on": "enum",
    "eq/type": "enum",
    "eq/f": "logf",
    "eq/g": "linf",
    "eq/q": "logf",
    # Preamp.
    "preamp/trim": "linf",
    "preamp/invert": "enum",
    "preamp/hpon": "enum",
    "preamp/hpf": "logf",
    # Identity.
    "config/name": "string",
    "config/source": "int",
    # Output patching — what the monitor bus needs and nothing more. ``src``
    # is documented as a plain ``int`` over an ordered name list rather than
    # as an ``enum``, so it is typed here the way the reference types it.
    "outputs/main/src": "int",
    "outputs/main/pos": "enum",
    "outputs/aux/src": "int",
    "outputs/aux/pos": "enum",
    "outputs/p16/src": "int",
    "outputs/p16/pos": "enum",
    "outputs/aes/src": "int",
    "outputs/aes/pos": "enum",
    "outputs/rec/src": "int",
    "outputs/rec/pos": "enum",
}

#: Leaves people reach for that do not exist, mapped to what they meant. The
#: whole point of naming these is that the console's answer to a wrong address
#: is silence, so nothing else would ever tell you.
KNOWN_TYPOS: Dict[str, str] = {
    "dyn/gain": "dyn/mgain",
    "mix/mute": "mix/on",
}

#: ``/ch/[01…32]/dyn/ratio`` is ``enum int [0…11]`` over these ratios. Index 4
#: is 2.5:1, not 4:1 — PR #62 sent the ratio itself as a float and its
#: simulator drew from ``[2, 3, 4, 6, 8]`` as though those were indices.
DYN_RATIO_VALUES: Tuple[float, ...] = (
    1.1, 1.3, 1.5, 2.0, 2.5, 3.0, 4.0, 5.0, 7.0, 10.0, 20.0, 100.0,
)


def _leaf_key(address: str) -> str:
    """Reduce a full address to the PARAM_TYPES key it should match.

    ``/ch/01/mix/fader`` → ``mix/fader``; ``/ch/01/eq/2/f`` → ``eq/f``;
    ``/dca/1/fader`` → ``fader``.
    """
    segments = [s for s in address.strip("/").split("/") if s]
    if not segments:
        raise UnknownParameterError(f"empty address {address!r}")
    # Drop the node and its index, then any purely-numeric band/send index.
    if segments[0] in INDEX_WIDTH and len(segments) > 1 and segments[1].isdigit():
        segments = segments[2:]
    elif segments[0] in UNINDEXED_NODES:
        segments = segments[1:]
        # /main/st/..., /main/m/...
        if segments and segments[0] in ("st", "m"):
            segments = segments[1:]
    tail = [s for s in segments if not s.isdigit()]
    return "/".join(tail)


def param_type(address: str) -> str:
    """Wire type for a full X32 address. Raises on a leaf that does not exist."""
    key = _leaf_key(address)
    if key in PARAM_TYPES:
        return PARAM_TYPES[key]
    if key in KNOWN_TYPOS:
        raise UnknownParameterError(
            f"{address!r} has no such leaf {key!r}; did you mean "
            f"{KNOWN_TYPOS[key]!r}? A write here is a permanent silent no-op."
        )
    raise UnknownParameterError(
        f"{address!r}: leaf {key!r} is not in PARAM_TYPES. Either it does not "
        f"exist, or it is outside the phase-0 surface — transcribe it from the "
        f"FW-4.06 reference rather than sending it untyped."
    )


def validate_param_value(address: str, value: Any) -> Any:
    """Check a value against the wire type for ``address``; return it coerced.

    This is the single guard standing where PR #62's EQ/gate/dyn writes used
    to be. It rejects, in order of how quietly each one used to fail:

    * engineering units on a ``linf``/``logf``/``level`` address — the wire
      wants [0.0, 1.0] and clamps anything else;
    * a float where an enum index belongs, ``dyn/ratio`` above all;
    * any leaf the reference does not document, ``dyn/gain`` above all.
    """
    kind = param_type(address)

    if kind in NORMALIZED_WIRE_TYPES:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise WireValueError(
                f"{address}: {kind} takes a float in [0.0, 1.0], got {value!r}"
            )
        as_float = float(value)
        if not 0.0 <= as_float <= 1.0:
            raise WireValueError(
                f"{address}: {kind} is normalized to [0.0, 1.0] and got "
                f"{as_float!r}. Engineering units (Hz, dB, ms) are not the "
                f"wire format — convert with x32_values first."
            )
        return as_float

    if kind == "enum":
        if isinstance(value, str):
            return value
        if isinstance(value, bool) or not isinstance(value, int):
            raise WireValueError(
                f"{address}: enum takes an int index or a label string, got "
                f"{value!r} ({type(value).__name__}). A float here is the "
                f"dyn/ratio bug."
            )
        return int(value)

    if kind == "int":
        if isinstance(value, bool) or not isinstance(value, int):
            raise WireValueError(f"{address}: expected int, got {value!r}")
        return int(value)

    if kind == "string":
        if not isinstance(value, str):
            raise WireValueError(f"{address}: expected str, got {value!r}")
        return value

    raise WireValueError(f"{address}: unhandled wire type {kind!r}")


def dyn_ratio_index(ratio: float) -> int:
    """``4.0`` → ``6``. Raises for a ratio the console has no detent for."""
    for i, value in enumerate(DYN_RATIO_VALUES):
        if abs(value - float(ratio)) < 1e-9:
            return i
    raise WireValueError(
        f"{ratio} is not an X32 dyn ratio; valid: "
        f"{', '.join(str(v) for v in DYN_RATIO_VALUES)}"
    )


def dyn_ratio_value(index: int) -> float:
    """``6`` → ``4.0``. The inverse, so index drift shows up as a test failure."""
    if isinstance(index, bool) or not isinstance(index, int):
        raise WireValueError(f"dyn ratio index must be an int, got {index!r}")
    if not 0 <= index < len(DYN_RATIO_VALUES):
        raise WireValueError(
            f"dyn ratio index {index} out of range "
            f"[0, {len(DYN_RATIO_VALUES) - 1}]"
        )
    return DYN_RATIO_VALUES[index]
