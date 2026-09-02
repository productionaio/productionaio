"""An X32 that lives in the test process.

The reconciliation review called a UDP responder "the only way to test our
subscription/keepalive/reconnect logic in CI", and that is exactly what this
is: a desk-shaped state machine plus an :class:`X32Transport` that carries
datagrams to it and replies back. No socket is bound, no port is claimed, and
no wall-clock time passes — but everything above the transport is the real
adapter, so the pacer, the ``/xremote`` renewal, the read-back round trip and
the meter decode are all genuinely exercised.

What it models, and why each one is here:

* ``/info`` with a settable model and firmware — so the firmware gate has
  something to refuse;
* ``/xremote`` with the real 10 s expiry — so a keepalive that renews too
  slowly shows up as an expired subscription rather than as nothing;
* parameter writes and bare-address GETs against one dict — so read-back
  verification round-trips for real;
* ``/meters`` as a *subscription* with a re-arm deadline, and meter blobs
  emitted in the console's actual mixed endianness (big-endian outer blob
  size, little-endian count and samples) — so an adapter that reads them
  big-endian fails here rather than in a sanctuary;
* deterministic packet loss and an abrupt desk-goes-away, for the reconnect
  path.
"""

import asyncio
import random
import struct
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from modules.audio.base import ConsoleUnreachable
from modules.audio.frames.x32_osc import (
    OscDecodeError,
    OscMessage,
    decode,
    encode,
    param_type,
)
from modules.audio.x32 import X32Transport

#: How long a ``/xremote`` registration lasts, quoted from the reference.
XREMOTE_EXPIRY_S = 10.0
#: …and a ``/meters`` subscription.
METER_EXPIRY_S = 10.0


class X32Stub:
    """The desk. Holds state, answers GETs, and tracks both subscriptions."""

    def __init__(self, *, model: str = "X32", firmware: str = "4.06",
                 server_version: str = "V2.05", ip: str = "192.0.2.32",
                 name: str = "X32-STUB", answer_info: bool = True,
                 drop_rate: float = 0.0, seed: int = 1729,
                 clock: Optional[Callable[[], float]] = None) -> None:
        self.model = model
        self.firmware = firmware
        self.server_version = server_version
        self.ip = ip
        self.name = name
        #: Set False to model a desk that is off, firewalled, or at the wrong
        #: address — the connect path must time out, not hang.
        self.answer_info = answer_info
        self.drop_rate = float(drop_rate)
        self._rng = random.Random(seed)
        self._clock = clock or (lambda: 0.0)

        #: Every parameter the stub has been told about, by address.
        self.state: Dict[str, Any] = {}
        #: Everything received, decoded, in order — including dropped frames'
        #: absence, which is the point of ``drop_rate``.
        self.received: List[OscMessage] = []
        self.dropped = 0
        #: Monotonic-ish timestamps of each ``/xremote``.
        self.xremote_at: List[float] = []
        #: bank -> (time_factor, last re-arm time)
        self.meter_subs: Dict[int, Tuple[int, float]] = {}
        self.scene_recalls: List[int] = []
        #: Addresses the adapter asked for that the reference does not
        #: document. Recorded rather than raised: raising would surface as a
        #: dropped connection and hide the actual mistake, so tests assert
        #: this list is empty instead.
        self.errors: List[str] = []
        #: Addresses this desk will simply not answer. Models the ordinary
        #: UDP case a read-back has to survive: the GET or the reply was
        #: lost, and nothing distinguishes that from a rejected write.
        self.silent_addresses: Set[str] = set()
        #: Set by :meth:`go_away`; every later send raises.
        self.reachable = True

    # ── clock ───────────────────────────────────────────────────────
    def now(self) -> float:
        return self._clock()

    def set_clock(self, clock: Callable[[], float]) -> None:
        self._clock = clock

    # ── subscription health, which is what the keepalive is for ─────
    def xremote_alive(self, at: Optional[float] = None) -> bool:
        if not self.xremote_at:
            return False
        stamp = self.now() if at is None else at
        return (stamp - self.xremote_at[-1]) < XREMOTE_EXPIRY_S

    def xremote_intervals(self) -> List[float]:
        return [b - a for a, b in zip(self.xremote_at, self.xremote_at[1:])]

    def meters_alive(self, bank: int, at: Optional[float] = None) -> bool:
        entry = self.meter_subs.get(bank)
        if entry is None:
            return False
        stamp = self.now() if at is None else at
        return (stamp - entry[1]) < METER_EXPIRY_S

    # ── faults ──────────────────────────────────────────────────────
    def go_away(self) -> None:
        """The desk drops off the network. No warning, because UDP has none."""
        self.reachable = False

    def come_back(self) -> None:
        self.reachable = True

    # ── the wire ────────────────────────────────────────────────────
    def handle(self, datagram: bytes) -> List[bytes]:
        """One datagram in, zero or more replies out."""
        if self.drop_rate and self._rng.random() < self.drop_rate:
            self.dropped += 1
            return []
        try:
            message = decode(datagram)
        except OscDecodeError:
            self.dropped += 1
            return []
        self.received.append(message)
        return self._respond(message)

    def _respond(self, message: OscMessage) -> List[bytes]:
        address, args = message.address, list(message.args)
        if address in self.silent_addresses:
            if args:
                self.state[address] = args[0]
            return []

        if address == "/info":
            if not self.answer_info:
                return []
            return [encode("/info", self.server_version, "osc-server",
                           self.model, self.firmware)]
        if address == "/status":
            return [encode("/status", "active", self.ip, self.name)]
        if address == "/xremote":
            self.xremote_at.append(self.now())
            return []
        if address == "/meters":
            return self._handle_meters(args)
        if address == "/-action/goscene":
            if args:
                self.scene_recalls.append(int(args[0]))
            return []
        if address.startswith("/-action/"):
            return []

        if args:                                  # a write
            self.state[address] = args[0]
            return []
        reply = self._reply_for(address)           # a bare-address GET
        return [reply] if reply is not None else []

    def _handle_meters(self, args: List[Any]) -> List[bytes]:
        if not args or not isinstance(args[0], str):
            return []
        bank_text = args[0].lstrip("/")
        if bank_text.startswith("meters/"):
            bank_text = bank_text.split("/", 1)[1]
        if not bank_text.isdigit():
            return []
        factor = int(args[1]) if len(args) > 1 and isinstance(args[1], int) else 1
        self.meter_subs[int(bank_text)] = (factor, self.now())
        return []

    def _reply_for(self, address: str) -> Optional[bytes]:
        if address in self.state:
            return encode(address, self.state[address])
        try:
            return encode(address, self._default_for(address))
        except Exception as exc:
            self.errors.append(f"{address}: {exc}")
            return None

    @staticmethod
    def _default_for(address: str) -> Any:
        """A type-correct cold value, so a GET never answers with a lie.

        Uses the adapter's own type table rather than a second copy of it: a
        leaf the table does not know is a leaf the adapter should never have
        asked for, and the stub answering it anyway would hide that.
        """
        kind = param_type(address)
        if kind in ("level", "linf", "logf"):
            return 0.0
        if kind == "string":
            return ""
        return 0

    # ── pushes the desk originates ──────────────────────────────────
    def delta(self, address: str, value: Any) -> bytes:
        """A change made by *someone else* — FOH, or X32-Edit on the laptop.

        The console pushes these to every ``/xremote`` client except the one
        that made the change, which is the whole reason the mirror has an
        ``OPTIMISTIC`` confidence at all.
        """
        self.state[address] = value
        return encode(address, value)

    def meter_blob(self, bank: int, levels: Tuple[float, ...]) -> bytes:
        """A meter datagram in the console's real, mixed endianness.

        Outer OSC blob size big-endian because OSC says so; the count and
        every sample little-endian because the console dumps native memory
        onto the wire. An adapter that reads the contents big-endian gets
        floats near ±1e37 out of this, which is the assertion.
        """
        payload = struct.pack("<i", len(levels))
        payload += b"".join(struct.pack("<f", v) for v in levels)
        return encode(f"/meters/{bank}", payload)


class StubTransport(X32Transport):
    """Carries datagrams between the real adapter and an :class:`X32Stub`.

    Replies are delivered through ``loop.call_soon`` rather than inline, so
    the adapter sees the same "reply arrives on a later turn of the loop"
    ordering a real socket gives it. Delivering inline would hide every
    ordering bug the read-back path could have.
    """

    def __init__(self, stub: X32Stub, host: str = "", port: int = 10023) -> None:
        self.stub = stub
        self.host = host
        self.port = port
        self._on_datagram: Optional[Callable[[bytes], None]] = None
        self._on_lost: Optional[Callable[[Optional[BaseException]], None]] = None
        self._open = False
        self.sent: List[bytes] = []

    async def open(self, on_datagram, on_lost) -> None:
        if not self.stub.reachable:
            raise ConsoleUnreachable(f"stub X32 at {self.host} is not reachable")
        self._on_datagram = on_datagram
        self._on_lost = on_lost
        self._open = True

    def send(self, data: bytes) -> None:
        if not self._open:
            raise ConsoleUnreachable("stub transport is closed")
        if not self.stub.reachable:
            raise ConsoleUnreachable("stub X32 went away")
        self.sent.append(data)
        for reply in self.stub.handle(data):
            self._deliver_later(reply)

    def _deliver_later(self, datagram: bytes) -> None:
        try:
            loop = asyncio.get_event_loop()
        except RuntimeError:                      # pragma: no cover
            return
        loop.call_soon(self.deliver, datagram)

    def deliver(self, datagram: bytes) -> None:
        """Push a datagram up as though the console had sent it unprompted."""
        if self._open and self._on_datagram is not None:
            self._on_datagram(datagram)

    def drop_connection(self, exc: Optional[BaseException] = None) -> None:
        """Model ICMP port-unreachable or a closed socket."""
        self._open = False
        if self._on_lost is not None:
            self._on_lost(exc or ConsoleUnreachable("stub transport dropped"))

    async def close(self) -> None:
        self._open = False

    @property
    def is_open(self) -> bool:
        return self._open


def stub_factory(stub: X32Stub,
                 record: Optional[List[StubTransport]] = None
                 ) -> Callable[[str, int], StubTransport]:
    """A ``transport_factory`` for :class:`~modules.audio.x32.X32Adapter`.

    Appends each transport it builds to `record`, so a test can reach the one
    the adapter is currently holding — reconnect builds a new one.
    """
    def _make(host: str, port: int) -> StubTransport:
        transport = StubTransport(stub, host, port)
        if record is not None:
            record.append(transport)
        return transport
    return _make


async def instant(_seconds: float) -> None:
    """A sleep that yields to the loop but consumes no wall-clock time.

    Injected as the adapter's ``sleep_fn`` so a test pays nothing for the
    20 ms pacer. The *interval* is untouched — only the waiting is faked,
    exactly as ``time_fn`` fakes the clock and not the TTL, and the pacer's
    own 20 ms floor is asserted separately in ``test_x32_adapter.py``.

    It still yields: a pacer that never gave the loop a turn would starve the
    reply delivery it is waiting on.
    """
    await asyncio.sleep(0)
