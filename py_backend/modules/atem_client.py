"""ATEM client abstraction.

Supports two modes:
- Real hardware via PyATEMMax (default)
- Stateful simulator (for testing/dev without hardware)

Simulator is enabled when:
- initialize_atem_connection(..., atem_ip) is called with atem_ip in {"SIM", "SIMULATOR", "localhost"}
  OR
- environment variable PRODUCTIONAIO_ATEM_SIM=1

The simulator maintains per-ATEM state so future AI/automation can reason about
what is currently on program/preview.
"""

from __future__ import annotations

import os
import threading
import time
from dataclasses import dataclass, field
from typing import Callable, Dict, Optional, Any, Set

try:
    from PyATEMMax import ATEMMax  # type: ignore
except Exception:
    ATEMMax = None  # PyATEMMax may not be installed in all test contexts


# -------------------------
# Stateful simulator
# -------------------------

@dataclass
class AtemSimState:
    connected: bool = True
    me: int = 0
    program: int = 1
    preview: int = 2
    last_transition: str = "cut"  # cut|auto|fade
    transition_rate: int = 25
    history: list = field(default_factory=list)  # append tuples of (cmd, data)


class AtemSimulator:
    def __init__(self, name: str = "sim"):
        self.name = name
        self.state_by_me: Dict[int, AtemSimState] = {}
        self._lock = threading.Lock()

    def _ensure_me(self, me: int) -> AtemSimState:
        if me not in self.state_by_me:
            self.state_by_me[me] = AtemSimState(me=me)
        return self.state_by_me[me]

    # PyATEMMax-like API
    def connect(self):
        return True

    def disconnect(self):
        with self._lock:
            for st in self.state_by_me.values():
                st.connected = False
        return True

    def setProgramInputVideoSource(self, me: int, input_num: int):
        with self._lock:
            st = self._ensure_me(me)
            st.program = int(input_num)
            st.history.append(("program", {"me": me, "input": input_num}))

    def setPreviewInputVideoSource(self, me: int, input_num: int):
        with self._lock:
            st = self._ensure_me(me)
            st.preview = int(input_num)
            st.history.append(("preview", {"me": me, "input": input_num}))

    def setTransitionRate(self, me: int, rate: int):
        with self._lock:
            st = self._ensure_me(me)
            st.transition_rate = int(rate)
            st.history.append(("transition_rate", {"me": me, "rate": rate}))

    def execCutME(self, me: int):
        with self._lock:
            st = self._ensure_me(me)
            # Preview goes to program (standard ATEM behavior)
            old_pgm = st.program
            st.program = st.preview
            st.last_transition = "cut"
            st.history.append(("cut", {"me": me, "prev_pgm": old_pgm}))

    def execAutoME(self, me: int):
        with self._lock:
            st = self._ensure_me(me)
            old_pgm = st.program
            st.program = st.preview
            st.last_transition = "auto"
            st.history.append(("auto", {"me": me, "rate": st.transition_rate, "prev_pgm": old_pgm}))

    def snapshot(self) -> Dict[str, Any]:
        """Return a JSON-serializable snapshot of state."""
        with self._lock:
            out: Dict[str, Any] = {"name": self.name, "mes": {}, "input_count": 8}
            for me, st in self.state_by_me.items():
                out["mes"][str(me)] = {
                    "connected": st.connected,
                    "program": st.program,
                    "preview": st.preview,
                    "last_transition": st.last_transition,
                    "transition_rate": st.transition_rate,
                    "history_len": len(st.history),
                }
            return out


# -------------------------
# Global clients
# -------------------------

_atem_clients: Dict[str, Any] = {}
_atem_connecting: Dict[str, bool] = {}  # Track pending background connections
_atem_lock = threading.Lock()

# ── Tally shadow state ────────────────────────────────────────────────────────
# PyATEMMax never populates programInput[me].videoSource on firmware that skips
# the full INIT DONE handshake. We shadow every command we send so get_atem_state
# can return accurate program/preview even when hardware reads return None.
# Shape: { atem_id: { me_str: { 'program': int, 'preview': int } } }
_atem_tally: Dict[str, Dict[str, Dict]] = {}

def _tally_get(atem_id: str, me: int) -> Optional[Dict]:
    return _atem_tally.get(atem_id, {}).get(str(me))

def _tally_set(atem_id: str, me: int, **kwargs) -> None:
    """Update cached program/preview for one ME. Only touches supplied keys."""
    me_str = str(me)
    if atem_id not in _atem_tally:
        _atem_tally[atem_id] = {}
    if me_str not in _atem_tally[atem_id]:
        _atem_tally[atem_id][me_str] = {'program': 0, 'preview': 0}
    _atem_tally[atem_id][me_str].update(kwargs)


# Reconnect support
_atem_registered: Dict[str, str] = {}   # { atem_id: atem_ip } — survives drops
_atem_reconnecting: Set[str] = set()    # IDs currently in reconnect loop
_atem_notify_fn: Optional[Callable] = None  # callback for ATEM_STATUS events


def set_atem_notify_fn(fn: Callable) -> None:
    global _atem_notify_fn
    _atem_notify_fn = fn


def _emit_atem_status(atem_id: str, status: str) -> None:
    if _atem_notify_fn:
        try:
            _atem_notify_fn('ATEM_STATUS', {'atem_id': atem_id, 'status': status})
        except Exception:
            pass


def _start_atem_reconnect(atem_id: str, atem_ip: str) -> None:
    """Start a background thread that retries ATEM connection every 5s."""
    with _atem_lock:
        if atem_id in _atem_reconnecting:
            return  # Already retrying
        _atem_reconnecting.add(atem_id)

    _emit_atem_status(atem_id, 'reconnecting')

    def _loop():
        while True:
            time.sleep(5)
            with _atem_lock:
                if atem_id not in _atem_registered:
                    _atem_reconnecting.discard(atem_id)
                    return
                if atem_id in _atem_clients and not _atem_connecting.get(atem_id):
                    _atem_reconnecting.discard(atem_id)
                    return
            print(f"  🔄 ATEM: Reconnecting {atem_id} at {atem_ip}...", flush=True)
            if ATEMMax is None:
                continue
            switcher = None
            try:
                switcher = ATEMMax()
                switcher.connect(atem_ip, connTimeout=60)
                with _atem_lock:
                    _atem_clients[atem_id] = switcher
                    _atem_connecting[atem_id] = True
                connected = switcher.waitForConnection(infinite=False)
                # Firmware fallback: same issue as the initial connection path —
                # waitForConnection can return False even when the ATEM is
                # fully responsive.  Check inputProperties as a secondary signal.
                if not connected:
                    try:
                        prop = switcher.inputProperties[1]
                        if prop is not None:
                            print(f"  ℹ️  ATEM: {atem_id} responsive via state check (reconnect)", flush=True)
                            connected = True
                    except Exception:
                        pass
                with _atem_lock:
                    _atem_connecting.pop(atem_id, None)
                if connected:
                    print(f"  ✅ ATEM: Reconnected {atem_id}", flush=True)
                    _emit_atem_status(atem_id, 'connected')
                    with _atem_lock:
                        _atem_reconnecting.discard(atem_id)
                    return
                else:
                    print(f"  ❌ ATEM: Reconnect timed out for {atem_id}", flush=True)
                    # CRITICAL: disconnect the failed switcher to release its
                    # background threads. Without this, each failed attempt
                    # leaks PyATEMMax threads — over hours this stacks up
                    # 600+ leaked threads and 1300%+ CPU usage.
                    try:
                        switcher.disconnect()
                    except Exception:
                        pass
                    switcher = None
                    with _atem_lock:
                        _atem_clients.pop(atem_id, None)
            except Exception as e:
                print(f"  ❌ ATEM: Reconnect error for {atem_id}: {e}", flush=True)
                if switcher is not None:
                    try:
                        switcher.disconnect()
                    except Exception:
                        pass
                    switcher = None
                with _atem_lock:
                    _atem_clients.pop(atem_id, None)
                    _atem_connecting.pop(atem_id, None)

    t = threading.Thread(target=_loop, daemon=True, name=f"atem-reconnect-{atem_id}")
    t.start()


def _should_use_sim(atem_ip: str) -> bool:
    if os.environ.get("PRODUCTIONAIO_ATEM_SIM", "0") == "1":
        return True
    ip = (atem_ip or "").strip().lower()
    return ip in {"sim", "simulator", "localhost"}


def initialize_atem_connection(atem_id: str, atem_ip: str) -> bool:
    """Initialize connection to ATEM video switcher (or simulator).

    For real hardware, starts the connection in a background thread so the
    CONNECT_CHURCH response isn't blocked.  Commands sent before the handshake
    completes will silently fail (the existing try/except in send_atem_command
    handles this).
    """
    global _atem_clients

    try:
        if _should_use_sim(atem_ip):
            with _atem_lock:
                switcher = AtemSimulator(name=f"{atem_id}-sim")
                switcher.connect()
                _atem_clients[atem_id] = switcher
                _atem_registered[atem_id] = atem_ip
            print(f"  ✅ ATEM Simulator connected for {atem_id} ({atem_ip})")
            return True

        if ATEMMax is None:
            raise RuntimeError("PyATEMMax is not available — pip install PyATEMMax")

        switcher = ATEMMax()
        print(f"  📡 ATEM: Connecting to {atem_id} at {atem_ip} (background)...", flush=True)
        # A fresh instance in the reconnect loop always recovers cleanly, so we
        # fail fast here (12 s) and let the reconnect loop handle the retry
        # rather than blocking the UI for a full 60 s on a stuck handshake.
        switcher.connect(atem_ip, connTimeout=12)

        # Register so get_status reports "connecting" and reconnect knows the IP
        with _atem_lock:
            _atem_clients[atem_id] = switcher
            _atem_connecting[atem_id] = True
            _atem_registered[atem_id] = atem_ip

        # Wait for handshake in a background daemon thread
        def _wait_for_connection():
            connected = switcher.waitForConnection(infinite=False)
            # Firmware fallback: PyATEMMax's internal 'connected' event sometimes
            # never fires on certain ATEM models even though the ATEM is fully
            # responsive (we can read inputProperties and send commands).
            # If waitForConnection returned False, check whether the ATEM is
            # actually talking to us by reading inputProperties[1].  It gets
            # populated within a few seconds of the UDP exchange starting, so
            # this immediately succeeds where waitForConnection would loop.
            if not connected:
                try:
                    prop = switcher.inputProperties[1]
                    if prop is not None:
                        print(f"  ℹ️  ATEM: {atem_id} responsive via state check — waitForConnection unreliable on this firmware", flush=True)
                        connected = True
                except Exception:
                    pass
            with _atem_lock:
                _atem_connecting.pop(atem_id, None)
            if connected:
                print(f"  ✅ ATEM Connected to {atem_id} at {atem_ip}", flush=True)
                _emit_atem_status(atem_id, 'connected')
            else:
                print(f"  ⚠️  ATEM: {atem_id} initial handshake timed out — handing off to reconnect loop", flush=True)
                # Do NOT call switcher.disconnect() here. Sending a DISC packet
                # to the ATEM causes it to enter a cooldown where it sends
                # topology packets but won't complete the handshake, breaking
                # every subsequent reconnect attempt. Let the instance go out
                # of scope naturally — the OS reclaims the UDP socket on GC.
                with _atem_lock:
                    _atem_clients.pop(atem_id, None)
                _emit_atem_status(atem_id, 'reconnecting')
                _start_atem_reconnect(atem_id, atem_ip)

        t = threading.Thread(target=_wait_for_connection, daemon=True,
                             name=f"atem-connect-{atem_id}")
        t.start()

        # Return True optimistically — status will show "connecting"
        return True
    except Exception as e:
        print(f"  ❌ ATEM Connection failed for {atem_id}: {e}")
        return False


def _detect_input_count(switcher) -> int:
    """Detect the number of physical video inputs on a connected ATEM.

    Walks inputProperties[1..40] and counts only entries that report as
    real physical inputs via externalPortType. ATEM models range from 4
    inputs (Mini) to 40 (Constellation). Returns 8 if detection fails so
    callers always have a reasonable default to render with.

    We deliberately do NOT consult `switcher.topology.sources`: PyATEMMax
    reports the total source count (~24) including virtual sources (M/E
    outputs, AUX, MediaPlayers), not just physical inputs.
    """
    # Walk inputProperties for indices 1..40 and count only entries that
    # report as real physical inputs.  ATEMs expose many non-physical sources
    # at low indices (Black, ColorBars, MediaPlayer, M/E outputs, AUX
    # channels) — including those would massively over-report the input
    # count (e.g. 24 for a Mini that has 8 real HDMI inputs).
    #
    # Primary signal: ATEMExternalPortTypes — internal=0, sdi=1, hdmi=2,
    # composite=3, component=4, sVideo=5. Anything > 0 is a real physical
    # connector. portType (ATEMSwitcherPortTypes) is unreliable on some
    # firmware versions, so we lead with externalPortType. If it's missing
    # entirely we fall through to the name-presence heuristic.
    last_real = 0
    misses_in_a_row = 0
    # Track whether the firmware ever populated externalPortType. As soon as
    # we see one populated value we know this firmware reports the field, so
    # subsequent None values are reliable signal that the slot is empty/virtual
    # — NOT a reason to fall back to the name heuristic. PyATEMMax was
    # returning a non-empty default longName (e.g. "Input 9") for uninitialised
    # slots, which inflated the count to 24 on Jordan's 8-input ATEM.
    ext_seen = False
    try:
        for i in range(1, 41):
            try:
                prop = switcher.inputProperties[i]
            except (IndexError, KeyError, AttributeError, TypeError):
                misses_in_a_row += 1
                if last_real and misses_in_a_row >= 2:
                    break
                continue
            if prop is None:
                misses_in_a_row += 1
                if last_real and misses_in_a_row >= 2:
                    break
                continue

            # externalPortType is the authoritative signal when present:
            # 0 means "internal" (Black / ColorBars / MediaPlayer / M-E / AUX),
            # > 0 means a real physical input (SDI/HDMI/Composite/etc.).
            ext_port_type = getattr(prop, 'externalPortType', None)
            ext_port_type_val = getattr(ext_port_type, 'value', None)
            if ext_port_type_val is None and isinstance(ext_port_type, int):
                ext_port_type_val = ext_port_type

            counts_as_real = False
            if ext_port_type_val is not None:
                ext_seen = True
                counts_as_real = (ext_port_type_val > 0)
            elif ext_seen:
                # Firmware populates externalPortType for real inputs but
                # omits it for empty/virtual slots — treat None as "not real".
                counts_as_real = False
            else:
                # Older firmware never sets externalPortType at all; fall
                # back to the name heuristic only in that case.
                short = str(getattr(prop, 'shortName', '') or '').strip()
                long_ = str(getattr(prop, 'longName', '') or '').strip()
                if short or long_:
                    counts_as_real = True

            if counts_as_real:
                last_real = i
                misses_in_a_row = 0
            else:
                # Internal source or empty slot — don't bail immediately because
                # some ATEMs interleave M/E and AUX entries with real inputs in
                # the property table. Break only after several consecutive
                # misses past a known-good index.
                misses_in_a_row += 1
                if last_real and misses_in_a_row >= 4:
                    break
    except Exception:
        pass

    result = last_real if last_real > 0 else 8
    print(f"  🎛️  ATEM input count detected: {result}", flush=True)
    return result


def _safe_video_source_int(me_input_obj, label: str = "") -> Optional[int]:
    """Extract videoSource as a plain int, bypassing PyATEMMax's enum conversion.

    PyATEMMax converts the raw ATEM integer to an ATEMVideoSources enum member.
    On some firmware, the raw value isn't in the enum (e.g. internal sources,
    newer hardware), causing ValueError during enum construction — before we
    even get a chance to call int().

    We try several fallback paths to get the raw int directly:
      1. Normal path: .videoSource.value (works on fully-supported firmware)
      2. Backing attribute: ._videoSource (PyATEMMax stores the raw int here
         before enum wrapping, though the attribute name isn't public API)
      3. Other common names used in different PyATEMMax versions
    """
    # Normal path — works when the enum value is recognised
    try:
        src = me_input_obj.videoSource
        return int(src.value if hasattr(src, 'value') else src)
    except ValueError as exc:
        # Enum construction failed — log once so we know the raw value
        print(f"  ℹ️  ATEM: {label} videoSource enum mismatch: {exc!r} — trying raw fallback", flush=True)
    except Exception as exc:
        # Log the actual exception type so we can diagnose the root cause
        print(f"  ℹ️  ATEM: {label} videoSource ({type(exc).__name__}): {exc!r}", flush=True)
        return None

    # Fallback: try common internal attribute names for the backing raw int
    for attr in ('_videoSource', 'videoSourceInt', '_value', 'rawVideoSource', '_raw'):
        try:
            val = getattr(me_input_obj, attr)
            if isinstance(val, int):
                print(f"  ℹ️  ATEM: {label} read raw videoSource via .{attr} = {val}", flush=True)
                return val
            # Some versions store it as a type that int() can cast
            return int(val)
        except (AttributeError, TypeError, ValueError):
            continue

    # Last resort: inspect __dict__ / vars for any integer that looks like an input
    try:
        d = vars(me_input_obj)
        for k, v in d.items():
            if isinstance(v, int) and 0 < v <= 100:
                print(f"  ℹ️  ATEM: {label} guessed raw videoSource from .{k} = {v}", flush=True)
                return v
    except Exception:
        pass

    return None


def get_atem_state(atem_id: str) -> Optional[Dict[str, Any]]:
    """Return a state snapshot if connected and supported."""
    if atem_id not in _atem_clients:
        return None

    switcher = _atem_clients[atem_id]

    # Simulator path
    if hasattr(switcher, "snapshot"):
        try:
            return switcher.snapshot()
        except Exception:
            return None

    # Real PyATEMMax hardware — read live state
    try:
        input_count = _detect_input_count(switcher)
        out: Dict[str, Any] = {
            "name": atem_id,
            "mes": {},
            "input_count": input_count,
            # Live source labels (CAM1 / GFX / etc.) read from the ATEM's own
            # inputProperties.shortName so the UI can show the operator's
            # labels on the input buttons. Falls back to "Input N" per slot.
            "labels": get_atem_labels(atem_id, input_count),
        }
        # PyATEMMax: switcher.programInput[me].videoSource.value
        for me in range(4):  # ATEMs have up to 4 MEs
            try:
                program = _safe_video_source_int(
                    switcher.programInput[me], f"{atem_id} pgm ME{me}")
                preview = _safe_video_source_int(
                    switcher.previewInput[me], f"{atem_id} pvw ME{me}")
                if program is None or preview is None:
                    # PyATEMMax state uninitialized (INIT DONE never fired on
                    # this firmware) — fall back to our locally tracked tally.
                    cached = _tally_get(atem_id, me)
                    if cached:
                        if program is None:
                            program = cached['program']
                        if preview is None:
                            preview = cached['preview']
                    else:
                        raise ValueError("videoSource unreadable and no cached tally")
                if me == 0:
                    print(f"  🎬 ATEM state: {atem_id} ME0 pgm={program} pvw={preview}", flush=True)
                out["mes"][str(me)] = {
                    "connected": True,
                    "program": program,
                    "preview": preview,
                    "last_transition": "unknown",
                    "transition_rate": 25,
                }
            except (IndexError, AttributeError, TypeError, KeyError, ValueError):
                # ME doesn't exist, or state not yet populated. For ME 0 (which
                # always exists on real hardware) seed with 0 so the UI renders
                # the buttons and allows clicks even before state is synced.
                if me == 0 and "0" not in out["mes"]:
                    out["mes"]["0"] = {
                        "connected": True,
                        "program": 0,
                        "preview": 0,
                        "last_transition": "unknown",
                        "transition_rate": 25,
                    }
                break
        return out
    except Exception as e:
        print(f"  ⚠️  ATEM state read failed for {atem_id}: {e}")
        return {"name": atem_id, "mes": {}, "input_count": 8}


def _read_program_input(switcher, me: int) -> Optional[int]:
    """Read current program input from a switcher (real or sim)."""
    try:
        if isinstance(switcher, AtemSimulator):
            with switcher._lock:
                st = switcher._ensure_me(me)
                return st.program
        else:
            return _safe_video_source_int(switcher.programInput[me])
    except Exception:
        return None


def _atem_exec_packet(switcher, cmd_str: str, me: int, extra_bytes: Optional[dict] = None) -> None:
    """Send an ATEM 'exec' command packet directly, bypassing PyATEMMax's
    self.connected guard.

    PyATEMMax's execCutME / execAutoME / execFadeToBlackME all silently return
    early when self.connected is False — which it always is on firmware that
    never sends the INIT DONE packet.  The underlying packet methods have no
    such guard, so we call them directly.

    Args:
        cmd_str: 4-char ATEM command string (e.g. "DCut", "DAut", "FtbA")
        me: mix-effect index (int, 0-based)
        extra_bytes: optional {offset: value} of extra setU8 calls after byte 0
    """
    mE_val = switcher.atem.mixEffects[me].value
    switcher._prepareCommandPacket(cmd_str, 4)
    switcher._outBuf.setU8(0, mE_val)
    if extra_bytes:
        for offset, val in extra_bytes.items():
            switcher._outBuf.setU8(offset, val)
    switcher._finishCommandPacket()


def send_atem_command(atem_id: str, command_type: str, data: Dict[str, Any]) -> bool:
    """Send a command to ATEM (or simulator).

    For cut/auto/fade transitions, if flip_flop is True (default), the preview
    is automatically set to the previous program input after the transition.
    """
    global _atem_clients

    if atem_id not in _atem_clients:
        print(f"  ⚠️  ATEM: {atem_id} not connected. {command_type} (simulated)")
        return False

    try:
        switcher = _atem_clients[atem_id]
        me = int(data.get("me", 0))
        input_num = int(data.get("input", 1))
        flip_flop = data.get("flip_flop", True)

        if command_type == "program":
            switcher.setProgramInputVideoSource(me, input_num)
            _tally_set(atem_id, me, program=input_num)
            print(f"  🎬 ATEM: {atem_id} Program ME{me} -> Input {input_num}")

        elif command_type == "preview":
            switcher.setPreviewInputVideoSource(me, input_num)
            _tally_set(atem_id, me, preview=input_num)
            print(f"  👁️  ATEM: {atem_id} Preview ME{me} -> Input {input_num}")

        elif command_type == "cut":
            # Snapshot current tally before the cut so we can swap correctly
            cached = _tally_get(atem_id, me) or {}
            old_pgm = cached.get('program', 0)
            old_pvw = cached.get('preview', 0)

            prev_pgm = _read_program_input(switcher, me) if flip_flop else None
            # Fall back to cached value if hardware read returned None
            if prev_pgm is None and flip_flop:
                prev_pgm = old_pgm

            # execCutME checks self.connected (False on this firmware) — bypass
            _atem_exec_packet(switcher, "DCut", me)
            # After a cut: what was preview is now program
            _tally_set(atem_id, me, program=old_pvw)
            if flip_flop and prev_pgm is not None:
                switcher.setPreviewInputVideoSource(me, prev_pgm)
                _tally_set(atem_id, me, preview=prev_pgm)
                print(f"  ✂️  ATEM: {atem_id} CUT on ME{me} (PVW -> {prev_pgm})")
            else:
                # No flip_flop: preview stays as program was
                _tally_set(atem_id, me, preview=old_pgm)
                print(f"  ✂️  ATEM: {atem_id} CUT on ME{me}")

        elif command_type == "auto":
            # Snapshot before auto so we can update tally to reflect the swap
            cached = _tally_get(atem_id, me) or {}
            old_pvw = cached.get('preview', 0)

            rate = int(data.get("rate", 0))
            style = data.get("style")
            if style and not isinstance(switcher, AtemSimulator):
                style_map = {"mix": 0, "dip": 1, "wipe": 2}
                try:
                    switcher.setTransitionStyle(me, style_map.get(style, 0))
                except Exception:
                    pass
            if rate > 0:
                try:
                    switcher.setTransitionRate(me, rate)
                except Exception as rate_err:
                    try:
                        switcher.setTransitionMixRate(me, rate)
                    except Exception:
                        print(f"  ⚠️  ATEM: Could not set rate: {rate_err}")
            # execAutoME checks self.connected (False on this firmware) — bypass
            _atem_exec_packet(switcher, "DAut", me)
            # After auto: preview becomes program. No flip_flop for AUTO —
            # setting preview while transition is in progress caused jump.
            _tally_set(atem_id, me, program=old_pvw)
            print(f"  ⚡ ATEM: {atem_id} AUTO on ME{me} rate={rate}")

        elif command_type == "fade":
            cached = _tally_get(atem_id, me) or {}
            old_pvw = cached.get('preview', 0)
            old_pgm_cached = cached.get('program', 0)

            rate = int(data.get("rate", 25))
            prev_pgm = _read_program_input(switcher, me) if flip_flop else None
            if prev_pgm is None and flip_flop:
                prev_pgm = old_pgm_cached
            try:
                switcher.setTransitionRate(me, rate)
            except Exception:
                try:
                    switcher.setTransitionMixRate(me, rate)
                except Exception:
                    pass
            # execAutoME checks self.connected (False on this firmware) — bypass
            _atem_exec_packet(switcher, "DAut", me)
            _tally_set(atem_id, me, program=old_pvw)
            if flip_flop and prev_pgm is not None:
                switcher.setPreviewInputVideoSource(me, prev_pgm)
                _tally_set(atem_id, me, preview=prev_pgm)
                print(f"  🎭 ATEM: {atem_id} FADE on ME{me} rate {rate} (PVW -> {prev_pgm})")
            else:
                print(f"  🎭 ATEM: {atem_id} FADE on ME{me} at rate {rate}")

        elif command_type == "transition_position":
            position = int(data.get("position", 0))  # 0-10000
            if isinstance(switcher, AtemSimulator):
                # Simulator: track position in state
                with switcher._lock:
                    st = switcher._ensure_me(me)
                    st.history.append(("transition_position", {"me": me, "position": position}))
                    if position >= 9500:
                        # Complete the transition
                        old_pgm = st.program
                        st.program = st.preview
                        st.preview = old_pgm
            else:
                switcher.setTransitionPosition(me, position)

        elif command_type in ("set_rate", "SET_TRANSITION_DURATION", "set_transition_duration"):
            # SET_TRANSITION_DURATION is the V1 UI alias — duration is sent as
            # `duration` (frames). Falls back to `rate` for the legacy shape.
            rate = int(data.get("duration", data.get("rate", 25)))
            if isinstance(switcher, AtemSimulator):
                with switcher._lock:
                    st = switcher._ensure_me(me)
                    st.transition_rate = rate
            else:
                try:
                    switcher.setTransitionRate(me, rate)
                except Exception:
                    try:
                        switcher.setTransitionMixRate(me, rate)
                    except Exception:
                        pass
            print(f"  🎚️  ATEM: {atem_id} Rate ME{me} -> {rate}")

        elif command_type == "set_transition_style":
            style = data.get("style", "mix")
            style_map = {"mix": 0, "dip": 1, "wipe": 2}
            style_val = style_map.get(style, 0)
            if isinstance(switcher, AtemSimulator):
                with switcher._lock:
                    st = switcher._ensure_me(me)
                    st.history.append(("transition_style", {"me": me, "style": style}))
            else:
                try:
                    switcher.setTransitionStyle(me, style_val)
                except Exception as e:
                    print(f"  ⚠️  ATEM: Could not set transition style: {e}")
            print(f"  🎨 ATEM: {atem_id} Transition style ME{me} -> {style}")

        elif command_type == "ftb":
            if isinstance(switcher, AtemSimulator):
                with switcher._lock:
                    st = switcher._ensure_me(me)
                    st.history.append(("ftb", {"me": me}))
            else:
                # execFadeToBlackME checks self.connected (False on this firmware) — bypass
                _atem_exec_packet(switcher, "FtbA", me, extra_bytes={1: 0x02})
            print(f"  ⬛ ATEM: {atem_id} FTB on ME{me}")

        else:
            print(f"  ⚠️  ATEM: Unknown command type '{command_type}'")
            return False

        return True

    except (ConnectionResetError, ConnectionAbortedError, OSError) as e:
        print(f"  ❌ ATEM Connection drop for {atem_id}: {e}", flush=True)
        with _atem_lock:
            _atem_clients.pop(atem_id, None)
            _atem_connecting.pop(atem_id, None)
            ip = _atem_registered.get(atem_id)
        _emit_atem_status(atem_id, 'disconnected')
        if ip:
            _start_atem_reconnect(atem_id, ip)
        return False
    except Exception as e:
        print(f"  ❌ ATEM Error for {atem_id}: {e}")
        return False


def get_atem_labels(atem_id: str, input_count: int = 8) -> Dict[str, str]:
    """Return a dict of input number -> label for the given ATEM.

    For real PyATEMMax hardware, reads inputProperties labels.
    Falls back to numeric labels if not available or in sim mode.
    """
    if atem_id not in _atem_clients:
        return {}

    switcher = _atem_clients[atem_id]
    labels: Dict[str, str] = {}

    if isinstance(switcher, AtemSimulator):
        # Simulator: return placeholder labels
        for i in range(1, input_count + 1):
            labels[str(i)] = f'Input {i}'
        return labels

    # Real hardware: attempt to read inputProperties. Prefer shortName because
    # the input buttons are small and the operator's short labels (CAM1, GFX,
    # GFX2) fit better than longNames like "Camera 1 — Stage Left".
    #
    # IMPORTANT: do NOT return generic "Input N" fallbacks here. The frontend
    # merges these live labels over the operator's custom labels (source_labels
    # saved with the project). Returning "Input N" would overwrite "CAM1" etc.
    # and then the showLabel check would hide them. Only return labels that
    # the ATEM itself has set to something non-generic.
    try:
        for i in range(1, input_count + 1):
            try:
                prop = switcher.inputProperties[i]
                short = str(getattr(prop, 'shortName', '') or '').strip()
                long_ = str(getattr(prop, 'longName', '') or '').strip()
                label = short or long_
                # Skip generic/empty labels — leave those slots to the project's
                # saved source_labels instead of overwriting with "Input N".
                if label and not label.lower().startswith('input '):
                    labels[str(i)] = label
            except (IndexError, AttributeError, KeyError):
                pass  # Leave this input out — project labels win
    except Exception:
        pass  # Return whatever we managed to collect

    return labels


def get_status() -> Dict[str, Any]:
    """Return connection status for all ATEMs."""
    statuses = {}
    with _atem_lock:
        for atem_id, switcher in _atem_clients.items():
            is_sim = isinstance(switcher, AtemSimulator)
            is_connecting = _atem_connecting.get(atem_id, False)
            statuses[atem_id] = {
                "status": "connecting" if is_connecting else "connected",
                "sim": is_sim,
            }
        # Include ATEMs that are registered but currently reconnecting
        for atem_id in _atem_reconnecting:
            if atem_id not in statuses:
                statuses[atem_id] = {"status": "reconnecting", "sim": False}
    return statuses


def disconnect_atem(atem_id: Optional[str] = None):
    """Disconnect ATEM switcher(s) — removes from registered to stop reconnect loops."""
    global _atem_clients

    with _atem_lock:
        if atem_id:
            _atem_registered.pop(atem_id, None)
            _atem_reconnecting.discard(atem_id)
            if atem_id in _atem_clients:
                try:
                    _atem_clients[atem_id].disconnect()
                except Exception:
                    pass
                del _atem_clients[atem_id]
                print(f"  🔌 ATEM Disconnected: {atem_id}")
        else:
            _atem_registered.clear()
            _atem_reconnecting.clear()
            for atem_id_key, switcher in list(_atem_clients.items()):
                try:
                    switcher.disconnect()
                except Exception:
                    pass
            _atem_clients.clear()
            print("  🔌 ATEM Disconnected: All switchers")
