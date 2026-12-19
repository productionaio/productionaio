"""Allen & Heath Qu adapter over MIDI/TCP 51325.

Corrected against Qu MIDI Protocol V1.9+ ISS.2 on 2026-09-13:
https://www.allen-heath.com/content/uploads/2023/06/Qu_MIDI_Protocol_V1.9.pdf
Inputs use strip bytes 20..3F. Mute release velocity zero is ignored; unmute
uses 3F. Send taps use Pre=1, Post=0. The raw path accepts only complete
supported messages because the documented remote shutdown is NRPN 5F, which
cannot be blocked by SysEx-prefix rules.

This remains a draft adapter without a real-console validation. Non-input
masters, pan, additional send destinations, metering and processing are
outside phase 1. Fader taper/model metadata and handshake behavior still
need full source reconciliation and a Qu-32 bench test; see HARDWARE_QUESTIONS.
The existing async transport, broker, mirror and optimistic receipt contract
are preserved. No connection is opened until a caller requests one.
"""

from __future__ import annotations

import abc
import asyncio
import time
from collections import deque
from typing import (
    Any, Awaitable, Callable, Dict, List, Optional, Tuple, Union,
)

from .base import (
    AudioConsole,
    ConsoleUnreachable,
    DenyRule,
    DeviceInfo,
    MINUS_INF,
    MonitorBusConfig,
    MonitorPlan,
    MonitorStep,
    Send,
    Tap,
    Target,
    WriteOp,
    WriteReceipt,
    WriteRejected,
    clamp_db,
)
from .capabilities import Capabilities, Capability
from .frames import qu_midi as qu

__all__ = [
    "ACTIVE_SENSE_INTERVAL_S",
    "SILENCE_CLOSES_SOCKET_S",
    "INBOUND_SILENCE_S",
    "HANDSHAKE_TIMEOUT_S",
    "END_SYNC_TIMEOUT_S",
    "MIDI_BYTE_INTERVAL_S",
    "MIN_SEND_INTERVAL_S",
    "RECONNECT_BACKOFF_S",
    "QU_DENY_RULES",
    "HARDWARE_QUESTIONS",
    "QuTransport",
    "TcpQuTransport",
    "QuAdapter",
]


# =====================================================================
#  Timings, all quoted
# =====================================================================

#: How often we send Active Sense. A quarter of the window the desk closes on.
ACTIVE_SENSE_INTERVAL_S = 3.0

#: …and that window. Quoted: once we have sent one ``FE``, twelve seconds of
#: silence from us closes the socket.
SILENCE_CLOSES_SOCKET_S = 12.0

#: How long the desk may say nothing before we call the connection dead. It
#: emits Active Sense every ~300 ms when idle, so twelve seconds of nothing is
#: forty missed keepalives, not a quiet moment.
INBOUND_SILENCE_S = 12.0

#: How long to wait for the All-Call reply before giving up on the address.
HANDSHAKE_TIMEOUT_S = 3.0

#: …and for the End-Sync that terminates the desk's initial state push. Longer,
#: because that push is the whole desk and arrives at MIDI's own byte rate.
END_SYNC_TIMEOUT_S = 8.0

#: Seconds per MIDI byte at the protocol's native 31.25 kbaud, ten bits a byte.
#: Unlike the X32 there is no documented send budget here — but the desk's MIDI
#: core is a MIDI core, and pacing to its own byte rate is the conservative
#: reading. A four-message NRPN quartet is twelve bytes, so ~3.8 ms.
MIDI_BYTE_INTERVAL_S = 10.0 / 31250.0

#: Floor under that, so a one-byte Active Sense still yields to the loop rather
#: than spinning.
MIN_SEND_INTERVAL_S = 0.001

#: Reconnect backoff, then the last value repeats.
RECONNECT_BACKOFF_S: Tuple[float, ...] = (0.5, 1.0, 2.0, 4.0, 8.0, 15.0, 30.0)

#: Still owed on a real desk. Printed by :meth:`QuAdapter.hardware_questions`,
#: surfaced by ``MIXER_CONNECT``, and reproduced in the PR body so they are
#: tracked rather than forgotten. New Day Sanctuary runs a Qu-32.
HARDWARE_QUESTIONS: Tuple[str, ...] = (
    "Verify input strip byte 0x20 for ch/1 and 0x3F for ch/32 on a Qu-32 bench.",
    "Verify Mix send VX 00..06, pre/post-fader behavior and unmute on hardware.",
    "Reconcile the fader taper against the Qu table, not the SQ table; the "
    "intermediate curve and low-end extrapolation are still unverified.",
    "Reconcile BoxID profiles, matrix counts and firmware-version format "
    "against the full Qu protocol and each supported model.",
    "Validate handshake, initial sync, write echoes and reconnect with a real desk.",
    "Validate coexistence with Qu-Pad before installation at a venue.",
)



# =====================================================================
#  Safety — tier 1's backstop (design doc §9)
# =====================================================================

#: SysEx/System Reset are blocked here. NRPN shutdown is separately excluded
#: by the complete-message allow-list in _send_raw; prefixes alone cannot
#: protect a stateful MIDI stream. Typed write handlers build supported frames.
QU_DENY_RULES: Tuple[DenyRule, ...] = (
    DenyRule(
        name="qu_sysex_addressed",
        reason="Addressed SysEx is unsupported on the raw path; "
               "the adapter sends only its internal All-Call handshake",
        byte_prefix=qu.SYSEX_HEADER,
    ),
    DenyRule(
        name="qu_sysex_universal_realtime",
        reason="MIDI Machine Control and other universal real-time messages. "
               "We build no transport control; a raw MMC Stop can end a "
               "recording the church is making of its own service",
        byte_prefix=bytes((0xF0, 0x7F)),
    ),
    DenyRule(
        name="qu_sysex_any",
        reason="no raw System Exclusive of any kind. Factory reset, show wipe "
               "and library management all live in this space, and the only "
               "SysEx this adapter needs is the All-Call handshake, which has "
               "its own builder and its own golden vector",
        byte_prefix=bytes((0xF0,)),
    ),
    DenyRule(
        name="qu_system_reset",
        reason="MIDI System Reset (0xFF) resets the desk's MIDI state, taking "
               "our own session's parameter selection with it",
        byte_prefix=bytes((qu.SYSTEM_RESET,)),
    ),
)


async def _default_sleep(seconds: float) -> None:
    await asyncio.sleep(seconds)


# =====================================================================
#  Transport
# =====================================================================

class QuTransport(abc.ABC):
    """The socket, and the only thing under the adapter that owns one.

    Split out so the handshake, the Active-Sense keepalive, the inbound
    watchdog, the byte framer and the reconnect path are all testable against
    an in-process double with no port bound and no wall-clock time — which
    matters more here than on the X32, because there is no Qu emulator in
    existence to test against instead.
    """

    @abc.abstractmethod
    async def open(self, on_bytes: Callable[[bytes], None],
                   on_lost: Callable[[Optional[BaseException]], None]) -> None:
        """Connect and start delivering received bytes to `on_bytes`."""

    @abc.abstractmethod
    def send(self, data: bytes) -> None:
        """Write bytes. Raises if the transport is closed."""

    @abc.abstractmethod
    async def close(self) -> None:
        """Close. Must not raise on an already-closed transport."""

    @property
    @abc.abstractmethod
    def is_open(self) -> bool:
        ...


class TcpQuTransport(QuTransport):
    """Real TCP to the console's MIDI port.

    A reader task pumps the socket into ``on_bytes`` in whatever chunks the
    kernel gives it — deliberately *not* reassembled here. Message boundaries
    are :class:`~modules.audio.frames.qu_midi.MidiStreamParser`'s problem, and
    a transport that pretended to know where a MIDI message ended would put
    that logic somewhere it cannot be tested byte by byte.
    """

    def __init__(self, host: str, port: int = qu.QU_MIDI_PORT) -> None:
        self.host = host
        self.port = int(port)
        self._reader: Optional[asyncio.StreamReader] = None
        self._writer: Optional[asyncio.StreamWriter] = None
        self._pump: Optional["asyncio.Task"] = None
        self._on_lost: Optional[Callable[[Optional[BaseException]], None]] = None

    async def open(self, on_bytes, on_lost) -> None:
        if self.port in qu.QU_APP_PORTS:
            # Belt on the one mistake that would cost the church a Qu-Pad slot
            # and put us on a protocol we do not speak.
            raise ConsoleUnreachable(
                f"port {self.port} is the Qu app protocol, not the documented "
                f"MIDI port {qu.QU_MIDI_PORT}. This adapter does not speak it, "
                f"and opening it would consume one of the desk's eight app "
                f"slots")
        self._on_lost = on_lost
        self._reader, self._writer = await asyncio.open_connection(
            self.host, self.port)
        self._pump = asyncio.ensure_future(self._read_loop(on_bytes))

    async def _read_loop(self, on_bytes: Callable[[bytes], None]) -> None:
        reader = self._reader
        if reader is None:                        # pragma: no cover - guard
            return
        try:
            while True:
                chunk = await reader.read(4096)
                if not chunk:
                    self._notify_lost(None)
                    return
                on_bytes(chunk)
        except asyncio.CancelledError:
            raise
        except Exception as exc:                  # pragma: no cover - socket
            self._notify_lost(exc)

    def _notify_lost(self, exc: Optional[BaseException]) -> None:
        callback, self._on_lost = self._on_lost, None
        if callback is not None:
            callback(exc)

    def send(self, data: bytes) -> None:
        writer = self._writer
        if writer is None or writer.is_closing():
            raise ConsoleUnreachable(
                f"Qu transport to {self.host}:{self.port} is closed")
        writer.write(bytes(data))

    async def close(self) -> None:
        self._on_lost = None
        pump, self._pump = self._pump, None
        if pump is not None:
            pump.cancel()
            try:
                await pump
            except (asyncio.CancelledError, Exception):
                pass
        writer, self._writer = self._writer, None
        self._reader = None
        if writer is not None:
            try:
                writer.close()
            except Exception:
                pass

    @property
    def is_open(self) -> bool:
        return self._writer is not None and not self._writer.is_closing()

    def __repr__(self) -> str:  # pragma: no cover - diagnostics only
        return f"<TcpQuTransport {self.host}:{self.port}>"


# =====================================================================
#  Monitor bus (design doc §6, research note §4)
# =====================================================================

#: Where a Qu can put a remote-operator feed, and what we call it.
MONITOR_DESTINATIONS: Dict[str, str] = {
    "analog_out": "Alt Out",
    "xlr": "Alt Out",
    "alt_out": "Alt Out",
    "aux_out": "AR2412 spare output",
}


class QuAdapter(AudioConsole):
    """Allen & Heath Qu over MIDI on TCP 51325.

    Construct it with an endpoint and hand it to
    :class:`~modules.audio.runtime.SyncConsole`::

        console = QuAdapter(endpoint="10.0.7.51:51325", broker=BROKER)

    Everything below the contract — the handshake, the discovered MIDI channel,
    Active-Sense keepalive, the inbound watchdog, the byte framer, reconnect —
    is this class's problem and none of the caller's.
    """

    #: What this adapter can drive on **any** Qu. Model-dependent tokens are
    #: added by :meth:`capabilities` once the handshake has told us the BoxID.
    BASE_CAPABILITIES: Capabilities = frozenset({
        Capability.FADER,
        Capability.MUTE,
        Capability.SEND,
        Capability.SEND_TAP,
        Capability.SCENE_RECALL,
        Capability.MONITOR_BUS,
    })

    def __init__(self, *, name: str = "qu",
                 endpoint: Optional[str] = None,
                 transport_factory: Optional[Callable[[str, int], QuTransport]] = None,
                 sleep_fn: Callable[[float], Awaitable[None]] = _default_sleep,
                 timer_sleep_fn: Optional[Callable[[float], Awaitable[None]]] = None,
                 pace_clock: Callable[[], float] = time.monotonic,
                 auto_reconnect: bool = True,
                 require_end_sync: bool = False,
                 **kwargs: Any) -> None:
        super().__init__(name=name, endpoint=endpoint, **kwargs)
        self.host, self.port = self._parse_endpoint(endpoint)
        self._transport_factory = transport_factory or TcpQuTransport
        self._transport: Optional[QuTransport] = None

        self._sleep = sleep_fn
        # Deliberately *not* falling back to ``sleep_fn``: a test that makes
        # the byte pacer instant must not thereby turn the 3 s keepalive into
        # an unbounded loop. The two wait for different things.
        self._timer_sleep = timer_sleep_fn or _default_sleep
        self._pace_clock = pace_clock
        self._auto_reconnect = bool(auto_reconnect)
        #: When True a desk that never sends End-Sync fails the connect instead
        #: of connecting with a warning. Off by default — a half-synced mirror
        #: reports UNKNOWN and greys its controls, which beats no console.
        self._require_end_sync = bool(require_end_sync)

        #: The MIDI channel, from the handshake. ``None`` until then, and never
        #: defaulted — this is the value the research note says never to
        #: hard-code, and :func:`qu_midi._channel` rejects ``None`` loudly.
        self._midi_channel: Optional[int] = None
        self._profile: Optional[qu.HandshakeReply] = None
        self._parser = qu.MidiStreamParser()

        # One pacer, two lanes: an operator's mute must not queue behind a
        # bulk sweep.
        self._urgent: "deque[bytes]" = deque()
        self._bulk: "deque[bytes]" = deque()
        self._wake: Optional[asyncio.Event] = None
        self._last_send_at = float("-inf")
        self._pending_gap = 0.0
        self._tasks: Dict[str, "asyncio.Task"] = {}
        self._closing = False

        self._handshake_future: Optional["asyncio.Future"] = None
        self._end_sync_future: Optional["asyncio.Future"] = None
        self._last_inbound_at = 0.0

        #: Diagnostics the conformance suite and the quirk tests read.
        self.connect_calls = 0
        self.disconnect_calls = 0
        self.reconnect_attempts = 0
        self.sent_frames: List[bytes] = []
        self.sync_complete = False
        self.active_sense_sent = 0
        self.active_sense_received = 0

    # ── identity ────────────────────────────────────────────────────
    @staticmethod
    def _parse_endpoint(endpoint: Optional[str]) -> Tuple[str, int]:
        """``"10.0.7.51:51325"`` → ``("10.0.7.51", 51325)``. Port optional."""
        if not endpoint:
            return ("", qu.QU_MIDI_PORT)
        text = str(endpoint).strip()
        if ":" not in text:
            return (text, qu.QU_MIDI_PORT)
        host, _, port = text.rpartition(":")
        try:
            return (host, int(port))
        except ValueError:
            raise ValueError(f"cannot parse Qu endpoint {endpoint!r}") from None

    @property
    def broker_key(self) -> str:
        """One adapter per desk — and here that is not a preference.

        The Qu allows exactly **one** MIDI connection mixer-wide. A second
        adapter against the same host is not slow, it is refused by the desk.
        """
        if self.host:
            return f"QuAdapter@{self.host}:{self.port}"
        return super().broker_key

    def capabilities(self) -> Capabilities:
        """What this adapter can drive on *this* desk.

        Model-dependent, because Qu-16 is not a smaller Qu-24: it has **no
        matrix and no audio groups at all**. Before the handshake the answer is
        the conservative one — a UI that offered a matrix and then withdrew it
        on connect is worse than one that waits.
        """
        caps = set(self.BASE_CAPABILITIES)
        if self._profile is not None and self._profile.has_matrix:
            caps.add(Capability.MATRIX)
        return frozenset(caps)

    def model_profile(self) -> Optional[qu.HandshakeReply]:
        """What the All-Call reply said, or ``None`` before the handshake."""
        return self._profile

    def deny_list(self) -> Tuple[DenyRule, ...]:
        return QU_DENY_RULES

    def hardware_questions(self) -> Tuple[str, ...]:
        """What is still owed on a real desk. Surfaced in the install UI."""
        return HARDWARE_QUESTIONS

    def fader_quantisation_db(self, target: Target) -> float:
        """Worst-case dB error a read-back may show — see the taper's docstring.

        Through the useful part of the throw a step is ~0.6 dB; below −40 dB it
        is far coarser, and this has to answer for the whole range.
        """
        return qu.fader_quantisation_db()

    def midi_channel(self) -> Optional[int]:
        """The channel the desk told us to use. ``None`` before the handshake."""
        return self._midi_channel

    def __repr__(self) -> str:  # pragma: no cover - diagnostics only
        state = "connected" if self._connected else "disconnected"
        model = self._profile.model if self._profile else "Qu"
        return f"<QuAdapter {self.name} {model} {self.host}:{self.port} {state}>"

    # =================================================================
    #  Frame emission — the deny-list choke point
    # =================================================================
    def _check_denied(self, payload: Union[str, bytes, bytearray]) -> None:
        rule = self.is_denied(payload)
        if rule is not None:
            raise WriteRejected(
                f"denied by rule {rule.name}: {rule.reason}", rule=rule)

    def _emit_frame(self, frame: bytes, *, bulk: bool = False,
                    handshake: bool = False) -> None:
        """Hand one built frame to the pacer. **Every** send goes through here.

        The deny list runs before the frame is queued — stricter than the
        contract asks for, which only filters ``send_raw``, because a rule the
        adapter's own code can walk around is not a rule.

        ``handshake=True`` is the single exemption, and it exists because
        :data:`QU_DENY_RULES` denies the whole SysEx space to block
        unsupported SysEx messages — which necessarily also
        catches the one SysEx we legitimately send. The exemption is narrow by
        construction: the only caller is :meth:`_send_all_call`, the only frame
        is :func:`~modules.audio.frames.qu_midi.all_call`, and that builder is
        itself gated by the opcode allow-list that is the real tier-1 defence.
        ``test_qu_adapter.py`` asserts nothing else ever passes it.
        """
        if not handshake:
            self._check_denied(frame)
        wake = self._wake
        if wake is None:
            raise ConsoleUnreachable(f"{self.name} has no open transport")
        (self._bulk if bulk else self._urgent).append(frame)
        wake.set()

    async def _next_frame(self) -> bytes:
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
        """Drain the send lanes at no more than the desk's own MIDI byte rate.

        Unlike the X32's 20 ms floor this is not a quoted budget — nothing in
        the Qu document caps our send rate. It is the conservative reading of a
        MIDI core: the desk's parameter path is MIDI, MIDI is 31.25 kbaud, and
        a burst that outruns it is a burst the desk has to buffer. Pacing to
        the wire rate costs us ~3.8 ms per parameter, which no operator can
        feel, and removes a whole class of "it worked on the bench" failure.
        """
        while True:
            frame = await self._next_frame()
            gap = self._pace_clock() - self._last_send_at
            if gap < self._pending_gap:
                await self._sleep(self._pending_gap - gap)
            self._last_send_at = self._pace_clock()
            self._pending_gap = max(MIN_SEND_INTERVAL_S,
                                    len(frame) * MIDI_BYTE_INTERVAL_S)
            transport = self._transport
            if transport is None:
                continue
            try:
                transport.send(frame)
                self.sent_frames.append(frame)
            except Exception as exc:
                # On TCP a failed write means the peer is gone. There is
                # nothing to retry against and nobody to raise to.
                self._handle_connection_lost(exc)
                return

    async def _keepalive_loop(self) -> None:
        """Active Sense every 3 s, forever.

        A quarter of the twelve-second window the desk closes on, so a stalled
        pacer has three chances to recover before the connection is the cost.
        """
        while True:
            await self._timer_sleep(ACTIVE_SENSE_INTERVAL_S)
            try:
                self._emit_frame(qu.active_sense())
                self.active_sense_sent += 1
            except (ConsoleUnreachable, WriteRejected):
                return

    async def _watchdog_loop(self) -> None:
        """Call a silent desk dead. A half-open TCP socket says nothing at all.

        The desk emits Active Sense every ~300 ms, so :data:`INBOUND_SILENCE_S`
        of nothing is forty missed keepalives rather than a quiet moment.
        Without this the first sign of a dead console would be a write failing,
        which on a Sunday is when the operator reaches for the mute.
        """
        while True:
            await self._timer_sleep(ACTIVE_SENSE_INTERVAL_S)
            if not self._connected or self._closing:
                return
            silence = self._time() - self._last_inbound_at
            if silence >= INBOUND_SILENCE_S:
                self._handle_connection_lost(ConsoleUnreachable(
                    f"{self.name} said nothing for {silence:.1f}s — the desk "
                    f"sends Active Sense every ~300 ms, so this is a dead "
                    f"connection rather than a quiet one"))
                return

    def _spawn(self, key: str, coro: Awaitable[None]) -> None:
        self._tasks[key] = asyncio.ensure_future(coro)

    async def _cancel(self, key: str) -> None:
        task = self._tasks.pop(key, None)
        if task is None:
            return
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass

    # =================================================================
    #  Lifecycle
    # =================================================================
    async def _transport_connect(self, timeout: float) -> DeviceInfo:
        """Open the socket, handshake, and wait for the desk's state push."""
        self.connect_calls += 1
        self._closing = False
        self._urgent.clear()
        self._bulk.clear()
        self._wake = asyncio.Event()
        self._last_send_at = float("-inf")
        self._pending_gap = 0.0
        self._parser.reset()
        self.sync_complete = False
        self._last_inbound_at = self._time()

        transport = self._transport_factory(self.host, self.port)
        await transport.open(self._on_bytes, self._handle_connection_lost)
        self._transport = transport
        self._spawn("pacer", self._pacer_loop())

        info = await self._handshake(timeout)

        # Keepalive only after the handshake: sending Active Sense before the
        # desk has answered arms its expectation of regular traffic from a
        # client it has not identified.
        self._spawn("keepalive", self._keepalive_loop())
        self._spawn("watchdog", self._watchdog_loop())
        return info

    async def _handshake(self, timeout: float) -> DeviceInfo:
        """All-Call out, reply in, then wait for End-Sync.

        The reply carries the BoxID *and the MIDI channel*, which is why this
        runs before anything else can be built: with no channel there is no
        status byte, and :func:`qu_midi._channel` refuses to invent one.
        """
        loop = asyncio.get_event_loop()
        self._handshake_future = loop.create_future()
        self._end_sync_future = loop.create_future()
        try:
            self._send_all_call()
            try:
                reply: qu.HandshakeReply = await asyncio.wait_for(
                    self._handshake_future,
                    min(timeout, HANDSHAKE_TIMEOUT_S))
            except asyncio.TimeoutError:
                await self._shutdown_transport()
                raise ConsoleUnreachable(
                    f"{self.host or self.name}:{self.port} did not answer the "
                    f"All-Call within {min(timeout, HANDSHAKE_TIMEOUT_S)}s — "
                    f"wrong address, firewalled, the desk is off, or another "
                    f"client already holds the one MIDI connection this mixer "
                    f"allows") from None
        finally:
            self._handshake_future = None

        self._profile = reply
        self._midi_channel = reply.midi_channel
        print(f"  🎚️  {self.name}: {reply.model} firmware {reply.firmware or '?'} "
              f"on MIDI channel {reply.midi_channel + 1}"
              f"{'' if reply.has_matrix else ' (no matrix — Qu-16 profile)'}",
              flush=True)

        await self._await_end_sync()
        return self._device_info_from(reply)

    async def _await_end_sync(self) -> None:
        """Wait for the desk to finish pushing its state.

        Reporting ready before End-Sync would paint an operator UI over a
        half-learned desk. A desk that never sends one is a warning rather than
        a failure by default: the mirror reports ``UNKNOWN`` for what it has
        not heard and the UI greys those controls, which beats no console at
        all. Pass ``require_end_sync=True`` to make it fatal.
        """
        future = self._end_sync_future
        if future is None:                        # pragma: no cover - guard
            return
        try:
            await asyncio.wait_for(future, END_SYNC_TIMEOUT_S)
            self.sync_complete = True
        except asyncio.TimeoutError:
            if self._require_end_sync:
                await self._shutdown_transport()
                raise ConsoleUnreachable(
                    f"{self.name} answered the All-Call but never sent "
                    f"End-Sync within {END_SYNC_TIMEOUT_S}s") from None
            print(f"  🎚️  {self.name}: no End-Sync within {END_SYNC_TIMEOUT_S}s "
                  f"— connected, but the mirror is only as complete as what "
                  f"arrived; unheard controls read UNKNOWN", flush=True)
        finally:
            self._end_sync_future = None

    def _send_all_call(self) -> None:
        """The one SysEx this adapter sends, and the one deny-check exemption.

        ``ipad_flag`` stays 0: setting it arms a five-second watchdog on the
        desk for no benefit, where cleared we get the ordinary twelve-second
        budget.
        """
        self._emit_frame(qu.all_call(ipad_flag=0), handshake=True)

    @staticmethod
    def _device_info_from(reply: qu.HandshakeReply) -> DeviceInfo:
        return DeviceInfo(
            model=reply.model,
            vendor="Allen & Heath",
            firmware=reply.firmware,
            channels=reply.channels,
            buses=reply.mixes,
            matrices=reply.matrices,
            dcas=0,          # DCAs exist; we cannot address them yet (§ above).
            raw=reply.to_json(),
        )

    async def _transport_disconnect(self) -> None:
        self.disconnect_calls += 1
        await self._shutdown_transport()

    async def disconnect(self) -> None:
        """Close for good — cancels the reconnect loop as well as the socket.

        Overridden for the same reason the X32 adapter overrides it: a
        connection *loss* leaves ``_connected`` False with a reconnect task
        still running, and the base class's early return for an unconnected
        console would leave that task alive.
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
        for key in ("pacer", "keepalive", "watchdog"):
            await self._cancel(key)
        transport, self._transport = self._transport, None
        if transport is not None:
            await transport.close()
        self._wake = None
        self._urgent.clear()
        self._bulk.clear()
        for future in (self._handshake_future, self._end_sync_future):
            if future is not None and not future.done():
                future.cancel()
        self._handshake_future = None
        self._end_sync_future = None
        self._midi_channel = None

    # ── connection loss and reconnect ───────────────────────────────
    def _handle_connection_lost(self, exc: Optional[BaseException]) -> None:
        """The socket went away. A state transition, not an exception (§8)."""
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
        """Retry on a bounded backoff until the desk answers the All-Call again."""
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
        self._tasks.pop("reconnect", None)

    # =================================================================
    #  Inbound
    # =================================================================
    def _on_bytes(self, data: bytes) -> None:
        """One chunk off the socket. Never raises into the transport."""
        self._last_inbound_at = self._time()
        try:
            messages = self._parser.feed(data)
        except Exception as exc:                  # pragma: no cover - guard
            print(f"  🎚️  {self.name}: MIDI stream would not parse ({exc})",
                  flush=True)
            return
        for message in messages:
            try:
                self._dispatch_message(message)
            except Exception as exc:              # pragma: no cover - guard
                print(f"  🎚️  {self.name}: error handling MIDI "
                      f"{message.raw.hex(' ')}: {exc}", flush=True)

    def _dispatch_message(self, message: qu.MidiMessage) -> None:
        if message.status == qu.ACTIVE_SENSE:
            self.active_sense_received += 1
            return
        if message.is_sysex:
            self._dispatch_sysex(message.raw)
            return
        if message.status & 0xF0 == qu.STATUS_NOTE_ON and len(message.data) == 2:
            self._ingest_mute(message.data[0], message.data[1])
            return
        event = self._parser.nrpn_event(message)
        if event is not None:
            self._ingest_nrpn(event)

    def _dispatch_sysex(self, raw: bytes) -> None:
        future = self._handshake_future
        if future is not None and not future.done():
            try:
                reply = qu.parse_all_call_reply(raw)
            except qu.QuHandshakeError:
                pass
            else:
                future.set_result(reply)
                return
        if qu.is_end_sync(raw):
            end_sync = self._end_sync_future
            if end_sync is not None and not end_sync.done():
                end_sync.set_result(True)

    # ── mirror ingest ───────────────────────────────────────────────
    def _ingest_mute(self, note: int, velocity: int) -> None:
        # Qu protocol p.5: Note On velocity zero is a release, not unmute.
        if velocity == 0:
            return
        target = self._target_for_strip(note)
        if target is None:
            return
        self._confirm(target.path + ("mute",), qu.velocity_to_mute(velocity))

    def _ingest_nrpn(self, event: qu.NrpnEvent) -> None:
        """Fold a desk-originated NRPN into the mirror as CONFIRMED.

        Relative increments are ignored rather than applied: they carry no
        absolute position, and folding "+1 dB" into a mirror entry we may never
        have had a value for would invent one.
        """
        if event.relative or event.value is None:
            return
        target = self._target_for_strip(event.strip)
        if target is None:
            return
        if event.param == qu.PARAM_FADER and event.index == qu.FADER_INDEX:
            self._confirm(target.path + ("fader",),
                          qu.fader_byte_to_db(event.value))
            return
        if event.param in (qu.PARAM_SEND_LEVEL, qu.PARAM_SEND_ASSIGN,
                           qu.PARAM_SEND_TAP):
            dst = self._destination_for_index(event.index)
            if dst is None:
                return
            path = target.path + ("send",) + dst.path
            current = self._mirror.get(path).value or Send()
            if event.param == qu.PARAM_SEND_LEVEL:
                value = Send(db=qu.fader_byte_to_db(event.value),
                             on=current.on, tap=current.tap)
            elif event.param == qu.PARAM_SEND_ASSIGN:
                value = Send(db=current.db, on=bool(event.value),
                             tap=current.tap)
            else:
                value = Send(db=current.db, on=current.on,
                             tap=Tap.PRE_FADER if event.value == qu.TAP_PRE
                             else Tap.POST_FADER)
            self._confirm(path, value)

    def _confirm(self, path: Tuple[Any, ...], value: Any) -> None:
        self._mirror.set_confirmed(path, value, source=self.name)
        self._emit("console_state", {
            "console": self.name,
            "path": list(path),
            "reading": self._mirror.get(path).to_json(),
        })

    def _target_for_strip(self, strip: int) -> Optional[Target]:
        """Strip byte → normalized target. ``None`` for anything unmapped.

        The inverse of :meth:`_strip_byte`, and just as narrow: only input
        channels are mapped, so a desk-originated value for a Mix master is
        dropped rather than folded into the mirror at a guessed path. A mirror
        entry nothing can read is worse than no entry, because the confidence
        flag makes it look live.
        """
        profile = self._profile
        limit = profile.channels if profile is not None else 32
        if 0x20 <= strip < 0x20 + limit:
            return Target("ch", strip - 0x20 + 1)
        return None

    def _destination_for_index(self, index: Optional[int]) -> Optional[Target]:
        """Send ``VX`` → the destination it selects, for the *lowest* bus.

        Both legs of a stereo mix share an index, so this cannot round-trip
        exactly; it resolves to the odd leg, which is the one an operator names.
        """
        if index is None:
            return None
        for (kind, number), value in sorted(qu.SEND_DESTINATIONS.items(),
                                            key=lambda kv: kv[0][1]):
            if value == index:
                return Target(kind, number)
        return None

    # =================================================================
    #  Addressing
    # =================================================================
    def _require_channel(self) -> int:
        channel = self._midi_channel
        if channel is None:
            raise WriteRejected(
                f"{self.name} has no MIDI channel — it arrives in the All-Call "
                f"reply and is never assumed, so nothing can be built before "
                f"the handshake completes")
        return channel

    def _strip_byte(self, target: Target) -> int:
        """Normalized target → the NRPN strip byte / mute note.

        Qu MIDI Protocol V1.9+ ISS.2 p.3 maps inputs 1..32 to 20..3F.
        Other strip families remain outside this adapter's phase-1 support.
        """
        profile = self._profile
        if target.kind == "ch":
            limit = profile.channels if profile is not None else 32
            if not 1 <= target.index <= limit:
                raise WriteRejected(
                    f"{self._model_name()} has input channels 1-{limit}, "
                    f"got {target}")
            return 0x20 + target.index - 1
        raise WriteRejected(
            f"{target} has no NRPN strip byte in this adapter's phase-1 map — "
            f"only input channels are addressable. The Mix, Group, Matrix, LR, "
            f"DCA and mute-group master support is deferred until model "
            f"capabilities and bench behavior are validated. See "
            f"HARDWARE_QUESTIONS.")

    def _model_name(self) -> str:
        return self._profile.model if self._profile is not None else "Qu"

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
        except qu.QuMidiError as exc:
            # A byte the wire cannot carry, a destination we cannot address, or
            # a SysEx opcode the allow-list refuses. Refused before it is sent,
            # which on a protocol with no NAK is the only place refusal is
            # observable at all.
            raise WriteRejected(str(exc)) from exc
        for frame in frames:
            self._emit_frame(frame)
        return WriteReceipt(accepted=True, verified=False, path=op.path,
                            value=value)

    def _write_fader(self, op: WriteOp) -> Tuple[List[bytes], float]:
        channel = self._require_channel()
        strip = self._strip_byte(op.target)
        wanted = clamp_db(op.value)
        frame, byte = qu.fader_frame(channel, strip, wanted)
        return ([frame], self._byte_as_db(byte, wanted))

    def _write_mute(self, op: WriteOp) -> Tuple[List[bytes], None]:
        channel = self._require_channel()
        strip = self._strip_byte(op.target)
        return ([qu.mute_frame(channel, strip, bool(op.value))], None)

    def _write_send(self, op: WriteOp) -> Tuple[List[bytes], Send]:
        return self._send_frames(op)

    def _write_send_on(self, op: WriteOp) -> Tuple[List[bytes], Send]:
        return self._send_frames(op)

    def _send_frames(self, op: WriteOp) -> Tuple[List[bytes], Send]:
        channel = self._require_channel()
        strip = self._strip_byte(op.target)
        dst = Target.parse(str(op.detail.get("dst", "")))
        wanted: Send = op.value
        level_frame, byte = qu.send_level_frame(
            channel, strip, dst.kind, dst.index, clamp_db(wanted.db))
        frames = [
            level_frame,
            qu.send_assign_frame(channel, strip, dst.kind, dst.index,
                                 bool(wanted.on)),
        ]
        tap = wanted.tap
        if tap is not None:
            frames.append(qu.send_tap_frame(
                channel, strip, dst.kind, dst.index,
                Tap(tap) is Tap.PRE_FADER))
        applied = Send(db=self._byte_as_db(byte, clamp_db(wanted.db)),
                       on=wanted.on, tap=tap)
        return (frames, applied)

    def _write_scene_recall(self, op: WriteOp) -> Tuple[List[bytes], int]:
        """Bank Select, Bank Select, Program Change — as one frame, always.

        The ordering is not enforced here; it is enforced by
        :func:`~modules.audio.frames.qu_midi.scene_recall` being the only scene
        builder in the package and always emitting all three. A rule that lives
        in an adapter method is a rule the next adapter method forgets.
        """
        channel = self._require_channel()
        scene = int(op.value)
        return ([qu.scene_recall(channel, scene)], scene)

    @staticmethod
    def _byte_as_db(byte: int, wanted: float) -> float:
        """The dB the desk will actually hold, for the receipt.

        Byte 0 is genuinely off. A *finite* request that quantised down to the
        bottom of the throw floors at the taper's lowest level instead, so
        "parked at the bottom" stays distinguishable from "muted by fader".
        """
        db = qu.fader_byte_to_db(byte)
        if db == MINUS_INF and wanted != MINUS_INF:
            return qu.fader_byte_to_db(qu.FADER_BYTE_MIN)
        return db

    # ── tier-3 read-back ────────────────────────────────────────────
    async def _read_back(self, op: WriteOp) -> Any:
        """There is no GET on the documented Qu MIDI surface.

        The desk pushes state at handshake and broadcasts changes; it answers
        no queries. So a tier-3 read-back is not slow here, it is *impossible*,
        and returning ``None`` is what makes
        :meth:`~modules.audio.mirror.StateMirror.verify_readback` say
        "read-back unavailable on this protocol" in the receipt rather than
        claim a verification that never happened.

        If the desk turns out to echo our own writes (hardware question), those
        echoes arrive through :meth:`_ingest_nrpn` and promote the mirror to
        CONFIRMED on their own — no change needed here.
        """
        return None

    # =================================================================
    #  Refresh — deliberately nothing
    # =================================================================
    async def _refresh(self, paths, mode: str) -> None:
        """No sweep, and that is the correct answer rather than a gap.

        The X32 reconciles because UDP drops datagrams silently and a fader can
        drift out of sync while everything looks healthy. This is TCP: bytes
        arrive in order or the connection is gone, and the watchdog notices the
        second case within twelve seconds. The desk pushes full state once at
        handshake and deltas thereafter, and there is no GET to sweep with
        anyway — a "refresh" that re-sent the All-Call would restart the state
        push mid-service for no benefit.
        """
        return None

    # =================================================================
    #  Monitor bus (design doc §6, research note §4)
    # =================================================================
    def _plan_monitor_source(self, cfg: MonitorBusConfig) -> MonitorPlan:
        """Dry run, and on this desk it stays a dry run.

        Qu's output patching lives on the surface's ``Routing`` pages and is not
        on the documented MIDI surface at all, so this adapter does not
        advertise ``MONITOR_BUS_ROUTING`` and :meth:`apply_monitor_plan` raises.
        What comes back is an install runbook: the exact steps to perform on
        the desk, in order, with the reasons attached. That is worth more than
        an automated patch anyway — it is done once, by an engineer standing at
        the console, and it wants checking rather than assuming.

        The recommendation is a dedicated stereo **Matrix** patched to Alt Out.
        Alt Out is a patch destination, not a mix; a Matrix is a real
        independent mix taking LR plus individual sources, so the remote
        operator gets programme-plus-ambience **independent of the FOH master
        fader**. Their ears do not go quiet when the tech pulls the room.
        """
        destination = MONITOR_DESTINATIONS.get(cfg.destination)
        if destination is None:
            return MonitorPlan(
                config=cfg, supported=False,
                reason=f"{cfg.destination!r} is not a Qu monitor destination; "
                       f"known: {', '.join(sorted(MONITOR_DESTINATIONS))}")

        has_matrix = self._profile.has_matrix if self._profile else False
        model = self._model_name()
        steps: List[MonitorStep] = []
        warnings: List[str] = []

        if cfg.source == "matrix":
            if not has_matrix:
                return MonitorPlan(
                    config=cfg, supported=False,
                    reason=f"{model} has no matrix at all — it is a reduced "
                           f"capability profile, not a smaller Qu-24. Plan a "
                           f"mix_bus source instead and accept that it costs "
                           f"the church one monitor send.")
            matrices = self._profile.matrices if self._profile else 1
            if not 1 <= int(cfg.index) <= matrices:
                return MonitorPlan(
                    config=cfg, supported=False,
                    reason=f"{model} has Matrix 1-{matrices}, got "
                           f"{cfg.index}")
            source_label = f"Matrix {int(cfg.index)}"
            steps.append(MonitorStep(
                description=f"Routing → Mix → select {source_label}, and set "
                            f"the LR→{source_label} send to unity. This is the "
                            f"programme feed, and it is independent of the FOH "
                            f"master fader",
                operation="surface_route_matrix",
                detail={"matrix": int(cfg.index), "source": "LR",
                        "level_db": 0.0},
            ))
            steps.append(MonitorStep(
                description=f"Add any ambience-mic or talkback sends to "
                            f"{source_label} the remote operator needs to hear",
                operation="surface_route_matrix_extras",
                detail={"matrix": int(cfg.index)},
            ))
        elif cfg.source == "mix_bus":
            mixes = self._profile.mixes if self._profile else 10
            if not 1 <= int(cfg.index) <= mixes:
                return MonitorPlan(
                    config=cfg, supported=False,
                    reason=f"{model} has Mix 1-{mixes}, got {cfg.index}")
            source_label = f"Mix {int(cfg.index)}"
            tap_name = "PRE" if Tap(cfg.tap) is Tap.PRE_FADER else "POST"
            steps.append(MonitorStep(
                description=f"Set every input channel's send to {source_label} "
                            f"{tap_name}-fader, so FOH's fader moves do not "
                            f"change what the remote operator is mixing",
                operation="set_send_tap",
                detail={"bus": int(cfg.index), "tap": tap_name},
            ))
            warnings.append(
                f"A Mix is a monitor send. Dedicating {source_label} to the "
                f"remote feed costs the church one wedge or IEM mix"
                f"{' — and a Qu-16 has no matrix to use instead' if not has_matrix else ''}.")
            if has_matrix:
                warnings.append(
                    "This desk has a Matrix. Prefer source='matrix': it is a "
                    "real independent mix, so the operator's feed survives the "
                    "tech pulling the FOH master.")
        elif cfg.source == "lr":
            source_label = "LR"
            steps.append(MonitorStep(
                description="Routing → Out Patch → patch LR to the remote feed "
                            "output",
                operation="surface_route_lr",
                detail={},
            ))
            warnings.append(
                "LR follows the FOH master fader. When the tech pulls the "
                "room, the remote operator's feed goes with it — which is "
                "exactly the failure a Matrix exists to avoid.")
        else:
            return MonitorPlan(
                config=cfg, supported=False,
                reason=f"{cfg.source!r} is not a Qu monitor source; use "
                       f"matrix, mix_bus or lr")

        steps.append(MonitorStep(
            description=f"Routing → Out Patch → patch {source_label} to "
                        f"{destination} "
                        f"{'/'.join(str(i) for i in cfg.dest_index)}",
            operation="surface_out_patch",
            detail={"source": source_label, "destination": destination,
                    "outputs": list(cfg.dest_index)},
        ))
        steps.append(MonitorStep(
            description=f"Feed {destination} into the remote-operator "
                        f"encoder's input",
            operation="physical_patch",
            detail={"destination": destination},
        ))

        warnings.append(
            "Every step here is performed on the desk surface. Qu's output "
            "patching is not on the documented MIDI surface, so this adapter "
            "plans the routing and cannot apply it — apply_monitor_plan will "
            "raise rather than pretend.")
        warnings.append(
            "A scene recall overwrites unsafed parameters. Scene-safe this "
            "routing on the desk, because this adapter cannot re-assert it "
            "for you the way the X32 adapter does.")
        if destination == "AR2412 spare output":
            warnings.append(
                "This assumes an AR2412 stagebox is fitted — it has 12 XLR "
                "outputs and is the escape hatch when the frame runs out.")

        return MonitorPlan(config=cfg, steps=tuple(steps),
                           warnings=tuple(warnings), supported=True)

    # =================================================================
    #  The escape hatch
    # =================================================================
    async def _send_raw(self, payload: Union[str, bytes, bytearray]) -> WriteReceipt:
        """Accept only complete, stateless messages from the supported subset.

        The Qu shutdown command is NRPN parameter 5F (protocol p.8), not
        SysEx. A prefix deny list misses it, including running-status forms
        and messages split across calls. Refuse all fragments, concatenations
        and unknown forms. Each allowed NRPN resets both selectors and both
        data bytes; it cannot inherit a dangerous selector from a prior call.
        """
        if isinstance(payload, str):
            raise WriteRejected("Qu raw frames are MIDI bytes, not text")
        frame = bytes(payload)
        if frame == b"\xfe":
            allowed = True
        else:
            channel = self._require_channel()
            allowed = False
            if len(frame) == 3:
                status, strip, velocity = frame
                allowed = (status == (0x90 | channel)
                           and self._target_for_strip(strip) is not None
                           and 1 <= velocity <= 0x7F)
            elif len(frame) == 12:
                status = 0xB0 | channel
                strip, param, value, index = frame[2], frame[5], frame[8], frame[11]
                allowed = (frame[0::3] == bytes([status] * 4)
                           and frame[1::3] == bytes.fromhex("63 62 06 26")
                           and self._target_for_strip(strip) is not None
                           and value < 0x80
                           and ((param == 0x17 and index == 0x07)
                                or (param == 0x20 and index <= 0x06)
                                or (param in (0x50, 0x55) and index <= 0x06
                                    and value in (0, 1))))
        if not allowed:
            raise WriteRejected("Qu raw MIDI requires one complete supported input "
                                "fader, mute, Mix send or Active Sense message; "
                                "fragments, running status and unknown parameters "
                                "are refused (including shutdown NRPN 5F)")
        self._emit_frame(frame)
        return WriteReceipt(accepted=True, verified=False,
                            reason="raw MIDI — the desk acknowledges nothing "
                                   "on this protocol",
                            path=("raw",), value=None)
