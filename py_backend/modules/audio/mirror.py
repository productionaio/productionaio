"""The state mirror — one flat dict per console, and the read API itself.

Design doc §4. Every protocol in scope forces this shape: X32 gives no NAK and
never echoes your own writes back to you, SQ has no handshake and a ~26 KB full
sync, Qu pushes state once at handshake then deltas only. There is no query on
X32 that returns "the whole desk" at all. A fresh query per fader read would be
one WAN round trip per UI paint; at 32 channels that is unusable.

So the mirror is populated by delta subscriptions and queried locally, and
``get_fader()`` is a dict lookup with a confidence flag.

The cost, stated honestly: **it can be wrong.** Mixing Station's own docs
concede up-to-one-minute desync after UDP loss. Three mitigations, all cheap,
all implemented here:

1. **Optimistic writes with a TTL.** A write lands in the mirror immediately as
   ``OPTIMISTIC``; a confirming push or a read-back promotes it to
   ``CONFIRMED``; TTL expiry demotes it to ``STALE`` and the UI greys the
   control. Without this the fader never moves on X32, which pushes your change
   to *other* ``/xremote`` clients but never back to you.
2. **Read-back verification** for the dangerous subset — :meth:`StateMirror.verify_readback`.
   Fire-and-forget is fine for a fader ride; it is not fine for muting a hot mic.
3. **Staggered reconciliation** — :meth:`StateMirror.reconcile_slice` hands out a
   slice of paths per tick so a silently-dropped delta self-heals within a
   minute rather than lasting until reconnect.

Time comes from an injectable ``time_fn`` so TTL demotion is testable under a
fake clock instead of a ``sleep``.
"""

from __future__ import annotations

import math
import time
from typing import Any, Callable, Dict, Optional, Tuple

from .base import (
    MINUS_INF,
    Confidence,
    Reading,
    WriteReceipt,
)

#: How long an unconfirmed write stays believable. Short, because the whole
#: point is that the UI stops claiming a value it cannot corroborate.
DEFAULT_OPTIMISTIC_TTL_S = 3.0

#: Path key for a mirror entry: ``("ch", 3, "fader")``.
Path = Tuple[Any, ...]


def values_match(a: Any, b: Any, tolerance: float = 0.0) -> bool:
    """Compare a written value against a read-back.

    Floats compare within `tolerance` — the board's quantisation step, since
    Qu's 7-bit fader has ~0.6 dB resolution near unity and will never read back
    exactly what you wrote. ``-inf`` compares equal to itself, which plain
    subtraction would turn into ``nan``.
    """
    if isinstance(a, float) or isinstance(b, float):
        try:
            fa, fb = float(a), float(b)
        except (TypeError, ValueError):
            return a == b
        if math.isnan(fa) or math.isnan(fb):
            return False
        if fa == MINUS_INF or fb == MINUS_INF:
            return fa == fb
        return abs(fa - fb) <= tolerance
    return a == b


class StateMirror:
    """Local cache of one console's state, with confidence tracking.

    Not thread-safe by design: it is owned by the single ``audio-io`` event
    loop, exactly like the adapter that feeds it. Anything reaching in from the
    ZMQ thread goes through the sync facade.
    """

    def __init__(self, *, name: str = "",
                 time_fn: Callable[[], float] = time.monotonic,
                 default_ttl: float = DEFAULT_OPTIMISTIC_TTL_S) -> None:
        self.name = name
        self._time = time_fn
        self._default_ttl = float(default_ttl)
        self._values: Dict[Path, Reading] = {}
        #: path → monotonic deadline after which an OPTIMISTIC entry is STALE.
        self._deadlines: Dict[Path, float] = {}
        self._cursor = 0

    # ── clock ───────────────────────────────────────────────────────
    def now(self) -> float:
        return self._time()

    # ── reads ───────────────────────────────────────────────────────
    def get(self, path: Path) -> Reading:
        """Return the mirrored value. Never raises; never touches the wire.

        TTL demotion happens lazily here as well as in :meth:`expire`, so a
        caller that never runs the sweep still cannot read an expired
        optimistic value as if it were live.
        """
        key = tuple(path)
        reading = self._values.get(key)
        if reading is None:
            return Reading.unknown(path=key, source=self.name)
        deadline = self._deadlines.get(key)
        if deadline is not None and self.now() >= deadline:
            reading = self._demote(key, Confidence.STALE, "optimistic write expired")
        return reading

    def value_of(self, path: Path, default: Any = None) -> Any:
        """The bare value, for internal use where confidence is already known."""
        return self.get(path).value

    def paths(self) -> Tuple[Path, ...]:
        return tuple(self._values.keys())

    def snapshot(self) -> Dict[Path, Reading]:
        """A copy of every entry, TTL-demoted as of now."""
        return {path: self.get(path) for path in tuple(self._values.keys())}

    def confidence_counts(self) -> Dict[str, int]:
        """How much of the mirror is trustworthy — for the health event."""
        counts = {c.value: 0 for c in Confidence}
        for path in tuple(self._values.keys()):
            counts[self.get(path).confidence.value] += 1
        return counts

    def __len__(self) -> int:
        return len(self._values)

    def __contains__(self, path: Path) -> bool:
        return tuple(path) in self._values

    # ── writes into the mirror ──────────────────────────────────────
    def set_confirmed(self, path: Path, value: Any, source: str = "") -> Reading:
        """The console said so — a delta, a read-back, or a full sync.

        Clears any pending optimistic deadline: corroboration is exactly what
        the TTL was waiting for.
        """
        key = tuple(path)
        self._deadlines.pop(key, None)
        reading = Reading(
            value=value,
            confidence=Confidence.CONFIRMED,
            updated_at=self.now(),
            source=source or self.name,
            path=key,
        )
        self._values[key] = reading
        return reading

    def set_optimistic(self, path: Path, value: Any, *,
                       ttl: Optional[float] = None, source: str = "") -> Reading:
        """We wrote it and the transport took it. Believe it, but not forever."""
        key = tuple(path)
        reading = Reading(
            value=value,
            confidence=Confidence.OPTIMISTIC,
            updated_at=self.now(),
            source=source or self.name,
            path=key,
        )
        self._values[key] = reading
        window = self._default_ttl if ttl is None else float(ttl)
        self._deadlines[key] = self.now() + window
        return reading

    def set_unknown(self, path: Path) -> Reading:
        """Forget a path entirely — used when a target stops existing."""
        key = tuple(path)
        self._values.pop(key, None)
        self._deadlines.pop(key, None)
        return Reading.unknown(path=key, source=self.name)

    # ── demotion ────────────────────────────────────────────────────
    def _demote(self, key: Path, confidence: Confidence, reason: str) -> Reading:
        reading = self._values.get(key)
        if reading is None:
            return Reading.unknown(path=key, source=self.name)
        demoted = Reading(
            value=reading.value,
            confidence=confidence,
            updated_at=reading.updated_at,
            source=reading.source or self.name,
            path=key,
        )
        self._values[key] = demoted
        self._deadlines.pop(key, None)
        return demoted

    def expire(self, now: Optional[float] = None) -> Tuple[Path, ...]:
        """Demote every optimistic entry whose TTL has passed.

        Returns the demoted paths so the caller can broadcast a single event
        rather than one per control.
        """
        stamp = self.now() if now is None else now
        due = [key for key, deadline in self._deadlines.items() if stamp >= deadline]
        for key in due:
            self._demote(key, Confidence.STALE, "optimistic write expired")
        return tuple(due)

    def demote_all(self, reason: str = "connection lost") -> Tuple[Path, ...]:
        """Connection loss is a state transition, not an exception (§8).

        The mirror is *retained* and demoted to ``STALE`` — the operator keeps
        seeing the last-known desk with every control greyed, rather than an
        empty surface.
        """
        keys = tuple(self._values.keys())
        for key in keys:
            self._demote(key, Confidence.STALE, reason)
        return keys

    def clear(self) -> None:
        """Drop everything. Only for a genuine identity change, not a reconnect."""
        self._values.clear()
        self._deadlines.clear()
        self._cursor = 0

    # ── verification helpers (design doc §4 mitigation 2) ───────────
    def verify_readback(self, path: Path, expected: Any, actual: Any, *,
                        tolerance: float = 0.0, source: str = "") -> WriteReceipt:
        """Compare a read-back against what we wrote and record the outcome.

        On agreement the mirror is promoted to ``CONFIRMED``. On disagreement
        the *console's* value is recorded — it is the truth, ours was a hope —
        and the receipt says so. Note this returns an unverified receipt rather
        than raising: the write already reached the desk, and leaving the
        caller with neither a receipt nor a mirror update is the worse outcome
        mid-service.
        """
        key = tuple(path)
        if actual is None:
            return WriteReceipt(
                accepted=True, verified=False,
                reason="read-back unavailable on this protocol",
                path=key, value=expected,
            )
        matched = values_match(expected, actual, tolerance)
        self.set_confirmed(key, actual, source=source)
        if matched:
            return WriteReceipt(accepted=True, verified=True, path=key, value=actual)
        return WriteReceipt(
            accepted=True, verified=False,
            reason=f"read-back disagreed: wrote {expected!r}, console holds {actual!r}",
            path=key, value=actual,
        )

    def promote_if_matching(self, path: Path, value: Any, *,
                            tolerance: float = 0.0, source: str = "") -> bool:
        """Promote an optimistic entry when a delta corroborates it.

        Returns True when the incoming value agreed with what we wrote. A
        disagreeing delta still lands — the console wins — but the caller may
        want to log that our optimistic value was wrong.
        """
        key = tuple(path)
        previous = self._values.get(key)
        agreed = previous is not None and values_match(previous.value, value, tolerance)
        self.set_confirmed(key, value, source=source)
        return agreed

    # ── staggered reconciliation (design doc §4 mitigation 3) ───────
    def reconcile_slice(self, size: int) -> Tuple[Path, ...]:
        """Hand out the next `size` paths, round-robin across the whole mirror.

        Staggered rather than a full sweep because SQ's full sync is ~26 KB
        each way and Companion ships staggered and lazy modes specifically
        because the full mode clogs the console.
        """
        if size <= 0:
            return ()
        keys = tuple(self._values.keys())
        if not keys:
            self._cursor = 0
            return ()
        if self._cursor >= len(keys):
            self._cursor = 0
        start = self._cursor
        window = list(keys[start:start + size])
        if len(window) < size:
            window.extend(keys[:size - len(window)])
        self._cursor = (start + len(window)) % len(keys)
        return tuple(window)

    def stale_paths(self) -> Tuple[Path, ...]:
        return tuple(p for p in self._values if self.get(p).confidence is Confidence.STALE)

    def optimistic_paths(self) -> Tuple[Path, ...]:
        return tuple(p for p in self._values
                     if self.get(p).confidence is Confidence.OPTIMISTIC)

    def to_json(self) -> Dict[str, Any]:
        """Whole-mirror snapshot for the IPC boundary.

        Paths are joined with ``/`` because JSON object keys must be strings
        and the renderer indexes them directly.
        """
        return {
            "name": self.name,
            "entries": {
                "/".join(str(part) for part in path): reading.to_json()
                for path, reading in self.snapshot().items()
            },
            "counts": self.confidence_counts(),
        }
