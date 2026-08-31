"""PTZ command arbiter — one serialized funnel for everything that moves a head.

Why this module exists
======================

A pan/tilt head has (at least) three potential writers in this app:

  * the human operator (joystick / on-screen PTZ controls → ``PTZ_MOVE``,
    preset recalls, animations),
  * the camera's onboard tracking (``PTZ_TRACKING`` — runs inside the camera,
    we only toggle it),
  * software autotrack (the Supervision worker, one velocity command per
    control tick).

Before this module, autotrack wrote VISCA on **every processed frame**
(15–30 commands/s, including ``stop`` every frame while centered) with zero
mutual exclusion — it stomped joystick input 30× a second. The arbiter gives
every software writer one serialized choke point with three policies:

  1. **Operator priority.** A manual command (joystick, preset recall) marks
     the camera "operator-owned" for a grace window (default 1 s, sliding).
     While owned, autotrack output is suppressed — the human always wins, and
     autotrack resumes by itself once the operator lets go.
  2. **Rate limiting.** Autotrack output is throttled to ``autotrack_max_hz``
     (default 8 Hz — a PTZ head doesn't benefit from faster velocity updates,
     and VISCA-over-UDP doesn't enjoy being flooded). Transitions to a full
     stop bypass the throttle so "hold position" is never delayed.
  3. **Deduplication.** A velocity identical to the last one actually sent is
     not re-sent (continuous VISCA pan/tilt persists until changed). This
     kills the "``stop`` 30×/s while subject centered" flood entirely.

Manual commands are *never* rate-limited or deduped — they pass straight
through (under the same lock, so writes stay serialized) and only bump the
ownership clock.

This module is dependency-free (stdlib only) and import-safe; the real VISCA
client is imported lazily inside the default send function, mirroring the
autotrack package's convention.

Sign convention (same as autotrack's controller):
    pan  > 0 → camera pans RIGHT, tilt > 0 → camera tilts UP.

The default send function converts signed speeds to the
``send_visca_command(..., 'pantilt', pan_direction=..., tilt_direction=...)``
form the driver expects. (Passing raw signed speeds without direction strings
makes the driver's ``pantilt`` branch resolve to 0/0 — a silent no-op the MVP
worker was hitting.)
"""

import threading
import time
from dataclasses import dataclass, field


# Control sources, lowest to highest priority. Manual always preempts.
SOURCE_AUTOTRACK = "autotrack"
SOURCE_MANUAL = "manual"


@dataclass
class ArbiterConfig:
    # Sliding window after the last manual command during which autotrack
    # output is suppressed. Audit recommendation: 0.5–1 s; default to the
    # forgiving end so a joystick correction isn't immediately fought.
    manual_grace_s: float = 1.0
    # Maximum autotrack command rate. 8 Hz is plenty for velocity control and
    # far below the 15–30 Hz frame rate that caused the flood.
    autotrack_max_hz: float = 8.0


@dataclass
class _CameraState:
    last_manual_ts: float = float("-inf")
    # Last velocity actually sent on behalf of autotrack, for dedupe.
    last_sent: tuple = None
    last_sent_ts: float = float("-inf")
    sent: int = 0
    suppressed_owner: int = 0
    suppressed_rate: int = 0
    suppressed_dupe: int = 0


def _default_send_fn(camera_id, pan, tilt):
    """Translate signed (pan, tilt) speeds into the VISCA driver's vocabulary."""
    from modules.visca_client import send_visca_command  # lazy — keeps module light

    if pan == 0 and tilt == 0:
        return send_visca_command(camera_id, "stop")
    return send_visca_command(
        camera_id, "pantilt",
        pan_speed=abs(pan) if pan else None,
        tilt_speed=abs(tilt) if tilt else None,
        pan_direction="left" if pan < 0 else "right" if pan > 0 else None,
        tilt_direction="down" if tilt < 0 else "up" if tilt > 0 else None,
    )


class PTZArbiter:
    """Serialized pan/tilt writer with operator-priority arbitration.

    ``send_fn(camera_id, pan, tilt)`` and ``time_fn()`` are injectable for
    tests; defaults drive the real VISCA path on the monotonic clock.
    """

    def __init__(self, send_fn=None, config: ArbiterConfig = None,
                 time_fn=time.monotonic):
        self._send = send_fn or _default_send_fn
        self.cfg = config or ArbiterConfig()
        self._now = time_fn
        self._lock = threading.Lock()
        self._cams = {}  # camera_id -> _CameraState

    def _state(self, camera_id) -> _CameraState:
        st = self._cams.get(camera_id)
        if st is None:
            st = self._cams[camera_id] = _CameraState()
        return st

    # ── Manual side ──────────────────────────────────────────────────────────

    def notify_manual(self, camera_id):
        """Record operator activity for `camera_id`.

        Called by the dispatcher whenever a human-initiated movement command
        (PTZ_MOVE, preset recall, animation step) is processed. The manual
        command itself still goes out via the existing visca path — the
        arbiter only needs to know the operator owns the head right now.
        """
        with self._lock:
            st = self._state(camera_id)
            st.last_manual_ts = self._now()
            # The operator's command supersedes whatever autotrack last sent;
            # forget it so autotrack's next differing command isn't deduped
            # against a stale value.
            st.last_sent = None

    def manual_active(self, camera_id) -> bool:
        """True while the operator-ownership grace window is open."""
        with self._lock:
            st = self._state(camera_id)
            return (self._now() - st.last_manual_ts) < self.cfg.manual_grace_s

    # ── Autotrack side ───────────────────────────────────────────────────────

    def submit_autotrack(self, camera_id, pan, tilt, force=False) -> bool:
        """Offer an autotrack velocity command. Returns True if it was sent.

        Policy, in order: operator ownership → dedupe → rate limit.
        ``force=True`` bypasses dedupe and rate limit (used for the worker's
        exit hold-position) but still yields to an active operator — if the
        operator is driving, the last writer to the head is the operator, so
        a forced stop would cancel *their* motion, not autotrack's.
        """
        pan, tilt = int(pan), int(tilt)
        with self._lock:
            st = self._state(camera_id)
            now = self._now()

            if (now - st.last_manual_ts) < self.cfg.manual_grace_s:
                st.suppressed_owner += 1
                return False

            if not force:
                if st.last_sent == (pan, tilt):
                    st.suppressed_dupe += 1
                    return False
                # A transition to full stop is a safety action — never delay it.
                is_stop = (pan == 0 and tilt == 0)
                min_interval = 1.0 / self.cfg.autotrack_max_hz
                if not is_stop and (now - st.last_sent_ts) < min_interval:
                    st.suppressed_rate += 1
                    return False

            st.last_sent = (pan, tilt)
            st.last_sent_ts = now
            st.sent += 1
            # Send while still holding the lock: the arbiter is the one
            # serialized point for software PTZ writes, so two sources can
            # never interleave. (visca_client has its own internal lock; the
            # two locks nest in one fixed order, arbiter → visca, so there is
            # no deadlock path.)
            try:
                self._send(camera_id, pan, tilt)
            except Exception:
                # A failed send must not kill the control loop; the next tick
                # retries naturally. Forget last_sent so the retry isn't deduped.
                st.last_sent = None
                return False
        return True

    # ── Introspection / lifecycle ────────────────────────────────────────────

    def stats(self, camera_id) -> dict:
        with self._lock:
            st = self._state(camera_id)
            return {
                "sent": st.sent,
                "suppressed_operator": st.suppressed_owner,
                "suppressed_rate": st.suppressed_rate,
                "suppressed_duplicate": st.suppressed_dupe,
                "operator_active": (self._now() - st.last_manual_ts) < self.cfg.manual_grace_s,
            }

    def reset(self, camera_id=None):
        """Drop state for one camera (or all) — e.g. on disconnect."""
        with self._lock:
            if camera_id is None:
                self._cams.clear()
            else:
                self._cams.pop(camera_id, None)


# ── Process-wide singleton ────────────────────────────────────────────────────
# One arbiter per backend process: every writer must share the same instance or
# the serialization guarantee is meaningless.

_arbiter = None
_arbiter_lock = threading.Lock()


def get_arbiter() -> PTZArbiter:
    global _arbiter
    with _arbiter_lock:
        if _arbiter is None:
            _arbiter = PTZArbiter()
        return _arbiter


def notify_manual(camera_id):
    get_arbiter().notify_manual(camera_id)


def submit_autotrack(camera_id, pan, tilt, force=False) -> bool:
    return get_arbiter().submit_autotrack(camera_id, pan, tilt, force=force)


def arbiter_stats(camera_id) -> dict:
    return get_arbiter().stats(camera_id)
