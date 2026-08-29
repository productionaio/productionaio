"""Publisher tests: authorization, ICE config, session lifecycle, dispatch.

Includes one end-to-end negotiation against a second aiortc peer acting as the
operator. That test runs with an empty ICE server list so it gathers host
candidates only — no STUN, no TURN, no network — which keeps it fast and
offline while still exercising real SDP, DTLS and RTP.
"""

import asyncio

import pytest

from modules.audio_monitor.capture import AudioCapture
from modules.audio_monitor.encoder import DEFAULT_PROFILE, FALLBACK_PROFILE
from modules.audio_monitor import rtc_publisher as rp
from modules.audio_monitor.rtc_publisher import (
    MonitorAuthError,
    MonitorPublisher,
    ice_server_config,
    make_monitor_token,
    start_fallback_stream,
    verify_monitor_token,
)

from .conftest import FakeSoundDevice, wait_for

SECRET = "test-relay-secret"
BRIDGE = "bridge-abc123"


@pytest.fixture
def publisher():
    fake_sd = FakeSoundDevice()
    capture = AudioCapture(device="scarlett", sd=fake_sd)
    pub = MonitorPublisher(
        capture=capture,
        relay_secret=SECRET,
        bridge_id=BRIDGE,
        ice_servers=[],          # host candidates only — offline and fast
    )
    pub._fake_sd = fake_sd
    yield pub
    pub.stop()


# ─── Placeholder media authz ─────────────────────────────────────────
def test_a_correct_token_verifies():
    token = make_monitor_token(SECRET, BRIDGE)
    assert verify_monitor_token(token, SECRET, BRIDGE)


def test_the_token_is_bound_to_the_bridge():
    """A token for one venue must not subscribe to another."""
    token = make_monitor_token(SECRET, BRIDGE)
    assert not verify_monitor_token(token, SECRET, "some-other-bridge")


def test_a_token_from_a_different_secret_is_rejected():
    token = make_monitor_token("someone-elses-secret", BRIDGE)
    assert not verify_monitor_token(token, SECRET, BRIDGE)


def test_missing_token_or_secret_fails_closed():
    """Matches the RELAY_SECRET rule: unset means refuse, not run-open."""
    assert not verify_monitor_token(None, SECRET, BRIDGE)
    assert not verify_monitor_token("", SECRET, BRIDGE)
    assert not verify_monitor_token(make_monitor_token(SECRET, BRIDGE), None, BRIDGE)
    assert not verify_monitor_token("anything", "", BRIDGE)


def test_minting_without_a_secret_raises():
    with pytest.raises(MonitorAuthError):
        make_monitor_token("", BRIDGE)


def test_tokens_are_stable_and_hex():
    token = make_monitor_token(SECRET, BRIDGE)
    assert token == make_monitor_token(SECRET, BRIDGE)
    assert len(token) == 64
    int(token, 16)          # raises if it is not hex


# ─── ICE configuration ───────────────────────────────────────────────
def test_ice_config_orders_stun_before_turn():
    servers = ice_server_config()
    assert "stun:" in servers[0]["urls"][0]
    turn = servers[1]
    assert turn["username"] and turn["credential"]
    assert any("transport=udp" in u for u in turn["urls"])
    assert any("transport=tcp" in u for u in turn["urls"])


def test_ice_config_reflects_the_turn_443_gap():
    """coturn does not listen on 443 today; the config must not claim it does."""
    urls = ice_server_config()[1]["urls"]
    assert rp.TURN_TCP_443_AVAILABLE is False
    assert not any(":443" in u for u in urls)


def test_ice_config_takes_environment_overrides(monkeypatch):
    monkeypatch.setenv("PAIO_TURN_HOST", "turn.example.org")
    monkeypatch.setenv("PAIO_TURN_USER", "someone")
    monkeypatch.setenv("PAIO_TURN_PASS", "hunter2")
    monkeypatch.setenv("PAIO_STUN_URLS", "stun:stun.example.org:3478")
    servers = ice_server_config()
    assert servers[0]["urls"] == ["stun:stun.example.org:3478"]
    assert servers[1]["username"] == "someone"
    assert all("turn.example.org" in u for u in servers[1]["urls"])


def test_explicit_arguments_beat_the_environment(monkeypatch):
    monkeypatch.setenv("PAIO_TURN_HOST", "turn.example.org")
    servers = ice_server_config(turn_host="explicit.example.net")
    assert all("explicit.example.net" in u for u in servers[1]["urls"])


# ─── Lifecycle and status ────────────────────────────────────────────
def test_start_and_stop_are_idempotent(publisher):
    assert publisher.start()["status"] == "ok"
    assert publisher.is_running
    assert publisher.start()["status"] == "ok"      # no double capture
    assert publisher.stop()["status"] == "ok"
    assert not publisher.is_running
    assert publisher.stop()["status"] == "ok"


def test_status_reports_profile_capture_and_silence(publisher):
    publisher.start()
    assert wait_for(lambda: publisher.capture.blocks_captured > 0)
    status = publisher.status()
    assert status["running"] is True
    assert status["profile"]["bitrate"] == 128_000
    assert status["profile"]["inband_fec"] is True
    assert status["profile"]["approx_wire_kbps"] == pytest.approx(148.0, abs=1.0)
    assert status["capture"]["running"] is True
    assert status["silence"]["alarm_active"] is False
    assert status["subscribers"] == 0
    assert status["max_subscribers"] == rp.MAX_SUBSCRIBERS
    assert status["turn_tcp_443_available"] is False


# ─── Offer handling ──────────────────────────────────────────────────
def test_an_offer_without_a_valid_token_is_refused(publisher):
    publisher.start()
    result = publisher.handle_offer("v=0\r\n", token="wrong")
    assert result["status"] == "error"
    assert "not authorized" in result["message"]


def test_the_refusal_does_not_leak_why(publisher):
    """Same message for a bad secret and a bad bridge binding."""
    publisher.start()
    bad_secret = publisher.handle_offer("v=0\r\n", token=make_monitor_token("nope", BRIDGE))
    bad_bridge = publisher.handle_offer("v=0\r\n", token=make_monitor_token(SECRET, "nope"))
    assert bad_secret["message"] == bad_bridge["message"]


def test_a_malformed_offer_is_rejected_before_negotiation(publisher):
    publisher.start()
    token = make_monitor_token(SECRET, BRIDGE)
    assert publisher.handle_offer("", token=token)["status"] == "error"
    assert "Malformed" in publisher.handle_offer("not sdp", token=token)["message"]


def test_an_offer_before_start_is_rejected(publisher):
    token = make_monitor_token(SECRET, BRIDGE)
    result = publisher.handle_offer("v=0\r\n", token=token)
    assert result["status"] == "error"
    assert "not running" in result["message"]


def test_the_subscriber_cap_is_enforced(publisher):
    """Past the cap the answer is a clear error, not a degraded stream."""
    publisher.max_subscribers = 1
    publisher.start()
    with publisher._lock:
        publisher._sessions["already-here"] = {"pc": None, "state": "connected", "created_at": 0}
    result = publisher.handle_offer("v=0\r\n", token=make_monitor_token(SECRET, BRIDGE))
    assert result["status"] == "error"
    assert "listener limit" in result["message"]
    publisher._sessions.clear()


# ─── Command dispatch surface ────────────────────────────────────────
def test_unknown_commands_return_none_so_dispatch_can_fall_through(publisher):
    assert publisher.handle_command("PTZ_MOVE", {}) is None
    assert publisher.handle_command("MONITOR_UNKNOWN", {}) is None


def test_monitor_status_command(publisher):
    publisher.start()
    response = publisher.handle_command("MONITOR_STATUS", {})
    assert response["status"] == "ok"
    assert response["running"] is True


def test_monitor_start_can_select_the_fallback_profile(publisher):
    publisher.handle_command("MONITOR_START", {"profile": FALLBACK_PROFILE.name})
    assert publisher.profile is FALLBACK_PROFILE
    assert publisher.status()["profile"]["bitrate"] == 64_000


def test_monitor_start_records_the_requested_device(publisher):
    publisher.handle_command("MONITOR_START", {"device": "Core Audio:Scarlett 2i2 USB"})
    assert publisher.capture.device_spec == "Core Audio:Scarlett 2i2 USB"


def test_monitor_stop_command(publisher):
    publisher.start()
    assert publisher.handle_command("MONITOR_STOP", {})["status"] == "ok"
    assert not publisher.is_running


def test_list_devices_reports_an_error_rather_than_raising(monkeypatch, publisher):
    """No PortAudio on the box must not throw across the ZMQ boundary."""
    import modules.audio_monitor.capture as cap

    def _boom(*a, **kw):
        raise cap.CaptureUnavailable("PortAudio missing")

    monkeypatch.setattr(cap, "list_input_devices", _boom)
    response = publisher.handle_command("MONITOR_LIST_DEVICES", {})
    assert response["status"] == "error"
    assert "PortAudio missing" in response["message"]


# ─── Silence alarm is wired to capture ───────────────────────────────
def test_the_silence_detector_is_reset_when_the_device_is_restored(publisher):
    """Silence accumulated while the interface was gone is not evidence."""
    publisher.start()
    publisher.silence._silent_samples = 29 * 48000
    # This is the event AudioCapture emits when it re-opens the interface.
    publisher._emit(rp.CAPTURE_DEVICE_RESTORED, {})
    assert publisher.silence.silent_seconds == 0.0


# ─── Fallback tier ───────────────────────────────────────────────────
def test_the_llhls_fallback_is_an_explicit_stub():
    """It must fail loudly, not silently serve a four-second-late feed."""
    with pytest.raises(NotImplementedError, match="not implemented"):
        start_fallback_stream()


# ─── End-to-end negotiation ──────────────────────────────────────────
def test_an_operator_peer_negotiates_and_receives_audio(publisher):
    """Full offer/answer against a real aiortc peer, host candidates only."""
    pytest.importorskip("aiortc")
    from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription

    publisher.start()
    assert wait_for(lambda: publisher.capture.blocks_captured > 0)

    async def operator():
        pc = RTCPeerConnection(configuration=RTCConfiguration(iceServers=[]))
        pc.addTransceiver("audio", direction="recvonly")
        received = asyncio.Event()
        frames = []

        @pc.on("track")
        def _on_track(track):
            async def _drain():
                for _ in range(3):
                    frames.append(await track.recv())
                received.set()
            asyncio.ensure_future(_drain())

        offer = await pc.createOffer()
        await pc.setLocalDescription(offer)

        answer = publisher.handle_offer(
            pc.localDescription.sdp,
            token=make_monitor_token(SECRET, BRIDGE),
            session_id="e2e",
        )
        assert answer["status"] == "ok", answer
        assert answer["sdp_type"] == "answer"
        # The profile must be advertised on the wire, not just configured.
        assert "stereo=1" in answer["sdp"]
        assert "maxaveragebitrate=128000" in answer["sdp"]

        await pc.setRemoteDescription(RTCSessionDescription(sdp=answer["sdp"], type="answer"))
        await asyncio.wait_for(received.wait(), timeout=30)
        assert publisher.status()["subscribers"] == 1
        await pc.close()
        return frames

    frames = asyncio.run(operator())
    assert len(frames) == 3
    for frame in frames:
        assert frame.sample_rate == 48000
        assert frame.samples > 0

    # The operator hanging up must reclaim the session on its own — otherwise
    # a church with a two-listener cap fills up with ghosts after two reloads.
    assert wait_for(lambda: publisher.status()["subscribers"] == 0, timeout=10.0)
    # And an explicit hangup for an already-reclaimed session is still a no-op.
    assert publisher.close_session("e2e")["status"] == "ok"
