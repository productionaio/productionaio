"""An Allen & Heath Qu that lives in the test process.

The research note calls this "the highest-ROI test asset", and the reason is
blunt: **no Qu emulator exists.** A&H ship none and none was found in the wild;
Qu-Pad's offline demo mode runs its UI without opening a socket, so it is
useless as a protocol target. Without this file the handshake, the MIDI
channel discovery, the Active-Sense keepalive, the inbound watchdog and the
reconnect path could only ever be tested in a church.

So this is a desk-shaped state machine plus a :class:`QuTransport` that carries
bytes to it and replies back. No socket is bound, no port is claimed, and no
wall-clock time passes — but everything above the transport is the real
adapter.

What it models, and why each one is here:

* **the All-Call handshake**, with a settable ``BoxID`` and MIDI channel — so a
  test can point the adapter at a Qu-16 and watch the matrix capability
  disappear, and can set the channel to something other than 1 and watch every
  status byte follow it;
* **the initial state push and its End-Sync terminator** — so "connected but
  not yet synced" is a state the adapter has to handle rather than a race it
  gets away with;
* **Active Sense in both directions** — the desk's own every-300 ms heartbeat,
  and the count of ours, so a keepalive that stops shows up as a number;
* **NRPN quartets and mute notes folded into one dict**, so a test can assert
  what the desk actually holds rather than what we sent;
* **scene recalls recorded with their bank state**, which is what makes the
  bank-select landmine testable at all: the stub ignores a Program Change
  whose bank is not zero, exactly as the desk does, and records the miss;
* **the desk going away**, for the watchdog and reconnect paths.

The stub decodes with the shipping
:class:`~modules.audio.frames.qu_midi.MidiStreamParser`. That is deliberate but
not free — a parser bug would be symmetric and invisible here — so the parser
is pinned independently against hand-written byte vectors in
``tests/audio/frames/test_qu_midi.py``, and this file is not that test.
"""

import asyncio
from typing import Callable, Dict, List, Optional, Tuple

from modules.audio.base import ConsoleUnreachable
from modules.audio.frames import qu_midi as qu
from modules.audio.qu import QuTransport


class QuStub:
    """The desk. Answers the All-Call, pushes state, and holds parameters."""

    def __init__(self, *, box_id: int = 3, midi_channel: int = 0,
                 firmware: Tuple[int, ...] = (1, 90),
                 answer_all_call: bool = True,
                 send_end_sync: bool = True,
                 initial_push: Optional[Dict[Tuple[int, int, int], int]] = None,
                 clock: Optional[Callable[[], float]] = None) -> None:
        self.box_id = int(box_id)
        #: The desk's MIDI channel, 0-based. **Not** 0 by default in the tests
        #: that matter — the whole point is that the adapter must use what the
        #: handshake tells it.
        self.midi_channel = int(midi_channel)
        self.firmware = tuple(firmware)
        #: Set False to model a desk that is off, firewalled, at the wrong
        #: address, or already holding its one MIDI connection for someone
        #: else. The connect path must time out, not hang.
        self.answer_all_call = bool(answer_all_call)
        #: Set False to model a desk that never terminates its state push.
        self.send_end_sync = bool(send_end_sync)
        #: (strip, param, index) → value, pushed right after the handshake.
        self.initial_push = dict(initial_push or {})
        self._clock = clock or (lambda: 0.0)

        self._parser = qu.MidiStreamParser()

        #: (strip, param, index) → value, as the desk holds it.
        self.state: Dict[Tuple[int, int, int], int] = {}
        #: strip → muted, from Note On velocity.
        self.mutes: Dict[int, bool] = {}
        #: Every whole message received, in order.
        self.received: List[qu.MidiMessage] = []
        #: Raw bytes received, for byte-level assertions.
        self.received_bytes = bytearray()
        #: Scenes the desk actually recalled — bank was zero.
        self.scene_recalls: List[int] = []
        #: Program Changes the desk *ignored* because no bank was selected.
        #: The Qu's real behaviour, and the only way the landmine is visible.
        self.ignored_program_changes: List[int] = []
        #: Bank Select state, MSB and LSB, as the desk tracks it. ``None``
        #: means no bank has ever been selected on this connection — which is
        #: precisely the state in which a Program Change does nothing.
        self.bank: Optional[Tuple[int, int]] = None
        #: Active Sense bytes we have received from the adapter.
        self.active_sense_received = 0
        #: Messages that arrived on the wrong MIDI channel. A test asserts this
        #: is empty; a desk simply ignores them, which is why hard-coding the
        #: channel produces a console that is connected and inert.
        self.wrong_channel: List[qu.MidiMessage] = []
        #: Parameters the adapter wrote that this stub does not model.
        #: Recorded rather than raised — raising would surface as a dropped
        #: connection and hide the actual mistake.
        self.errors: List[str] = []
        #: SysEx the adapter sent that was not the All-Call. Must stay empty:
        #: the opcode allow-list is supposed to make it impossible.
        self.unexpected_sysex: List[bytes] = []
        #: Set by :meth:`go_away`; every later send raises.
        self.reachable = True

    # ── clock ───────────────────────────────────────────────────────
    def now(self) -> float:
        return self._clock()

    def set_clock(self, clock: Callable[[], float]) -> None:
        self._clock = clock

    # ── faults ──────────────────────────────────────────────────────
    def go_away(self) -> None:
        """The desk drops off the network."""
        self.reachable = False

    def come_back(self) -> None:
        self.reachable = True

    # ── the wire ────────────────────────────────────────────────────
    def handle(self, data: bytes) -> List[bytes]:
        """Bytes in, zero or more reply byte-strings out."""
        self.received_bytes.extend(data)
        replies: List[bytes] = []
        for message in self._parser.feed(data):
            self.received.append(message)
            replies.extend(self._respond(message))
        return replies

    def _respond(self, message: qu.MidiMessage) -> List[bytes]:
        if message.status == qu.ACTIVE_SENSE:
            self.active_sense_received += 1
            return []
        if message.is_sysex:
            return self._respond_sysex(message.raw)

        if message.channel is not None and message.channel != self.midi_channel:
            self.wrong_channel.append(message)
            return []

        status = message.status & 0xF0
        if status == qu.STATUS_NOTE_ON and len(message.data) == 2:
            if message.data[1] != 0:  # protocol p.5: releases are ignored
                self.mutes[message.data[0]] = message.data[1] >= 0x40
            return []
        if status == qu.STATUS_PROGRAM_CHANGE and len(message.data) == 1:
            return self._respond_program_change(message.data[0])
        if status == qu.STATUS_CONTROL_CHANGE and len(message.data) == 2:
            controller = message.data[0]
            if controller == qu.CC_BANK_SELECT_MSB:
                self.bank = (message.data[1], self.bank[1] if self.bank else 0)
                return []
            if controller == qu.CC_BANK_SELECT_LSB:
                self.bank = (self.bank[0] if self.bank else 0, message.data[1])
                return []
            event = self._parser.nrpn_event(message)
            if event is not None and event.value is not None:
                self._apply(event)
            return []
        return []

    def _respond_program_change(self, program: int) -> List[bytes]:
        """A Program Change only lands when Bank 1 is selected.

        This is the landmine, modelled: the Qu ignores an unbanked Program
        Change *silently*. The frame is well-formed, the desk accepts the
        bytes, and nothing happens — so the only way a test can see the bug is
        for the stub to refuse it the same way and count the refusal.
        """
        if self.bank != (0, 0):
            self.ignored_program_changes.append(program + 1)
            return []
        self.scene_recalls.append(program + 1)
        return []

    def _apply(self, event: qu.NrpnEvent) -> None:
        known = {qu.PARAM_FADER, qu.PARAM_SEND_LEVEL, qu.PARAM_SEND_ASSIGN,
                 qu.PARAM_SEND_TAP}
        if event.param not in known:
            self.errors.append(
                f"NRPN param 0x{event.param:02X} on strip {event.strip} is not "
                f"in this stub's model — the adapter built an address the "
                f"protocol notes do not document")
            return
        self.state[(event.strip, event.param, event.index or 0)] = event.value

    def _respond_sysex(self, raw: bytes) -> List[bytes]:
        expected = qu.all_call(ipad_flag=0)
        if raw != expected:
            self.unexpected_sysex.append(raw)
            return []
        if not self.answer_all_call:
            return []
        replies = [self.all_call_reply()]
        replies.extend(self.state_push())
        if self.send_end_sync:
            replies.append(self.end_sync())
        return replies

    # ── frames the desk originates ──────────────────────────────────
    def all_call_reply(self) -> bytes:
        """``F0 …header… 0N 11 <BoxID> <Version…> F7``.

        Built by hand rather than through :func:`qu_midi.sysex`, because that
        function's allow-list refuses every opcode but the All-Call — which is
        the property under test. A desk is allowed to say things we are not.
        """
        return (qu.SYSEX_HEADER
                + bytes((self.midi_channel, qu.OPCODE_ALL_CALL_REPLY,
                         self.box_id))
                + bytes(self.firmware) + b"\xf7")

    def end_sync(self) -> bytes:
        """``F0 …header… 0N 14 F7`` — the state push is complete."""
        return (qu.SYSEX_HEADER
                + bytes((self.midi_channel, qu.OPCODE_END_SYNC)) + b"\xf7")

    def state_push(self) -> List[bytes]:
        """What the desk sends unprompted between the reply and the End-Sync."""
        out = []
        for (strip, param, index), value in self.initial_push.items():
            self.state[(strip, param, index)] = value
            out.append(qu.nrpn(self.midi_channel, strip, param, value, index))
        return out

    def delta_fader(self, strip: int, db: float) -> bytes:
        """A fader move made by *someone else* — FOH, or a Qu-Pad tablet."""
        byte = qu.db_to_fader_byte(db)
        self.state[(strip, qu.PARAM_FADER, qu.FADER_INDEX)] = byte
        return qu.nrpn(self.midi_channel, strip, qu.PARAM_FADER, byte,
                       qu.FADER_INDEX)

    def delta_mute(self, strip: int, muted: bool) -> bytes:
        self.mutes[strip] = muted
        return qu.mute_frame(self.midi_channel, strip, muted)

    def heartbeat(self) -> bytes:
        """The desk's own Active Sense, emitted every ~300 ms when idle."""
        return qu.active_sense()

    # ── readers for assertions ──────────────────────────────────────
    def fader_byte(self, strip: int) -> Optional[int]:
        return self.state.get((strip, qu.PARAM_FADER, qu.FADER_INDEX))

    def fader_db(self, strip: int) -> Optional[float]:
        byte = self.fader_byte(strip)
        return None if byte is None else qu.fader_byte_to_db(byte)

    def send_byte(self, strip: int, index: int) -> Optional[int]:
        return self.state.get((strip, qu.PARAM_SEND_LEVEL, index))


class StubQuTransport(QuTransport):
    """Carries bytes between the real adapter and a :class:`QuStub`.

    Replies are delivered through ``loop.call_soon`` rather than inline, so the
    adapter sees the same "reply arrives on a later turn of the loop" ordering
    a real socket gives it. Delivering inline would hide every ordering bug the
    handshake could have — and the handshake is the one place this protocol
    makes ordering load-bearing.
    """

    def __init__(self, stub: QuStub, host: str = "",
                 port: int = qu.QU_MIDI_PORT) -> None:
        self.stub = stub
        self.host = host
        self.port = port
        self._on_bytes: Optional[Callable[[bytes], None]] = None
        self._on_lost: Optional[Callable[[Optional[BaseException]], None]] = None
        self._open = False
        self.sent: List[bytes] = []

    async def open(self, on_bytes, on_lost) -> None:
        if self.port in qu.QU_APP_PORTS:
            raise ConsoleUnreachable(
                f"port {self.port} is the Qu app protocol, not MIDI")
        if not self.stub.reachable:
            raise ConsoleUnreachable(f"stub Qu at {self.host} is not reachable")
        self._on_bytes = on_bytes
        self._on_lost = on_lost
        self._open = True

    def send(self, data: bytes) -> None:
        if not self._open:
            raise ConsoleUnreachable("stub transport is closed")
        if not self.stub.reachable:
            raise ConsoleUnreachable("stub Qu went away")
        self.sent.append(bytes(data))
        for reply in self.stub.handle(bytes(data)):
            self._deliver_later(reply)

    def _deliver_later(self, data: bytes) -> None:
        try:
            loop = asyncio.get_event_loop()
        except RuntimeError:                      # pragma: no cover
            return
        loop.call_soon(self.deliver, data)

    def deliver(self, data: bytes) -> None:
        """Push bytes up as though the desk had sent them unprompted."""
        if self._open and self._on_bytes is not None:
            self._on_bytes(bytes(data))

    def drop_connection(self, exc: Optional[BaseException] = None) -> None:
        """Model the socket closing under us."""
        self._open = False
        if self._on_lost is not None:
            self._on_lost(exc or ConsoleUnreachable("stub transport dropped"))

    async def close(self) -> None:
        self._open = False

    @property
    def is_open(self) -> bool:
        return self._open


def stub_factory(stub: QuStub,
                 record: Optional[List[StubQuTransport]] = None
                 ) -> Callable[[str, int], StubQuTransport]:
    """A ``transport_factory`` for :class:`~modules.audio.qu.QuAdapter`.

    Appends each transport it builds to `record`, so a test can reach the one
    the adapter is currently holding — reconnect builds a new one.
    """
    def _make(host: str, port: int) -> StubQuTransport:
        transport = StubQuTransport(stub, host, port)
        if record is not None:
            record.append(transport)
        return transport
    return _make


async def instant(_seconds: float) -> None:
    """A sleep that yields to the loop but consumes no wall-clock time.

    Injected as the adapter's ``sleep_fn`` so a test pays nothing for the MIDI
    byte pacer. The *interval* is untouched — only the waiting is faked, and
    the pacer's own arithmetic is asserted separately in
    ``test_qu_adapter.py``.

    It still yields: a pacer that never gave the loop a turn would starve the
    handshake reply it is waiting on.
    """
    await asyncio.sleep(0)
