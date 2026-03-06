# ProductionAIO — Project Status

> Last updated: 2026-02-27
> Branch: `main` (merged from `claude/complete-todos-SrDfw`)

---

## Completed

### Phase 1 — Reliability & Core (DONE)
- [x] Auto-reconnect for all hardware (SQ, X32, ATEM, PTZ)
- [x] Device status monitoring + ZMQ PUB events
- [x] Graceful degradation (app works when hardware offline)
- [x] SQ MIDI/TCP client (faders, mutes, channel names, meters)
- [x] Behringer X32/M32 OSC client (faders, channel names, meters)
- [x] Yamaha QL/CL/TF OSC client (faders, channel names)
- [x] Blackmagic ATEM switcher control (program/preview, transitions, DSK, USK)
- [x] VISCA-over-IP PTZ camera control (pan, tilt, zoom, presets)
- [x] Scene store/recall system
- [x] Profile save/load
- [x] REST API on port 8080 for external agents
- [x] Audio meters (real-time via ZMQ PUB)
- [x] SystemSetupDrawer (Projects, Add Device flow for all 4 types)
- [x] ATEMControl component (T-bar, source selection)
- [x] PTZJoystick component (joystick + preset recall)
- [x] NetworkSelector (local IP detection)

### Phase 2 — Remote Access (IN PROGRESS)
- [x] Generic capture card support (V4L2, DeckLink, DShow, AVFoundation)
- [x] go2rtc stream aggregator (RTSP → WebRTC)
- [x] Video multiview player (WebRTC in Electron)
- [x] WebSocket bridge — direct mode (port 8765)
- [x] Relay server on bridge.productionaio.com (Node.js, Express, WS)
- [x] Relay client in Python bridge (outbound WSS, auto-reconnect, heartbeat)
- [x] Relay operator connection in Electron (main.js)
- [x] Join code system (e.g. `GRACE-7X4K` — no token needed for operators)
- [x] 3-mode connection UI: Local / Cloud Relay / Direct Bridge
- [x] VPS deployed: Hetzner CPX11, SSL via certbot, systemd service
- [x] Deploy workflow: `bash relay/deploy.sh` (SCP + restart)
- [x] Deployment docs: WORKFLOW.md, VPS-DEPLOY-SOP.md
- [x] Toast notification system (replaced all `alert()` calls, user-friendly error messages)
- [x] OSC mute support for Behringer/Yamaha (`send_osc_mute()` in osc_client.py)

---

## TODO

### Phase 2 — Remote Access (remaining)
- [ ] **Web-based operator client** — lightweight HTML/JS control surface served from productionaio.com so operators don't need the Electron app. Faders, PTZ, scenes. Connect via join code.
- [x] **OSC mute support** — Behringer X32/M32 (`/ch/XX/mix/on`) and Yamaha QL/CL/TF (`/ch/XX/on`) mute toggle via OSC. Sim mode supported.
- [x] **Toast notification system** — Replaced all browser `alert()` calls and raw `error.message` exposure with styled toast notifications (success/error/warning/info). Global `toast.*` API available to all components.
- [x] **Bridge robustness fixes** — Fixed bare `except:` handlers in osc_server/visca_client, null-safe relay bridge ID, ZMQ receive timeout (10s), bridge disconnect race condition.
- [x] **Connection mode indicator** — Header badge shows Local (green), Bridge (blue), or Cloud (purple) connection mode. IPC channel for renderer to query mode.
- [x] **Scene store/recall feedback** — Toast notifications on store/recall success/failure. Loading states with pulse animation on scene buttons.
- [x] **Client setup wizard** — Step-by-step setup with network auto-detection, device testing, and profile creation. Auto-shows on first launch.
- [x] **Remote setup delegation** — "Easy mode" remote setup: app phones home for join code, operator connects via relay to scan/configure devices remotely.
- [x] **Network device scanner** — Python module scans LAN for Behringer, Yamaha, A&H, VISCA cameras, ATEM switchers with parallel probing.
- [x] **setRelayBridges bug fix** — Added missing state declaration in SystemSetupDrawer.jsx.
- [ ] **Deploy pipeline polish** — test `relay/deploy.sh` from dev machine (needs SSH key to VPS)

### Phase 3 — AI Agent
- [ ] Audio analysis — detect silence, feedback, clipping
- [ ] Rules engine — "if pastor mic active, duck music to -12dB"
- [ ] Auto-mixing — gain riding, automix groups
- [ ] REST API extensions for agent commands

### Phase 4 — Distribution & Multi-Church
- [ ] Multi-mixer support (run multiple mixer clients simultaneously)
- [ ] **App split: Host vs Client**
  - **Host** (church admin): Full Electron app + multi-church management, bridge config, user access control, multi-operator oversight
  - **Client** (remote operator): Lightweight control surface — eventually the web app from Phase 2
- [ ] Packaging (electron-builder, auto-update)
- [ ] Licensing / auth system

---

## Architecture Quick Reference

```
┌──────────────────────────────────────────────────┐
│ Electron App (main.js + renderer)                │
│  ├── ZMQ SUB ← port 5556 (meters, faders, etc.) │
│  ├── ZMQ REQ → port 5555 (commands)              │
│  ├── IPC to React components                     │
│  └── WS to relay (operator mode)                 │
├──────────────────────────────────────────────────┤
│ Python Backend (py_backend/main.py)              │
│  ├── sq_client.py     — SQ MIDI/TCP             │
│  ├── osc_client.py    — X32/Yamaha OSC          │
│  ├── atem_client.py   — ATEM UDP                │
│  ├── visca_client.py  — PTZ VISCA-over-IP       │
│  ├── video_capture.py — capture cards            │
│  ├── stream_server.py — go2rtc                   │
│  ├── ws_bridge.py     — WS bridge + relay client │
│  ├── api_server.py    — REST :8080               │
│  └── ZMQ PUB on 5556, REQ/REP on 5555           │
├──────────────────────────────────────────────────┤
│ Relay Server (bridge.productionaio.com)           │
│  ├── WS /bridge   ← church bridge registers      │
│  ├── WS /operate  ← operator joins via code      │
│  ├── HTTP /       ← dashboard                    │
│  ├── /join/:code  ← operator landing page        │
│  └── /api/*       ← bridge list, code resolve    │
└──────────────────────────────────────────────────┘
```

## Key Files

| File | Purpose |
|------|---------|
| `main.js` | Electron main process, ZMQ SUB, IPC, WS relay |
| `py_backend/main.py` | Python entry point, CLI args, command dispatch |
| `py_backend/modules/sq_client.py` | Allen & Heath SQ mixer |
| `py_backend/modules/osc_client.py` | Behringer/Yamaha mixer |
| `py_backend/modules/atem_client.py` | ATEM video switcher |
| `py_backend/modules/visca_client.py` | PTZ cameras |
| `py_backend/modules/ws_bridge.py` | WS bridge + relay client |
| `py_backend/modules/video_capture.py` | Capture card enumeration |
| `py_backend/modules/stream_server.py` | go2rtc RTSP aggregator |
| `py_backend/modules/api_server.py` | REST API on :8080 |
| `relay/server.js` | Relay server (runs on VPS) |
| `relay/deploy.sh` | Deploy relay updates to VPS |
| `relay/deploy-relay.sh` | First-time VPS bootstrap |
| `src/components/SystemSetupDrawer.jsx` | Device config UI |
| `src/components/ATEMControl.jsx` | ATEM switcher UI |
| `src/components/PTZJoystick.jsx` | PTZ camera UI |

## VPS Info

| Item | Value |
|------|-------|
| Domain | productionaio.com |
| IP | 178.156.243.186 |
| Provider | Hetzner CPX11 (2 vCPU, 2GB RAM) |
| Relay port | 3100 (nginx proxies 443 → 3100) |
| Service | `productionaio-relay.service` |
| Deploy | `bash relay/deploy.sh` from dev machine |

## Technical Gotchas

- **SQ NRPN MSB**: 0x00 = Assign (mute), 0x40 = Level (fader) — don't confuse
- **SVG Y-axis flipped**: `arcStart = 135` (not -135) for 7:30 position
- **SQ zero bytes**: SQ sends nothing back on NRPN queries; user must enable MIDI feedback on mixer
- **ZMQ PUB 5556**: Shared between sq_client and osc_server (mutually exclusive)
- **Meter fallback**: Must publish for all cached channels, not just `_fader_values.items()`
- **Auto-reconnect**: Keep ZMQ PUB alive across reconnections, only recreate TCP socket
- **RELAY_SECRET vs Join Code**: RELAY_SECRET is the admin key for bridge registration (private), join codes are generated for operators (shareable)
