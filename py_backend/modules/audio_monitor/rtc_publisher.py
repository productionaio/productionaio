"""WebRTC publisher for the venue monitor feed.

Publishes the captured broadcast bus as an Opus audio track over WebRTC, per
the architecture research §1/§5. The venue appliance is **only ever an
outbound ICE client** — it never listens on a port and nobody touches the
church router. Traversal order is STUN, then coturn over UDP, then coturn over
TCP (see :data:`TURN_TCP_443_AVAILABLE` for the state of the TCP/443 leg).

Signaling: no new socket
------------------------
The venue is the **answerer**. The operator's Electron renderer creates a
``recvonly`` offer and sends it as an ordinary backend command
(``MONITOR_OFFER``) over the machinery that already exists:

    renderer ──IPC 'send-command'──> main.js ──relay WS /operate──>
    relay ──/bridge──> ws_bridge.py ──> dispatch_command ──> this module

and the answer comes back as the command's normal ``response``. Nothing new
is opened, and the existing relay needs **no changes** to carry it, because
the relay already forwards any non-``join`` operator message to the bridge and
routes ``response`` messages back by ``operatorId``.

The one consequence worth knowing: this is **vanilla ICE, not trickle ICE**.
Candidates are gathered fully before the answer is returned, because a
request/response channel has nowhere to put a later candidate. aiortc does not
implement trickle ICE anyway, so this costs nothing today — but gathering must
finish inside main.js's 15 s ``sendToPython`` timeout, hence
:data:`DEFAULT_GATHER_TIMEOUT`.

Scaling
-------
Every subscriber gets its own ``RTCPeerConnection`` and therefore its own Opus
encoder and its own copy of the upstream bandwidth. That is fine for the one
or two listeners a church actually has; past that the doc's recommendation
stands — put a real SFU (LiveKit or Pion) in front. :data:`MAX_SUBSCRIBERS`
exists to make the ceiling explicit rather than discovered on a Sunday.
"""

from __future__ import annotations

import asyncio
import fractions
import hashlib
import hmac
import os
import threading
import time
import uuid
from typing import Any, Callable, Optional

from .capture import CAPTURE_DEVICE_RESTORED, AudioCapture, FRAMES_PER_BLOCK
from .encoder import (
    DEFAULT_PROFILE,
    FALLBACK_PROFILE,
    OpusProfile,
    apply_profile_to_sdp,
    float_to_int16_bytes,
    install_aiortc_opus_profile,
)
from .silence_detector import SilenceDetector

# ─── Events ──────────────────────────────────────────────────────────
MONITOR_STARTED = "MONITOR_STARTED"
MONITOR_STOPPED = "MONITOR_STOPPED"
MONITOR_PEER_CONNECTED = "MONITOR_PEER_CONNECTED"
MONITOR_PEER_LOST = "MONITOR_PEER_LOST"

# ─── ICE configuration ───────────────────────────────────────────────
DEFAULT_STUN_URLS = (
    "stun:stun.l.google.com:19302",
    "stun:bridge.productionaio.com:3478",
)

#: Matches ``relay/setup-coturn.sh`` as deployed today.
DEFAULT_TURN_HOST = "bridge.productionaio.com"
DEFAULT_TURN_USERNAME = "paio"
DEFAULT_TURN_PASSWORD = "productionaio-turn"

#: The research doc (§5) wants TURN over **TCP/443** as the last-resort path
#: through deep-inspecting church firewalls. It is not deployed: coturn listens
#: on 3478 (UDP+TCP) and 5349 (TLS) only, because nginx owns 443 on the VPS —
#: ``setup-coturn.sh`` says so in a comment and then prints a ``turn:...:443``
#: endpoint in its success banner that does not exist. Until the relay-side
#: follow-up lands (nginx stream/ALPN routing, or a second IP), the hardest
#: firewalls will fall back to TURN/TLS on 5349 instead. See README.
TURN_TCP_443_AVAILABLE = False

#: Cap ICE gathering so the answer always beats main.js's 15 s command
#: timeout, even when a TURN endpoint is black-holed.
DEFAULT_GATHER_TIMEOUT = 5.0

#: Beyond this, use an SFU — see the module docstring.
MAX_SUBSCRIBERS = 2


def ice_server_config(
    stun_urls: Optional[list] = None,
    turn_host: Optional[str] = None,
    turn_username: Optional[str] = None,
    turn_password: Optional[str] = None,
) -> list:
    """ICE servers as plain dicts, in the order ICE should try them.

    Returned as dicts rather than ``RTCIceServer`` objects so the same
    function can serve the venue (aiortc) and be mirrored by the operator's
    renderer, and so it is testable without aiortc installed.

    Environment overrides — ``PAIO_TURN_HOST``, ``PAIO_TURN_USER``,
    ``PAIO_TURN_PASS``, ``PAIO_STUN_URLS`` (comma-separated) — exist so an
    install can be pointed at a different coturn without a rebuild.
    """
    env_stun = os.environ.get("PAIO_STUN_URLS", "").strip()
    urls = list(stun_urls or ([u.strip() for u in env_stun.split(",") if u.strip()] or DEFAULT_STUN_URLS))
    host = turn_host or os.environ.get("PAIO_TURN_HOST") or DEFAULT_TURN_HOST
    user = turn_username or os.environ.get("PAIO_TURN_USER") or DEFAULT_TURN_USERNAME
    password = turn_password or os.environ.get("PAIO_TURN_PASS") or DEFAULT_TURN_PASSWORD

    servers: list = [{"urls": urls}]
    turn_urls = [
        f"turn:{host}:3478?transport=udp",
        f"turn:{host}:3478?transport=tcp",
        f"turns:{host}:5349?transport=tcp",
    ]
    if TURN_TCP_443_AVAILABLE:
        turn_urls.insert(2, f"turn:{host}:443?transport=tcp")
    servers.append({"urls": turn_urls, "username": user, "credential": password})
    return servers


# ─── Media-plane authorization (PLACEHOLDER) ─────────────────────────
#
# TODO(media-jwt): This is a deliberate placeholder, to be replaced before any
# real install. The research doc (§5) is explicit that the media plane must
# **not** inherit the console-control trust model: today a peer that knows a
# join code can send any command the relay will forward, and the relay's own
# `TODO(clerk-jwt)` is still open. A monitor subscription is a different grant
# from "may move a fader" and needs its own, verifiable claim.
#
# What ships here: an HMAC of (bridge_id, purpose) under the existing relay
# secret. It proves the caller holds the same shared secret the bridge does —
# which is strictly better than nothing and matches the current relay trust
# level, but it is a *bearer* token with no expiry, no audience, no per-user
# identity, and no revocation. It must not be treated as real authz.
#
# The replacement: a short-TTL JWT minted by the relay after Clerk session
# verification, carrying `sub` (Clerk user), `aud: "monitor"`,
# `bridge_id`, and `exp`; verified here against the relay's JWKS. Tracked in
# the follow-up described in README.md.
MONITOR_TOKEN_PURPOSE = "audio-monitor-subscribe"


class MonitorAuthError(PermissionError):
    """Raised when a monitor subscription presents a bad or missing token."""


def make_monitor_token(secret: str, bridge_id: str) -> str:
    """Derive the placeholder subscription token. See the TODO above."""
    if not secret:
        raise MonitorAuthError("no relay secret configured — refusing to mint a token")
    msg = f"{MONITOR_TOKEN_PURPOSE}:{bridge_id or ''}".encode("utf-8")
    return hmac.new(secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()


def verify_monitor_token(token: Optional[str], secret: Optional[str], bridge_id: str) -> bool:
    """Constant-time check of the placeholder token.

    Fail-closed on a missing secret, mirroring the ``RELAY_SECRET`` rule the
    rest of this codebase follows: unset means refuse, not run-open.
    """
    if not secret:
        return False
    if not token:
        return False
    try:
        expected = make_monitor_token(secret, bridge_id)
    except MonitorAuthError:
        return False
    return hmac.compare_digest(str(token), expected)


# ─── Media track ─────────────────────────────────────────────────────
def _media_stream_track_base():
    """Import aiortc's track base lazily so this module imports without it."""
    from aiortc import MediaStreamTrack
    return MediaStreamTrack


class MonitorAudioTrack:
    """Factory for the aiortc audio track.

    Written as a factory rather than a module-level subclass because
    ``MediaStreamTrack`` can only be subclassed once aiortc is imported, and
    this module must stay importable on a backend without the audio extras.
    """

    @staticmethod
    def create(capture: AudioCapture, profile: OpusProfile, silence: Optional[SilenceDetector] = None):
        base = _media_stream_track_base()
        from av import AudioFrame

        class _MonitorTrack(base):  # type: ignore[misc, valid-type]
            kind = "audio"

            def __init__(self) -> None:
                super().__init__()
                self._capture = capture
                self._profile = profile
                self._silence = silence
                self._timestamp = 0
                self._layout = "stereo" if profile.channels == 2 else "mono"
                self._samples = profile.samples_per_frame
                self._silent_pcm = b"\x00" * (self._samples * profile.channels * 2)

            async def recv(self):
                loop = asyncio.get_running_loop()
                # The capture queue is fed by a real-time PortAudio thread, so
                # blocking on it in an executor *is* the pacing: one block per
                # 20 ms, driven by the interface's own clock rather than ours.
                block = await loop.run_in_executor(None, self._capture.read, 0.1)

                if block is None:
                    # Underrun (device missing, or capture not started yet).
                    # Send silence rather than stalling: a stalled track lets
                    # the operator's jitter buffer drain and their UI drop.
                    pcm = self._silent_pcm
                else:
                    if self._silence is not None:
                        self._silence.push(block)
                    pcm = float_to_int16_bytes(block)
                    if len(pcm) != len(self._silent_pcm):
                        pcm = self._fit(pcm)

                frame = AudioFrame(format="s16", layout=self._layout, samples=self._samples)
                frame.planes[0].update(pcm)
                frame.sample_rate = self._profile.samplerate
                frame.pts = self._timestamp
                frame.time_base = fractions.Fraction(1, self._profile.samplerate)
                self._timestamp += self._samples
                return frame

            def _fit(self, pcm: bytes) -> bytes:
                """Pad or truncate an odd-sized block to exactly one frame.

                Only reachable if a device negotiates a blocksize we did not
                ask for; padding beats raising inside the media loop.
                """
                target = len(self._silent_pcm)
                if len(pcm) > target:
                    return pcm[:target]
                return pcm + b"\x00" * (target - len(pcm))

        return _MonitorTrack()


# ─── Publisher ───────────────────────────────────────────────────────
class MonitorPublisher:
    """Owns capture, the silence alarm, and one peer connection per listener.

    Runs its own asyncio loop on a background thread so the synchronous
    ``dispatch_command`` path in ``main.py`` can drive it, matching how
    ``ws_bridge`` already bridges sync and async.
    """

    def __init__(
        self,
        capture: Optional[AudioCapture] = None,
        profile: OpusProfile = DEFAULT_PROFILE,
        relay_secret: Optional[str] = None,
        bridge_id: str = "",
        on_event: Optional[Callable[[str, dict], None]] = None,
        max_subscribers: int = MAX_SUBSCRIBERS,
        ice_servers: Optional[list] = None,
        gather_timeout: float = DEFAULT_GATHER_TIMEOUT,
        device: Any = None,
    ) -> None:
        self.profile = profile
        self.relay_secret = relay_secret
        self.bridge_id = bridge_id
        self.max_subscribers = max(1, int(max_subscribers))
        self.ice_servers = ice_servers if ice_servers is not None else ice_server_config()
        self.gather_timeout = float(gather_timeout)
        self._on_event = on_event

        self.silence = SilenceDetector(samplerate=profile.samplerate, on_event=self._emit)
        self.capture = capture or AudioCapture(
            device=device,
            samplerate=profile.samplerate,
            channels=profile.channels,
            blocksize=FRAMES_PER_BLOCK,
            on_event=self._emit,
        )

        self._sessions: dict = {}
        self._lock = threading.RLock()
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._loop_thread: Optional[threading.Thread] = None
        self._running = False
        self._started_at: Optional[float] = None

    # ── Lifecycle ────────────────────────────────────────────────────
    def start(self) -> dict:
        """Start capture and the media event loop. Idempotent."""
        if self._running:
            return {"status": "ok", "message": "monitor already running", **self.status()}

        install_aiortc_opus_profile(self.profile)
        self.silence.reset()
        self.capture.start()
        self._start_loop()
        self._running = True
        self._started_at = time.time()
        self._emit(MONITOR_STARTED, {"profile": self.profile.name, "bitrate": self.profile.bitrate})
        return {"status": "ok", **self.status()}

    def stop(self) -> dict:
        """Tear down every peer connection, then capture, then the loop."""
        if not self._running:
            return {"status": "ok", "message": "monitor not running"}
        self._running = False
        try:
            self._run_coro(self._close_all_sessions(), timeout=5.0)
        except Exception as exc:
            print(f"[audio_monitor] error closing sessions: {exc}", flush=True)
        self.capture.stop()
        self._stop_loop()
        self._emit(MONITOR_STOPPED, {})
        return {"status": "ok"}

    @property
    def is_running(self) -> bool:
        return self._running

    def status(self) -> dict:
        with self._lock:
            sessions = [
                {
                    "session_id": sid,
                    "state": entry.get("state", "unknown"),
                    "created_at": entry.get("created_at"),
                }
                for sid, entry in self._sessions.items()
            ]
        return {
            "running": self._running,
            "started_at": self._started_at,
            "profile": {
                "name": self.profile.name,
                "bitrate": self.profile.bitrate,
                "channels": self.profile.channels,
                "frame_ms": self.profile.frame_ms,
                "inband_fec": self.profile.inband_fec,
                "approx_wire_kbps": round(self.profile.approx_wire_kbps, 1),
            },
            "capture": self.capture.status(),
            "silence": self.silence.status(),
            "subscribers": len(sessions),
            "max_subscribers": self.max_subscribers,
            "sessions": sessions,
            "turn_tcp_443_available": TURN_TCP_443_AVAILABLE,
        }

    # ── Signaling ────────────────────────────────────────────────────
    def handle_offer(self, offer_sdp: str, token: Optional[str] = None,
                     session_id: Optional[str] = None) -> dict:
        """Answer an operator's ``recvonly`` offer. Synchronous by design.

        Returns a ``dispatch_command``-shaped dict, so wiring this into
        ``main.py`` is a one-line ``elif``.
        """
        if not verify_monitor_token(token, self.relay_secret, self.bridge_id):
            # Deliberately vague: do not leak whether the secret or the
            # bridge binding was wrong.
            return {"status": "error", "message": "Monitor subscription not authorized"}
        if not offer_sdp or "v=0" not in offer_sdp:
            return {"status": "error", "message": "Malformed SDP offer"}
        if not self._running:
            return {"status": "error", "message": "Monitor stream is not running"}

        sid = session_id or uuid.uuid4().hex
        with self._lock:
            existing = sid in self._sessions
            if not existing and len(self._sessions) >= self.max_subscribers:
                return {
                    "status": "error",
                    "message": (
                        f"Monitor stream is at its {self.max_subscribers}-listener limit. "
                        "Additional listeners need the SFU tier."
                    ),
                }
        try:
            answer = self._run_coro(
                self._negotiate(sid, offer_sdp),
                timeout=self.gather_timeout + 5.0,
            )
        except Exception as exc:
            return {"status": "error", "message": f"Monitor negotiation failed: {exc}"}
        return {"status": "ok", "session_id": sid, "sdp": answer, "sdp_type": "answer"}

    def close_session(self, session_id: str) -> dict:
        try:
            self._run_coro(self._close_session(session_id), timeout=5.0)
        except Exception as exc:
            return {"status": "error", "message": str(exc)}
        return {"status": "ok"}

    async def _negotiate(self, session_id: str, offer_sdp: str) -> str:
        from aiortc import RTCConfiguration, RTCIceServer, RTCPeerConnection, RTCSessionDescription

        # A re-offer for a live session is an ICE restart or a page reload;
        # drop the old peer connection rather than accumulating dead ones.
        await self._close_session(session_id)

        servers = []
        for entry in self.ice_servers:
            servers.append(
                RTCIceServer(
                    urls=entry["urls"],
                    username=entry.get("username"),
                    credential=entry.get("credential"),
                )
            )
        pc = RTCPeerConnection(configuration=RTCConfiguration(iceServers=servers))
        track = MonitorAudioTrack.create(self.capture, self.profile, self.silence)
        pc.addTrack(track)

        @pc.on("connectionstatechange")
        async def _on_state_change() -> None:
            state = pc.connectionState
            with self._lock:
                entry = self._sessions.get(session_id)
                if entry is not None:
                    entry["state"] = state
            if state == "connected":
                self._emit(MONITOR_PEER_CONNECTED, {"session_id": session_id})
            elif state in ("failed", "closed"):
                # The operator side owns reconnection (it re-offers with
                # capped backoff); the venue just reclaims the resources.
                self._emit(MONITOR_PEER_LOST, {"session_id": session_id, "state": state})
                await self._close_session(session_id)

        with self._lock:
            self._sessions[session_id] = {
                "pc": pc,
                "track": track,
                "state": "new",
                "created_at": time.time(),
            }

        await pc.setRemoteDescription(RTCSessionDescription(sdp=offer_sdp, type="offer"))
        answer = await pc.createAnswer()
        # aiortc's setLocalDescription blocks until ICE gathering completes,
        # which is what makes vanilla ICE workable here — but a black-holed
        # TURN endpoint could hold it past main.js's command timeout.
        await asyncio.wait_for(pc.setLocalDescription(answer), timeout=self.gather_timeout)
        return apply_profile_to_sdp(pc.localDescription.sdp, self.profile)

    async def _close_session(self, session_id: str) -> None:
        with self._lock:
            entry = self._sessions.pop(session_id, None)
        if entry is None:
            return
        try:
            await entry["pc"].close()
        except Exception:
            pass

    async def _close_all_sessions(self) -> None:
        with self._lock:
            ids = list(self._sessions)
        for sid in ids:
            await self._close_session(sid)

    # ── Command dispatch surface ─────────────────────────────────────
    def handle_command(self, cmd_type: str, data: Optional[dict] = None) -> Optional[dict]:
        """Handle a ``MONITOR_*`` command, or return ``None`` if not ours.

        Wiring into ``py_backend/main.py:dispatch_command`` is intentionally
        left for the integration PR — see README.md.
        """
        data = data or {}
        if cmd_type == "MONITOR_LIST_DEVICES":
            from .capture import list_input_devices, recommended_device
            try:
                devices = [d.as_dict() for d in list_input_devices()]
                suggested = recommended_device()
            except Exception as exc:
                return {"status": "error", "message": str(exc)}
            return {
                "status": "ok",
                "devices": devices,
                "recommended": suggested.as_dict() if suggested else None,
            }
        if cmd_type == "MONITOR_START":
            if "device" in data:
                self.capture.device_spec = data["device"]
            if data.get("profile") == FALLBACK_PROFILE.name:
                self.profile = FALLBACK_PROFILE
            return self.start()
        if cmd_type == "MONITOR_STOP":
            return self.stop()
        if cmd_type == "MONITOR_STATUS":
            return {"status": "ok", **self.status()}
        if cmd_type == "MONITOR_OFFER":
            return self.handle_offer(
                data.get("sdp", ""),
                token=data.get("token"),
                session_id=data.get("session_id"),
            )
        if cmd_type == "MONITOR_HANGUP":
            return self.close_session(data.get("session_id", ""))
        return None

    # ── Loop plumbing ────────────────────────────────────────────────
    def _start_loop(self) -> None:
        if self._loop is not None:
            return
        ready = threading.Event()

        def _run() -> None:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            self._loop = loop
            ready.set()
            loop.run_forever()

        self._loop_thread = threading.Thread(target=_run, name="paio-audio-monitor", daemon=True)
        self._loop_thread.start()
        ready.wait(timeout=5.0)

    def _stop_loop(self) -> None:
        loop, self._loop = self._loop, None
        thread, self._loop_thread = self._loop_thread, None
        if loop is not None:
            loop.call_soon_threadsafe(loop.stop)
        if thread is not None and thread.is_alive():
            thread.join(timeout=3.0)

    def _run_coro(self, coro, timeout: float = 10.0):
        loop = self._loop
        if loop is None:
            raise RuntimeError("monitor event loop is not running")
        future = asyncio.run_coroutine_threadsafe(coro, loop)
        return future.result(timeout=timeout)

    def _emit(self, event: str, data: dict) -> None:
        # Capture and silence events both flow through here, which is where
        # the two get coordinated: silence accumulated while the interface was
        # missing says nothing about the stream that just came back, so the
        # alarm restarts from zero rather than firing seconds after recovery.
        if event == CAPTURE_DEVICE_RESTORED:
            self.silence.reset()
        if self._on_event is None:
            return
        try:
            self._on_event(event, data)
        except Exception as exc:
            print(f"[audio_monitor] publisher listener raised: {exc}", flush=True)


# ─── Fallback tier (STUB — out of scope for this PR) ─────────────────
def start_fallback_stream(*args, **kwargs):
    """Buffered confidence feed for networks WebRTC cannot hold (§9).

    **Not implemented.** The research doc's fallback is a 1-3 s buffered
    LL-HLS (or Icecast-style Opus-over-HTTPS) feed: not mixable, but always
    connectable, and roughly what the incumbent ships today. The capture and
    :class:`~.encoder.OpusFrameEncoder` halves already exist and are reusable
    as-is; what is missing is segment packaging, an HTTPS origin, and the
    operator-side player switch.

    Deliberately raises rather than silently degrading — a monitor feed that
    quietly became four seconds late would be worse than one that failed.
    """
    raise NotImplementedError(
        "LL-HLS fallback tier is not implemented — WebRTC is the only "
        "transport in this build. See README.md."
    )
