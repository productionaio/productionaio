"""``MockConsole`` — a dict-backed console that lies in all the right ways.

No emulator exists for any board in scope, so stubs are the only CI story
(design doc §10B). This one is in-process and protocol-free: it exists to test
*the contract*, not the wire. Wire-level stubs (``x32_stub``, ``qu_stub``,
``sq_stub``) arrive with their adapters.

The point is the quirks. A mock that behaves ideally would let the base class
ship bugs that only appear on hardware, so each real board's most awkward
behaviour is a flag here:

============================  ==========================================
``write_acknowledges=False``  **X32/UDP.** No NAK, and the console never
                              echoes your own writes back to you. A lost
                              command is indistinguishable from a rejected
                              one — combine with ``packet_loss`` to prove
                              the optimistic-then-``STALE`` path.
``supports_readback=False``   No GET on this protocol, so tier-3 verified
                              writes come back ``verified=False`` with a
                              reason rather than pretending.
``fader_law_required=True``   **SQ.** The NRPN Fader Law is a console-side
                              global that MIDI cannot read, and every level
                              byte means something different depending on
                              it. Writes raise ``ConfigurationRequired``
                              until an engineer sets it.
``single_connection=True``    **Qu.** Exactly one MIDI connection
                              mixer-wide. A second client is refused by the
                              *desk*, which is a different failure from the
                              broker refusing a second adapter.
``editor_evicts_us=True``     **CL/QL.** The Editor drops our RCP session
                              the moment it connects, silently from the
                              operator's side. Drive it with
                              :meth:`MockConsole.simulate_editor_connect`.
``self_describing=True``      **TF.** Capabilities are discovered at connect
                              rather than read from a model table.
``fader_step_db=0.6``         **Qu.** 7-bit faders quantise, so a read-back
                              never equals what you wrote.
============================  ==========================================

Packet loss is driven by a seeded ``random.Random`` so a failing CI run is
reproducible from the seed rather than "flaky".
"""

from __future__ import annotations

import asyncio
import random
from dataclasses import dataclass
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple, Union

from .base import (
    MINUS_INF,
    AudioConsole,
    ConfigField,
    ConsoleUnreachable,
    DenyRule,
    DeviceInfo,
    MeterFrame,
    MonitorBusConfig,
    MonitorPlan,
    MonitorStep,
    SceneRef,
    SubscriptionHandle,
    Target,
    WriteOp,
    WriteReceipt,
)
from .capabilities import Capabilities, Capability, VendorApp


@dataclass
class MockQuirks:
    """Injectable misbehaviour. Defaults describe an ideal console."""

    #: False models X32 over UDP: no NAK, and no echo of your own write.
    write_acknowledges: bool = True
    #: False models a protocol with no GET, so tier-3 writes cannot verify.
    supports_readback: bool = True
    #: False models X32: the desk pushes your change to *other* clients only.
    echoes_own_writes: bool = True
    #: Qu: exactly one connection mixer-wide, enforced by the desk.
    single_connection: bool = False
    #: CL/QL: the vendor editor evicts our session outright.
    editor_evicts_us: bool = False
    #: TF: capabilities arrive at connect rather than from a model table.
    self_describing: bool = False
    #: SQ: the fader law is undiscoverable and has no safe default.
    fader_law_required: bool = False
    #: Qu's 7-bit fader is ~0.6 dB near unity. 0.0 means exact.
    fader_step_db: float = 0.0
    #: Simulated per-call wire latency, seconds.
    latency_s: float = 0.0
    #: 0.0–1.0. Only meaningful with ``write_acknowledges=False`` — on a
    #: protocol with an ack, a dropped frame is a retransmit, not a lie.
    packet_loss: float = 0.0
    #: Seed for the loss generator, so a red CI run reproduces.
    seed: int = 1979


#: Deny rules every mock carries. Real adapters populate their own from the
#: research docs; these mirror two of them so the conformance suite has
#: something concrete to assert against (design doc §9 tier 1).
DEFAULT_MOCK_DENY_RULES: Tuple[DenyRule, ...] = (
    DenyRule(
        name="x32_prefs_ip",
        reason="the spec's own note reads 'Use with Caution!' — a malformed "
               "write bricks network access until someone walks to the desk",
        address_prefix="/-prefs/ip/",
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
        name="qu_remote_shutdown",
        reason="powers the console down mid-service (Qu firmware V1.9+)",
        byte_prefix=bytes.fromhex("F000001A5011017F"),
    ),
)


class MockConsole(AudioConsole):
    """In-process console for the conformance suite and for adapter tests."""

    #: Consoles (not adapters) currently held open, keyed by simulated desk id.
    #: Models the *desk's* connection cap, which is a different constraint from
    #: the broker's one-adapter-per-endpoint rule.
    _OPEN_DESKS: Dict[str, "MockConsole"] = {}

    DEFAULT_CAPABILITIES: Capabilities = frozenset({
        Capability.FADER, Capability.MUTE, Capability.PAN, Capability.SEND,
        Capability.SEND_TAP, Capability.EQ, Capability.COMP, Capability.GATE,
        Capability.PREAMP_GAIN, Capability.PHANTOM, Capability.DCA,
        Capability.DCA_LEVEL, Capability.DCA_MUTE, Capability.MATRIX,
        Capability.AUDIO_GROUPS, Capability.MUTE_GROUPS,
        Capability.CHANNEL_NAMES, Capability.SCENE_RECALL,
        Capability.SCENE_STORE, Capability.SCENE_NAMES, Capability.METERS,
        Capability.MONITOR_BUS, Capability.MONITOR_BUS_ROUTING,
    })

    def __init__(self, *, name: str = "mock",
                 endpoint: Optional[str] = None,
                 desk_id: Optional[str] = None,
                 capabilities: Optional[Capabilities] = None,
                 discoverable_capabilities: Optional[Capabilities] = None,
                 quirks: Optional[MockQuirks] = None,
                 device_info: Optional[DeviceInfo] = None,
                 scenes: Optional[Iterable[SceneRef]] = None,
                 vendor_apps: Optional[Dict[Capability, VendorApp]] = None,
                 deny_rules: Optional[Tuple[DenyRule, ...]] = None,
                 **kwargs: Any) -> None:
        super().__init__(name=name, endpoint=endpoint, **kwargs)
        self.quirks = quirks or MockQuirks()
        self._caps: Capabilities = frozenset(
            self.DEFAULT_CAPABILITIES if capabilities is None else capabilities)
        self._discoverable: Capabilities = frozenset(discoverable_capabilities or ())
        self._declared_info = device_info or DeviceInfo(
            model="MockConsole", vendor="ProductionAIO", firmware="0.0.0",
            channels=32, buses=16, matrices=6, dcas=8)
        self._deny_rules = deny_rules if deny_rules is not None else DEFAULT_MOCK_DENY_RULES
        self._vendor_apps = dict(vendor_apps or {})
        self.desk_id = desk_id or endpoint or f"desk-{id(self)}"

        #: The simulated desk's *actual* state — what the mirror is trying to
        #: track. Tests assert against this to prove a write really landed.
        self.desk: Dict[Tuple[Any, ...], Any] = {}
        self.desk[("scenes",)] = list(scenes) if scenes is not None else [
            SceneRef(1, "Sunday AM"), SceneRef(2, "Midweek"),
            SceneRef(3, "", blank=True),
        ]

        #: Everything the adapter was asked to put on the wire, in order.
        self.sent: List[WriteOp] = []
        self.raw_sent: List[Union[str, bytes]] = []
        self.dropped: List[WriteOp] = []
        self.refresh_calls: List[Tuple[Optional[Tuple], str]] = []
        self.monitor_applications: List[MonitorPlan] = []
        self.connect_calls = 0
        self.disconnect_calls = 0

        self._rng = random.Random(self.quirks.seed)
        self._meter_tasks: Dict[int, "asyncio.Task"] = {}
        self._editor_up = False

    # ── contract ────────────────────────────────────────────────────
    def capabilities(self) -> Capabilities:
        if self.quirks.self_describing and self._connected:
            return self._caps | self._discoverable
        return self._caps

    def set_capabilities(self, capabilities: Capabilities) -> None:
        """Swap the advertised set — for tests that walk the whole matrix."""
        self._caps = frozenset(capabilities)

    def deny_list(self) -> Tuple[DenyRule, ...]:
        return self._deny_rules

    def required_config(self) -> Tuple[ConfigField, ...]:
        if not self.quirks.fader_law_required:
            return ()
        return (ConfigField(
            key="fader_law",
            label="NRPN Fader Law",
            kind="choice",
            choices=("linear_taper", "audio_taper"),
            required=True,
            reason="A console-side global that MIDI cannot read. Every level "
                   "byte means something different depending on it, so a "
                   "hidden default puts every fader in the wrong place.",
        ),)

    def fader_quantisation_db(self, target: Target) -> float:
        return self.quirks.fader_step_db

    # ── transport ───────────────────────────────────────────────────
    async def _transport_connect(self, timeout: float) -> DeviceInfo:
        self.connect_calls += 1
        await self._wire_delay()
        if self._editor_up and self.quirks.editor_evicts_us:
            raise ConsoleUnreachable(
                f"{self.name}: the vendor editor holds the console — even RCP "
                f"is dropped while Editor is connected")
        if self.quirks.single_connection:
            held = self._OPEN_DESKS.get(self.desk_id)
            if held is not None and held is not self:
                raise ConsoleUnreachable(
                    f"{self.name}: desk {self.desk_id} allows exactly one "
                    f"connection mixer-wide and {held.name} has it")
            self._OPEN_DESKS[self.desk_id] = self
        return self._declared_info

    async def _transport_disconnect(self) -> None:
        self.disconnect_calls += 1
        await self._wire_delay()
        if self._OPEN_DESKS.get(self.desk_id) is self:
            del self._OPEN_DESKS[self.desk_id]

    async def _transport_ping(self) -> float:
        await self._wire_delay()
        return self.quirks.latency_s

    async def _wire_delay(self) -> None:
        if self.quirks.latency_s > 0:
            await asyncio.sleep(self.quirks.latency_s)

    # ── writes ──────────────────────────────────────────────────────
    async def _send_write(self, op: WriteOp) -> WriteReceipt:
        await self._wire_delay()
        self.sent.append(op)

        lost = (not self.quirks.write_acknowledges
                and self.quirks.packet_loss > 0
                and self._rng.random() < self.quirks.packet_loss)
        if lost:
            # The whole point: an accepted receipt for a command that never
            # arrived. Only the TTL demotion will ever reveal it.
            self.dropped.append(op)
            return WriteReceipt(accepted=True, verified=False,
                                reason="", path=op.path, value=op.value)

        self.desk[op.path] = self._quantise(op)
        if op.kind == "scene_recall":
            self.desk[("scene", "current")] = op.value
        if op.kind == "scene_store" and isinstance(op.value, SceneRef):
            scenes = [s for s in self.desk.get(("scenes",), [])
                      if s.index != op.value.index]
            scenes.append(op.value)
            self.desk[("scenes",)] = sorted(scenes, key=lambda s: s.index)

        # Report what the desk will actually hold, quantisation included.
        held = self.desk[op.path]
        if not self.quirks.write_acknowledges:
            # X32: the transport took it; that is all anyone can say.
            return WriteReceipt(accepted=True, verified=False, path=op.path,
                                value=held)
        return WriteReceipt(accepted=True, verified=False, path=op.path,
                            value=held)

    async def _post_write(self, op: WriteOp, receipt: WriteReceipt) -> None:
        # A desk that echoes your own write back corroborates it immediately,
        # so the entry never spends time OPTIMISTIC. X32 does not, which is why
        # the optimistic-then-STALE path exists at all.
        if self.quirks.echoes_own_writes and op.path in self.desk:
            self._mirror.set_confirmed(op.path, self.desk[op.path], source=self.name)

    def _quantise(self, op: WriteOp) -> Any:
        """Model a 7-bit fader: the desk stores a step, not what you asked for."""
        step = self.quirks.fader_step_db
        if op.kind != "fader" or step <= 0 or not isinstance(op.value, float):
            return op.value
        if op.value == MINUS_INF:
            return MINUS_INF
        return round(op.value / step) * step

    async def _read_back(self, op: WriteOp) -> Any:
        if not self.quirks.supports_readback:
            return None
        await self._wire_delay()
        if (self.quirks.packet_loss > 0
                and self._rng.random() < self.quirks.packet_loss):
            return None
        return self.desk.get(op.path)

    async def _send_raw(self, payload: Union[str, bytes, bytearray]) -> WriteReceipt:
        await self._wire_delay()
        self.raw_sent.append(payload)
        return WriteReceipt(accepted=True, verified=False, value=payload)

    # ── refresh ─────────────────────────────────────────────────────
    async def _refresh(self, paths: Optional[Tuple[Tuple[Any, ...], ...]],
                       mode: str) -> None:
        await self._wire_delay()
        self.refresh_calls.append((paths, mode))
        if paths is not None:
            wanted = [p for p in paths if p in self.desk]
        elif mode == "full":
            wanted = list(self.desk.keys())
        else:
            known = self._mirror.reconcile_slice(8)
            wanted = [p for p in known if p in self.desk] or list(self.desk.keys())
        for path in wanted:
            self._mirror.set_confirmed(path, self.desk[path], source=self.name)

    # ── console-side pushes, for tests ──────────────────────────────
    def push_delta(self, path: Tuple[Any, ...], value: Any) -> None:
        """Simulate the desk telling us something — a delta, or another
        operator's move. Promotes an optimistic entry to ``CONFIRMED``."""
        key = tuple(path)
        self.desk[key] = value
        self._mirror.promote_if_matching(
            key, value, tolerance=self.quirks.fader_step_db, source=self.name)

    def simulate_editor_connect(self) -> None:
        """The volunteer opens CL/QL Editor.

        Our socket is gone before we can react — detection runs *after* the
        console has already dropped us, so this drops the session outright.
        """
        self._editor_up = True
        if not self.quirks.editor_evicts_us:
            return
        self._connected = False
        self._mirror.demote_all("evicted by vendor editor")
        if self._OPEN_DESKS.get(self.desk_id) is self:
            del self._OPEN_DESKS[self.desk_id]
        self._emit("console_handed_off",
                   {"console": self.name, "reason": "vendor editor connected"})

    def simulate_editor_disconnect(self) -> None:
        self._editor_up = False

    async def is_editor_active(self):
        from .base import Confidence, Reading
        if not self.quirks.editor_evicts_us:
            # Qu-shaped: nothing can block us, and that is knowable.
            return Reading(value=False, confidence=Confidence.CONFIRMED,
                           updated_at=self._time(), source=self.name,
                           path=("editor_active",))
        if self._editor_up:
            # Inferential only — our socket dropped and reconnect is refused.
            return Reading(value=True, confidence=Confidence.OPTIMISTIC,
                           updated_at=self._time(), source=self.name,
                           path=("editor_active",))
        return Reading.unknown(path=("editor_active",), source=self.name)

    # ── meters ──────────────────────────────────────────────────────
    @property
    def meter_tasks_running(self) -> int:
        """Live meter tasks. The conformance suite asserts this returns to 0."""
        return sum(1 for t in self._meter_tasks.values() if not t.done())

    async def _start_meters(self, handle: SubscriptionHandle, banks: Tuple[str, ...],
                            rate_hz: float, cb: Callable[[MeterFrame], None]) -> None:
        period = 1.0 / rate_hz if rate_hz > 0 else 0.05

        async def _pump() -> None:
            tick = 0
            try:
                while True:
                    await asyncio.sleep(period)
                    tick += 1
                    for bank in banks:
                        # Values deliberately exceed 0 dBFS: X32 meter floats
                        # carry headroom to ≈ +18, and clamping at unity would
                        # hide the clipping an operator most needs to see.
                        cb(MeterFrame(bank=bank,
                                      values=(-90.0, -18.0, 0.0, 12.0),
                                      at=self._time()))
            except asyncio.CancelledError:
                raise

        self._meter_tasks[handle.id] = asyncio.ensure_future(_pump())

    async def _stop_meters(self, handle: SubscriptionHandle) -> None:
        task = self._meter_tasks.pop(handle.id, None)
        if task is None:
            return
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

    # ── monitor bus ─────────────────────────────────────────────────
    def _plan_monitor_source(self, cfg: MonitorBusConfig) -> MonitorPlan:
        if cfg.source == "matrix" and Capability.MATRIX not in self.capabilities():
            return MonitorPlan(
                config=cfg, supported=False,
                reason="this console has no matrix",
                warnings=("Falling back to a Mix costs the church a monitor send.",),
            )
        return MonitorPlan(
            config=cfg,
            steps=(
                MonitorStep(
                    description=f"Feed every input channel to {cfg.source} "
                                f"{cfg.index} at {cfg.tap} — so FOH's moves do "
                                f"not change what the remote operator mixes",
                    operation="set_send_tap",
                    detail={"source": cfg.source, "index": cfg.index,
                            "tap": str(cfg.tap)},
                ),
                MonitorStep(
                    description=f"Patch {cfg.source} {cfg.index} master to "
                                f"{cfg.destination} {list(cfg.dest_index)}, "
                                f"post-fader and post-mute",
                    operation="patch_output",
                    detail={"destination": cfg.destination,
                            "dest_index": list(cfg.dest_index)},
                    derived=True,
                ),
                MonitorStep(
                    description=f"Name the bus {cfg.name!r}",
                    operation="set_bus_name",
                    detail={"name": cfg.name},
                ),
            ),
            warnings=(
                "Bus Pre/Post moves in pairs on some desks — this may touch a "
                "bus you did not name.",
            ),
        )

    async def _apply_monitor_plan(self, plan: MonitorPlan) -> WriteReceipt:
        await self._wire_delay()
        self.monitor_applications.append(plan)
        self.desk[("monitor", "plan")] = plan.config.name
        return WriteReceipt(accepted=True, verified=False,
                            path=("monitor", "plan"), value=plan.config.name)

    # =================================================================
    #  Board-shaped presets
    # =================================================================
    @classmethod
    def x32(cls, **kwargs: Any) -> "MockConsole":
        """OSC over UDP: no NAK, no echo of your own writes, but GET works."""
        kwargs.setdefault("name", "mock-x32")
        kwargs.setdefault("device_info", DeviceInfo(
            model="X32", vendor="Behringer", firmware="4.06",
            channels=32, buses=16, matrices=6, dcas=8))
        kwargs.setdefault("quirks", MockQuirks(
            write_acknowledges=False, echoes_own_writes=False,
            supports_readback=True))
        return cls(**kwargs)

    @classmethod
    def qu16(cls, **kwargs: Any) -> "MockConsole":
        """One MIDI connection mixer-wide, 7-bit faders, and *no matrix at all*.

        Qu-16 is a reduced profile, not a scaled-down Qu-24 — the matrix and
        the audio groups are absent, which is what forces capability profiles
        from a nice idea into a tested one.
        """
        kwargs.setdefault("name", "mock-qu16")
        kwargs.setdefault("device_info", DeviceInfo(
            model="Qu-16", vendor="Allen & Heath", firmware="1.9",
            channels=16, buses=10, matrices=0, dcas=4))
        kwargs.setdefault("capabilities", cls.DEFAULT_CAPABILITIES - {
            Capability.MATRIX, Capability.AUDIO_GROUPS})
        kwargs.setdefault("quirks", MockQuirks(
            single_connection=True, fader_step_db=0.6))
        return cls(**kwargs)

    @classmethod
    def sq(cls, **kwargs: Any) -> "MockConsole":
        """No handshake, an unreadable fader law, and no processing over MIDI.

        SQ's PEQ, GEQ, gate, compressor, preamp gain and channel names are not
        in the MIDI spec at all — so the adapter advertises vendor-app tokens
        and the UI offers a button, never a fake EQ curve.
        """
        mixpad = VendorApp(
            name="SQ MixPad", vendor="Allen & Heath",
            platforms=frozenset({"ipados"}), console_ports=(51325,),
            consumes_slot=True, evicts_us=False,
            launch_hint="Open SQ MixPad and connect to the console's tailnet address",
            docs_url="https://www.allen-heath.com/hardware/sq/",
        )
        kwargs.setdefault("name", "mock-sq")
        kwargs.setdefault("device_info", DeviceInfo(
            model="SQ-6", vendor="Allen & Heath", firmware="1.6",
            channels=48, buses=12, matrices=3, dcas=8))
        kwargs.setdefault("capabilities", (cls.DEFAULT_CAPABILITIES - {
            Capability.EQ, Capability.COMP, Capability.GATE,
            Capability.PREAMP_GAIN, Capability.CHANNEL_NAMES,
            Capability.METERS,
        }) | {
            Capability.EQ_VIA_VENDOR_APP, Capability.GEQ_VIA_VENDOR_APP,
            Capability.COMP_VIA_VENDOR_APP, Capability.GATE_VIA_VENDOR_APP,
            Capability.PREAMP_GAIN_VIA_VENDOR_APP,
            Capability.CHANNEL_NAMES_VIA_VENDOR_APP,
        })
        kwargs.setdefault("quirks", MockQuirks(fader_law_required=True))
        kwargs.setdefault("vendor_apps", {
            Capability.EQ_VIA_VENDOR_APP: mixpad,
            Capability.GEQ_VIA_VENDOR_APP: mixpad,
            Capability.COMP_VIA_VENDOR_APP: mixpad,
            Capability.GATE_VIA_VENDOR_APP: mixpad,
            Capability.PREAMP_GAIN_VIA_VENDOR_APP: mixpad,
            Capability.CHANNEL_NAMES_VIA_VENDOR_APP: mixpad,
        })
        return cls(**kwargs)

    @classmethod
    def clql(cls, **kwargs: Any) -> "MockConsole":
        """The one board where the hybrid is exclusive, not additive.

        Editor evicts our RCP client at the socket level, and dynamics exposes
        threshold with no ratio — partial native, so ``COMP_PARTIAL`` sits
        alongside the vendor token rather than replacing it.
        """
        editor = VendorApp(
            name="CL/QL Editor", vendor="Yamaha",
            platforms=frozenset({"windows", "macos"}), console_ports=(49280,),
            consumes_slot=True, evicts_us=True,
            launch_hint="Hand off first — Editor will drop our session either way",
            docs_url="https://www.yamaha.com/proaudio/",
        )
        kwargs.setdefault("name", "mock-clql")
        kwargs.setdefault("device_info", DeviceInfo(
            model="QL5", vendor="Yamaha", firmware="5.5",
            channels=64, buses=16, matrices=8, dcas=16))
        kwargs.setdefault("capabilities", (cls.DEFAULT_CAPABILITIES - {
            Capability.EQ, Capability.COMP, Capability.GATE,
        }) | {
            Capability.COMP_PARTIAL, Capability.EQ_VIA_VENDOR_APP,
            Capability.COMP_VIA_VENDOR_APP, Capability.GATE_VIA_VENDOR_APP,
            Capability.AUTOMIX_VIA_VENDOR_APP,
        })
        kwargs.setdefault("quirks", MockQuirks(editor_evicts_us=True))
        kwargs.setdefault("vendor_apps", {
            Capability.EQ_VIA_VENDOR_APP: editor,
            Capability.COMP_VIA_VENDOR_APP: editor,
            Capability.GATE_VIA_VENDOR_APP: editor,
            Capability.AUTOMIX_VIA_VENDOR_APP: editor,
        })
        return cls(**kwargs)

    @classmethod
    def tf(cls, **kwargs: Any) -> "MockConsole":
        """Self-describing, and its entire processing layer is unreachable.

        TF Editor carries a live show-file hazard — its Data Sync defaults to
        "PC → Console" and Connect at the wrong moment overwrites the church's
        whole show file — so the hazard rides on the descriptor.
        """
        tf_editor = VendorApp(
            name="TF Editor", vendor="Yamaha",
            platforms=frozenset({"windows", "macos"}), console_ports=(49280,),
            consumes_slot=True, evicts_us=False,
            launch_hint="Set Data Sync to CONSOLE → PC before pressing Connect",
            docs_url="https://www.yamaha.com/proaudio/",
            hazard="Data Sync defaults to PC → Console and will overwrite the "
                   "church's entire show file. Never ship TF Editor as part of "
                   "our install.",
        )
        kwargs.setdefault("name", "mock-tf")
        kwargs.setdefault("device_info", DeviceInfo(
            model="TF5", vendor="Yamaha", firmware="4.5",
            channels=40, buses=20, matrices=0, dcas=8))
        kwargs.setdefault("capabilities", cls.DEFAULT_CAPABILITIES - {
            Capability.EQ, Capability.COMP, Capability.GATE,
            Capability.PREAMP_GAIN, Capability.MATRIX,
        })
        kwargs.setdefault("discoverable_capabilities", frozenset({
            Capability.EQ_VIA_VENDOR_APP, Capability.COMP_VIA_VENDOR_APP,
            Capability.GATE_VIA_VENDOR_APP,
            Capability.PREAMP_GAIN_VIA_VENDOR_APP,
            Capability.GAIN_FINDER,
        }))
        kwargs.setdefault("quirks", MockQuirks(self_describing=True))
        kwargs.setdefault("vendor_apps", {
            Capability.EQ_VIA_VENDOR_APP: tf_editor,
            Capability.COMP_VIA_VENDOR_APP: tf_editor,
            Capability.GATE_VIA_VENDOR_APP: tf_editor,
            Capability.PREAMP_GAIN_VIA_VENDOR_APP: tf_editor,
        })
        return cls(**kwargs)
