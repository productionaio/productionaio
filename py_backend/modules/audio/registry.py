"""Adapter registry — the one place that turns a config string into a console.

``main.py`` receives ``{"kind": "x32", "ip": "10.0.7.42"}`` over ZMQ and must
not grow an ``if kind == …`` chain per board; four families are coming and two
of them are not written yet. So the mapping lives here, and adding an
adapter is one :func:`register` call rather than an edit in the dispatcher.

Two rules this enforces on behalf of every caller:

**One adapter per desk.** :func:`create_console` goes through
:class:`~modules.audio.base.ConsoleBroker`, so two ZMQ clients asking for the
same IP get the same adapter rather than two sockets. Every family in scope
caps concurrent clients — Qu at exactly one mixer-wide, X32 at four
``/xremote`` slots that X32-Edit and a volunteer's tablet already compete
for — so PAIO is the single venue-side connection and fans out to N
operators over the bridge.

**An unknown kind is an error with a list attached**, never a silent
fallback to some default board. A mixer that silently drives the wrong
protocol looks exactly like a mixer that is not plugged in.
"""

from __future__ import annotations

from typing import Any, Callable, Dict, Optional, Tuple

from .base import AudioConsole, BROKER, ConsoleBroker
from .qu import QuAdapter
from .x32 import X32Adapter

__all__ = [
    "ADAPTERS",
    "AdapterInfo",
    "register",
    "adapter_names",
    "describe_adapters",
    "build_console",
    "create_console",
    "console_for",
    "release_console",
]


class AdapterInfo:
    """What the install UI needs to offer a board before one is connected."""

    def __init__(self, key: str, label: str, vendor: str,
                 factory: Callable[..., AudioConsole],
                 default_port: int, notes: str = "") -> None:
        self.key = key
        self.label = label
        self.vendor = vendor
        self.factory = factory
        self.default_port = default_port
        self.notes = notes

    def to_json(self) -> Dict[str, Any]:
        return {
            "key": self.key,
            "label": self.label,
            "vendor": self.vendor,
            "default_port": self.default_port,
            "notes": self.notes,
        }


#: key → adapter. Aliases are separate keys pointing at the same entry, so a
#: config that says "m32" does not have to know it is an X32 underneath.
ADAPTERS: Dict[str, AdapterInfo] = {}


def register(info: AdapterInfo, *aliases: str) -> AdapterInfo:
    ADAPTERS[info.key] = info
    for alias in aliases:
        ADAPTERS[alias] = info
    return info


register(
    AdapterInfo(
        key="x32",
        label="Behringer X32 / Midas M32",
        vendor="Behringer",
        factory=X32Adapter,
        default_port=10023,
        notes="OSC over UDP 10023. Requires firmware 4.0 or newer. Four "
              "concurrent /xremote clients desk-wide, shared with X32-Edit "
              "and any tablet app in the building.",
    ),
    "m32", "x32rack", "x32compact", "x32producer", "x32core", "m32r", "m32c",
)

register(
    AdapterInfo(
        key="qu",
        label="Allen & Heath Qu-16 / Qu-24 / Qu-32",
        vendor="Allen & Heath",
        factory=QuAdapter,
        default_port=51325,
        notes="MIDI over TCP 51325, the protocol A&H document. Exactly one "
              "such connection mixer-wide, so this adapter is the venue's "
              "single client. It does not touch the app protocol on 51326 / "
              "51324, so Qu-Pad and Qu-You keep all eight of their slots. "
              "The frame model is discovered from the handshake — a Qu-16 "
              "reports no matrix and no audio groups.",
    ),
    "qu16", "qu-16", "qu24", "qu-24", "qu32", "qu-32", "qupac", "qu-pac",
    "qusb", "qu-sb",
)


def adapter_names() -> Tuple[str, ...]:
    return tuple(sorted(ADAPTERS))


def describe_adapters() -> Tuple[Dict[str, Any], ...]:
    """One entry per distinct adapter, aliases collapsed — for the UI."""
    seen = {}
    for info in ADAPTERS.values():
        seen[info.key] = info
    return tuple(info.to_json() for info in
                 sorted(seen.values(), key=lambda i: i.key))


def _resolve(kind: str) -> AdapterInfo:
    info = ADAPTERS.get(str(kind).strip().lower())
    if info is None:
        raise ValueError(
            f"no audio-console adapter for {kind!r}; known: "
            f"{', '.join(adapter_names())}")
    return info


def build_console(kind: str, host: str, port: Optional[int] = None,
                  **kwargs: Any) -> AudioConsole:
    """Construct an adapter without registering it with a broker."""
    info = _resolve(kind)
    endpoint = f"{host}:{int(port or info.default_port)}"
    kwargs.setdefault("name", f"{info.key}-{host}")
    return info.factory(endpoint=endpoint, **kwargs)


def create_console(kind: str, host: str, port: Optional[int] = None,
                   broker: Optional[ConsoleBroker] = None,
                   **kwargs: Any) -> AudioConsole:
    """The adapter for this desk, created once and shared thereafter.

    Idempotent by endpoint: calling it twice for one console returns the same
    object rather than raising :class:`~modules.audio.base.ConsoleBusy`, which
    is what makes a re-issued ``MIXER_CONNECT`` a no-op instead of a fault.
    """
    hub = broker if broker is not None else BROKER
    info = _resolve(kind)
    endpoint = f"{host}:{int(port or info.default_port)}"
    kwargs.setdefault("name", f"{info.key}-{host}")
    kwargs.setdefault("broker", hub)
    probe = info.factory(endpoint=endpoint, **kwargs)
    return hub.acquire(probe.broker_key, lambda: probe)


def console_for(kind: str, host: str, port: Optional[int] = None,
                broker: Optional[ConsoleBroker] = None) -> Optional[AudioConsole]:
    """The already-held adapter for this desk, or ``None``."""
    hub = broker if broker is not None else BROKER
    info = _resolve(kind)
    endpoint = f"{host}:{int(port or info.default_port)}"
    return hub.get(f"{info.factory.__name__}@{endpoint}")


def release_console(console: AudioConsole,
                    broker: Optional[ConsoleBroker] = None) -> None:
    (broker if broker is not None else BROKER).release(console)
