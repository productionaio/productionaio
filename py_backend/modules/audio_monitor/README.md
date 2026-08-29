# WAN Audio Monitor — foundation

Venue-side capture/encode/publish and operator-side playback for carrying a
live stereo monitor mix from a church console to a remote operator's
headphones at mix-decision latency.

Design: `~/Documents/paio-product-audit-2026-06/audio-consoles/monitor-stream-architecture-research.md`.
Target from that doc: **120–250 ms typical end-to-end, ~0.15 Mbps each way.**

> **This is foundation only.** Nothing here is wired into `dispatch_command`,
> nothing is mounted in the UI, and none of it has run against real hardware.
> See *Not done yet* at the bottom.

---

## What is here

| File | Role |
|---|---|
| `capture.py` | USB interface enumeration + supervised 48 kHz stereo capture, with digital-silence fill across device loss |
| `encoder.py` | The Opus profile (128 kbps stereo / 20 ms / FEC on), a standalone `opuslib` encoder, and the patch that forces aiortc's encoder onto the same profile |
| `silence_detector.py` | −60 dBFS / 30 s RMS-floor alarm |
| `rtc_publisher.py` | Peer connections, offer/answer, placeholder media authz, LL-HLS fallback stub |
| `../../../src/components/audio/MonitorReceiver.jsx` | Operator-side playback: device picker, volume, Stability↔Latency slider, connection state |

Tests: `py_backend/tests/audio_monitor/` (`npm run test:py`) and
`src/components/audio/__tests__/` (`npm run test:renderer`).

---

## Signaling — no new socket, no relay changes

The venue is the **answerer**. The operator's renderer offers, and the answer
comes back as that command's ordinary response:

```
MonitorReceiver.jsx
  → window.electronAPI.invoke('send-command', {type:'MONITOR_OFFER', data:{sdp, token, session_id}})
  → main.js sendToPython()            (ZMQ locally, or the relay /operate socket)
  → relay: forwards any non-'join' operator message to the bridge verbatim
  → ws_bridge.py → dispatch_command → MonitorPublisher.handle_offer()
  ← {status:'ok', sdp:<answer>}  →  relay routes 'response' back by operatorId
```

**The existing relay carries this unchanged.** It already forwards arbitrary
operator commands to the bridge and routes `response` messages back by
`operatorId`, which is exactly the shape SDP offer/answer needs. No new
message types, no new WebSocket server.

Two consequences worth knowing:

- **Vanilla ICE, not trickle.** A request/response channel has nowhere to put
  a candidate that arrives later, so both sides gather fully before exchanging
  SDP. aiortc does not implement trickle ICE anyway, so this costs nothing
  today. Both sides cap gathering (venue 5 s, operator 4 s) to stay inside
  main.js's 15 s command timeout.
- **Media rides direct WebRTC**, never the relay. The relay is the signaling
  plane only, per the doc.

---

## Media authorization is a PLACEHOLDER

`make_monitor_token()` / `verify_monitor_token()` are an HMAC of
`(bridge_id, purpose)` under the existing relay secret. **This is not real
authorization and must be replaced before any install.**

What it does give you: proof the caller holds the same shared secret the
bridge does, and binding to a specific bridge, checked in constant time and
failing closed when the secret is unset (matching this repo's `RELAY_SECRET`
rule).

What it does not give you: any user identity, an expiry, an audience, or
revocation. It is a bearer token. Anyone who can read the relay secret can
subscribe to any venue's audio indefinitely.

The research doc (§5) is explicit that **the media plane must not inherit the
console-control trust model** — the relay's own `TODO(clerk-jwt)` is still
open, and "may listen to this church's service" is a different grant from
"may move a fader". The replacement is a short-TTL JWT minted by the relay
after Clerk session verification (`sub`, `aud: "monitor"`, `bridge_id`, `exp`),
verified here against the relay's JWKS. Grep for `TODO(media-jwt)`.

---

## Relay / infrastructure follow-ups (separate PR)

Nothing in this change touches `relay/`. These came out of reading it:

1. **TURN over TCP/443 does not exist.** The doc (§5) wants it as the
   last-resort path through deep-inspecting church firewalls.
   `relay/setup-coturn.sh` configures ports 3478 (UDP+TCP) and 5349 (TLS)
   only — there is a comment saying 443 is deliberately avoided because nginx
   owns it — and then its **success banner prints a `turn:<ip>:443` endpoint
   that is not listening**. Either fix the banner or actually deliver 443
   (nginx `stream` with ALPN/SNI routing, or a second IP).
   `rtc_publisher.TURN_TCP_443_AVAILABLE` is the flag to flip; the renderer's
   `defaultIceServers()` mirrors it.
2. **TURN uses static long-term credentials** (`paio` / a password committed
   in `setup-coturn.sh`) shared with go2rtc. Move to coturn's REST API with
   ephemeral HMAC credentials, minted per session by the relay — which is the
   natural place to also enforce the media JWT above.
3. **Media authz endpoint** — mint the monitor JWT after Clerk verification,
   and expose ICE servers (with the ephemeral TURN credentials) in the
   `MONITOR_STATUS` payload so the renderer stops hardcoding them.
4. **A dedicated `monitor_signal` message type** would be cleaner than reusing
   the command/response channel, and would stop monitor negotiation sharing a
   request-id space with fader moves. Not required — the current path works.
5. **SFU** once a church needs more than ~2 listeners. Each subscriber
   currently gets its own peer connection, its own Opus encoder, and its own
   copy of the upstream bandwidth (`MAX_SUBSCRIBERS` makes the ceiling
   explicit). LiveKit or Pion per the doc.

---

## Packaging (not done)

The four new Python dependencies all have native components, and
`paio-backend.spec` has **not** been updated — deliberately, since nothing
imports them at runtime yet. Before the monitor ships:

- `sounddevice` — PyInstaller must collect the `_sounddevice_data` directory
  or PortAudio is missing at runtime.
- `opuslib` — finds `libopus` through `ctypes.util.find_library`, which finds
  nothing inside a frozen app. `libopus.dylib` / `opus.dll` must be shipped
  and the lookup pointed at it.
- `aiortc` — pulls PyAV, pylibsrtp and cryptography. Roughly 40 MB of binary
  wheels, per platform. This is the main size cost of the feature.
- Mac builds are notarized: any new dylib needs signing, and
  `hardenedRuntime` is on.

### A landmine worth knowing about

**opuslib's CTL interface is broken on Apple Silicon**, and this app ships a
Mac arm64 build. `opus_encoder_ctl` is a C variadic function; opuslib declares
a ctypes prototype covering *all* arguments, which makes ctypes use the
standard calling convention. AAPCS64 requires variadic arguments on the stack,
so libopus reads garbage and every CTL — including the bitrate and FEC calls
this module exists to make — returns `OPUS_BAD_ARG`.

`encoder._EncoderCtl` works around it by declaring only the two fixed
parameters, which is correct on every platform. `test_encoder_actually_applies_the_profile`
reads the settings back out of libopus so a regression here fails loudly
rather than silently shipping 96 kbps voip-mode audio to a church.

---

## Wiring it up (the integration PR)

1. `py_backend/main.py` — construct one `MonitorPublisher` and add a
   fall-through near the top of `dispatch_command`:

   ```python
   monitor_response = _monitor.handle_command(cmd_type, data)
   if monitor_response is not None:
       return monitor_response
   ```

   `handle_command` returns `None` for anything that is not a `MONITOR_*`
   command, so it composes with the existing `if/elif` chain. Pass
   `on_event=broadcast_event` so `SILENCE_WARNING` and the capture events
   reach operators over the existing event channel.
2. `main.js` — nothing required for offer/answer (it rides `send-command`).
   Forwarding `SILENCE_WARNING` to the renderer *does* need a line in the
   relay `event` handler, which today only forwards `DEVICE_STATUS`,
   `PROJECT_CONNECTED` and `PROJECT_DISCONNECTED`.
3. `V1Workspace.jsx` — mount `<MonitorReceiver monitorToken={...} />`.
   `MonitorReceiver.jsx` is already loaded by `index.html`.

---

## Not done yet

- **No hardware verification.** Everything is tested against a synthetic
  PortAudio double. Device enumeration, sample-rate negotiation, real
  unplug/re-enumerate behaviour, and end-to-end latency all need a real
  interface and a real console.
- **Production JWT authz** — placeholder only (above).
- **LL-HLS fallback** — `start_fallback_stream()` raises
  `NotImplementedError` on purpose. A monitor feed that quietly became four
  seconds late would be worse than one that failed.
- **Recording** (doc §7) — not started.
- **UI integration and polish** — the component is a foundation, not a
  finished panel.
- **Auto-downshift to the 64 kbps mono tier** — `FALLBACK_PROFILE` exists and
  can be selected at start, but nothing switches to it automatically from RTCP
  loss stats.
