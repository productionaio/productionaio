"""Normalized contract for every audio console PAIO can drive.

This is the foundation layer of the design in
``paio-product-audit-2026-06/audio-consoles/console-abstraction-design.md``.
It contains no protocol code and touches no socket: four wire formats (OSC/UDP,
two dialects of MIDI-over-TCP, and newline-delimited ASCII) meet here as one
set of types, and each adapter turns those types into bytes in its own
``frames/`` module.

The invariants, and why each one is load-bearing
------------------------------------------------
**Reads never touch the wire.** Every protocol in scope forces this. X32 gives
no NAK and never echoes your own writes back to you; SQ has no handshake and a
~26 KB full sync; Qu pushes state once at handshake and deltas after. A getter
is a dict lookup against :class:`~modules.audio.mirror.StateMirror` with a
confidence flag, not a round trip — at 32 channels over a WAN, a query per UI
paint is unusable.

**Reads never raise.** A getter for a cold path, an unsupported capability, or
a disconnected console returns ``Reading(None, UNKNOWN)``. An operator UI that
throws because a delta has not arrived is worse than one that greys a control.
Writes, by contrast, *do* raise ``UnsupportedOperation`` — silence is what the
``send_raw_visca`` bug shipped for months.

**Writes return acceptance, not application.** :class:`WriteReceipt` carries
``accepted`` / ``verified`` / ``reason`` and deliberately has no truth value:
on X32 over UDP a lost command is indistinguishable from a rejected one, so
``if await console.set_fader(...):`` is a question the wire cannot answer.
``bool(receipt)`` raises rather than lying.

**dB is the normalized unit, with ``-inf`` as the off sentinel and +10.0 as the
ceiling.** The ceiling is not arbitrary — X32's ``level`` type runs −90…+10,
Qu's 7-bit fader tops out at +10, and Yamaha RCP's maximum of ``1000`` in
hundredths of a dB is exactly +10.00. Three families converge independently.

**``-inf`` becomes ``null`` at the IPC boundary and nowhere else.**
``json.dumps`` emits ``-Infinity``, which is not valid JSON and which
JavaScript's ``JSON.parse`` rejects outright. The renderer would crash the
first time an operator pulls a fader to the bottom. :func:`json_dumps` here is
that single edge serializer, and it passes ``allow_nan=False`` so a non-finite
value that escaped substitution fails loudly in CI instead of quietly on a
Sunday morning.

Deliberate deviation from the design doc
----------------------------------------
§8 lists "read-back disagreed" under ``WriteRejected``. This module instead
returns ``WriteReceipt(accepted=True, verified=False, reason=...)`` when a
tier-3 read-back disagrees, and reserves ``WriteRejected`` for writes refused
*before* they reach the wire (deny-listed, out of range). Raising after the
console has already acted would leave the caller with neither a receipt nor a
mirror update, which is the worse outcome mid-service.
"""

from __future__ import annotations

import abc
import enum
import json
import math
import time
from dataclasses import dataclass, field
from typing import (
    Any, Callable, Dict, Generic, Iterable, List, Mapping, Optional, Sequence,
    Tuple, TypeVar, Union,
)

from .capabilities import (
    TARGET_KIND_CAPABILITY,
    VENDOR_FALLBACK,
    Capabilities,
    Capability,
    VendorApp,
    check_capability_invariants,
)

T = TypeVar("T")


# =====================================================================
#  Value model (design doc §2)
# =====================================================================

#: Bottom of the normalized fader/send/DCA range, in dB.
DB_MIN = -90.0
#: Top of that range. See the module docstring — three families converge here.
DB_MAX = 10.0
#: Off / −∞. Kept as a real float on the Python side because it compares and
#: sorts correctly; substituted for ``null`` only at the IPC edge.
MINUS_INF = float("-inf")

#: Meters normalize to dBFS and do **not** clamp at unity. X32 meter floats
#: carry headroom to 8.0 (≈ +18 dBFS); clamping at 0 hides clipping, which is
#: the one thing a remote operator most needs to see.
METER_MIN = -90.0
METER_MAX = 18.0

#: Pan / balance, −1.0 hard left … +1.0 hard right.
PAN_MIN = -1.0
PAN_MAX = 1.0


class Tap(str, enum.Enum):
    """Where a send is picked off the source strip.

    A normalized concept on purpose: ``PRE_FADER`` must mean the same thing on
    all four families. Getting this wrong is the #1 install error — a
    broadcast bus fed post-fader means every move FOH makes changes what the
    remote operator is mixing.
    """

    PRE_FADER = "pre_fader"
    POST_FADER = "post_fader"

    def __str__(self) -> str:  # pragma: no cover - trivial
        return self.value


def clamp_db(db: float, minimum: float = DB_MIN, maximum: float = DB_MAX) -> float:
    """Clamp a dB value into range. ``-inf`` passes through untouched.

    Clamping, never wrapping: a UI that sends +12 should land at the ceiling,
    not at the floor. ``NaN`` is a bug in the caller and raises rather than
    propagating into the mirror where it would poison every comparison.
    """
    value = float(db)
    if math.isnan(value):
        raise ValueError("dB value is NaN")
    if value == MINUS_INF:
        return MINUS_INF
    return max(minimum, min(maximum, value))


def clamp_meter_dbfs(dbfs: float) -> float:
    """Clamp a meter reading into the dBFS range, keeping the ``-inf`` floor."""
    return clamp_db(dbfs, METER_MIN, METER_MAX)


def clamp_pan(pan: float) -> float:
    """Clamp a pan/balance value to −1.0 … +1.0."""
    value = float(pan)
    if math.isnan(value):
        raise ValueError("pan value is NaN")
    return max(PAN_MIN, min(PAN_MAX, value))


def db_to_json(db: Optional[float]) -> Optional[float]:
    """``-inf`` → ``None``; every other value passes through.

    The single substitution that keeps the Electron renderer alive.
    """
    if db is None:
        return None
    value = float(db)
    if not math.isfinite(value):
        return None
    return value


def db_from_json(value: Optional[float]) -> float:
    """``None`` → ``-inf``; the inverse of :func:`db_to_json`."""
    if value is None:
        return MINUS_INF
    return float(value)


def to_json_safe(obj: Any) -> Any:
    """Recursively convert `obj` into something ``json.dumps`` can encode.

    Non-finite floats become ``None`` — ``-inf`` because it is our off
    sentinel, ``+inf`` and ``NaN`` because if one ever appears it must not
    reach the renderer as ``Infinity``/``NaN`` either.
    """
    if obj is None or isinstance(obj, (str, bool, int)):
        return obj
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if isinstance(obj, enum.Enum):
        return to_json_safe(obj.value)
    to_json = getattr(obj, "to_json", None)
    if callable(to_json):
        return to_json_safe(to_json())
    if isinstance(obj, Mapping):
        return {str(k): to_json_safe(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple, set, frozenset)):
        return [to_json_safe(v) for v in obj]
    if isinstance(obj, bytes):
        return obj.hex()
    return str(obj)


def json_dumps(obj: Any, **kwargs: Any) -> str:
    """Serialize for the ZMQ REP reply. The one place ``-inf`` disappears.

    ``allow_nan=False`` is the belt to :func:`to_json_safe`'s braces: if a
    non-finite float ever escapes substitution this raises ``ValueError`` in
    CI rather than emitting ``-Infinity`` for the renderer to choke on.
    """
    kwargs.setdefault("allow_nan", False)
    return json.dumps(to_json_safe(obj), **kwargs)


# =====================================================================
#  Addressing
# =====================================================================

#: Normalized target kinds. Each frames module turns these into a wire address.
TARGET_KINDS: Tuple[str, ...] = (
    "ch",       # input channel
    "aux",      # aux / line input
    "fxret",    # FX return
    "bus",      # mix bus
    "mtx",      # matrix
    "grp",      # audio group
    "dca",      # DCA / VCA
    "main",     # main LR (index 0)
    "mutegrp",  # mute group
    "out",      # physical output
)

#: Kinds whose index is 0-based because there is only ever one of them.
_ZERO_BASED_KINDS = frozenset({"main"})


@dataclass(frozen=True, order=True)
class Target:
    """A normalized console address — ``Target("ch", 3)``, ``Target("dca", 2)``.

    DCA is deliberately *not* a separate method family:
    ``set_fader(Target("dca", 2), -6.0)`` gives the UI one code path for a
    channel and a DCA. That matters because X32's DCA path is the one address
    documented two contradictory ways in the same PDF (``/dca/1/fader`` is
    right, ``/dca/1/mix/fader`` is not) and is single-digit-padded where
    channels are two-digit and headamps three. The quirk then lives in exactly
    one function.
    """

    kind: str
    index: int = 0

    def __post_init__(self) -> None:
        if self.kind not in TARGET_KINDS:
            raise ValueError(
                f"unknown target kind {self.kind!r}; expected one of "
                f"{', '.join(TARGET_KINDS)}"
            )
        if not isinstance(self.index, int) or isinstance(self.index, bool):
            raise ValueError(f"target index must be an int, got {self.index!r}")
        floor = 0 if self.kind in _ZERO_BASED_KINDS else 1
        if self.index < floor:
            raise ValueError(
                f"target index for {self.kind!r} is {floor}-based, got {self.index}"
            )

    @property
    def path(self) -> Tuple[Any, ...]:
        """Mirror-key prefix for this target: ``("ch", 3)``."""
        return (self.kind, self.index)

    @property
    def required_capability(self) -> Optional[Capability]:
        """Capability needed to address this kind at all, if any.

        This is how Qu-16's absent matrix surfaces as a normal
        ``UnsupportedOperation`` from ``set_fader`` rather than as a write that
        succeeds and does nothing.
        """
        return TARGET_KIND_CAPABILITY.get(self.kind)

    @classmethod
    def parse(cls, text: str) -> "Target":
        """``"ch/3"`` → ``Target("ch", 3)``. Accepts ``"main"`` bare."""
        raw = text.strip()
        if "/" not in raw:
            return cls(raw, 0)
        kind, _, index = raw.partition("/")
        try:
            return cls(kind, int(index))
        except ValueError as exc:
            raise ValueError(f"cannot parse target {text!r}") from exc

    def __str__(self) -> str:
        return self.kind if self.kind in _ZERO_BASED_KINDS else f"{self.kind}/{self.index}"

    def to_json(self) -> str:
        return str(self)


# =====================================================================
#  Readings and receipts (design doc §3)
# =====================================================================

class Confidence(str, enum.Enum):
    """How much the mirror believes its own value.

    ``OPTIMISTIC`` exists because X32 pushes your change to *other*
    ``/xremote`` clients but never back to you. If the UI waited for
    confirmation the fader would never move.
    """

    #: The console said so — a delta, a read-back, or a full sync.
    CONFIRMED = "confirmed"
    #: We wrote it and the write was accepted; not yet corroborated.
    OPTIMISTIC = "optimistic"
    #: Was true once. TTL expired, or the connection dropped. Grey the control.
    STALE = "stale"
    #: Never known. Cold mirror, unsupported capability, or no console.
    UNKNOWN = "unknown"

    def __str__(self) -> str:  # pragma: no cover - trivial
        return self.value


@dataclass(frozen=True)
class Reading(Generic[T]):
    """A value from the mirror, with how much to trust it.

    Never raises, never blocks, never touches the wire.
    """

    value: Optional[T]
    confidence: Confidence = Confidence.UNKNOWN
    updated_at: Optional[float] = None
    source: str = ""
    path: Optional[Tuple[Any, ...]] = None

    @classmethod
    def unknown(cls, path: Optional[Tuple[Any, ...]] = None,
                source: str = "") -> "Reading[T]":
        """The answer to every question the mirror cannot answer."""
        return cls(value=None, confidence=Confidence.UNKNOWN, path=path, source=source)

    @property
    def is_known(self) -> bool:
        return self.confidence is not Confidence.UNKNOWN

    @property
    def is_usable(self) -> bool:
        """True when the UI should render this live rather than greyed."""
        return self.confidence in (Confidence.CONFIRMED, Confidence.OPTIMISTIC)

    def to_json(self) -> Dict[str, Any]:
        return {
            "value": to_json_safe(self.value),
            "confidence": self.confidence.value,
            "updated_at": self.updated_at,
            "source": self.source,
            "path": list(self.path) if self.path is not None else None,
        }


@dataclass(frozen=True)
class WriteReceipt:
    """What a write can honestly promise.

    Deliberately **not** "succeeded". On X32 over UDP a lost command is
    indistinguishable from a rejected one and there is no NAK to tell them
    apart, so the two facts we can actually state are separate fields:

    * ``accepted`` — the adapter enqueued it and the transport took it.
    * ``verified`` — we read it back and the console agreed. Only tier-3
      writes (a mute on a hot mic) pay for this; a fader ride does not.

    :meth:`__bool__` raises on purpose. ``if await console.set_mute(...)`` is a
    question the wire cannot answer, and a receipt that quietly evaluated
    truthy would recreate the exact silent-failure bug this layer exists to
    prevent.
    """

    accepted: bool
    verified: bool = False
    reason: str = ""
    path: Optional[Tuple[Any, ...]] = None
    #: The value the console will actually hold, where the adapter knows it
    #: differs from what was asked for — a 7-bit Qu fader quantises to ~0.6 dB
    #: steps. ``None`` means "as written".
    value: Any = None

    def __bool__(self) -> bool:
        raise TypeError(
            "WriteReceipt has no truth value — check .accepted (the transport "
            "took it) or .verified (the console agreed). They are different "
            "questions, and on UDP only one of them is ever answerable."
        )

    def to_json(self) -> Dict[str, Any]:
        return {
            "accepted": self.accepted,
            "verified": self.verified,
            "reason": self.reason,
            "path": list(self.path) if self.path is not None else None,
            "value": to_json_safe(self.value),
        }


@dataclass(frozen=True)
class SubscriptionHandle:
    """Opaque token returned by ``subscribe_*``; the key to clean teardown."""

    id: int
    kind: str

    def to_json(self) -> Dict[str, Any]:
        return {"id": self.id, "kind": self.kind}


# =====================================================================
#  Normalized value objects
# =====================================================================

@dataclass(frozen=True)
class EQBand:
    """One parametric band. ``type`` is a normalized name, not a wire enum."""

    freq_hz: float
    gain_db: float
    q: float
    type: str = "peq"

    def to_json(self) -> Dict[str, Any]:
        return {
            "freq_hz": self.freq_hz,
            "gain_db": db_to_json(self.gain_db),
            "q": self.q,
            "type": self.type,
        }


@dataclass(frozen=True)
class Dynamics:
    """Compressor or gate, normalized.

    ``ratio``/``attack_ms``/``release_ms`` are ``None`` where the protocol
    simply does not expose them — CL/QL gives type and threshold only. That is
    a ``COMP_PARTIAL`` capability plus a vendor-app route, not a zero.
    """

    threshold_db: float
    ratio: Optional[float] = None
    attack_ms: Optional[float] = None
    release_ms: Optional[float] = None
    knee: Optional[float] = None
    makeup_db: Optional[float] = None
    enabled: bool = True
    type: str = "comp"

    def to_json(self) -> Dict[str, Any]:
        return {
            "threshold_db": db_to_json(self.threshold_db),
            "ratio": self.ratio,
            "attack_ms": self.attack_ms,
            "release_ms": self.release_ms,
            "knee": self.knee,
            "makeup_db": db_to_json(self.makeup_db),
            "enabled": self.enabled,
            "type": self.type,
        }


@dataclass(frozen=True)
class Send:
    """A source→destination send: level, on/off, and where it is tapped."""

    db: float = MINUS_INF
    on: bool = False
    tap: Optional[Tap] = None

    def to_json(self) -> Dict[str, Any]:
        return {
            "db": db_to_json(self.db),
            "on": self.on,
            "tap": self.tap.value if self.tap is not None else None,
        }


@dataclass(frozen=True)
class SceneRef:
    """A scene slot. Index is 1-based, as every desk in scope numbers them."""

    index: int
    name: str = ""
    #: SQ scenes can exist-but-be-blank, and recalling one fails silently.
    blank: bool = False

    def to_json(self) -> Dict[str, Any]:
        return {"index": self.index, "name": self.name, "blank": self.blank}


@dataclass(frozen=True)
class MeterFrame:
    """One tick of a meter bank, in dBFS. Not clamped at unity — see §2."""

    bank: str
    values: Tuple[float, ...]
    at: float

    def to_json(self) -> Dict[str, Any]:
        return {
            "bank": self.bank,
            "values": [db_to_json(v) for v in self.values],
            "at": self.at,
        }


@dataclass(frozen=True)
class DeviceInfo:
    """What :meth:`AudioConsole.connect` learned about the desk."""

    model: str = ""
    vendor: str = ""
    firmware: str = ""
    serial: str = ""
    channels: int = 0
    buses: int = 0
    matrices: int = 0
    dcas: int = 0
    #: Whatever the discovery reply carried verbatim, for diagnostics.
    raw: Mapping[str, Any] = field(default_factory=dict)

    def to_json(self) -> Dict[str, Any]:
        return {
            "model": self.model,
            "vendor": self.vendor,
            "firmware": self.firmware,
            "serial": self.serial,
            "channels": self.channels,
            "buses": self.buses,
            "matrices": self.matrices,
            "dcas": self.dcas,
            "raw": to_json_safe(dict(self.raw)),
        }


@dataclass(frozen=True)
class ConfigField:
    """Something the adapter cannot discover and must be told (design doc §5).

    SQ's NRPN Fader Law is the reason this is a first-class method rather than
    a hidden default: it is a console-side global that switches level encoding
    between Linear and Audio taper, MIDI cannot read it, and every level byte
    means something different depending on it. A hidden default puts every
    fader in the wrong place.
    """

    key: str
    label: str
    kind: str = "string"                       # string | int | choice | bool
    choices: Tuple[str, ...] = ()
    default: Any = None
    required: bool = True
    #: Shown to the install engineer — *why* we cannot work this out ourselves.
    reason: str = ""

    def to_json(self) -> Dict[str, Any]:
        return {
            "key": self.key,
            "label": self.label,
            "kind": self.kind,
            "choices": list(self.choices),
            "default": to_json_safe(self.default),
            "required": self.required,
            "reason": self.reason,
        }


# =====================================================================
#  Monitor bus (design doc §6)
# =====================================================================

@dataclass(frozen=True)
class MonitorBusConfig:
    """What the install engineer wants the remote operator to hear."""

    source: str = "mix_bus"          # mix_bus | matrix | lr
    index: int = 16
    tap: Tap = Tap.PRE_FADER
    destination: str = "analog_out"  # analog_out | card | usb | aes
    dest_index: Tuple[int, ...] = (1, 2)
    name: str = "REMOTE"

    def to_json(self) -> Dict[str, Any]:
        return {
            "source": self.source,
            "index": self.index,
            "tap": self.tap.value if isinstance(self.tap, Tap) else self.tap,
            "destination": self.destination,
            "dest_index": list(self.dest_index),
            "name": self.name,
        }


@dataclass(frozen=True)
class MonitorStep:
    """One concrete operation in a :class:`MonitorPlan`, and its plain-English
    description so the engineer can check it against the desk surface."""

    description: str
    operation: str
    detail: Mapping[str, Any] = field(default_factory=dict)
    #: True when the mapping was *derived* from an ordered enumeration rather
    #: than quoted from a spec — e.g. the X32 ``/outputs/rec/*/src`` index for
    #: MixBus 16. Printing it is how it gets checked once on hardware instead
    #: of discovered wrong in a service.
    derived: bool = False

    def to_json(self) -> Dict[str, Any]:
        return {
            "description": self.description,
            "operation": self.operation,
            "detail": to_json_safe(dict(self.detail)),
            "derived": self.derived,
        }


@dataclass(frozen=True)
class MonitorPlan:
    """A dry run. Nothing is written until :meth:`AudioConsole.apply_monitor_plan`.

    This is the step an install engineer does once, onsite, and cannot easily
    undo — so it is two-phase on purpose.
    """

    config: MonitorBusConfig
    steps: Tuple[MonitorStep, ...] = ()
    #: Costs the plan imposes that the engineer did not ask for — a sacrificed
    #: Mix on a Qu-16, or an X32 bus Pre/Post flag that moves *in pairs* and so
    #: touches a bus nobody named.
    warnings: Tuple[str, ...] = ()
    supported: bool = True
    #: Set when ``supported`` is False, e.g. "Qu-16 has no matrix".
    reason: str = ""

    def describe(self) -> str:
        """Human-readable step list, for the install UI and the runbook."""
        lines = [f"Monitor plan — {self.config.name} "
                 f"({self.config.source} {self.config.index} → "
                 f"{self.config.destination} {list(self.config.dest_index)})"]
        if not self.supported:
            lines.append(f"  UNSUPPORTED: {self.reason}")
        for i, step in enumerate(self.steps, 1):
            mark = " [derived — verify on hardware]" if step.derived else ""
            lines.append(f"  {i}. {step.description}{mark}")
        for warning in self.warnings:
            lines.append(f"  ! {warning}")
        return "\n".join(lines)

    def to_json(self) -> Dict[str, Any]:
        return {
            "config": self.config.to_json(),
            "steps": [s.to_json() for s in self.steps],
            "warnings": list(self.warnings),
            "supported": self.supported,
            "reason": self.reason,
            "description": self.describe(),
        }


# =====================================================================
#  Errors (design doc §8)
# =====================================================================

class ConsoleError(Exception):
    """Base for everything this layer raises."""


class ConsoleUnreachable(ConsoleError):
    """Transport down, connect timed out, or the socket closed under us."""


class ConsoleHandedOff(ConsoleUnreachable):
    """We gave the console up to a vendor app and have not taken it back.

    A state, not a fault — on CL/QL the Editor evicts our RCP client outright
    and there is no protocol workaround, only an honest UI (design doc §13.4).
    """


class ProtocolError(ConsoleError):
    """A frame will not parse, running status desynced, or a blob is malformed."""


class UnsupportedOperation(ConsoleError):
    """The adapter cannot do this — a first-class, user-visible outcome.

    Never swallowed and never returned as a falsy success. Where a provisioned
    vendor app *can* do it, :attr:`vendor_app` is populated so the IPC layer
    renders "Open advanced controls" rather than an error toast.
    """

    def __init__(self, capability: Union[Capability, str],
                 board: str = "", vendor_app: Optional[VendorApp] = None,
                 detail: str = ""):
        self.capability = capability
        self.board = board
        self.vendor_app = vendor_app
        self.detail = detail
        cap_name = capability.value if isinstance(capability, Capability) else str(capability)
        message = f"{board or 'console'} does not support {cap_name}"
        if detail:
            message = f"{message} ({detail})"
        if vendor_app is not None:
            message = f"{message}; available in {vendor_app.name}"
        super().__init__(message)

    def to_json(self) -> Dict[str, Any]:
        cap = self.capability
        return {
            "error": "unsupported_operation",
            "capability": cap.value if isinstance(cap, Capability) else str(cap),
            "board": self.board,
            "detail": self.detail,
            "message": str(self),
            "vendor_app": self.vendor_app.to_json() if self.vendor_app else None,
        }


class ConfigurationRequired(ConsoleError):
    """A :meth:`AudioConsole.required_config` field is unset.

    Raised rather than defaulted, because the field this exists for — SQ's
    fader law — has no safe default: guessing puts every fader in the wrong
    place and nothing on the wire will tell you.
    """

    def __init__(self, fields: Sequence[ConfigField], board: str = ""):
        self.fields = tuple(fields)
        self.board = board
        keys = ", ".join(f.key for f in self.fields)
        super().__init__(f"{board or 'console'} needs configuration: {keys}")

    def to_json(self) -> Dict[str, Any]:
        return {
            "error": "configuration_required",
            "board": self.board,
            "fields": [f.to_json() for f in self.fields],
            "message": str(self),
        }


class WriteRejected(ConsoleError):
    """The write was refused before it reached the wire.

    Deny-listed, or out of a range that cannot be clamped into meaning. A
    read-back that disagrees does *not* raise this — see the module docstring.
    """

    def __init__(self, reason: str, rule: Optional["DenyRule"] = None):
        self.reason = reason
        self.rule = rule
        super().__init__(reason)

    def to_json(self) -> Dict[str, Any]:
        return {
            "error": "write_rejected",
            "reason": self.reason,
            "rule": self.rule.to_json() if self.rule else None,
        }


class NotSynced(ConsoleError):
    """The mirror is cold for this path and the caller demanded a real value.

    Getters never raise this — they return ``UNKNOWN``. It exists for the
    facade, which must return promptly rather than stall the ZMQ REP loop
    waiting for a round trip.
    """


class ConsoleBusy(ConsoleError):
    """Someone tried to open a second adapter against the same console.

    Every family caps concurrency: Qu allows exactly one MIDI connection
    mixer-wide, X32 has four ``/xremote`` slots that X32-Edit and a
    volunteer's tablet already compete for, SQ allows eight app slots. Two
    PAIO clients cannot both connect, so the adapter is a broker — the single
    venue-side connection, fanning out to N operators.
    """


# =====================================================================
#  Safety (design doc §9)
# =====================================================================

@dataclass(frozen=True)
class DenyRule:
    """One thing our code must never put on the wire.

    Tier 1 of the safety model is *unconstructible*: the frames module simply
    has no builder for these, because a deny-list you can bypass by writing
    bytes yourself is theatre. This type is tier 1's backstop — the hard
    filter on the ``send_raw`` escape hatch, which is the only place a caller
    could otherwise route around the missing builder.
    """

    name: str
    reason: str
    #: ASCII/OSC address subtree, e.g. ``"/-prefs/ip/"``.
    address_prefix: Optional[str] = None
    #: SysEx byte prefix, e.g. the Qu remote-shutdown message.
    byte_prefix: Optional[bytes] = None

    def __post_init__(self) -> None:
        if self.address_prefix is None and self.byte_prefix is None:
            raise ValueError(
                f"deny rule {self.name!r} matches nothing — give it an "
                f"address_prefix or a byte_prefix"
            )

    def matches(self, payload: Union[str, bytes, bytearray]) -> bool:
        """True when `payload` is the thing this rule forbids."""
        if isinstance(payload, (bytes, bytearray)):
            raw = bytes(payload)
            if self.byte_prefix is not None and raw.startswith(self.byte_prefix):
                return True
            if self.address_prefix is not None:
                try:
                    text = raw.decode("ascii", errors="ignore")
                except Exception:  # pragma: no cover - decode never raises here
                    return False
                return text.startswith(self.address_prefix)
            return False
        if self.address_prefix is not None:
            return str(payload).startswith(self.address_prefix)
        return False

    def to_json(self) -> Dict[str, Any]:
        return {
            "name": self.name,
            "reason": self.reason,
            "address_prefix": self.address_prefix,
            "byte_prefix": self.byte_prefix.hex() if self.byte_prefix else None,
        }


@dataclass(frozen=True)
class WriteOp:
    """One normalized write, on its way to :meth:`AudioConsole._send_write`.

    A single funnel for every setter, so pacing, deny checks, optimistic mirror
    updates and read-back verification are written once in the base class
    instead of four times, differently, in four adapters.
    """

    kind: str
    path: Tuple[Any, ...]
    value: Any
    target: Optional[Target] = None
    capability: Optional[Capability] = None
    #: Tier-3: read this back before the receipt returns.
    verify: bool = False
    detail: Mapping[str, Any] = field(default_factory=dict)

    def to_json(self) -> Dict[str, Any]:
        return {
            "kind": self.kind,
            "path": list(self.path),
            "value": to_json_safe(self.value),
            "target": str(self.target) if self.target else None,
            "capability": self.capability.value if self.capability else None,
            "verify": self.verify,
            "detail": to_json_safe(dict(self.detail)),
        }


# =====================================================================
#  The abstract console (design doc §3)
# =====================================================================

class AudioConsole(abc.ABC):
    """One adapter per console. Never two — see :class:`ConsoleBusy`.

    Adapters implement five things and inherit everything else:

    * :meth:`capabilities` — what *this adapter* can do, not what the board can.
    * :meth:`deny_list` — the hard filter on :meth:`send_raw`.
    * :meth:`_transport_connect` / :meth:`_transport_disconnect`
    * :meth:`_send_write` — the single funnel every setter passes through.

    Everything the design doc calls an invariant lives here rather than in the
    adapters, because "each would get a different subset wrong, silently, in a
    church on a Sunday" is the failure this class exists to prevent. That
    includes the mute polarity (``True`` means muted, whatever the wire says),
    dB clamping, optimistic mirror updates, tier-3 read-back, capability
    gating, and the scene-recall confirmation.
    """

    #: Writes whose failure is unsafe read back before the receipt returns
    #: (design doc §9 tier 3). A fader ride is fire-and-forget; a mute on a hot
    #: mic and phantom power on a ribbon mic are not.
    VERIFIED_WRITE_KINDS: frozenset = frozenset({"mute", "phantom", "send_on"})

    #: How long an unconfirmed write stays believable.
    OPTIMISTIC_TTL_S: float = 3.0

    def __init__(self, *, name: str = "console", endpoint: Optional[str] = None,
                 config: Optional[Mapping[str, Any]] = None,
                 mirror: Optional[Any] = None,
                 time_fn: Callable[[], float] = time.monotonic,
                 broker: Optional["ConsoleBroker"] = None,
                 allow_raw: bool = False) -> None:
        # Imported here rather than at module scope: mirror.py depends on the
        # value types above, so a top-level import would be circular.
        from .mirror import StateMirror

        self.name = name
        self.endpoint = endpoint
        self.config: Dict[str, Any] = dict(config or {})
        self._time = time_fn
        self._mirror = mirror if mirror is not None else StateMirror(
            name=name, time_fn=time_fn, default_ttl=self.OPTIMISTIC_TTL_S)
        self._broker = broker
        self._allow_raw = bool(allow_raw)

        self._connected = False
        self._handed_off = False
        self._handoff_reason = ""
        self._device_info = DeviceInfo()
        self._subscriptions: Dict[int, Tuple[str, SubscriptionHandle, Callable]] = {}
        self._next_handle_id = 1
        self._monitor_plan: Optional[MonitorPlan] = None
        self._event_cb: Optional[Callable[[str, Dict[str, Any]], None]] = None
        self._vendor_apps: Dict[Capability, VendorApp] = {}
        self._unsupported_logged: set = set()

    # ── identity ────────────────────────────────────────────────────
    @property
    def mirror(self):
        """The state mirror. Reading through the getters is preferred."""
        return self._mirror

    @property
    def broker_key(self) -> str:
        """Identity for :class:`ConsoleBroker`.

        Falls back to object identity when no endpoint is set, so two throwaway
        consoles in a test do not collide — a real adapter always has a host
        and port, which is exactly what must not be shared.
        """
        if self.endpoint:
            return f"{type(self).__name__}@{self.endpoint}"
        return f"{type(self).__name__}#{id(self)}"

    def set_event_sink(self, cb: Optional[Callable[[str, Dict[str, Any]], None]]) -> None:
        """Where state events go — normally ``ws_bridge.broadcast_event``.

        A callback rather than a direct import so this layer stays testable
        without a running bridge.
        """
        self._event_cb = cb

    def _emit(self, event: str, data: Optional[Dict[str, Any]] = None) -> None:
        if self._event_cb is None:
            return
        try:
            self._event_cb(event, dict(data or {}))
        except Exception:
            # An event sink must never be able to fail a console operation.
            pass

    # ── capabilities and config ─────────────────────────────────────
    @abc.abstractmethod
    def capabilities(self) -> Capabilities:
        """What this adapter can do. Describes the adapter, not the hardware."""

    def required_config(self) -> Tuple[ConfigField, ...]:
        """Fields the adapter cannot discover and must be told (design doc §5)."""
        return ()

    def missing_config(self) -> Tuple[ConfigField, ...]:
        """Required fields that are still unset."""
        return tuple(
            f for f in self.required_config()
            if f.required and self.config.get(f.key) in (None, "")
        )

    def capability_problems(self) -> Tuple[str, ...]:
        """Coherence check on the advertised set — see §13.2's two rules."""
        return check_capability_invariants(self.capabilities())

    def vendor_app_for(self, capability: Optional[Capability]) -> Optional[VendorApp]:
        """The vendor app backing a ``*_via_vendor_app`` token, if provisioned."""
        if capability is None:
            return None
        return self._vendor_apps.get(capability)

    def device_info(self) -> DeviceInfo:
        return self._device_info

    def fader_quantisation_db(self, target: Target) -> float:
        """Worst-case dB error a read-back may show after a fader write.

        Qu's 7-bit fader is ~0.6 dB near unity and will never read back exactly
        what you wrote; X32's channel fader has 1024 steps and its bus sends
        161, which is why the two never share a converter. 0.0 means exact.
        """
        return 0.0

    # ── deny list (design doc §9 tier 1) ────────────────────────────
    @abc.abstractmethod
    def deny_list(self) -> Tuple[DenyRule, ...]:
        """Frames this adapter must never emit, even through :meth:`send_raw`.

        Abstract on purpose: every adapter has at least one. The Qu
        remote-shutdown SysEx powers the console down mid-service; X32's
        ``/-prefs/ip/*`` subtree carries the spec's own "Use with Caution!" and
        a malformed write bricks network access until someone walks to the
        desk; ``/-stat/lock`` locks the desk unrecoverably from where the
        operator is sitting.

        Tier 1 is that these have **no builder function** in ``frames/`` at
        all. This list is the backstop on the one path that could route around
        a missing builder, and the conformance suite asserts it is non-empty.
        """

    def is_denied(self, payload: Union[str, bytes, bytearray]) -> Optional[DenyRule]:
        """The rule forbidding `payload`, or ``None``."""
        for rule in self.deny_list():
            if rule.matches(payload):
                return rule
        return None

    # ── lifecycle ───────────────────────────────────────────────────
    def is_connected(self) -> bool:
        """Sync, and never blocks — the UI paints on this."""
        return self._connected

    def is_handed_off(self) -> bool:
        """True while a vendor app owns the console (design doc §13.4)."""
        return self._handed_off

    async def connect(self, timeout: float = 5.0) -> DeviceInfo:
        """Open the console. Idempotent — a second call is a no-op.

        Registers with the broker first: every family caps concurrency, and a
        second PAIO client against one desk is a bug, not a retry.
        """
        if self._connected:
            return self._device_info
        if self._broker is not None:
            self._broker.register(self)
        try:
            info = await self._transport_connect(timeout)
        except Exception:
            if self._broker is not None:
                self._broker.release(self)
            raise
        self._device_info = info if info is not None else DeviceInfo()
        self._connected = True
        self._handed_off = False
        self._handoff_reason = ""
        self._emit("console_connected", {
            "console": self.name,
            "device": self._device_info.to_json(),
            "capabilities": sorted(c.value for c in self.capabilities()),
        })
        await self.refresh(mode="full")
        return self._device_info

    async def disconnect(self) -> None:
        """Close the console. Idempotent, and always cleans up subscriptions.

        The mirror is retained and demoted to ``STALE`` rather than cleared:
        the operator keeps seeing the last-known desk with every control
        greyed, which is far better than an empty surface (design doc §8).
        """
        if not self._connected:
            await self._teardown_subscriptions()
            return
        await self._teardown_subscriptions()
        try:
            await self._transport_disconnect()
        finally:
            self._connected = False
            self._mirror.demote_all("disconnected")
            if self._broker is not None:
                self._broker.release(self)
            self._emit("console_disconnected", {"console": self.name})

    async def ping(self) -> float:
        """Round-trip time in seconds."""
        self._require_connected()
        return await self._transport_ping()

    # ── hand-off to a vendor app (design doc §13.4) ─────────────────
    async def hand_off(self, reason: str = "vendor app") -> None:
        """Give the console up cleanly so a vendor app can have it.

        The deterministic path, and the one to prefer everywhere: flush, keep
        the monitor plan for re-assertion, drop subscriptions, close, demote
        the mirror, and tell every operator UI *why* their controls greyed
        rather than letting the surface appear frozen.

        On CL/QL this is the only supported path — the Editor evicts our RCP
        client the moment it connects, and detection runs after the console has
        already dropped us.
        """
        await self.disconnect()
        self._handed_off = True
        self._handoff_reason = reason
        self._emit("console_handed_off", {"console": self.name, "reason": reason})

    async def take_back(self, timeout: float = 5.0) -> DeviceInfo:
        """Reconnect after a hand-off and re-read the desk."""
        self._handed_off = False
        self._handoff_reason = ""
        info = await self.connect(timeout)
        if self._monitor_plan is not None:
            await self._reassert_monitor_plan("took console back")
        return info

    async def is_editor_active(self) -> Reading[bool]:
        """Is a vendor app holding the console right now?

        Returns a :class:`Reading` rather than a bare bool precisely because on
        most boards the honest answer is ``UNKNOWN`` — X32 slot pressure is not
        queryable at all. **Never gate a write on this**: the gap between probe
        and write is exactly where the eviction lands.
        """
        return Reading.unknown(path=("editor_active",), source=self.name)

    # ── reads: local mirror, never the wire ─────────────────────────
    def get(self, path: Tuple[Any, ...]) -> Reading:
        """Raw mirror read. Never raises."""
        return self._mirror.get(tuple(path))

    def get_fader(self, target: Target) -> Reading[float]:
        return self._mirror.get(target.path + ("fader",))

    def get_mute(self, target: Target) -> Reading[bool]:
        """``True`` means **muted**, on every board.

        X32's ``/ch/01/mix/on`` is inverted — ``0`` mutes. Qu's Note velocity
        ``>= 0x40`` means muted. That inversion lives in one adapter method
        with a golden-vector test, never at a call site.
        """
        return self._mirror.get(target.path + ("mute",))

    def get_pan(self, target: Target) -> Reading[float]:
        return self._mirror.get(target.path + ("pan",))

    def get_send(self, src: Target, dst: Target) -> Reading[Send]:
        return self._mirror.get(src.path + ("send",) + dst.path)

    def get_eq_band(self, target: Target, band: int) -> Reading[EQBand]:
        return self._mirror.get(target.path + ("eq", int(band)))

    def get_compressor(self, target: Target) -> Reading[Dynamics]:
        return self._mirror.get(target.path + ("comp",))

    def get_gate(self, target: Target) -> Reading[Dynamics]:
        return self._mirror.get(target.path + ("gate",))

    def get_gain(self, target: Target) -> Reading[float]:
        return self._mirror.get(target.path + ("gain",))

    def get_phantom(self, target: Target) -> Reading[bool]:
        return self._mirror.get(target.path + ("phantom",))

    def get_channel_name(self, target: Target) -> Reading[str]:
        return self._mirror.get(target.path + ("name",))

    def get_scene_names(self) -> Reading[List[SceneRef]]:
        return self._mirror.get(("scenes",))

    def get_monitor_plan(self) -> Optional[MonitorPlan]:
        """The plan we applied, kept for re-assertion after a scene recall."""
        return self._monitor_plan

    # ── writes: optimistic, return acceptance not application ───────
    async def set_fader(self, target: Target, db: float) -> WriteReceipt:
        capability = Capability.DCA_LEVEL if target.kind == "dca" else Capability.FADER
        return await self._write(
            "fader", target=target, capability=capability,
            path=target.path + ("fader",), value=clamp_db(db))

    async def set_mute(self, target: Target, muted: bool) -> WriteReceipt:
        """``muted=True`` mutes. Verified by read-back where the protocol allows."""
        capability = Capability.DCA_MUTE if target.kind == "dca" else Capability.MUTE
        return await self._write(
            "mute", target=target, capability=capability,
            path=target.path + ("mute",), value=bool(muted))

    async def set_pan(self, target: Target, pan: float) -> WriteReceipt:
        return await self._write(
            "pan", target=target, capability=Capability.PAN,
            path=target.path + ("pan",), value=clamp_pan(pan))

    async def set_send(self, src: Target, dst: Target, db: Optional[float] = None,
                       on: Optional[bool] = None,
                       tap: Optional[Tap] = None) -> WriteReceipt:
        """Set a send's level, on/off, and/or tap.

        Turning a send *off* is safety-relevant — it is how the broadcast feed
        goes silent — so it takes the same read-back path as a mute.
        """
        if db is None and on is None and tap is None:
            raise ValueError("set_send needs at least one of db, on, tap")
        if tap is not None:
            self._require(Capability.SEND_TAP, target=src)
        current = self.get_send(src, dst).value or Send()
        value = Send(
            db=clamp_db(db) if db is not None else current.db,
            on=bool(on) if on is not None else current.on,
            tap=Tap(tap) if tap is not None else current.tap,
        )
        return await self._write(
            "send_on" if on is not None else "send",
            target=src, capability=Capability.SEND,
            path=src.path + ("send",) + dst.path, value=value,
            detail={"dst": str(dst)})

    async def set_eq_band(self, target: Target, band: int, eq: EQBand) -> WriteReceipt:
        return await self._write(
            "eq", target=target, capability=Capability.EQ,
            path=target.path + ("eq", int(band)), value=eq,
            detail={"band": int(band)})

    async def set_compressor(self, target: Target, dyn: Dynamics) -> WriteReceipt:
        return await self._write(
            "comp", target=target, capability=Capability.COMP,
            path=target.path + ("comp",), value=dyn)

    async def set_gate(self, target: Target, dyn: Dynamics) -> WriteReceipt:
        return await self._write(
            "gate", target=target, capability=Capability.GATE,
            path=target.path + ("gate",), value=dyn)

    async def set_gain(self, target: Target, db: float) -> WriteReceipt:
        return await self._write(
            "gain", target=target, capability=Capability.PREAMP_GAIN,
            path=target.path + ("gain",), value=float(db))

    async def set_phantom(self, target: Target, on: bool) -> WriteReceipt:
        """Phantom power. Verified, because +48 V into a ribbon mic is money."""
        return await self._write(
            "phantom", target=target, capability=Capability.PHANTOM,
            path=target.path + ("phantom",), value=bool(on))

    async def set_channel_name(self, target: Target, name: str) -> WriteReceipt:
        return await self._write(
            "name", target=target, capability=Capability.CHANNEL_NAMES,
            path=target.path + ("name",), value=str(name))

    # ── scenes: tier-2, confirm (design doc §9) ─────────────────────
    async def recall_scene(self, scene: int, confirm: bool = False) -> WriteReceipt:
        """Recall a scene. Requires `confirm` — this is a channel-strip reset.

        It overwrites every unsafed parameter, *including our monitor bus and
        its output patch*, and scene safes cannot be read or set over OSC. So
        the plan is re-asserted afterwards rather than assumed to have
        survived. Blank SQ scenes fail silently and Qu ignores Program Change
        unless Bank 1 was selected first, which is why the scene is validated
        against the console's actual list where we have one.
        """
        self._require_connected()
        self._require(Capability.SCENE_RECALL)
        if not confirm:
            raise WriteRejected(
                f"recall_scene({scene}) needs confirm=True — a recall resets "
                f"every unsafed parameter on the desk, including the remote "
                f"monitor bus"
            )
        self._validate_scene(scene)
        receipt = await self._write(
            "scene_recall", target=None, capability=Capability.SCENE_RECALL,
            path=("scene", "current"), value=int(scene), require_check=False)
        if receipt.accepted:
            self._emit("console_scene_recalled",
                       {"console": self.name, "scene": int(scene)})
            await self.refresh(mode="staggered")
            if self._monitor_plan is not None:
                await self._reassert_monitor_plan(f"scene {scene} recalled")
        return receipt

    async def store_scene(self, scene: int, name: str,
                          confirm: bool = False) -> WriteReceipt:
        """Overwrite a scene slot. Requires `confirm` — it destroys what was there."""
        self._require_connected()
        self._require(Capability.SCENE_STORE)
        if not confirm:
            raise WriteRejected(
                f"store_scene({scene}) needs confirm=True — it overwrites "
                f"whatever the church already had in that slot"
            )
        return await self._write(
            "scene_store", target=None, capability=Capability.SCENE_STORE,
            path=("scene", int(scene)), value=SceneRef(int(scene), str(name)),
            require_check=False)

    def _validate_scene(self, scene: int) -> None:
        """Check the index against the console's list, when we have one."""
        if not isinstance(scene, int) or isinstance(scene, bool) or scene < 1:
            raise WriteRejected(f"scene index must be a positive int, got {scene!r}")
        known = self.get_scene_names()
        if not known.is_usable or not known.value:
            return  # No list mirrored yet — the desk is the authority.
        by_index = {s.index: s for s in known.value}
        found = by_index.get(scene)
        if found is None:
            raise WriteRejected(
                f"scene {scene} is not in the console's scene list "
                f"({len(by_index)} scenes known)")
        if found.blank:
            raise WriteRejected(
                f"scene {scene} ({found.name or 'unnamed'}) is blank — "
                f"recalling it fails silently on this board")

    # ── the single write funnel ─────────────────────────────────────
    async def _write(self, kind: str, *, target: Optional[Target],
                     capability: Optional[Capability],
                     path: Tuple[Any, ...], value: Any,
                     detail: Optional[Mapping[str, Any]] = None,
                     require_check: bool = True) -> WriteReceipt:
        """Every setter passes through here. Nothing bypasses it."""
        self._require_connected()
        if require_check:
            if target is not None:
                self._require_target(target)
            if capability is not None:
                self._require(capability, target=target)
        self._require_configured()

        op = WriteOp(
            kind=kind, path=tuple(path), value=value, target=target,
            capability=capability,
            verify=kind in self.VERIFIED_WRITE_KINDS,
            detail=dict(detail or {}),
        )
        receipt = await self._send_write(op)
        if not isinstance(receipt, WriteReceipt):
            raise TypeError(
                f"{type(self).__name__}._send_write must return a WriteReceipt, "
                f"got {type(receipt).__name__}"
            )
        if not receipt.accepted:
            return receipt

        tolerance = (self.fader_quantisation_db(target)
                     if kind == "fader" and target is not None else 0.0)
        # An adapter that knows the desk quantises reports the value the
        # console will actually hold in ``receipt.value``; mirror that rather
        # than what was asked for, so the UI fader does not fight the operator
        # on a 7-bit desk. ``None`` means "as written".
        mirrored = receipt.value if receipt.value is not None else value
        self._mirror.set_optimistic(op.path, mirrored, ttl=self.OPTIMISTIC_TTL_S,
                                    source=self.name)
        if op.verify:
            actual = await self._read_back(op)
            receipt = self._mirror.verify_readback(
                op.path, mirrored, actual, tolerance=tolerance, source=self.name)
        await self._post_write(op, receipt)
        self._emit("console_state", {
            "console": self.name,
            "path": list(op.path),
            "reading": self._mirror.get(op.path).to_json(),
        })
        return receipt

    # ── subscriptions ───────────────────────────────────────────────
    def _new_handle(self, kind: str) -> SubscriptionHandle:
        handle = SubscriptionHandle(id=self._next_handle_id, kind=kind)
        self._next_handle_id += 1
        return handle

    def active_subscriptions(self) -> Tuple[SubscriptionHandle, ...]:
        """Live handles. The conformance suite asserts this reaches zero."""
        return tuple(h for _, h, _ in self._subscriptions.values())

    def subscribe_state(self, cb: Callable[[Tuple[Any, ...], Reading], None],
                        paths: Optional[Iterable[Tuple[Any, ...]]] = None
                        ) -> SubscriptionHandle:
        """Watch mirror changes. Sync — it registers a callback, nothing more."""
        handle = self._new_handle("state")
        self._subscriptions[handle.id] = (
            "state", handle, cb)
        self._state_filters = getattr(self, "_state_filters", {})
        self._state_filters[handle.id] = (
            tuple(tuple(p) for p in paths) if paths is not None else None)
        return handle

    async def subscribe_meters(self, banks: Iterable[str], rate_hz: float,
                               cb: Callable[[MeterFrame], None]) -> SubscriptionHandle:
        """Start a meter stream. Meters are dBFS and are not clamped at unity."""
        self._require_connected()
        self._require(Capability.METERS)
        handle = self._new_handle("meters")
        await self._start_meters(handle, tuple(banks), float(rate_hz), cb)
        self._subscriptions[handle.id] = ("meters", handle, cb)
        return handle

    async def unsubscribe(self, handle: SubscriptionHandle) -> None:
        """Tear down one subscription. Idempotent — an unknown handle is a no-op."""
        entry = self._subscriptions.pop(handle.id, None)
        if entry is None:
            return
        kind, live_handle, _cb = entry
        if kind == "meters":
            await self._stop_meters(live_handle)
        else:
            getattr(self, "_state_filters", {}).pop(handle.id, None)

    async def _teardown_subscriptions(self) -> None:
        for handle in self.active_subscriptions():
            await self.unsubscribe(handle)

    # ── explicit refresh — never on a UI read path ──────────────────
    async def refresh(self, paths: Optional[Iterable[Tuple[Any, ...]]] = None,
                      mode: str = "staggered") -> None:
        """Re-read the desk. Called on connect, after a scene recall, and on the
        reconcile timer — never from a getter."""
        if not self._connected:
            return
        await self._refresh(tuple(tuple(p) for p in paths) if paths else None, mode)

    # ── monitor bus (design doc §6) ─────────────────────────────────
    def plan_monitor_source(self, cfg: MonitorBusConfig) -> MonitorPlan:
        """Dry run. Writes nothing; returns a step list to check against the desk."""
        self._require(Capability.MONITOR_BUS)
        return self._plan_monitor_source(cfg)

    async def apply_monitor_plan(self, plan: MonitorPlan) -> WriteReceipt:
        """Commit a plan produced by :meth:`plan_monitor_source`."""
        self._require_connected()
        self._require(Capability.MONITOR_BUS_ROUTING)
        if not plan.supported:
            raise WriteRejected(
                f"monitor plan is not supported on this board: {plan.reason}")
        receipt = await self._apply_monitor_plan(plan)
        if receipt.accepted:
            self._monitor_plan = plan
        return receipt

    async def _reassert_monitor_plan(self, why: str) -> None:
        """Re-apply the stored plan after something that may have wiped it."""
        plan = self._monitor_plan
        if plan is None or not self._connected:
            return
        self._emit("console_monitor_reasserted",
                   {"console": self.name, "reason": why})
        await self._apply_monitor_plan(plan)

    # ── the escape hatch, and its hard filter ───────────────────────
    async def send_raw(self, payload: Union[str, bytes, bytearray]) -> WriteReceipt:
        """Send an unmodelled frame. Off by default; deny-list is absolute.

        Tier 1 of the safety model is that dangerous frames have no builder at
        all. This is the one path that could route around that, so it is
        disabled unless the adapter was constructed with ``allow_raw=True``
        *and* the payload survives :meth:`deny_list`.
        """
        if not self._allow_raw:
            raise WriteRejected(
                "send_raw is disabled on this adapter — build the frame in the "
                "adapter's frames module, where dangerous ones have no builder"
            )
        rule = self.is_denied(payload)
        if rule is not None:
            raise WriteRejected(f"denied by rule {rule.name}: {rule.reason}", rule=rule)
        self._require_connected()
        return await self._send_raw(payload)

    # ── guards ──────────────────────────────────────────────────────
    def _require_connected(self) -> None:
        if self._handed_off:
            raise ConsoleHandedOff(
                f"{self.name} was handed off ({self._handoff_reason or 'vendor app'}) "
                f"— take it back before writing")
        if not self._connected:
            raise ConsoleUnreachable(f"{self.name} is not connected")

    def _require_configured(self) -> None:
        missing = self.missing_config()
        if missing:
            raise ConfigurationRequired(missing, board=self._device_info.model or self.name)

    def _require_target(self, target: Target) -> None:
        needed = target.required_capability
        if needed is not None:
            self._require(needed, target=target)

    def _require(self, capability: Capability, target: Optional[Target] = None) -> None:
        """Raise :class:`UnsupportedOperation` unless `capability` is advertised.

        Logged once per capability, never swallowed, and never turned into a
        falsy return — that is the ``send_raw_visca`` failure mode verbatim.
        """
        if capability in self.capabilities():
            return
        vendor_cap = VENDOR_FALLBACK.get(capability)
        vendor_app = None
        if vendor_cap is not None and vendor_cap in self.capabilities():
            vendor_app = self.vendor_app_for(vendor_cap)
        if capability not in self._unsupported_logged:
            self._unsupported_logged.add(capability)
            print(f"  🎚️  {self.name}: {capability.value} is not supported by this "
                  f"adapter — the control is hidden, not silently ignored", flush=True)
        raise UnsupportedOperation(
            capability,
            board=self._device_info.model or self.name,
            vendor_app=vendor_app,
            detail=f"target {target}" if target is not None else "",
        )

    # ── adapter hooks ───────────────────────────────────────────────
    @abc.abstractmethod
    async def _transport_connect(self, timeout: float) -> DeviceInfo:
        """Open the wire and discover what you can."""

    @abc.abstractmethod
    async def _transport_disconnect(self) -> None:
        """Close the wire. Must not raise on an already-closed transport."""

    @abc.abstractmethod
    async def _send_write(self, op: WriteOp) -> WriteReceipt:
        """Put one normalized write on the wire and report what you can honestly claim."""

    async def _transport_ping(self) -> float:
        raise UnsupportedOperation("ping", board=self.name)

    async def _read_back(self, op: WriteOp) -> Any:
        """Tier-3 read-back. Return ``None`` where the protocol has no GET."""
        return None

    async def _post_write(self, op: WriteOp, receipt: WriteReceipt) -> None:
        """Runs after the optimistic mirror update, before the state event.

        For protocols that reply to a set with the value the console actually
        applied — Yamaha RCP does — this is where the entry is promoted to
        ``CONFIRMED`` without waiting for the TTL. X32 has nothing to put here:
        it pushes your change to *other* ``/xremote`` clients and never to you.
        """
        return None

    async def _refresh(self, paths: Optional[Tuple[Tuple[Any, ...], ...]],
                       mode: str) -> None:
        return None

    async def _start_meters(self, handle: SubscriptionHandle, banks: Tuple[str, ...],
                            rate_hz: float, cb: Callable[[MeterFrame], None]) -> None:
        raise UnsupportedOperation(Capability.METERS, board=self.name)

    async def _stop_meters(self, handle: SubscriptionHandle) -> None:
        return None

    def _plan_monitor_source(self, cfg: MonitorBusConfig) -> MonitorPlan:
        raise UnsupportedOperation(Capability.MONITOR_BUS, board=self.name)

    async def _apply_monitor_plan(self, plan: MonitorPlan) -> WriteReceipt:
        raise UnsupportedOperation(Capability.MONITOR_BUS_ROUTING, board=self.name)

    async def _send_raw(self, payload: Union[str, bytes, bytearray]) -> WriteReceipt:
        raise UnsupportedOperation("send_raw", board=self.name)

    def __repr__(self) -> str:  # pragma: no cover - diagnostics only
        state = "connected" if self._connected else "disconnected"
        if self._handed_off:
            state = "handed-off"
        return f"<{type(self).__name__} {self.name} {state}>"


# =====================================================================
#  Broker — one adapter per console, always (design doc §7)
# =====================================================================

class ConsoleBroker:
    """Keeps two adapters from ever pointing at the same desk.

    Every family caps concurrency and the caps are small: Qu allows exactly
    **one** MIDI connection mixer-wide, X32 has **four** ``/xremote`` slots that
    X32-Edit, a volunteer's Mixing Station tablet and the drummer's monitor app
    already compete for, SQ allows eight. So PAIO is the single venue-side
    connection and fans out to N operators over the bridge, rather than each
    operator opening their own.
    """

    def __init__(self) -> None:
        self._held: Dict[str, AudioConsole] = {}

    def register(self, console: AudioConsole) -> AudioConsole:
        """Claim the console's endpoint. Raises :class:`ConsoleBusy` if taken."""
        key = console.broker_key
        held = self._held.get(key)
        if held is not None and held is not console:
            raise ConsoleBusy(
                f"{key} is already held by {held!r} — every console in scope "
                f"caps concurrent clients, so share this adapter rather than "
                f"opening a second one"
            )
        self._held[key] = console
        return console

    def acquire(self, key: str, factory: Callable[[], AudioConsole]) -> AudioConsole:
        """Return the adapter for `key`, creating it once if needed."""
        held = self._held.get(key)
        if held is not None:
            return held
        console = factory()
        if console.broker_key != key:
            raise ConsoleBusy(
                f"factory produced {console.broker_key!r}, expected {key!r}")
        self._held[key] = console
        return console

    def get(self, key: str) -> Optional[AudioConsole]:
        return self._held.get(key)

    def release(self, console: Union[AudioConsole, str]) -> None:
        """Give the endpoint back. Idempotent."""
        if isinstance(console, str):
            self._held.pop(console, None)
            return
        key = console.broker_key
        if self._held.get(key) is console:
            del self._held[key]

    def held_keys(self) -> Tuple[str, ...]:
        return tuple(self._held.keys())

    def __contains__(self, key: str) -> bool:
        return key in self._held

    def __len__(self) -> int:
        return len(self._held)


#: Process-wide default. The runtime hands this to every adapter it builds.
BROKER = ConsoleBroker()
