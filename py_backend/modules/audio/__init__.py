"""Audio console abstraction layer — the normalized contract for four protocol
families that have nothing in common but a fader.

``base``, ``capabilities``, ``mirror``, ``runtime`` and ``mock`` are the
contract; ``frames/`` is the wire layer; ``x32`` and ``qu`` are the real
adapters and ``registry`` is how ``main.py`` reaches them by name. SQ and
Yamaha land in their own PRs behind the same contract.

Typical use from ``main.py``'s ``dispatch_command``::

    from modules.audio import ConsoleRuntime, SyncConsole, Target, json_dumps

    runtime = ConsoleRuntime(); runtime.start()
    console = SyncConsole(create_console("x32", "10.0.7.42"), runtime)
    console.connect()

    receipt = console.set_fader(Target("ch", 3), -20.0)   # WriteReceipt
    reading = console.get_fader(Target("ch", 3))          # Reading, no wire
    socket.send_string(json_dumps(reading))               # -inf becomes null

Read ``base``'s module docstring before adding an adapter — the invariants it
lists are the reason this layer exists.
"""

from .base import (
    # value model
    DB_MAX,
    DB_MIN,
    METER_MAX,
    METER_MIN,
    MINUS_INF,
    PAN_MAX,
    PAN_MIN,
    Tap,
    clamp_db,
    clamp_meter_dbfs,
    clamp_pan,
    db_from_json,
    db_to_json,
    json_dumps,
    to_json_safe,
    # addressing and readings
    TARGET_KINDS,
    Confidence,
    Reading,
    SubscriptionHandle,
    Target,
    WriteReceipt,
    WriteOp,
    # value objects
    ConfigField,
    DeviceInfo,
    Dynamics,
    EQBand,
    MeterFrame,
    SceneRef,
    Send,
    # monitor bus
    MonitorBusConfig,
    MonitorPlan,
    MonitorStep,
    # safety
    DenyRule,
    # errors
    ConfigurationRequired,
    ConsoleBusy,
    ConsoleError,
    ConsoleHandedOff,
    ConsoleUnreachable,
    NotSynced,
    ProtocolError,
    UnsupportedOperation,
    WriteRejected,
    # the console itself
    AudioConsole,
    ConsoleBroker,
    BROKER,
)
from .capabilities import (
    ALL_CAPABILITIES,
    CAPABILITY_METHODS,
    NATIVE_EQUIVALENT,
    NO_CAPABILITIES,
    TARGET_KIND_CAPABILITY,
    VENDOR_APP_CAPABILITIES,
    VENDOR_FALLBACK,
    Capabilities,
    Capability,
    VendorApp,
    check_capability_invariants,
)
from .mirror import (
    DEFAULT_OPTIMISTIC_TTL_S,
    StateMirror,
    values_match,
)
from .mock import (
    DEFAULT_MOCK_DENY_RULES,
    MockConsole,
    MockQuirks,
)
from .runtime import (
    DEFAULT_CALL_TIMEOUT_S,
    ConsoleRuntime,
    SyncConsole,
)
from .qu import (
    ACTIVE_SENSE_INTERVAL_S,
    END_SYNC_TIMEOUT_S,
    INBOUND_SILENCE_S,
    QU_DENY_RULES,
    HARDWARE_QUESTIONS as QU_HARDWARE_QUESTIONS,
    QuAdapter,
    QuTransport,
    TcpQuTransport,
)
from .x32 import (
    MIN_SEND_INTERVAL_S,
    X32_DENY_RULES,
    XREMOTE_EXPIRY_S,
    XREMOTE_INTERVAL_S,
    FirmwareTooOld,
    UdpX32Transport,
    X32Adapter,
    X32Transport,
)
from .registry import (
    ADAPTERS,
    AdapterInfo,
    adapter_names,
    build_console,
    console_for,
    create_console,
    describe_adapters,
    register,
    release_console,
)

__all__ = [
    "ACTIVE_SENSE_INTERVAL_S", "END_SYNC_TIMEOUT_S", "INBOUND_SILENCE_S",
    "QU_DENY_RULES", "QU_HARDWARE_QUESTIONS", "QuAdapter", "QuTransport",
    "TcpQuTransport",
    "ADAPTERS", "AdapterInfo", "FirmwareTooOld", "MIN_SEND_INTERVAL_S",
    "UdpX32Transport", "X32Adapter", "X32Transport", "X32_DENY_RULES",
    "XREMOTE_EXPIRY_S", "XREMOTE_INTERVAL_S", "adapter_names",
    "build_console", "console_for", "create_console", "describe_adapters",
    "register", "release_console",
    "ALL_CAPABILITIES", "AudioConsole", "BROKER", "CAPABILITY_METHODS",
    "Capabilities", "Capability", "ConfigField", "ConfigurationRequired",
    "Confidence", "ConsoleBroker", "ConsoleBusy", "ConsoleError",
    "ConsoleHandedOff", "ConsoleRuntime", "ConsoleUnreachable",
    "DB_MAX", "DB_MIN", "DEFAULT_CALL_TIMEOUT_S", "DEFAULT_MOCK_DENY_RULES",
    "DEFAULT_OPTIMISTIC_TTL_S", "DenyRule", "DeviceInfo", "Dynamics", "EQBand",
    "METER_MAX", "METER_MIN", "MINUS_INF", "MeterFrame", "MockConsole",
    "MockQuirks", "MonitorBusConfig", "MonitorPlan", "MonitorStep",
    "NATIVE_EQUIVALENT", "NO_CAPABILITIES", "NotSynced", "PAN_MAX", "PAN_MIN",
    "ProtocolError", "Reading", "SceneRef", "Send", "StateMirror",
    "SubscriptionHandle", "SyncConsole", "TARGET_KINDS",
    "TARGET_KIND_CAPABILITY", "Tap", "Target", "UnsupportedOperation",
    "VENDOR_APP_CAPABILITIES", "VENDOR_FALLBACK", "VendorApp", "WriteOp",
    "WriteReceipt", "WriteRejected", "check_capability_invariants",
    "clamp_db", "clamp_meter_dbfs", "clamp_pan", "db_from_json", "db_to_json",
    "json_dumps", "to_json_safe", "values_match",
]
