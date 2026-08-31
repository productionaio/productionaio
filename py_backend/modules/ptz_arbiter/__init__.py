"""PTZ command arbiter package.

One serialized funnel for every software writer to a pan/tilt head, with
operator-priority arbitration, rate limiting, and command dedupe. See
`arbiter.py` for the full design rationale.

Import-safe: stdlib only; the VISCA driver is imported lazily on first send.
"""

from .arbiter import (
    PTZArbiter,
    ArbiterConfig,
    SOURCE_MANUAL,
    SOURCE_AUTOTRACK,
    get_arbiter,
    notify_manual,
    submit_autotrack,
    arbiter_stats,
)

__all__ = [
    "PTZArbiter",
    "ArbiterConfig",
    "SOURCE_MANUAL",
    "SOURCE_AUTOTRACK",
    "get_arbiter",
    "notify_manual",
    "submit_autotrack",
    "arbiter_stats",
]
