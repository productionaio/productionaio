"""Behringer X32 / Midas M32 adapter — the first real :class:`AudioConsole`.

Built fresh against the contract in :mod:`modules.audio.base`, on top of the
pure wire layer in :mod:`modules.audio.frames`. It replaces the salvaged
``modules/x32_client.py`` (PR #62), which is deleted in the same change: that
module had a correct OSC codec and a broadly wrong semantic layer above it —
engineering units on a normalized wire, a big-endian meter blob, an enum sent
as a float, and a makeup-gain leaf that does not exist. The codec survived
into ``frames/x32_osc.py``; nothing else did.

Shape
-----
Async core, sync facade — the convention ``ws_bridge.py`` set and
:mod:`modules.audio.runtime` generalised. Everything here is a coroutine on
the single ``audio-io`` loop; ``main.py``'s blocking REP loop reaches it
through :class:`~modules.audio.runtime.SyncConsole`::

    dispatch_command  →  SyncConsole.set_fader  →  run_coroutine_threadsafe
                                                 →  X32Adapter._send_write
                                                 →  pacer queue  →  UDP

The five coroutines the desk forces on us
-----------------------------------------
**Send pacer, ≥20 ms.** Every frame leaves through one queue-drain coroutine
that will not emit two datagrams closer together than
:data:`MIN_SEND_INTERVAL_S`. The console's UDP buffer drops the overflow
silently, so a burst is not slow — it is *lossy and quiet*. PR #62's connect
sweep ran ~5,900 msg/s against a budget nearer 50; the same sweep here takes
five seconds and arrives.

**``/xremote`` keepalive, 5 s.** The subscription expires after 10 s and
there are no acks on UDP. Renewing at 8 s means one lost datagram costs the
rest of the cycle with nothing to notice it by; renewing at half the window
means a single loss is invisible.

**Meter re-arm, 8 s.** ``/meters`` is a *ten second subscription*, not a
request/response. It is re-armed before expiry, never polled.

**Reconnect backoff.** A datagram socket does not tell you the desk went
away, so loss surfaces as a send error or a silent mirror. On loss the mirror
is demoted rather than cleared — the operator keeps seeing the last known
desk, greyed — and reconnect retries on a bounded backoff.

**Staggered reconcile** is inherited: ``refresh(mode="staggered")`` walks
:meth:`StateMirror.reconcile_slice` so a dropped delta self-heals.

Who a datagram is from
----------------------
Every inbound datagram is one of three things, and the console spells all
three identically — same address, same type tag, same float:

1. the answer to a GET we just sent (a read-back, or discovery);
2. the answer to a GET we sent *before* we wrote to that leaf — the connect
   sweep has ~240 of these in flight for five seconds after ``connect()``;
3. another operator's change, pushed to us because we hold ``/xremote``.

The first two are told apart by *time*: :class:`_ReplyWaiter` (#73) resolves
a read-back only from a datagram that arrived after that read-back's own GET
reached the wire. The second and third are told apart by *generation*:
:class:`_IssuedGet` records what the desk had been told when each GET went
out, so a reply that cannot reflect a write the operator has already
committed to is recognisable as our own stale echo and dropped. Anything the
adapter has nothing outstanding to explain is case 3, and lands CONFIRMED —
which is what makes a second operator on the desk work at all.

Getting this wrong in either direction is a real fault: believe too much and
the connect sweep rolls an operator's mute back at CONFIRMED confidence,
believe too little and the mirror silently stops tracking everyone else.

Safety
------
Every outbound frame is built by :meth:`X32Adapter._frame`, and that function
runs the deny list *before* it encodes. This is deliberately stricter than the
contract requires — :meth:`AudioConsole.send_raw` is the only path ``base``
filters — because the frames layer is where a builder either exists or does
not, and a rule that only guards the escape hatch is a rule the adapter's own
code can walk around. ``/-prefs/ip/*``, ``/-usercfg/*``, ``/-stat/lock``,
``/showdump`` and the destructive ``/-action/*`` verbs have no builder here
*and* are refused at the choke point.

What is deliberately not implemented in phase 1, and why
--------------------------------------------------------
* **Preamp gain and phantom power.** The leaves are ``/headamp/NNN/gain`` and
  ``/headamp/NNN/phantom``, and reaching the right headamp from a channel
  means resolving ``/ch/XX/config/source`` through a source→headamp table
  that differs by fitted card. Guessing it puts +48 V somewhere nobody asked
  for. ``PREAMP_GAIN`` and ``PHANTOM`` are therefore absent from
  :meth:`capabilities`, so ``set_gain``/``set_phantom`` raise rather than
  writing to a plausible wrong address.
* **Scene names and scene store.** Reading the show file needs ``/node``
  sweeps this adapter does not do yet; ``/-action/savescene`` overwrites what
  the church already had. ``SCENE_RECALL`` is present; ``SCENE_NAMES`` and
  ``SCENE_STORE`` are not.
* **Mute groups, automix, RTA, the ``/node`` text dialect.** Out of phase-1
  surface.

Hardware verification is still owed on four points; see
:data:`HARDWARE_QUESTIONS`. Contact: admin@productionaio.com.
"""

from __future__ import annotations

import abc
import asyncio
import time
from collections import deque
from typing import Any, Awaitable, Callable, Dict, List, Optional, Tuple, Union

from .base import (
    AudioConsole,
    ConsoleError,
    ConsoleUnreachable,
    DeviceInfo,
    Dynamics,
    DenyRule,
    EQBand,
    MINUS_INF,
    MeterFrame,
    MonitorBusConfig,
    MonitorPlan,
    MonitorStep,
    Send,
    SubscriptionHandle,
    Tap,
    Target,
    WriteOp,
    WriteReceipt,
    WriteRejected,
    clamp_db,
)
from .capabilities import Capabilities, Capability
from .frames import x32_values as values
from .frames.x32_meters import (
    MeterBlobError,
    PACKED_BANKS,
    bank_from_address,
    parse_meter_blob,
)
from .frames.x32_osc import (
    X32_PORT,
    AddressError,
    OscDecodeError,
    OscMessage,
    UnknownParameterError,
    WireValueError,
    decode,
    dyn_ratio_index,
    dyn_ratio_value,
    encode,
    encode_get,
    meters_request,
    mute_to_wire,
    output_address,
    output_pos_index,
    output_src_for_bus,
    output_src_index,
    param_type,
    send_tap_address,
    send_tap_index,
    strip_address,
    tap_pair_for_bus,
    validate_param_value,
    wire_to_mute,
    xremote,
)

__all__ = [
    "MIN_SEND_INTERVAL_S",
    "XREMOTE_INTERVAL_S",
    "XREMOTE_EXPIRY_S",
    "METER_REARM_S",
    "GET_REPLY_WINDOW_S",
    "MINIMUM_FIRMWARE",
    "X32_DENY_RULES",
    "HARDWARE_QUESTIONS",
    "FirmwareTooOld",
    "X32Transport",
    "UdpX32Transport",
    "X32Adapter",
]


# =====================================================================
#  Wire budget and timings
# =====================================================================

#: Floor on the gap between two datagrams. ``behringer-mixer``'s 20 ms
#: inter-command default is the community's answer to a console that drops
#: what it cannot buffer and says nothing. Constructor values below this are
#: raised to it — a caller cannot opt out of the budget, only be slower.
MIN_SEND_INTERVAL_S = 0.020

#: ``/xremote`` renewal cadence: half the expiry, so one lost datagram on an
#: unacknowledged protocol costs nothing.
XREMOTE_INTERVAL_S = 5.0
#: …and the expiry itself, quoted from the reference.
XREMOTE_EXPIRY_S = 10.0

#: ``/meters`` subscriptions last 10 s; re-arm at 8 to leave slack for a loss.
METER_REARM_S = 8.0

#: Firmware below this is refused outright. The protocol surface this adapter
#: was written against is the FW-4.06 reference; 3.x moves leaves the address
#: builder assumes, and the console's answer to a moved leaf is silence.
MINIMUM_FIRMWARE: Tuple[int, int] = (4, 0)

#: How long a tier-3 read-back waits before giving up and reporting the write
#: as accepted-but-unverified. Short: the REP loop is behind this.
READ_BACK_TIMEOUT_S = 0.5

#: How long an issued GET stays credited with the reply it is owed. A
#: datagram arriving inside this window may be that reply; one arriving after
#: it is treated as unsolicited news from the desk. Deliberately longer than
#: :data:`READ_BACK_TIMEOUT_S`, which bounds how long *we* are willing to
#: wait: a sweep GET's reply queues behind ~240 others in the console's
#: output and can lag well past the point a read-back has given up, and
#: crediting it late is strictly safer than mistaking it for another
#: operator's change.
GET_REPLY_WINDOW_S = 2.0

#: Connect-time ``/info`` wait.
INFO_TIMEOUT_S = 2.0

#: Reconnect backoff, in seconds, then the last value repeats.
RECONNECT_BACKOFF_S: Tuple[float, ...] = (0.5, 1.0, 2.0, 4.0, 8.0, 15.0, 30.0)

#: Still owed on hardware. Printed by :meth:`X32Adapter.hardware_questions`
#: and reproduced in the PR body so they are tracked rather than forgotten.
HARDWARE_QUESTIONS: Tuple[str, ...] = (
    "Does /meters take its bank argument with a leading slash? The "
    "reference's hex dump has one; its prose does not. We send it with.",
    "Is the meter blob's inner int32 a float count or a byte length? The "
    "reference documents it both ways and both examples happen to be 20.",
    "Are the /outputs/*/src indices what OUTPUT_SRC_NAMES derives? The list "
    "is prose; only the [0…76] ceiling corroborates the expansion.",
    "What actually happens to a fifth /xremote client under contention — "
    "does the desk refuse, or accept and starve us?",
    "Does /-action/goscene 0 recall the slot the surface calls Scene 1? The "
    "reference gives the wire range as 0-99 and says nothing about the "
    "surface numbering. We send scene-1.",
)


# =====================================================================
#  Safety — tier 1's backstop (design doc §9)
# =====================================================================

#: Frames this adapter must never emit. None of these has a builder here; the
#: list is the hard filter on :meth:`X32Adapter._frame`, which every outbound
#: datagram passes through, and on ``send_raw``.
#:
#: ``/-action/reboot`` and ``/-action/wipe`` do **not** appear in the FW-4.06
#: node list — the destructive verbs that do are ``initall``, ``initshow``,
#: ``initlib``, ``setip``, ``formatcard`` and ``delsession``. Both spellings
#: are denied anyway: a rule against an address the firmware does not answer
#: costs nothing, and the next firmware may answer it.
X32_DENY_RULES: Tuple[DenyRule, ...] = (
    DenyRule(
        name="x32_prefs_ip",
        reason="the reference's own note reads 'Use with Caution!' — a "
               "malformed write bricks network access until someone walks to "
               "the desk",
        address_prefix="/-prefs/ip/",
    ),
    DenyRule(
        name="x32_usercfg",
        reason="persistent surface configuration — custom layers, assignable "
               "banks and user buttons. Rewriting the desk the volunteers "
               "learned, remotely and without undo, is not ours to do",
        address_prefix="/-usercfg/",
    ),
    DenyRule(
        name="x32_stat_lock",
        reason="undocumented semantics; locking a desk remotely is "
               "unrecoverable from where the operator is sitting",
        address_prefix="/-stat/lock",
    ),
    DenyRule(
        name="x32_showdump",
        reason="overruns the console's UDP buffer and loses data silently",
        address_prefix="/showdump",
    ),
    DenyRule(
        name="x32_action_reboot",
        reason="restarts the console mid-service. Not in the FW-4.06 node "
               "list; denied so a firmware that adds it cannot surprise us",
        address_prefix="/-action/reboot",
    ),
    DenyRule(
        name="x32_action_wipe",
        reason="destroys desk state. Not in the FW-4.06 node list; denied so "
               "a firmware that adds it cannot surprise us",
        address_prefix="/-action/wipe",
    ),
    DenyRule(
        name="x32_action_initall",
        reason="factory-resets the whole desk — the real spelling of 'wipe', "
               "and it is one datagram",
        address_prefix="/-action/initall",
    ),
    DenyRule(
        name="x32_action_initshow",
        reason="clears the loaded show, taking every scene the church built "
               "with it",
        address_prefix="/-action/initshow",
    ),
    DenyRule(
        name="x32_action_initlib",
        reason="clears the channel/effect libraries the church built",
        address_prefix="/-action/initlib",
    ),
    DenyRule(
        name="x32_action_setip",
        reason="changes the console's address from under our own socket",
        address_prefix="/-action/setip",
    ),
    DenyRule(
        name="x32_action_formatcard",
        reason="formats the USB recording media, mid-recording included",
        address_prefix="/-action/formatcard",
    ),
    DenyRule(
        name="x32_action_delsession",
        reason="deletes a recorded session off the card",
        address_prefix="/-action/delsession",
    ),
)


class FirmwareTooOld(ConsoleError):
    """The desk answered ``/info`` with a firmware this adapter will not drive.

    Refused at connect rather than degraded, because the failure mode of an
    address that moved between firmwares is silence, not an error — the write
    is accepted by the socket and applied by nothing.
    """

    def __init__(self, found: str, minimum: Tuple[int, int], model: str = ""):
        self.found = found
        self.minimum = minimum
        self.model = model
        super().__init__(
            f"{model or 'X32'} reports firmware {found or 'unknown'}; this "
            f"adapter requires {minimum[0]}.{minimum[1]} or newer — the "
            f"address surface it was written against is the FW-4.06 reference"
        )


# =====================================================================
#  Transport
# =====================================================================

class X32Transport(abc.ABC):
    """The socket, and the only thing under the adapter that owns one.

    Split out so the whole adapter — pacer, keepalive, read-back, reconnect,
    meter decode — is testable against an in-process double with no port
    binding and no real time. That is the layer the reconciliation review
    called "the only way to test our subscription/keepalive/reconnect logic
    in CI".
    """

    @abc.abstractmethod
    async def open(self, on_datagram: Callable[[bytes], None],
                   on_lost: Callable[[Optional[BaseException]], None]) -> None:
        """Bind and start delivering datagrams to `on_datagram`."""

    @abc.abstractmethod
    def send(self, data: bytes) -> None:
        """Put one datagram on the wire. Raises if the transport is closed."""

    @abc.abstractmethod
    async def close(self) -> None:
        """Close. Must not raise on an already-closed transport."""

    @property
    @abc.abstractmethod
    def is_open(self) -> bool:
        ...


class _UdpProtocol(asyncio.DatagramProtocol):
    def __init__(self, on_datagram: Callable[[bytes], None],
                 on_lost: Callable[[Optional[BaseException]], None]) -> None:
        self._on_datagram = on_datagram
        self._on_lost = on_lost

    def datagram_received(self, data: bytes, addr: Any) -> None:
        self._on_datagram(data)

    def error_received(self, exc: Exception) -> None:
        # ICMP port-unreachable arrives here. It means the desk is gone or
        # the address is wrong; either way the subscription is dead.
        self._on_lost(exc)

    def connection_lost(self, exc: Optional[BaseException]) -> None:
        self._on_lost(exc)


class UdpX32Transport(X32Transport):
    """Real UDP to the console's fixed port 10023."""

    def __init__(self, host: str, port: int = X32_PORT) -> None:
        self.host = host
        self.port = int(port)
        self._transport: Optional[asyncio.DatagramTransport] = None

    async def open(self, on_datagram: Callable[[bytes], None],
                   on_lost: Callable[[Optional[BaseException]], None]) -> None:
        loop = asyncio.get_running_loop()
        transport, _protocol = await loop.create_datagram_endpoint(
            lambda: _UdpProtocol(on_datagram, on_lost),
            remote_addr=(self.host, self.port),
        )
        self._transport = transport

    def send(self, data: bytes) -> None:
        transport = self._transport
        if transport is None or transport.is_closing():
            raise ConsoleUnreachable(
                f"X32 transport to {self.host}:{self.port} is closed")
        transport.sendto(data)

    async def close(self) -> None:
        transport, self._transport = self._transport, None
        if transport is not None:
            transport.close()

    @property
    def is_open(self) -> bool:
        return self._transport is not None and not self._transport.is_closing()

    def __repr__(self) -> str:  # pragma: no cover - diagnostics only
        return f"<UdpX32Transport {self.host}:{self.port}>"


# =====================================================================
#  Model, address and enum tables
# =====================================================================

#: ``/info``'s third string → (vendor, human model). Every member of the
#: family shares one 32-channel DSP address space; what differs is the
#: *physical* I/O behind it, which is why a write to an output a Producer does
#: not have succeeds and does nothing. Capability gating never comes from a
#: write returning.
MODEL_NAMES: Dict[str, Tuple[str, str]] = {
    "X32": ("Behringer", "X32"),
    "X32C": ("Behringer", "X32 Compact"),
    "X32P": ("Behringer", "X32 Producer"),
    "X32RACK": ("Behringer", "X32 Rack"),
    "X32CORE": ("Behringer", "X32 Core"),
    "M32": ("Midas", "M32"),
    "M32C": ("Midas", "M32C"),
    "M32R": ("Midas", "M32R"),
}

#: Models whose physical output count is smaller than the address space.
#: Named so :meth:`X32Adapter.plan_monitor_source` can warn rather than
#: silently patching a monitor feed to a socket that is not fitted.
LIMITED_OUTPUT_MODELS = frozenset({"X32P", "X32CORE"})

#: Normalized :class:`Target` kind → X32 node name.
NODE_FOR_KIND: Dict[str, str] = {
    "ch": "ch",
    "aux": "auxin",
    "fxret": "fxrtn",
    "bus": "bus",
    "mtx": "mtx",
    "dca": "dca",
}

#: How many EQ bands each node carries. Channels get four, buses six.
EQ_BANDS: Dict[str, int] = {
    "ch": 4, "auxin": 4, "fxrtn": 4, "bus": 6, "mtx": 6, "main": 6,
}

#: ``eq/[n]/type`` — ``enum int [0…5]``, quoted.
EQ_TYPE_NAMES: Tuple[str, ...] = ("LCut", "LShv", "PEQ", "VEQ", "HShv", "HCut")

#: Normalized band-type name (:class:`~modules.audio.base.EQBand.type`) → the
#: X32 label. Anything unmapped falls back to ``PEQ`` rather than guessing an
#: index, and the receipt says so.
EQ_TYPE_ALIASES: Dict[str, str] = {
    "lcut": "LCut", "hpf": "LCut", "highpass": "LCut",
    "lshv": "LShv", "lowshelf": "LShv", "low_shelf": "LShv",
    "peq": "PEQ", "bell": "PEQ", "parametric": "PEQ",
    "veq": "VEQ", "vintage": "VEQ",
    "hshv": "HShv", "highshelf": "HShv", "high_shelf": "HShv",
    "hcut": "HCut", "lpf": "HCut", "lowpass": "HCut",
}

#: Friendly meter-bank name → the console's bank number. The descriptions
#: behind these live in :data:`~modules.audio.frames.x32_meters.BANK_DESCRIPTIONS`.
BANK_ALIASES: Dict[str, int] = {
    "meters": 0, "overview": 0,
    "ch": 1, "channel": 1, "channels": 1, "input": 1,
    "mix": 2, "bus": 2, "mixbus": 2,
    "aux": 3, "fx": 3,
    "inout": 4, "in-out": 4, "io": 4,
    "surface": 5, "vu": 5,
    "strip": 6,
    "sends": 7, "bussends": 7,
    "matrix": 8, "mtxsends": 8,
    "monitor": 11, "solo": 11,
    "recorder": 12, "rec": 12,
}

#: The destinations :meth:`X32Adapter._plan_monitor_source` knows how to
#: patch, mapped to their ``/outputs`` section. Anything else produces an
#: unsupported plan with a reason, never a guess.
MONITOR_DESTINATIONS: Dict[str, str] = {
    "analog_out": "main",
    "xlr": "main",
    "aux_out": "aux",
    "aes": "aes",
    "usb": "rec",
    "rec": "rec",
    "p16": "p16",
    "ultranet": "p16",
}

#: Addresses that carry no parameter type because they are not parameters.
#: Everything else must survive :func:`validate_param_value` before it is
#: encoded — that guard is the whole reason PR #62's EQ/gate/dyn family could
#: not be carried across.
UNTYPED_PREFIXES: Tuple[str, ...] = (
    "/xremote", "/info", "/status", "/xinfo", "/meters", "/node",
    "/-action/goscene",
)


def _worst_case_quantisation_db(steps: int) -> float:
    """Widest half-gap between adjacent detents, across the whole scale.

    :meth:`AudioConsole.fader_quantisation_db` takes a target and no dB
    value, so it has to answer for the whole range — and the range is not
    uniform: the four segments meet at 0.0625, 0.25 and 0.5 and the gap
    triples across the lowest join. Taken near unity the tolerance would be
    0.02 dB and a verification pass would start rejecting writes that in fact
    landed, everywhere below −60.
    """
    divisor = steps - 1
    widest = 0.0
    for i in range(1, divisor):
        gap = values.level_to_db((i + 1) / divisor) - values.level_to_db(i / divisor)
        if gap > widest:
            widest = gap
    return widest / 2.0


#: 0.235 dB on a 1024-step fader…
FADER_QUANTISATION_DB = _worst_case_quantisation_db(values.LEVEL_STEPS_FADER)
#: …and 1.5 dB on a 161-step send. Six and a half times coarser, which is the
#: whole reason the two scales never share a converter.
SEND_QUANTISATION_DB = _worst_case_quantisation_db(values.LEVEL_STEPS_SEND)


async def _default_sleep(seconds: float) -> None:
    await asyncio.sleep(seconds)


#: One entry in a send lane: the frame, the hook to run once it is on the
#: wire, and the leaf it writes (``None`` when it writes nothing).
_QueuedFrame = Tuple[bytes, Optional[Callable[[], None]], Optional[str]]


def _write_address_of(frame: bytes) -> Optional[str]:
    """The leaf a frame writes, or ``None`` if the frame is not a write.

    The console's own rule, read straight off the wire: a datagram carrying
    arguments is a write, one carrying none is a bare-address GET. Every
    outbound frame is classified here rather than at the twelve places that
    build one, so raw passthrough bytes are classified on the same terms as
    an adapter-built fader move.

    Only the leading null-terminated address is read — the arguments are
    never decoded, because whether there *are* any is the entire question.
    """
    end = frame.find(b"\x00")
    if end <= 0:
        return None
    padded = end + 1
    while padded % 4:
        padded += 1
    if len(frame) <= padded:
        return None                     # address and nothing else — a GET
    try:
        return frame[:end].decode("ascii")
    except UnicodeDecodeError:          # pragma: no cover - encode rejects these
        return None


class _ReplyWaiter:
    """One awaited GET, and the reply it is allowed to accept.

    OSC over UDP carries no request id, so the only correlation available is
    time: a reply may answer *our* GET only if it arrived after that GET was
    actually put on the wire. ``armed`` is what records that, and the pacer
    sets it in the same synchronous breath as :meth:`X32Transport.send` — not
    on a later turn of the loop, which would let the reply overtake the arming
    and strand the future until it timed out.

    Without this, any datagram at the address resolved the oldest waiter, so a
    reply to the connect-time reconcile sweep — a GET issued *before* the write
    the read-back is verifying — satisfied the read-back and confirmed the
    pre-write value. That is the ``set_mute(False)`` → ``get_mute() is True``
    defect: a read-back that verified a stale reading as CONFIRMED.
    """

    __slots__ = ("future", "armed")

    def __init__(self, future: "asyncio.Future") -> None:
        self.future = future
        self.armed = False

    def arm(self) -> None:
        """Called by the pacer once this waiter's GET has reached the wire."""
        self.armed = True

    def claims(self) -> bool:
        """True if this waiter may take the datagram now being dispatched."""
        return self.armed and not self.future.done()


class _IssuedGet:
    """One GET on the wire, and the state of the leaf when it went out.

    :class:`_ReplyWaiter` settled *which request* a datagram answers. This
    settles *whether the answer is still true*, which is a different
    question and the one the connect sweep gets wrong.

    ``generation`` is the leaf's write counter at the instant the GET reached
    the transport. If the leaf has been written since — its generation has
    moved on — then whatever the desk is about to say describes the value we
    replaced, not the one we set. That reply is byte-identical to another
    operator's ``/xremote`` delta, so nothing on the wire can separate them;
    the generation is the only witness that we asked the question before we
    changed the answer.

    ``expires_at`` bounds the credit. UDP loses replies, and a GET still
    owed an answer that will never come must not suppress its leaf forever.
    """

    __slots__ = ("generation", "expires_at", "waiter")

    def __init__(self, generation: int, expires_at: float,
                 waiter: Optional[_ReplyWaiter]) -> None:
        self.generation = generation
        self.expires_at = expires_at
        #: ``None`` for the connect sweep and the staggered reconcile, which
        #: fire GETs nobody awaits — their replies exist only to feed the
        #: mirror, and they are exactly the ones that revert a write.
        self.waiter = waiter


# =====================================================================
#  The adapter
# =====================================================================

class X32Adapter(AudioConsole):
    """Behringer X32 / Midas M32 over OSC/UDP 10023.

    Construct it with an endpoint and hand it to
    :class:`~modules.audio.runtime.SyncConsole`::

        console = X32Adapter(endpoint="10.0.7.42:10023", broker=BROKER)

    Everything below the contract — pacing, subscription renewal, read-back,
    reconnect, meter decode — is this class's problem and none of the
    caller's.
    """

    #: What this *adapter* can drive, not what the desk has. See the module
    #: docstring for the three deliberate absences.
    CAPABILITIES: Capabilities = frozenset({
        Capability.FADER,
        Capability.MUTE,
        Capability.PAN,
        Capability.SEND,
        Capability.SEND_TAP,
        Capability.EQ,
        Capability.PEQ,
        Capability.COMP,
        Capability.GATE,
        Capability.DCA,
        Capability.DCA_LEVEL,
        Capability.DCA_MUTE,
        Capability.MATRIX,
        Capability.CHANNEL_NAMES,
        Capability.SCENE_RECALL,
        Capability.METERS,
        Capability.MONITOR_BUS,
        Capability.MONITOR_BUS_ROUTING,
    })

    def __init__(self, *, name: str = "x32",
                 endpoint: Optional[str] = None,
                 transport_factory: Optional[Callable[[str, int], X32Transport]] = None,
                 min_send_interval: float = MIN_SEND_INTERVAL_S,
                 sleep_fn: Callable[[float], Awaitable[None]] = _default_sleep,
                 timer_sleep_fn: Optional[Callable[[float], Awaitable[None]]] = None,
                 pace_clock: Callable[[], float] = time.monotonic,
                 auto_reconnect: bool = True,
                 require_firmware: bool = True,
                 refresh_slice: int = 48,
                 **kwargs: Any) -> None:
        super().__init__(name=name, endpoint=endpoint, **kwargs)
        self.host, self.port = self._parse_endpoint(endpoint)
        self._transport_factory = transport_factory or UdpX32Transport
        self._transport: Optional[X32Transport] = None

        # The pacer's floor is not negotiable downward: a caller may be slower
        # than the wire budget, never faster. This is the constructor half of
        # the guarantee; the queue drain is the other half.
        self._min_send_interval = max(float(min_send_interval), MIN_SEND_INTERVAL_S)
        self._sleep = sleep_fn
        # Deliberately *not* falling back to ``sleep_fn``: a test that makes
        # the 20 ms pacer instant must not thereby turn the 5 s keepalive into
        # an unbounded loop. The two are injected separately because they are
        # waiting for different things.
        self._timer_sleep = timer_sleep_fn or _default_sleep
        self._pace_clock = pace_clock
        self._auto_reconnect = bool(auto_reconnect)
        self._require_firmware = bool(require_firmware)
        self._refresh_slice = max(1, int(refresh_slice))

        # Two lanes, one pacer. An operator's mute must not queue behind a
        # 250-datagram reconcile sweep — at the wire budget that is five
        # seconds, which is five seconds of a hot mic.
        # Each entry is (frame, on_sent, write_address). ``on_sent`` is the
        # hook a GET uses to learn it is genuinely on the wire;
        # ``write_address`` is the leaf a write frame changes, and is what
        # the pacer bumps a generation for. Both are ``None`` for the frames
        # that are neither — ``/xremote``, a meter re-arm.
        self._urgent: "deque[_QueuedFrame]" = deque()
        self._bulk: "deque[_QueuedFrame]" = deque()
        self._wake: Optional[asyncio.Event] = None
        self._last_send_at = float("-inf")
        self._tasks: Dict[str, "asyncio.Task"] = {}
        self._pending: Dict[str, List[_ReplyWaiter]] = {}
        # Per-leaf write counters and the GETs currently owed a reply.
        # Together these are what tells our own stale sweep reply apart from
        # another operator's delta — see :class:`_IssuedGet`.
        #
        # Two counters because a write has two moments and they are not the
        # same instant. ``_generation`` counts writes the operator has
        # *committed to* — the mirror went OPTIMISTIC the moment the frame was
        # queued, and that value is the one a reply must not silently undo.
        # ``_wire_generation`` counts writes the desk has actually *received*,
        # which bounds what any reply can possibly be reporting.
        self._generation: Dict[str, int] = {}
        self._wire_generation: Dict[str, int] = {}
        self._inflight: Dict[str, List[_IssuedGet]] = {}
        self._meter_subs: Dict[int, Tuple[Tuple[int, ...], float,
                                          Callable[[MeterFrame], None]]] = {}
        self._closing = False
        self._decode_failures = 0
        self._decode_warned = False

        #: Diagnostics the conformance suite and the quirk tests read.
        self.connect_calls = 0
        self.disconnect_calls = 0
        self.reconnect_attempts = 0
        self.sent_frames: List[bytes] = []
        #: Replies dropped because our own write overtook the GET that asked
        #: for them. Non-zero means the sweep tried to revert somebody.
        self.stale_replies_dropped = 0

    # ── identity ────────────────────────────────────────────────────
    @staticmethod
    def _parse_endpoint(endpoint: Optional[str]) -> Tuple[str, int]:
        """``"10.0.7.42:10023"`` → ``("10.0.7.42", 10023)``. Port is optional.

        The X32 does not let you move its OSC port, so a missing one is not a
        guess — it is the only value it can have.
        """
        if not endpoint:
            return ("", X32_PORT)
        text = str(endpoint).strip()
        if ":" not in text:
            return (text, X32_PORT)
        host, _, port = text.rpartition(":")
        try:
            return (host, int(port))
        except ValueError:
            raise ValueError(f"cannot parse X32 endpoint {endpoint!r}") from None

    @property
    def broker_key(self) -> str:
        """One adapter per desk. The X32 has four ``/xremote`` slots and
        X32-Edit plus a volunteer's tablet already want two of them."""
        if self.host:
            return f"X32Adapter@{self.host}:{self.port}"
        return super().broker_key

    def capabilities(self) -> Capabilities:
        return self.CAPABILITIES

    def deny_list(self) -> Tuple[DenyRule, ...]:
        return X32_DENY_RULES

    def hardware_questions(self) -> Tuple[str, ...]:
        """What is still owed on a real desk. Surfaced in the install UI."""
        return HARDWARE_QUESTIONS

    def fader_quantisation_db(self, target: Target) -> float:
        """Worst-case dB error a read-back may show — 0.235 dB on any fader.

        Sends are six and a half times coarser, but sends do not come through
        here: :meth:`AudioConsole._write` only consults this for ``kind ==
        "fader"``.
        """
        return FADER_QUANTISATION_DB

    def __repr__(self) -> str:  # pragma: no cover - diagnostics only
        state = "connected" if self._connected else "disconnected"
        return f"<X32Adapter {self.name} {self.host}:{self.port} {state}>"

    # =================================================================
    #  Frame construction — the deny-list choke point
    # =================================================================
    def _check_denied(self, address: str) -> None:
        rule = self.is_denied(address)
        if rule is not None:
            raise WriteRejected(
                f"denied by rule {rule.name}: {rule.reason}", rule=rule)

    @staticmethod
    def _is_untyped(address: str) -> bool:
        return any(address.startswith(p) for p in UNTYPED_PREFIXES)

    def _frame(self, address: str, *args: Any, typed: bool = True) -> bytes:
        """Build one outbound datagram. **Every** send goes through here.

        Three guards, in the order they matter:

        1. the deny list, before anything is encoded — this is stricter than
           the contract asks for, which only filters ``send_raw``, because a
           rule the adapter's own code can walk around is not a rule;
        2. :func:`validate_param_value`, so engineering units cannot reach a
           normalized leaf and an enum cannot arrive as a float;
        3. :func:`param_type`, so a leaf the reference does not document —
           ``dyn/gain`` above all — raises instead of going quietly onto a
           wire that answers wrong addresses with silence.
        """
        self._check_denied(address)
        if typed and not self._is_untyped(address):
            if len(args) != 1:
                raise WriteRejected(
                    f"{address}: a typed parameter write carries exactly one "
                    f"value, got {len(args)}")
            args = (validate_param_value(address, args[0]),)
        return encode(address, *args)

    def _get_frame(self, address: str) -> bytes:
        """The bare-address GET form, with the same guards a write gets."""
        self._check_denied(address)
        if not self._is_untyped(address):
            param_type(address)          # raises on a leaf that does not exist
        return encode_get(address)

    # =================================================================
    #  Transport plumbing and the send pacer
    # =================================================================
    def _transmit(self, frame: bytes, bulk: bool = False,
                  on_sent: Optional[Callable[[], None]] = None) -> None:
        """Hand a built frame to the pacer. Never blocks, never sends inline.

        ``bulk=True`` is for reconcile sweeps — everything an operator or a
        read-back is waiting on goes in the urgent lane and overtakes them.

        ``on_sent`` runs synchronously the instant the frame leaves for the
        transport, and never if it does not. A read-back uses it to arm its
        waiter, which is the difference between correlating a reply to a
        request and taking whichever datagram happens to land first.

        A write's leaf is classified here, once, for both generations: the
        leaf's own is bumped now, because queueing is when the mirror took
        the operator's value; the wire generation is bumped by the pacer,
        because that is when the desk got it. Keeping them apart is the whole
        fix — queue order is not send order (the urgent lane overtakes the
        bulk one, and the pacer may already be holding a popped sweep GET),
        and a reply landing between the two moments is exactly the datagram
        that used to revert the write.
        """
        wake = self._wake
        if wake is None:
            raise ConsoleUnreachable(f"{self.name} has no open transport")
        write_address = _write_address_of(frame)
        if write_address is not None:
            self._bump_generation(write_address)
        (self._bulk if bulk else self._urgent).append(
            (frame, on_sent, write_address))
        wake.set()

    async def _next_frame(self) -> _QueuedFrame:
        """Urgent lane first, then bulk, then wait. Single consumer by design."""
        while True:
            if self._urgent:
                return self._urgent.popleft()
            if self._bulk:
                return self._bulk.popleft()
            wake = self._wake
            if wake is None:
                raise ConsoleUnreachable(f"{self.name} has no open transport")
            wake.clear()
            await wake.wait()

    async def _pacer_loop(self) -> None:
        """Drain the send lanes, never faster than the wire budget.

        The console's UDP receive buffer drops what it cannot keep up with and
        reports nothing, so an unpaced burst is not merely rude — it is a set
        of commands that were accepted by the socket and applied by nobody.
        """
        while True:
            frame, on_sent, write_address = await self._next_frame()
            gap = self._pace_clock() - self._last_send_at
            if gap < self._min_send_interval:
                await self._sleep(self._min_send_interval - gap)
            self._last_send_at = self._pace_clock()
            transport = self._transport
            if transport is None:
                continue
            try:
                transport.send(frame)
                self.sent_frames.append(frame)
                if write_address is not None:
                    # The desk has the new value as of this line, so a GET
                    # issued from here on can legitimately report it.
                    self._bump_wire_generation(write_address)
                if on_sent is not None:
                    # Synchronous, and after the send: a reply cannot be
                    # dispatched before this returns, so a waiter is never
                    # armed too late to claim its own answer, and never
                    # stamped with a generation older than its own request.
                    on_sent()
            except Exception as exc:            # pragma: no cover - see below
                # A send error on a datagram socket means the desk is gone;
                # there is nothing to retry against and nothing to raise to.
                self._handle_connection_lost(exc)
                return

    async def _keepalive_loop(self) -> None:
        """Renew ``/xremote`` at half its expiry, forever.

        Re-subscribe, not renew: the console has no notion of extending an
        existing registration, and at ``XREMOTE_EXPIRY_S`` one lost datagram
        on an unacknowledged protocol would cost the rest of the cycle.
        """
        while True:
            await self._timer_sleep(XREMOTE_INTERVAL_S)
            try:
                self._transmit(xremote())
            except ConsoleUnreachable:
                return

    async def _meter_rearm_loop(self) -> None:
        """Re-arm every live meter subscription before the 10 s window closes.

        ``/meters`` is a subscription, not a request. PR #62 polled a bare
        ``/meters/1`` GET at 20 Hz, which is a different address shape and at
        best re-arms a subscription two hundred times a second.
        """
        while True:
            await self._timer_sleep(METER_REARM_S)
            if not self._meter_subs:
                continue
            for banks, rate_hz, _cb in list(self._meter_subs.values()):
                for bank in banks:
                    try:
                        self._transmit(self._meters_frame(bank, rate_hz))
                    except ConsoleUnreachable:
                        return

    def _spawn(self, key: str, coro: Awaitable[None]) -> None:
        task = asyncio.ensure_future(coro)
        self._tasks[key] = task

    async def _cancel(self, key: str) -> None:
        task = self._tasks.pop(key, None)
        if task is None:
            return
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass

    async def _cancel_all(self) -> None:
        for key in list(self._tasks):
            await self._cancel(key)

    # ── lifecycle ───────────────────────────────────────────────────
    async def _transport_connect(self, timeout: float) -> DeviceInfo:
        """Open the socket, subscribe, and refuse a firmware we cannot drive."""
        self.connect_calls += 1
        self._closing = False
        self._urgent.clear()
        self._bulk.clear()
        self._wake = asyncio.Event()
        self._last_send_at = float("-inf")

        transport = self._transport_factory(self.host, self.port)
        await transport.open(self._on_datagram, self._handle_connection_lost)
        self._transport = transport
        self._spawn("pacer", self._pacer_loop())

        info = await self._discover(timeout)

        # /xremote first, then the timers: a subscription that starts five
        # seconds after connect is five seconds of a desk moving under us.
        self._transmit(xremote())
        self._spawn("keepalive", self._keepalive_loop())
        self._spawn("meters", self._meter_rearm_loop())
        return info

    async def _discover(self, timeout: float) -> DeviceInfo:
        reply = await self._get("/info", timeout=min(timeout, INFO_TIMEOUT_S))
        if reply is None:
            await self._shutdown_transport()
            raise ConsoleUnreachable(
                f"{self.host or self.name}:{self.port} did not answer /info "
                f"within {min(timeout, INFO_TIMEOUT_S)}s — wrong address, "
                f"firewalled, or the desk is off"
            )
        info = self._device_info_from(reply)
        if self._require_firmware and not self._firmware_ok(info.firmware):
            await self._shutdown_transport()
            raise FirmwareTooOld(info.firmware, MINIMUM_FIRMWARE, info.model)
        return info

    @staticmethod
    def _device_info_from(reply: OscMessage) -> DeviceInfo:
        """``/info ,ssss "V2.05" "osc-server" "X32" "4.06"`` → :class:`DeviceInfo`.

        The whole family shares one 32-channel address space; only the fitted
        I/O differs, and that difference is never discoverable from a write
        returning.
        """
        args = [str(a) for a in reply.args]
        server_version = args[0] if len(args) > 0 else ""
        server_name = args[1] if len(args) > 1 else ""
        raw_model = args[2] if len(args) > 2 else ""
        firmware = args[3] if len(args) > 3 else ""
        vendor, model = MODEL_NAMES.get(
            raw_model.upper(), ("Behringer", raw_model or "X32"))
        return DeviceInfo(
            model=model, vendor=vendor, firmware=firmware,
            serial=server_name,
            channels=32, buses=16, matrices=6, dcas=8,
            raw={"server_version": server_version, "server_name": server_name,
                 "model_code": raw_model, "firmware": firmware},
        )

    @staticmethod
    def _firmware_ok(firmware: str) -> bool:
        """``"4.06"`` passes, ``"2.12"`` does not, ``""`` does not."""
        parts = str(firmware).strip().lstrip("vV").split(".")
        try:
            major = int(parts[0])
            minor = int(parts[1]) if len(parts) > 1 else 0
        except (ValueError, IndexError):
            return False
        return (major, minor) >= MINIMUM_FIRMWARE

    async def _transport_disconnect(self) -> None:
        self.disconnect_calls += 1
        await self._shutdown_transport()

    async def disconnect(self) -> None:
        """Close for good — cancels the reconnect loop as well as the socket.

        Overridden because a connection *loss* leaves ``_connected`` False
        with a reconnect task still running, and the base class's early-return
        for an unconnected console would otherwise leave that task alive.
        """
        self._closing = True
        await self._cancel("reconnect")
        try:
            await super().disconnect()
        finally:
            await self._shutdown_transport()
            self._closing = False

    async def _shutdown_transport(self) -> None:
        """Idempotent teardown of socket, timers and every pending waiter."""
        await self._cancel("pacer")
        await self._cancel("keepalive")
        await self._cancel("meters")
        transport, self._transport = self._transport, None
        if transport is not None:
            await transport.close()
        self._wake = None
        self._urgent.clear()
        self._bulk.clear()
        self._inflight.clear()
        # Records cannot survive — the socket that owed those replies is
        # gone. Generations only ever count up, so they are kept; the wire
        # generation is caught up to the committed one because a queued write
        # that never made it out is a write the desk will never confirm, and
        # leaving the two apart would mark every reply to the *next* connect
        # sweep stale forever and blind those leaves permanently.
        self._wire_generation = dict(self._generation)
        for waiters in list(self._pending.values()):
            for waiter in waiters:
                if not waiter.future.done():
                    waiter.future.cancel()
        self._pending.clear()

    async def _transport_ping(self) -> float:
        """Round trip on ``/status``, in seconds."""
        started = self._pace_clock()
        reply = await self._get("/status", timeout=READ_BACK_TIMEOUT_S)
        if reply is None:
            raise ConsoleUnreachable(f"{self.name} did not answer /status")
        return self._pace_clock() - started

    # ── connection loss and reconnect ───────────────────────────────
    def _handle_connection_lost(self, exc: Optional[BaseException]) -> None:
        """The socket went away. A state transition, not an exception (§8).

        The mirror is demoted rather than cleared: the operator keeps seeing
        the desk they had, every control greyed, which beats an empty surface
        by a distance when the alternative is mid-service.
        """
        if self._closing or not self._connected:
            return
        self._connected = False
        self._mirror.demote_all("connection lost")
        self._emit("console_disconnected", {
            "console": self.name,
            "reason": f"transport lost: {exc}" if exc else "transport lost",
            "reconnecting": self._auto_reconnect,
        })
        if self._auto_reconnect and "reconnect" not in self._tasks:
            self._spawn("reconnect", self._reconnect_loop())

    async def _reconnect_loop(self) -> None:
        """Retry on a bounded backoff until the desk answers ``/info`` again."""
        attempt = 0
        while not self._closing and not self._connected:
            delay = RECONNECT_BACKOFF_S[min(attempt, len(RECONNECT_BACKOFF_S) - 1)]
            await self._timer_sleep(delay)
            if self._closing or self._connected:
                return
            attempt += 1
            self.reconnect_attempts += 1
            try:
                await self._shutdown_transport()
                await self.connect()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._emit("console_reconnect_failed", {
                    "console": self.name, "attempt": attempt, "error": str(exc)})
                continue
            self._emit("console_reconnected",
                       {"console": self.name, "attempts": attempt})
            break
        # Drop our own handle so a later loss can start a fresh loop; a done
        # task left in the table would look like a reconnect already running.
        self._tasks.pop("reconnect", None)

    # =================================================================
    #  Inbound
    # =================================================================
    def _on_datagram(self, data: bytes) -> None:
        """One datagram in. Never raises into the transport."""
        try:
            message = decode(data)
        except OscDecodeError as exc:
            self._decode_failures += 1
            if not self._decode_warned:
                self._decode_warned = True
                print(f"  🎚️  {self.name}: undecodable datagram from the "
                      f"console ({exc}) — further ones counted, not logged",
                      flush=True)
            return
        try:
            self._dispatch_message(message)
        except Exception as exc:                # pragma: no cover - guard only
            print(f"  🎚️  {self.name}: error handling {message.address}: {exc}",
                  flush=True)

    # ── issued-at generations ───────────────────────────────────────
    def _bump_generation(self, address: str) -> int:
        """A write to this leaf has been committed: the mirror now holds a
        value no reply already in flight can be reporting.

        Called when the frame is **queued**, not when it is sent, because
        that is when the operator's value entered the mirror as OPTIMISTIC
        and became the thing that must not be silently undone. A reply
        arriving in the gap between queueing and sending — which is where the
        connect sweep's replies land — is answering a question asked before
        any of this happened.

        GETs deliberately do **not** bump. Reading a leaf does not invalidate
        a reply already on its way back, and a sweep whose every GET staled
        the one before it would drop the whole sweep on the floor.
        """
        generation = self._generation.get(address, 0) + 1
        self._generation[address] = generation
        return generation

    def _bump_wire_generation(self, address: str) -> None:
        """A write to this leaf has actually reached the desk.

        Called by the pacer, at the send, for the same reason #73 arms a
        waiter there: the queue is not the wire, and the urgent lane
        overtakes the bulk one. This is the ceiling on what a GET issued from
        here on can report, and it is what :meth:`_register_get` stamps.
        """
        self._wire_generation[address] = self._wire_generation.get(address, 0) + 1

    def _register_get(self, address: str,
                      waiter: Optional[_ReplyWaiter] = None) -> None:
        """Called by the pacer the instant a GET reaches the transport.

        Same discipline as arming a waiter, and for the same reason: the
        generation has to be sampled when the question was actually asked,
        not when it was queued. A GET that sat behind five seconds of sweep
        is not entitled to the generation it had when it was enqueued.
        """
        record = _IssuedGet(
            generation=self._wire_generation.get(address, 0),
            expires_at=self._pace_clock() + GET_REPLY_WINDOW_S,
            waiter=waiter,
        )
        self._inflight.setdefault(address, []).append(record)

    def _claim_inflight(self, address: str) -> Optional[_IssuedGet]:
        """Which outstanding GET this datagram is answering, if any.

        FIFO, because that is the order the desk was asked and — barring UDP
        reordering — the order it answers. Records share one window and are
        appended in send order, so expiry is monotonic and only the front
        needs checking.

        ``None`` means nothing is outstanding at this leaf, so the datagram
        is unsolicited: another operator moved the fader and the desk pushed
        it to us. Those must keep landing at CONFIRMED, which is the whole
        multi-operator premise of the mirror.

        Two GETs outstanding at one leaf *in the same generation* are still
        matched by arrival order and nothing better is available — UDP has no
        request id, which is the premise of this whole file. That residual is
        harmless because same generation means same value; what mattered, and
        what the generation buys, is that an older GET's reply can no longer
        be handed to a newer one across a write.

        One outstanding GET is spent per datagram, deliberately, so the guard
        cannot turn into "distrust this leaf for a while". The cost is a
        residual: if another operator's delta lands at a leaf while a stale
        GET is still outstanding there, the delta is spent against that
        record and the stale reply behind it is then read as unsolicited. It
        needs a second operator touching the exact leaf we just wrote, inside
        one reply latency, during the connect sweep — and it self-heals on
        the next reconcile slice. Closing it would mean holding stale records
        until they expire, which starves the read-back this file exists to
        make trustworthy.
        """
        records = self._inflight.get(address)
        if not records:
            return None
        now = self._pace_clock()
        while records and records[0].expires_at <= now:
            records.pop(0)
        record = records.pop(0) if records else None
        if not records:
            self._inflight.pop(address, None)
        return record

    def _discard_get(self, address: str, waiter: _ReplyWaiter) -> None:
        """Retire a waiter's record when it gave up rather than got answered.

        Without this a timed-out GET keeps its place in the queue and eats
        the next datagram at the leaf, which is the same swallowing bug one
        level down.
        """
        records = self._inflight.get(address)
        if not records:
            return
        remaining = [r for r in records if r.waiter is not waiter]
        if remaining:
            self._inflight[address] = remaining
        else:
            self._inflight.pop(address, None)

    def _dispatch_message(self, message: OscMessage) -> None:
        address = message.address
        bank = bank_from_address(address)
        if bank is not None:
            self._dispatch_meters(bank, message)
            return
        record = self._claim_inflight(address)
        if record is not None and \
                record.generation < self._generation.get(address, 0):
            # A reply to a GET we issued *before* our own write to this leaf.
            # It reports the value the operator just replaced, and folding it
            # into the mirror would roll that write back — at CONFIRMED, the
            # one confidence the UI does not grey out. ~240 sweep GETs are
            # still draining for five seconds after ``connect()`` returns, so
            # this is every write in that window, mutes included.
            #
            # Dropping rather than demoting: the mirror already holds the
            # operator's value at OPTIMISTIC, and the read-back, the next
            # reconcile slice or the TTL will each resolve it honestly. There
            # is nothing true in this datagram to keep.
            self.stale_replies_dropped += 1
            return
        if record is not None and record.waiter is not None \
                and record.waiter.claims():
            # Its own GET, and nothing has changed the leaf since. Only a
            # waiter whose GET is already on the wire has a record at all,
            # which is what #73 established.
            record.waiter.future.set_result(message)
        self._ingest(message)

    # ── mirror ingest ───────────────────────────────────────────────
    def _ingest(self, message: OscMessage) -> None:
        """Fold a console-originated value into the mirror as CONFIRMED.

        Reached both by ``/xremote`` deltas — which the desk sends for *other*
        clients' changes, never our own — and by GET replies.
        """
        if not message.args:
            return
        resolved = self._path_and_value(message.address, message.args[0])
        if resolved is None:
            return
        path, value = resolved
        self._mirror.set_confirmed(path, value, source=self.name)
        self._emit("console_state", {
            "console": self.name,
            "path": list(path),
            "reading": self._mirror.get(path).to_json(),
        })

    def _path_and_value(self, address: str,
                        raw: Any) -> Optional[Tuple[Tuple[Any, ...], Any]]:
        """X32 address + wire value → mirror path + normalized value.

        Returns ``None`` for anything outside the phase-1 surface rather than
        inventing a path — a mirror entry nothing can read is worse than no
        entry, because the confidence flag makes it look live.
        """
        segments = [s for s in address.strip("/").split("/") if s]
        if not segments:
            return None
        target = self._target_for_segments(segments)
        if target is None:
            return None
        # ``/ch/01/mix/fader`` and ``/main/st/mix/fader`` both leave the
        # strip's own two segments behind; so does ``/dca/1/fader``.
        tail = segments[2:]
        base = target.path

        # /…/config/name
        if tail[:2] == ["config", "name"]:
            return (base + ("name",), str(raw))
        # /dca/N/fader and /dca/N/on
        if segments[0] == "dca" and tail == ["fader"]:
            return (base + ("fader",), self._db_from_level(raw, values.LEVEL_STEPS_FADER))
        if segments[0] == "dca" and tail == ["on"]:
            return (base + ("mute",), wire_to_mute(raw))
        if not tail or tail[0] != "mix":
            return None
        rest = tail[1:]
        if rest == ["fader"]:
            return (base + ("fader",),
                    self._db_from_level(raw, values.LEVEL_STEPS_FADER))
        if rest == ["on"]:
            return (base + ("mute",), wire_to_mute(raw))
        if rest == ["pan"]:
            return (base + ("pan",),
                    values.linf_to_value(raw, -100.0, 100.0) / 100.0)
        # /<strip>/mix/NN/{level,on} — a send.
        if len(rest) == 2 and rest[0].isdigit():
            dst = self._send_destination(target, int(rest[0]))
            if dst is None:
                return None
            path = base + ("send",) + dst.path
            current = self._mirror.get(path).value or Send()
            if rest[1] == "level":
                return (path, Send(db=self._db_from_level(raw, values.LEVEL_STEPS_SEND),
                                   on=current.on, tap=current.tap))
            if rest[1] == "on":
                return (path, Send(db=current.db, on=bool(int(raw)),
                                   tap=current.tap))
        return None

    def _target_for_segments(self, segments: List[str]) -> Optional[Target]:
        node = segments[0]
        if node == "main":
            return Target("main", 0)
        kind = next((k for k, n in NODE_FOR_KIND.items() if n == node), None)
        if kind is None or len(segments) < 2 or not segments[1].isdigit():
            return None
        try:
            return Target(kind, int(segments[1]))
        except ValueError:
            return None

    @staticmethod
    def _db_from_level(raw: Any, steps: int) -> float:
        """Console float → dB, snapped to the nearest detent first.

        The snap is not cosmetic. The wire carries float32, so a fader written
        as level ``96/160`` comes back as ``0.60000002384…`` and converts to
        −5.999999 dB. Compared against the −6.0 we wrote, every single
        read-back "disagrees" and every send-on write reports itself
        unverified — a verification pass that cries wolf on correct writes is
        worse than none, because it teaches the operator to ignore it.

        Snapping to the step grid the console itself quantises to removes the
        artifact without widening any tolerance.
        """
        try:
            level = min(1.0, max(0.0, float(raw)))
        except (TypeError, ValueError):
            return MINUS_INF
        try:
            return values.level_to_db(values.quantise_level(level, steps))
        except values.LevelScaleError:
            return MINUS_INF

    def _send_destination(self, src: Target, index: int) -> Optional[Target]:
        """Which bus or matrix a ``/…/mix/NN/`` send feeds.

        Input strips send to the sixteen mix buses; buses and Main LR send to
        the six matrices. Same leaf shape, different destination space, and
        nothing on the wire distinguishes them but the source node.
        """
        if src.kind in ("ch", "aux", "fxret"):
            return Target("bus", index) if 1 <= index <= 16 else None
        if src.kind in ("bus", "main"):
            return Target("mtx", index) if 1 <= index <= 6 else None
        return None

    # ── GET ─────────────────────────────────────────────────────────
    async def _get(self, address: str,
                   timeout: float = READ_BACK_TIMEOUT_S) -> Optional[OscMessage]:
        """One bare-address GET, awaited. ``None`` on timeout.

        Never called from a getter — getters are mirror lookups. This is for
        connect-time discovery and tier-3 read-back only.
        """
        loop = asyncio.get_running_loop()
        future: "asyncio.Future" = loop.create_future()
        waiter = _ReplyWaiter(future)
        self._pending.setdefault(address, []).append(waiter)

        def _on_sent() -> None:
            # Both halves belong to the same instant the GET reaches the
            # wire: *which* request it is (armed) and *when* it was asked
            # relative to our writes (the generation).
            waiter.arm()
            self._register_get(address, waiter)

        try:
            # Armed by the pacer, not here: until the GET is actually sent,
            # every datagram at this address belongs to somebody else's
            # request — the connect sweep's, or another client's delta.
            self._transmit(self._get_frame(address), on_sent=_on_sent)
            return await asyncio.wait_for(future, timeout)
        except asyncio.TimeoutError:
            return None
        except asyncio.CancelledError:
            # Our own future was cancelled by _shutdown_transport — that is a
            # dead console, not a cancelled caller. Anything else propagates.
            if not future.cancelled():
                raise
            return None
        finally:
            waiters = self._pending.get(address)
            if waiters is not None:
                if waiter in waiters:
                    waiters.remove(waiter)
                if not waiters:
                    self._pending.pop(address, None)
            self._discard_get(address, waiter)

    # =================================================================
    #  Addressing
    # =================================================================
    def _addr(self, target: Target, *leaf: str) -> str:
        """Normalized target → X32 address. Refuses what the desk has no node for."""
        if target.kind == "main":
            return strip_address("main", None, "st", *leaf)
        node = NODE_FOR_KIND.get(target.kind)
        if node is None:
            raise WriteRejected(
                f"X32 has no addressable {target.kind!r} strip — {target} "
                f"cannot be written")
        try:
            return strip_address(node, target.index, *leaf)
        except AddressError as exc:
            raise WriteRejected(str(exc)) from exc

    def _node_of(self, target: Target) -> str:
        return "main" if target.kind == "main" else NODE_FOR_KIND.get(target.kind, "")

    def _fader_address(self, target: Target) -> str:
        # A DCA's level leaf is ``/dca/N/fader`` — single-digit index and no
        # ``/mix`` segment. The same PDF documents it two contradictory ways.
        if target.kind == "dca":
            return self._addr(target, "fader")
        return self._addr(target, "mix", "fader")

    def _mute_address(self, target: Target) -> str:
        if target.kind == "dca":
            return self._addr(target, "on")
        return self._addr(target, "mix", "on")

    def _pan_address(self, target: Target) -> str:
        if target.kind == "dca":
            raise WriteRejected("a DCA has no pan — it is a level master")
        return self._addr(target, "mix", "pan")

    def _send_address(self, src: Target, dst: Target, leaf: str) -> str:
        expected = self._send_destination(src, dst.index)
        if expected is None or expected.kind != dst.kind:
            raise WriteRejected(
                f"{src} does not send to {dst} on an X32 — input strips feed "
                f"mix buses 1-16, buses and Main LR feed matrices 1-6")
        if src.kind == "dca":
            raise WriteRejected("a DCA has no sends — it is a level master")
        return self._addr(src, "mix", f"{dst.index:02d}", leaf)

    def _eq_address(self, target: Target, band: int, leaf: str) -> str:
        node = self._node_of(target)
        bands = EQ_BANDS.get(node, 0)
        if not bands:
            raise WriteRejected(f"{target} has no EQ on an X32")
        if not 1 <= int(band) <= bands:
            raise WriteRejected(
                f"{target} has EQ bands 1-{bands}, got {band}")
        return self._addr(target, "eq", str(int(band)), leaf)

    # =================================================================
    #  Writes — the single funnel the base class routes everything into
    # =================================================================
    async def _send_write(self, op: WriteOp) -> WriteReceipt:
        handler = getattr(self, f"_write_{op.kind}", None)
        if handler is None:
            raise WriteRejected(
                f"{type(self).__name__} has no write path for {op.kind!r}")
        try:
            frames, value = handler(op)
        except (WireValueError, UnknownParameterError, AddressError,
                values.LevelScaleError) as exc:
            # A value the wire cannot carry, or a leaf that does not exist.
            # Refused before it is sent, which is the only place refusal is
            # observable on a protocol with no NAK.
            raise WriteRejected(str(exc)) from exc
        for frame in frames:
            self._transmit(frame)
        return WriteReceipt(accepted=True, verified=False, path=op.path,
                            value=value)

    def _write_fader(self, op: WriteOp) -> Tuple[List[bytes], float]:
        address = self._fader_address(op.target)
        steps = values.level_steps_for(address)
        wanted = clamp_db(op.value)
        level = values.db_to_level(wanted, steps)
        return ([self._frame(address, level)], self._level_as_db(level, wanted))

    def _write_mute(self, op: WriteOp) -> Tuple[List[bytes], None]:
        address = self._mute_address(op.target)
        return ([self._frame(address, mute_to_wire(bool(op.value)))], None)

    def _write_pan(self, op: WriteOp) -> Tuple[List[bytes], None]:
        address = self._pan_address(op.target)
        norm = values.value_to_linf(float(op.value) * 100.0, -100.0, 100.0)
        return ([self._frame(address, norm)], None)

    def _write_name(self, op: WriteOp) -> Tuple[List[bytes], str]:
        # The console truncates to 12 characters and tells you nothing; the
        # receipt carries what it will actually hold so the UI does not fight
        # the desk over the last four letters of "Worship Leader".
        address = self._addr(op.target, "config", "name")
        text = str(op.value)[:12]
        return ([self._frame(address, text)], text)

    def _write_send(self, op: WriteOp) -> Tuple[List[bytes], Send]:
        return self._send_frames(op)

    def _write_send_on(self, op: WriteOp) -> Tuple[List[bytes], Send]:
        return self._send_frames(op)

    def _send_frames(self, op: WriteOp) -> Tuple[List[bytes], Send]:
        src = op.target
        dst = Target.parse(str(op.detail.get("dst", "")))
        wanted: Send = op.value
        level_addr = self._send_address(src, dst, "level")
        steps = values.level_steps_for(level_addr)
        level = values.db_to_level(clamp_db(wanted.db), steps)
        frames = [
            self._frame(level_addr, level),
            self._frame(self._send_address(src, dst, "on"),
                        1 if wanted.on else 0),
        ]
        tap = wanted.tap
        if tap is not None:
            # Pre/post lives on the *odd* bus of each pair and moves both.
            frames.append(self._frame(
                send_tap_address(self._node_of(src), src.index, dst.index),
                send_tap_index("PRE" if Tap(tap) is Tap.PRE_FADER else "POST")))
        applied = Send(db=self._level_as_db(level, clamp_db(wanted.db)),
                       on=wanted.on, tap=tap)
        return (frames, applied)

    def _write_eq(self, op: WriteOp) -> Tuple[List[bytes], EQBand]:
        """Write one parametric band — and switch the channel EQ on.

        Enabling is a deliberate side effect, not an oversight. ``EQBand``
        carries no enable flag and the contract has no ``set_eq_enabled``, so
        the alternative is a write that lands correctly on a bypassed EQ and
        changes nothing the operator can hear — the silent-success shape this
        whole layer exists to avoid. Stated here so it is a decision.
        """
        band = int(op.detail.get("band", 1))
        eq: EQBand = op.value
        label = EQ_TYPE_ALIASES.get(str(eq.type).lower(), "PEQ")
        frames = [
            self._frame(self._addr(op.target, "eq", "on"), 1),
            self._frame(self._eq_address(op.target, band, "type"),
                        EQ_TYPE_NAMES.index(label)),
            self._frame(self._eq_address(op.target, band, "f"),
                        values.value_to_logf(eq.freq_hz, 20.0, 20000.0)),
            self._frame(self._eq_address(op.target, band, "g"),
                        values.value_to_linf(eq.gain_db, -15.0, 15.0)),
            self._frame(self._eq_address(op.target, band, "q"),
                        values.value_to_logf(eq.q, 10.0, 0.3)),
        ]
        return (frames, EQBand(freq_hz=eq.freq_hz, gain_db=eq.gain_db,
                               q=eq.q, type=label))

    def _write_comp(self, op: WriteOp) -> Tuple[List[bytes], Dynamics]:
        return self._dynamics_frames(op, "dyn")

    def _write_gate(self, op: WriteOp) -> Tuple[List[bytes], Dynamics]:
        return self._dynamics_frames(op, "gate")

    def _dynamics_frames(self, op: WriteOp,
                         node: str) -> Tuple[List[bytes], Dynamics]:
        """Compressor and gate share a leaf shape and share nothing else.

        Every one of these is a ``linf``/``logf`` leaf carrying a float in
        [0, 1] mapped onto the stated range. PR #62 put milliseconds and dB
        straight on the wire here; the console clamped them to 1.0 and the
        module cached the clamp back as though it were engineering units.
        """
        dyn: Dynamics = op.value
        target = op.target
        frames = [self._frame(self._addr(target, node, "on"),
                              1 if dyn.enabled else 0)]
        applied: Dict[str, Any] = {}

        thr_min = -60.0 if node == "dyn" else -80.0
        frames.append(self._frame(
            self._addr(target, node, "thr"),
            values.value_to_linf(dyn.threshold_db, thr_min, 0.0)))

        if dyn.attack_ms is not None:
            frames.append(self._frame(
                self._addr(target, node, "attack"),
                values.value_to_linf(dyn.attack_ms, 0.0, 120.0)))
        if dyn.release_ms is not None:
            frames.append(self._frame(
                self._addr(target, node, "release"),
                values.value_to_logf(dyn.release_ms, 5.0, 4000.0)))

        if node == "dyn":
            if dyn.ratio is not None:
                # An enum index over twelve detents, not a float. Index 4 is
                # 2.5:1 — the ratio itself on the wire is #62's bug (d).
                index = self._nearest_ratio_index(dyn.ratio)
                frames.append(self._frame(
                    self._addr(target, node, "ratio"), index))
                applied["ratio"] = dyn_ratio_value(index)
            if dyn.knee is not None:
                frames.append(self._frame(
                    self._addr(target, node, "knee"),
                    values.value_to_linf(dyn.knee, 0.0, 5.0)))
            if dyn.makeup_db is not None:
                # `mgain`, not `gain`. `dyn/gain` appears zero times in the
                # reference and a write there is a permanent silent no-op.
                frames.append(self._frame(
                    self._addr(target, node, "mgain"),
                    values.value_to_linf(dyn.makeup_db, 0.0, 24.0)))

        return (frames, Dynamics(
            threshold_db=dyn.threshold_db,
            ratio=applied.get("ratio", dyn.ratio if node == "dyn" else None),
            attack_ms=dyn.attack_ms, release_ms=dyn.release_ms,
            knee=dyn.knee if node == "dyn" else None,
            makeup_db=dyn.makeup_db if node == "dyn" else None,
            enabled=dyn.enabled, type=dyn.type))

    @staticmethod
    def _nearest_ratio_index(ratio: float) -> int:
        """Snap an arbitrary ratio onto the console's twelve detents.

        :func:`dyn_ratio_index` is exact by design so drift shows up as a test
        failure; a UI slider is not exact, so the snapping happens here and
        the receipt reports where it landed.
        """
        try:
            return dyn_ratio_index(ratio)
        except WireValueError:
            from .frames.x32_osc import DYN_RATIO_VALUES
            wanted = float(ratio)
            return min(range(len(DYN_RATIO_VALUES)),
                       key=lambda i: abs(DYN_RATIO_VALUES[i] - wanted))

    def _write_scene_recall(self, op: WriteOp) -> Tuple[List[bytes], int]:
        """``/-action/goscene ,i N`` — and the off-by-one nobody documents.

        The reference gives the wire range as ``0 to 99``; every desk surface
        and every UI in the building numbers the same slots from 1, which is
        also what :class:`~modules.audio.base.SceneRef` promises. So the
        surface number is decremented here, once, and the mapping is on the
        hardware-verification list rather than assumed.
        """
        scene = int(op.value)
        if not 1 <= scene <= 100:
            raise WriteRejected(
                f"X32 scene {scene} out of range — the desk holds slots "
                f"1-100 (wire 0-99)")
        return ([self._frame("/-action/goscene", scene - 1)], scene)

    @staticmethod
    def _level_as_db(level: float, wanted: float) -> float:
        """The dB the console will actually hold, for the receipt.

        Level 0.0 is genuinely ``-oo`` on the desk, and −90 dB quantises onto
        it. Reporting ``-inf`` for a finite request would make "parked at the
        floor" indistinguishable from "off", so a finite request floors at
        ``DB_MIN`` and only an explicit ``-inf`` reads back as off.
        """
        db = values.level_to_db(level)
        if db == MINUS_INF and wanted != MINUS_INF:
            return values.DB_MIN
        return db

    # ── tier-3 read-back ────────────────────────────────────────────
    async def _read_back(self, op: WriteOp) -> Any:
        """Re-read the leaf a dangerous write just touched.

        Only for :attr:`AudioConsole.VERIFIED_WRITE_KINDS` — muting a hot mic
        and killing a broadcast send. A fader ride does not pay for this.
        """
        try:
            if op.kind == "mute":
                reply = await self._get(self._mute_address(op.target))
                return None if reply is None or not reply.args else \
                    wire_to_mute(reply.args[0])
            if op.kind == "send_on":
                dst = Target.parse(str(op.detail.get("dst", "")))
                on_reply = await self._get(self._send_address(op.target, dst, "on"))
                if on_reply is None or not on_reply.args:
                    return None
                level_reply = await self._get(
                    self._send_address(op.target, dst, "level"))
                wanted: Send = op.value
                db = wanted.db
                if level_reply is not None and level_reply.args:
                    db = self._db_from_level(level_reply.args[0],
                                             values.LEVEL_STEPS_SEND)
                    if db == MINUS_INF and wanted.db != MINUS_INF:
                        db = values.DB_MIN
                return Send(db=db, on=bool(int(on_reply.args[0])), tap=wanted.tap)
        except (WriteRejected, ConsoleUnreachable):
            return None
        return None

    # =================================================================
    #  Meters — a subscription, never a poll
    # =================================================================
    @property
    def meter_tasks_running(self) -> int:
        """Live meter subscriptions. The conformance suite asserts this hits 0."""
        return len(self._meter_subs)

    @staticmethod
    def _bank_number(bank: Union[int, str]) -> int:
        """``"ch"`` → ``1``; ``"meters/6"`` → ``6``; ``6`` → ``6``.

        Banks 15 and 16 are refused: they pack pairs of little-endian shorts
        into each 32-bit word rather than carrying float32s, and parsing them
        as floats halves the sample count and invents the values.
        """
        if isinstance(bank, bool):
            raise WriteRejected(f"meter bank {bank!r} is not a bank")
        if isinstance(bank, int):
            number = bank
        else:
            text = str(bank).strip().lower().lstrip("/")
            if text.startswith("meters/"):
                text = text.split("/", 1)[1]
            if text.isdigit():
                number = int(text)
            elif text in BANK_ALIASES:
                number = BANK_ALIASES[text]
            else:
                raise WriteRejected(
                    f"unknown meter bank {bank!r}; use a number 0-14 or one "
                    f"of {', '.join(sorted(BANK_ALIASES))}")
        if number in PACKED_BANKS:
            raise WriteRejected(
                f"meter bank {number} packs shorts, not float32 — it carries "
                f"RTA/GEQ data this adapter does not decode")
        if not 0 <= number <= 14:
            raise WriteRejected(f"meter bank {number} out of range [0, 14]")
        return number

    def _meters_frame(self, bank: int, rate_hz: float) -> bytes:
        """``/meters ,si "/meters/N" <time factor>``.

        Built by :func:`~modules.audio.frames.x32_osc.meters_request`, which
        carries the golden-vector test and the leading-slash decision the
        reference is ambiguous about — not reassembled here, where it would
        drift.

        The console's interval is ``50 ms × time_factor``, so a request for
        50 Hz becomes factor 1 (20 ms is below what the desk will do) and
        anything slower rounds to the nearest 50 ms tick.
        """
        factor = 1
        if rate_hz > 0:
            factor = max(1, min(99, int(round((1.0 / rate_hz) / 0.05))))
        self._check_denied("/meters")
        return meters_request(bank, time_factor=factor)

    async def _start_meters(self, handle: SubscriptionHandle,
                            banks: Tuple[str, ...], rate_hz: float,
                            cb: Callable[[MeterFrame], None]) -> None:
        numbers = tuple(self._bank_number(b) for b in banks)
        for bank in numbers:
            self._transmit(self._meters_frame(bank, rate_hz))
        self._meter_subs[handle.id] = (numbers, rate_hz, cb)

    async def _stop_meters(self, handle: SubscriptionHandle) -> None:
        # There is no unsubscribe verb. The subscription simply expires ten
        # seconds after the last re-arm, and dropping it from the table is
        # what stops the re-arm — so this both stops the callbacks now and
        # stops the traffic within one window.
        self._meter_subs.pop(handle.id, None)

    def _dispatch_meters(self, bank: int, message: OscMessage) -> None:
        if not message.args or not isinstance(message.args[0], (bytes, bytearray)):
            return
        try:
            blob = parse_meter_blob(bytes(message.args[0]), bank=bank,
                                    strict_count=False)
        except MeterBlobError as exc:
            self._decode_failures += 1
            if not self._decode_warned:
                self._decode_warned = True
                print(f"  🎚️  {self.name}: meter bank {bank} would not "
                      f"decode ({exc})", flush=True)
            return
        frame = MeterFrame(bank=f"meters/{bank}", values=blob.dbfs,
                           at=self._time())
        for numbers, _rate, cb in list(self._meter_subs.values()):
            if bank not in numbers:
                continue
            try:
                cb(frame)
            except Exception:
                # A meter consumer must never be able to kill the listener.
                pass

    # =================================================================
    #  Refresh — paced GET sweeps, never on a read path
    # =================================================================
    async def _refresh(self, paths: Optional[Tuple[Tuple[Any, ...], ...]],
                       mode: str) -> None:
        """Re-read the desk. Enqueues GETs and returns; the pacer drains them.

        Deliberately *not* awaited to completion: a full sweep is ~250
        datagrams and at the 20 ms wire budget that is five seconds. Blocking
        ``connect()`` on it would put five seconds in front of the operator
        for state the mirror reports as ``UNKNOWN`` in the meantime anyway.
        """
        if paths:
            addresses = [a for a in (self._address_for_path(p) for p in paths) if a]
        elif mode == "full":
            addresses = self._full_sweep_addresses()
        else:
            addresses = [a for a in
                         (self._address_for_path(p)
                          for p in self._mirror.reconcile_slice(self._refresh_slice))
                         if a]
        for address in addresses:
            try:
                # Nobody awaits these, but they are precisely the GETs whose
                # replies arrive after an operator's write, so they need the
                # same issued-at record an awaited one gets.
                self._transmit(
                    self._get_frame(address), bulk=True,
                    on_sent=lambda a=address: self._register_get(a))
            except (WriteRejected, UnknownParameterError, ConsoleUnreachable):
                continue

    def _full_sweep_addresses(self) -> List[str]:
        """The phase-1 surface, once. Identity and mix only.

        Everything below this — EQ, dynamics, every send — is left to the
        staggered reconcile and to ``/xremote`` deltas. PR #62 swept ~2,250
        datagrams with 8 ms of pacing between *channels*, roughly 118× over
        the console's budget, and the console's answer to that is to drop the
        overflow and say nothing.
        """
        out: List[str] = []
        for node, count in (("ch", 32), ("auxin", 8), ("fxrtn", 8),
                            ("bus", 16), ("mtx", 6)):
            for i in range(1, count + 1):
                out.append(strip_address(node, i, "config", "name"))
                out.append(strip_address(node, i, "mix", "fader"))
                out.append(strip_address(node, i, "mix", "on"))
        for i in range(1, 9):
            out.append(strip_address("dca", i, "config", "name"))
            out.append(strip_address("dca", i, "fader"))
            out.append(strip_address("dca", i, "on"))
        out.append(strip_address("main", None, "st", "config", "name"))
        out.append(strip_address("main", None, "st", "mix", "fader"))
        out.append(strip_address("main", None, "st", "mix", "on"))
        return out

    def _address_for_path(self, path: Tuple[Any, ...]) -> Optional[str]:
        """Mirror path → the address that would re-read it. ``None`` if none does."""
        if len(path) < 3:
            return None
        kind, index, leaf = path[0], path[1], path[2]
        try:
            target = Target(str(kind), int(index))
        except (ValueError, TypeError):
            return None
        try:
            if leaf == "fader":
                return self._fader_address(target)
            if leaf == "mute":
                return self._mute_address(target)
            if leaf == "pan":
                return self._pan_address(target)
            if leaf == "name":
                return self._addr(target, "config", "name")
            if leaf == "send" and len(path) >= 5:
                dst = Target(str(path[3]), int(path[4]))
                return self._send_address(target, dst, "level")
        except (WriteRejected, AddressError, ValueError):
            return None
        return None

    # =================================================================
    #  Monitor bus (design doc §6)
    # =================================================================
    def _plan_monitor_source(self, cfg: MonitorBusConfig) -> MonitorPlan:
        """Dry run. Writes nothing — this is the step the engineer checks.

        The ``/outputs/*/src`` index is *derived* from an ordered prose list
        whose only corroboration is that expanding it yields exactly the 77
        entries the reference's ``[0…76]`` implies. Every step that uses it is
        marked ``derived`` so it gets checked against the desk surface once,
        onsite, rather than discovered wrong on a Sunday.
        """
        section = MONITOR_DESTINATIONS.get(cfg.destination)
        if section is None:
            return MonitorPlan(
                config=cfg, supported=False,
                reason=f"{cfg.destination!r} is not an X32 output section; "
                       f"known: {', '.join(sorted(MONITOR_DESTINATIONS))}")
        try:
            src_index = self._monitor_source_index(cfg)
        except WireValueError as exc:
            return MonitorPlan(config=cfg, supported=False, reason=str(exc))

        steps: List[MonitorStep] = []
        warnings: List[str] = []

        if cfg.source == "mix_bus":
            odd, even = tap_pair_for_bus(cfg.index)
            tap_name = "PRE" if Tap(cfg.tap) is Tap.PRE_FADER else "POST"
            steps.append(MonitorStep(
                description=f"Set every input channel's send to MixBus "
                            f"{cfg.index:02d} {tap_name}-fader, so FOH's fader "
                            f"moves do not change what the remote operator "
                            f"is mixing",
                operation="set_send_tap",
                detail={"bus": cfg.index, "tap": tap_name,
                        "leaf_bus": odd, "channels": 32},
            ))
            other = even if even != cfg.index else odd
            warnings.append(
                f"X32 send taps move in pairs: the leaf is "
                f"/…/mix/{odd:02d}/type, so setting MixBus {cfg.index:02d} to "
                f"{tap_name} also sets MixBus {other:02d}. Check nothing else "
                f"is using that bus.")
            steps.append(MonitorStep(
                description=f"Name MixBus {cfg.index:02d} {cfg.name!r}",
                operation="set_bus_name",
                detail={"bus": cfg.index, "name": cfg.name[:12]},
            ))

        for slot, out_index in enumerate(cfg.dest_index):
            # A mix bus or a matrix is one mono source feeding both legs; Main
            # LR is a stereo pair, and patching Main L to both outputs would
            # send the church a mono broadcast feed that looks correct
            # everywhere except in the room.
            leg_index, leg_name = self._monitor_source_leg(cfg, slot,
                                                           src_index)
            steps.append(MonitorStep(
                description=f"Patch /outputs/{section}/{out_index:02d} to "
                            f"{leg_name} (src index {leg_index})",
                operation="set_output_src",
                detail={"section": section, "index": int(out_index),
                        "src": leg_index, "src_name": leg_name},
                derived=True,
            ))
            steps.append(MonitorStep(
                description=f"Tap /outputs/{section}/{out_index:02d} POST, so "
                            f"the bus master fader stays in circuit",
                operation="set_output_pos",
                detail={"section": section, "index": int(out_index),
                        "pos": output_pos_index("POST"), "pos_name": "POST"},
            ))

        if self._device_info.raw.get("model_code", "").upper() in LIMITED_OUTPUT_MODELS:
            warnings.append(
                f"{self._device_info.model} carries fewer physical outputs "
                f"than the address space — a write to an output it does not "
                f"have succeeds and does nothing. Confirm the socket exists.")
        warnings.append(
            "The /outputs/*/src index is derived from the reference's prose "
            "source list, not quoted. Verify on hardware before a service.")

        return MonitorPlan(config=cfg, steps=tuple(steps),
                           warnings=tuple(warnings), supported=True)

    def _monitor_source_index(self, cfg: MonitorBusConfig) -> int:
        if cfg.source == "mix_bus":
            return output_src_for_bus(int(cfg.index))
        if cfg.source == "matrix":
            if not 1 <= int(cfg.index) <= 6:
                raise WireValueError(f"matrix {cfg.index} out of range [1, 6]")
            return output_src_index(f"Matrix {int(cfg.index)}")
        if cfg.source == "lr":
            return output_src_index("Main L")
        raise WireValueError(
            f"{cfg.source!r} is not an X32 monitor source; use mix_bus, "
            f"matrix or lr")

    def _monitor_source_leg(self, cfg: MonitorBusConfig, slot: int,
                            src_index: int) -> Tuple[int, str]:
        """Which source feeds output leg `slot` (0-based)."""
        if cfg.source == "lr":
            name = "Main R" if slot % 2 else "Main L"
            return (output_src_index(name), name)
        return (src_index, self._monitor_source_label(cfg))

    def _monitor_source_label(self, cfg: MonitorBusConfig) -> str:
        if cfg.source == "mix_bus":
            return f"MixBus {int(cfg.index):02d}"
        if cfg.source == "matrix":
            return f"Matrix {int(cfg.index)}"
        return "Main L"

    async def _apply_monitor_plan(self, plan: MonitorPlan) -> WriteReceipt:
        """Commit a plan. Also the path :meth:`recall_scene` re-runs afterwards.

        A scene recall overwrites every unsafed parameter — the REMOTE bus and
        its output patch included — and scene safes can be neither read nor
        set over OSC. So the plan is re-asserted rather than assumed to have
        survived; the base class calls this again after every ``goscene``.
        """
        frames: List[bytes] = []
        for step in plan.steps:
            frames.extend(self._monitor_step_frames(plan, step))
        if not frames:
            return WriteReceipt(
                accepted=True, verified=False,
                reason="plan has no steps for this adapter to write",
                path=("monitor", "plan"), value=plan.config.name)
        for frame in frames:
            self._transmit(frame)
        self._mirror.set_optimistic(("monitor", "plan"), plan.config.name,
                                    ttl=self.OPTIMISTIC_TTL_S, source=self.name)
        return WriteReceipt(accepted=True, verified=False,
                            path=("monitor", "plan"), value=plan.config.name)

    def _monitor_step_frames(self, plan: MonitorPlan,
                             step: MonitorStep) -> List[bytes]:
        detail = step.detail
        if step.operation == "set_send_tap":
            index = send_tap_index(str(detail.get("tap", "PRE")))
            bus = int(detail.get("bus", plan.config.index))
            return [self._frame(send_tap_address("ch", ch, bus), index)
                    for ch in range(1, int(detail.get("channels", 32)) + 1)]
        if step.operation == "set_bus_name":
            return [self._frame(
                strip_address("bus", int(detail["bus"]), "config", "name"),
                str(detail.get("name", ""))[:12])]
        if step.operation == "set_output_src":
            return [self._frame(
                output_address(str(detail["section"]), int(detail["index"]), "src"),
                int(detail["src"]))]
        if step.operation == "set_output_pos":
            return [self._frame(
                output_address(str(detail["section"]), int(detail["index"]), "pos"),
                int(detail["pos"]))]
        # An unrecognised operation is a plan built elsewhere. Skipping it
        # silently would be the send_raw_visca failure again, so say so.
        print(f"  🎚️  {self.name}: monitor step {step.operation!r} has no "
              f"X32 write path — skipped", flush=True)
        return []

    # =================================================================
    #  The escape hatch
    # =================================================================
    async def _send_raw(self, payload: Union[str, bytes, bytearray]) -> WriteReceipt:
        """Only reachable with ``allow_raw=True`` and past the deny list twice.

        Once in :meth:`AudioConsole.send_raw`, once in :meth:`_frame` — the
        second is not redundant, it is the one that also covers every frame
        this adapter builds for itself.
        """
        if isinstance(payload, (bytes, bytearray)):
            self._check_denied(bytes(payload))
            frame = bytes(payload)
        else:
            frame = self._frame(str(payload), typed=False)
        self._transmit(frame)
        return WriteReceipt(accepted=True, verified=False,
                            reason="raw frame — nothing on this wire "
                                   "acknowledges it",
                            path=("raw",), value=None)
