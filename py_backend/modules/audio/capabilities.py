"""Capability tokens for the audio-console abstraction layer.

A capability describes **the adapter, not the hardware**. A board may have a
compressor on every channel; if our adapter cannot drive it yet, the token is
absent and the UI hides the control. Advertising a capability we have not
implemented is the exact failure mode this layer exists to prevent — see the
``send_raw_visca`` post-mortem, where three shipped PTZ features returned
``False`` into the void for months.

Three tiers of how a capability becomes known (design doc §5):

1. **Discovered** — X32 ``/info`` model string, Qu All-Call ``BoxID``.
2. **Model table** — Qu-16 has no matrix and no audio groups at all. X32's
   address space is a *superset* of every model's physical I/O, so a write
   returning is never evidence of anything.
3. **Undiscoverable** — must come from :meth:`AudioConsole.required_config`.
   SQ's NRPN Fader Law is the canonical case: a console-side global that MIDI
   cannot read, and every level byte means something different without it.

Two parallel token families (design doc §13.2)
----------------------------------------------
Native tokens say *the adapter can do this over the wire*. ``*_via_vendor_app``
tokens say *the adapter cannot, but a vendor app on this install can, over the
Tailscale control tunnel*. Three of the five families in scope (SQ, TF, CL/QL)
cannot reach their own EQ/dynamics over any documented protocol, so the second
family is forced by the hardware, not a convenience.

Rules, enforced by :func:`check_capability_invariants`:

* **Native wins.** Where a native token is present the paired vendor token is
  absent. We never offer two paths to the same control.
* **Partial native is not native.** CL/QL exposes dynamics *threshold* only.
  That earns :attr:`Capability.COMP_PARTIAL` **and** ``comp_via_vendor_app``
  together — the operator can move a threshold but still needs the Editor to
  finish the job.
* A vendor token is a **deployment** fact, not a model fact: it is present only
  when the venue is actually provisioned (tailnet up, ACL reaching the console
  port, install record naming the app). It is the first capability whose value
  legitimately differs between two churches running the same board.
"""

from __future__ import annotations

import enum
from dataclasses import dataclass
from typing import Dict, FrozenSet, Optional, Tuple


class Capability(str, enum.Enum):
    """One token per thing an adapter — or a provisioned vendor app — can do.

    ``str`` mixin so a token serialises to its own value over IPC without a
    custom encoder, and so the renderer can test ``caps.includes("fader")``.
    """

    # ── levels and the basic strip ──────────────────────────────────
    FADER = "fader"
    MUTE = "mute"
    PAN = "pan"
    SEND = "send"
    #: Per-send pre/post tap is selectable rather than fixed by the desk.
    SEND_TAP = "send_tap"

    # ── channel processing ──────────────────────────────────────────
    EQ = "eq"
    PEQ = "peq"
    GEQ = "geq"
    COMP = "comp"
    #: Some of the compressor is reachable, but not enough to mix on — CL/QL
    #: gives type and threshold with no ratio, attack or release (§13.2 rule 3).
    COMP_PARTIAL = "comp_partial"
    GATE = "gate"
    PREAMP_GAIN = "preamp_gain"
    PHANTOM = "phantom"
    GAIN_FINDER = "gain_finder"

    # ── buses, groups and routing ───────────────────────────────────
    MATRIX = "matrix"
    AUDIO_GROUPS = "audio_groups"
    #: The desk has DCAs and we can address them as ``Target("dca", n)``.
    DCA = "dca"
    DCA_LEVEL = "dca_level"
    DCA_MUTE = "dca_mute"
    MUTE_GROUPS = "mute_groups"
    #: We can *plan* a monitor-bus source (dry run, no writes).
    MONITOR_BUS = "monitor_bus"
    #: We can *apply* that plan — re-patch the desk's outputs for real.
    MONITOR_BUS_ROUTING = "monitor_bus_routing"
    DANTE_ROUTING = "dante_routing"
    USB_MULTITRACK = "usb_multitrack"

    # ── automixing ──────────────────────────────────────────────────
    AUTOMIX = "automix"
    DAN_DUGAN_AUTOMIXER = "dan_dugan_automixer"

    # ── scenes and names ────────────────────────────────────────────
    SCENE_RECALL = "scene_recall"
    SCENE_STORE = "scene_store"
    SCENE_NAMES = "scene_names"
    CHANNEL_NAMES = "channel_names"

    # ── metering ────────────────────────────────────────────────────
    METERS = "meters"
    RTA = "rta"

    # ── surface ─────────────────────────────────────────────────────
    SOFTKEYS = "softkeys"

    # ── reachable only through a vendor app on the control tunnel ───
    # Present only when the install is provisioned for it. A control backed by
    # one of these renders as a labelled "Open advanced controls" button —
    # never as a live-looking EQ curve that silently does nothing.
    EQ_VIA_VENDOR_APP = "eq_via_vendor_app"
    GEQ_VIA_VENDOR_APP = "geq_via_vendor_app"
    COMP_VIA_VENDOR_APP = "comp_via_vendor_app"
    GATE_VIA_VENDOR_APP = "gate_via_vendor_app"
    DYNAMICS_VIA_VENDOR_APP = "dynamics_via_vendor_app"
    AUTOMIX_VIA_VENDOR_APP = "automix_via_vendor_app"
    PREAMP_GAIN_VIA_VENDOR_APP = "preamp_gain_via_vendor_app"
    CHANNEL_NAMES_VIA_VENDOR_APP = "channel_names_via_vendor_app"
    SCENE_STORE_VIA_VENDOR_APP = "scene_store_via_vendor_app"

    def __str__(self) -> str:  # pragma: no cover - trivial
        return self.value


#: The advertised capability set of an adapter.
Capabilities = FrozenSet[Capability]

NO_CAPABILITIES: Capabilities = frozenset()
ALL_CAPABILITIES: Capabilities = frozenset(Capability)

#: Tokens that mean "the board can, but we cannot — send them to the vendor app".
VENDOR_APP_CAPABILITIES: Capabilities = frozenset({
    Capability.EQ_VIA_VENDOR_APP,
    Capability.GEQ_VIA_VENDOR_APP,
    Capability.COMP_VIA_VENDOR_APP,
    Capability.GATE_VIA_VENDOR_APP,
    Capability.DYNAMICS_VIA_VENDOR_APP,
    Capability.AUTOMIX_VIA_VENDOR_APP,
    Capability.PREAMP_GAIN_VIA_VENDOR_APP,
    Capability.CHANNEL_NAMES_VIA_VENDOR_APP,
    Capability.SCENE_STORE_VIA_VENDOR_APP,
})

#: vendor token → the native tokens it must never sit alongside ("native wins").
#: :attr:`Capability.COMP_PARTIAL` is deliberately not in any of these sets —
#: partial native is not native, and must coexist with its vendor token.
NATIVE_EQUIVALENT: Dict[Capability, Capabilities] = {
    Capability.EQ_VIA_VENDOR_APP: frozenset({Capability.EQ, Capability.PEQ}),
    Capability.GEQ_VIA_VENDOR_APP: frozenset({Capability.GEQ}),
    Capability.COMP_VIA_VENDOR_APP: frozenset({Capability.COMP}),
    Capability.GATE_VIA_VENDOR_APP: frozenset({Capability.GATE}),
    Capability.DYNAMICS_VIA_VENDOR_APP: frozenset({Capability.COMP, Capability.GATE}),
    Capability.AUTOMIX_VIA_VENDOR_APP: frozenset({
        Capability.AUTOMIX, Capability.DAN_DUGAN_AUTOMIXER}),
    Capability.PREAMP_GAIN_VIA_VENDOR_APP: frozenset({Capability.PREAMP_GAIN}),
    Capability.CHANNEL_NAMES_VIA_VENDOR_APP: frozenset({Capability.CHANNEL_NAMES}),
    Capability.SCENE_STORE_VIA_VENDOR_APP: frozenset({Capability.SCENE_STORE}),
}

#: native token → the vendor token that covers the rest of the job when the
#: native one is absent. Used to attach a :class:`VendorApp` descriptor to the
#: ``UnsupportedOperation`` a blocked write raises, so the IPC layer can render
#: the hand-off button instead of an error toast.
VENDOR_FALLBACK: Dict[Capability, Capability] = {
    native: vendor
    for vendor, natives in NATIVE_EQUIVALENT.items()
    for native in natives
}


@dataclass(frozen=True)
class VendorApp:
    """Descriptor for the vendor app that backs a ``*_via_vendor_app`` token.

    Carried on the token so the UI can render honestly rather than guess —
    which platforms the operator needs to own, which port the tailnet ACL must
    open, and whether launching it costs us our session (design doc §13.2/§13.3).
    """

    name: str                              # "SQ MixPad"
    vendor: str                            # "Allen & Heath"
    platforms: FrozenSet[str]              # {"ipados"} — §13.5
    console_ports: Tuple[int, ...]         # ports the ACL must open
    #: Does launching it cost us one of the console's client slots?
    consumes_slot: bool = False
    #: Does launching it *drop* our session? True only for CL/QL Editor, where
    #: the hybrid is exclusive rather than additive (§13.3).
    evicts_us: bool = False
    launch_hint: str = ""
    docs_url: str = ""
    #: Shown before the launch hint where the app can destroy the show file —
    #: TF Editor's Data Sync defaults to "PC → Console" (§13.5).
    hazard: Optional[str] = None

    def to_json(self) -> Dict[str, object]:
        return {
            "name": self.name,
            "vendor": self.vendor,
            "platforms": sorted(self.platforms),
            "console_ports": list(self.console_ports),
            "consumes_slot": self.consumes_slot,
            "evicts_us": self.evicts_us,
            "launch_hint": self.launch_hint,
            "docs_url": self.docs_url,
            "hazard": self.hazard,
        }


#: Which :class:`~modules.audio.base.AudioConsole` write methods each capability
#: gates. The conformance suite walks this table in both directions: a method
#: whose capability is absent must raise ``UnsupportedOperation``, and a method
#: whose capability is advertised must not.
#:
#: Reads are deliberately absent — reads never raise (design doc §8); a getter
#: for an unsupported capability returns ``UNKNOWN``.
CAPABILITY_METHODS: Dict[Capability, Tuple[str, ...]] = {
    Capability.FADER: ("set_fader",),
    Capability.MUTE: ("set_mute",),
    Capability.PAN: ("set_pan",),
    Capability.SEND: ("set_send",),
    Capability.EQ: ("set_eq_band",),
    Capability.COMP: ("set_compressor",),
    Capability.GATE: ("set_gate",),
    Capability.PREAMP_GAIN: ("set_gain",),
    Capability.PHANTOM: ("set_phantom",),
    Capability.CHANNEL_NAMES: ("set_channel_name",),
    Capability.SCENE_RECALL: ("recall_scene",),
    Capability.SCENE_STORE: ("store_scene",),
    Capability.METERS: ("subscribe_meters",),
    Capability.MONITOR_BUS: ("plan_monitor_source",),
    Capability.MONITOR_BUS_ROUTING: ("apply_monitor_plan",),
}

#: Addressing a target of these kinds requires the matching capability. This is
#: how Qu-16's missing matrix surfaces as ``UnsupportedOperation("matrix")``
#: from an ordinary ``set_fader(Target("mtx", 1), ...)`` rather than as a write
#: that succeeds and does nothing.
TARGET_KIND_CAPABILITY: Dict[str, Capability] = {
    "mtx": Capability.MATRIX,
    "grp": Capability.AUDIO_GROUPS,
    "dca": Capability.DCA,
    "mutegrp": Capability.MUTE_GROUPS,
}


def check_capability_invariants(caps: Capabilities) -> Tuple[str, ...]:
    """Return a tuple of violation strings — empty means the set is coherent.

    Enforces the two §13.2 rules that would otherwise rot silently:

    * **native wins** — no vendor token alongside its native equivalent;
    * ``COMP_PARTIAL`` is meaningless on its own, because a threshold with no
      ratio is not a compressor an operator can finish a mix with. It must be
      accompanied by a vendor route.

    Returned rather than raised so a registry can log every problem in a
    profile at once instead of stopping at the first.
    """
    problems = []
    for vendor, natives in NATIVE_EQUIVALENT.items():
        if vendor in caps:
            clash = natives & caps
            if clash:
                names = ", ".join(sorted(c.value for c in clash))
                problems.append(
                    f"{vendor.value} is advertised alongside native {names} — "
                    f"native wins, drop the vendor token"
                )
    if Capability.COMP_PARTIAL in caps:
        if not (caps & {Capability.COMP_VIA_VENDOR_APP,
                        Capability.DYNAMICS_VIA_VENDOR_APP}):
            problems.append(
                "comp_partial without a vendor route — a threshold with no "
                "ratio needs somewhere to finish the job"
            )
        if Capability.COMP in caps:
            problems.append("comp_partial and comp are mutually exclusive")
    return tuple(problems)
