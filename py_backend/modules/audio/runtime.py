"""The audio-io thread and the blocking facade over it (design doc §7).

``main.py`` is a blocking ``zmq.REP`` loop on a one-second poll tick, and REP
is strictly request→reply — it cannot be made to await anything. So the audio
subsystem owns a single asyncio loop on a daemon thread and exposes blocking
functions to ``dispatch_command``.

This is not a departure from repo convention; it is the convention
``ws_bridge.py`` already established, which runs ``asyncio.new_event_loop()``
inside ``_run_bridge()`` on a daemon thread and reaches into it with
``asyncio.run_coroutine_threadsafe``. The shape is copied deliberately::

    main.py  dispatch_command()          [main thread, blocking]
       │  SyncConsole.set_fader(...)     [sync facade]
       │      run_coroutine_threadsafe(...).result(timeout=2.0)
       ▼
    runtime.py                           [daemon thread "audio-io", one loop]
       └── one adapter per console, with its keepalives, meter stream,
           reconnect backoff, reconcile sweep and send pacer as coroutines

Threads-and-locks would have worked for one board. It does not scale to five
concurrent timers per console — keepalive, meters, backoff, reconcile, pacer —
and the X32 send pacer (≥20 ms between commands or the console drops them
silently) is a trivial queue-drain coroutine and an awkward lock.

**The facade must never stall the REP loop.** Reads do not enter the loop at
all — they are mirror lookups, and hopping threads for a dict access would add
latency to the one path that has none. Writes take a short timeout and raise
:class:`~modules.audio.base.NotSynced` rather than blocking IPC for the whole
of a WAN round trip.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import threading
from typing import Any, Coroutine, Dict, List, Optional

from .base import (
    AudioConsole,
    ConsoleError,
    DeviceInfo,
    MonitorBusConfig,
    MonitorPlan,
    NotSynced,
    Reading,
    Tap,
    Target,
    WriteReceipt,
)

#: Default ceiling on how long the REP loop may wait for one console write.
DEFAULT_CALL_TIMEOUT_S = 2.0


class ConsoleRuntime:
    """One asyncio loop, one daemon thread, shared by every adapter."""

    def __init__(self, thread_name: str = "audio-io") -> None:
        self._thread_name = thread_name
        self._thread: Optional[threading.Thread] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._ready = threading.Event()
        self._running = False

    # ── lifecycle ───────────────────────────────────────────────────
    def start(self) -> bool:
        """Start the loop thread. Idempotent."""
        if self._running:
            return True
        self._ready.clear()
        self._running = True
        self._thread = threading.Thread(
            target=self._run, daemon=True, name=self._thread_name)
        self._thread.start()
        # Wait for the loop to exist before anyone can submit to it.
        self._ready.wait(timeout=5.0)
        return self._loop is not None

    def _run(self) -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        self._loop = loop
        self._ready.set()
        try:
            loop.run_forever()
        finally:
            try:
                pending = asyncio.all_tasks(loop)
                for task in pending:
                    task.cancel()
                if pending:
                    loop.run_until_complete(
                        asyncio.gather(*pending, return_exceptions=True))
            except Exception:
                pass
            loop.close()
            self._loop = None

    def stop(self, timeout: float = 5.0) -> None:
        """Stop the loop and join the thread. Idempotent."""
        if not self._running:
            return
        self._running = False
        loop, thread = self._loop, self._thread
        if loop is not None:
            try:
                loop.call_soon_threadsafe(loop.stop)
            except RuntimeError:
                pass
        if thread is not None and thread.is_alive():
            thread.join(timeout=timeout)
        self._thread = None
        self._ready.clear()

    def is_running(self) -> bool:
        return self._running and self._loop is not None

    @property
    def loop(self) -> Optional[asyncio.AbstractEventLoop]:
        return self._loop

    # ── submitting work ─────────────────────────────────────────────
    def submit(self, coro: Coroutine) -> "concurrent.futures.Future":
        """Schedule `coro` on the audio-io loop from any other thread."""
        loop = self._loop
        if loop is None or not self._running:
            coro.close()
            raise ConsoleError("audio runtime is not running — call start() first")
        return asyncio.run_coroutine_threadsafe(coro, loop)

    def call(self, coro: Coroutine,
             timeout: float = DEFAULT_CALL_TIMEOUT_S) -> Any:
        """Run `coro` and block for its result, briefly.

        A timeout becomes :class:`NotSynced` rather than propagating a
        ``concurrent.futures.TimeoutError``: from the REP loop's point of view
        the answer is "the console has not told us yet", which is exactly what
        ``NotSynced`` means, and it keeps IPC moving.
        """
        future = self.submit(coro)
        try:
            return future.result(timeout=timeout)
        except concurrent.futures.TimeoutError:
            future.cancel()
            raise NotSynced(
                f"console call exceeded {timeout}s — the write is still in "
                f"flight; read the mirror for current state") from None


class SyncConsole:
    """Blocking facade over one :class:`AudioConsole`, for ``dispatch_command``.

    Reads are pass-through by design — they are mirror lookups that never touch
    the wire, so there is nothing to await and no reason to pay a thread hop.
    Writes cross into the audio-io loop with a short timeout.
    """

    def __init__(self, console: AudioConsole, runtime: ConsoleRuntime,
                 timeout: float = DEFAULT_CALL_TIMEOUT_S) -> None:
        self.console = console
        self.runtime = runtime
        self.timeout = timeout

    def _call(self, coro: Coroutine, timeout: Optional[float] = None) -> Any:
        return self.runtime.call(coro, self.timeout if timeout is None else timeout)

    # ── lifecycle ───────────────────────────────────────────────────
    def connect(self, timeout: float = 5.0) -> DeviceInfo:
        return self._call(self.console.connect(timeout), timeout=timeout + 1.0)

    def disconnect(self, timeout: float = 5.0) -> None:
        return self._call(self.console.disconnect(), timeout=timeout)

    def is_connected(self) -> bool:
        return self.console.is_connected()

    def is_handed_off(self) -> bool:
        return self.console.is_handed_off()

    def hand_off(self, reason: str = "vendor app") -> None:
        return self._call(self.console.hand_off(reason), timeout=5.0)

    def take_back(self, timeout: float = 5.0) -> DeviceInfo:
        return self._call(self.console.take_back(timeout), timeout=timeout + 1.0)

    def ping(self) -> float:
        return self._call(self.console.ping())

    # ── reads: no loop hop, no wire ─────────────────────────────────
    def device_info(self) -> DeviceInfo:
        return self.console.device_info()

    def capabilities(self) -> List[str]:
        return sorted(c.value for c in self.console.capabilities())

    def required_config(self) -> List[Dict[str, Any]]:
        return [f.to_json() for f in self.console.required_config()]

    def missing_config(self) -> List[Dict[str, Any]]:
        return [f.to_json() for f in self.console.missing_config()]

    def get_fader(self, target: Target) -> Reading:
        return self.console.get_fader(target)

    def get_mute(self, target: Target) -> Reading:
        return self.console.get_mute(target)

    def get_send(self, src: Target, dst: Target) -> Reading:
        return self.console.get_send(src, dst)

    def get_channel_name(self, target: Target) -> Reading:
        return self.console.get_channel_name(target)

    def get_scene_names(self) -> Reading:
        return self.console.get_scene_names()

    def state_snapshot(self) -> Dict[str, Any]:
        """Whole-mirror snapshot, ready for ``json_dumps``."""
        return self.console.mirror.to_json()

    # ── writes: into the loop, briefly ──────────────────────────────
    def set_fader(self, target: Target, db: float) -> WriteReceipt:
        return self._call(self.console.set_fader(target, db))

    def set_mute(self, target: Target, muted: bool) -> WriteReceipt:
        return self._call(self.console.set_mute(target, muted))

    def set_send(self, src: Target, dst: Target, db: Optional[float] = None,
                 on: Optional[bool] = None, tap: Optional[Tap] = None) -> WriteReceipt:
        return self._call(self.console.set_send(src, dst, db=db, on=on, tap=tap))

    def set_gain(self, target: Target, db: float) -> WriteReceipt:
        return self._call(self.console.set_gain(target, db))

    def set_channel_name(self, target: Target, name: str) -> WriteReceipt:
        return self._call(self.console.set_channel_name(target, name))

    def recall_scene(self, scene: int, confirm: bool = False) -> WriteReceipt:
        return self._call(self.console.recall_scene(scene, confirm=confirm),
                          timeout=max(self.timeout, 5.0))

    def store_scene(self, scene: int, name: str, confirm: bool = False) -> WriteReceipt:
        return self._call(self.console.store_scene(scene, name, confirm=confirm),
                          timeout=max(self.timeout, 5.0))

    def refresh(self, mode: str = "staggered") -> None:
        return self._call(self.console.refresh(mode=mode), timeout=max(self.timeout, 5.0))

    # ── monitor bus ─────────────────────────────────────────────────
    def plan_monitor_source(self, cfg: MonitorBusConfig) -> MonitorPlan:
        return self.console.plan_monitor_source(cfg)

    def apply_monitor_plan(self, plan: MonitorPlan) -> WriteReceipt:
        return self._call(self.console.apply_monitor_plan(plan),
                          timeout=max(self.timeout, 10.0))
