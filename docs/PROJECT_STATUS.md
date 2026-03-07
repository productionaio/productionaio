# ProductionAIO — Project Status

> Last updated: 2026-03-07
> Version: v0.5.0
> Branch: `main`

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

### Phase 2 — Remote Access (DONE)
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
- [x] GitHub Actions auto-deploy on push to main (relay + web-operator)
- [x] Deployment docs: WORKFLOW.md, VPS-DEPLOY-SOP.md
- [x] Toast notification system (replaced all `alert()` calls)
- [x] OSC mute support for Behringer/Yamaha (`send_osc_mute()` in osc_client.py)
- [x] **Web-based operator client** — vanilla JS SPA at `/operator/`, ATEM/PTZ/mixer/scene control via relay WebSocket
- [x] **CSS variable consolidation** — 280+ hardcoded hex values replaced with CSS custom properties
- [x] **Network interface binding** — `source_ip` parameter threads through scanner, X32 client, all probes

### Phase 3 — Operator Flow + UX (DONE)
- [x] Fix `handleOperatorJoin` — `result.status === 'ok'` + virtual `connectedChurch` from relay metadata
- [x] Forward metadata in `connectRelayOperator` — relay `joined` response has `metadata` + `persistentId`
- [x] Send device metadata via `UPDATE_RELAY_METADATA` — `ws_bridge.py` + `main.py`, called after `handleConnect`
- [x] Bootstrap operator state after join — virtual church, query mixer/ATEM state
- [x] `backend-status` IPC listener — handle bridge disconnection, cleanup state
- [x] Operator-specific header — hide "Save" for operators, "Disconnect" returns to dashboard, Cloud badge
- [x] Client auto-connect — skip dashboard if config/profile exists, go straight to control surface
- [x] Operator dashboard — saved bridge cards with online/offline, `operator_bridges` in config.json
- [x] `src/constants.js` — VIEW_STATES, CONNECTION_MODES, RELAY_URL, RELAY_TOKEN
- [x] CSS status color variables — `--success`, `--warning`, `--error`, `--danger` + dim variants
- [x] Network interface selection — `NetworkSelector.jsx` + `SetupWizard.jsx` dropdowns
- [x] Operator name input — text field on dashboard, persisted in config

---

### Phase 4 — Relay Persistent Bridges (DONE)
- [x] Join code collision detection — `generateJoinCode()` retries up to 20 times
- [x] Bridge registry — JSON file persistence (`bridge-registry.json`)
- [x] Bridge registration accepts `persistent_id` from client profiles
- [x] Bridge disconnect cleanup — update registry, notify operators with `persistentId`
- [x] Operator join by `persistentId` — no code needed for returning operators
- [x] New API endpoints — `GET /api/bridge/:persistentId/status`, `GET /api/known-bridges`
- [x] Dashboard "Known Bridges" section with online/offline status
- [x] Registry maintenance — 24-hour cleanup, prune entries older than 90 days
- [x] Heartbeat timeout cleanup — properly cleans up persistent mappings with race condition guard
- [x] Electron: forward `persistentId` in operator join flow + saved bridge reconnection
- [x] Web operator: save `persistentId` to localStorage, "Reconnect" button on join screen

---

## Architecture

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
│  ├── x32_client.py    — X32 raw UDP (source_ip) │
│  ├── atem_client.py   — ATEM UDP                │
│  ├── visca_client.py  — PTZ VISCA-over-IP       │
│  ├── network_scanner.py — LAN device discovery   │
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
│  ├── /operator/   ← web operator SPA             │
│  └── /api/*       ← bridges, known-bridges,      │
│                      bridge/:id/status            │
├──────────────────────────────────────────────────┤
│ Web Operator (web-operator/)                     │
│  ├── index.html   — SPA shell                    │
│  ├── style.css    — dark theme, mobile-first     │
│  └── app.js       — vanilla JS, WS client        │
│     Connects via WSS to /operate endpoint        │
│     ATEM, PTZ joystick, mixer faders, scenes     │
└──────────────────────────────────────────────────┘
```

## Relay Protocol Quick Reference

Commands from operator to relay follow this format — **data MUST be nested under a `data` key**:

```json
{
  "type": "ATEM_COMMAND",
  "data": { "atem_id": "atem_1", "command": "set_program", "input": 1, "me": 0 },
  "id": "web_1_1709752800000"
}
```

The bridge's `ws_bridge.py` (line ~605) extracts: `data = msg.get('data', {})`. If data fields are spread at the top level instead of nested, the bridge sees empty data and commands silently fail.

**Key message types:**
| Direction | Type | Purpose |
|-----------|------|---------|
| Op→Relay | `join` | Join with `{ joinCode, name }` or `{ persistentId, name }` |
| Relay→Op | `joined` | Confirm with `{ operatorId, bridgeName, metadata, hasProject }` |
| Op→Relay | `ATEM_COMMAND` | ATEM control (data: `{ atem_id, command, input, me }`) |
| Op→Relay | `PTZ_COMMAND` | Camera control (data: `{ camera_id, command, ... }`) |
| Op→Relay | `MIXER_COMMAND` | Mixer control (data: `{ command, channel, value }`) |
| Op→Relay | `SCENE_COMMAND` | Scene recall (data: `{ command, scene_index }`) |
| Relay→Op | `response` | Command result with matching `id` |
| Relay→Op | `event` | Push event (e.g., `DEVICE_STATUS`) |

## Key Files

| File | Purpose |
|------|---------|
| `main.js` | Electron main process, ZMQ SUB, IPC, WS relay |
| `py_backend/main.py` | Python entry point, CLI args, command dispatch |
| `py_backend/modules/sq_client.py` | Allen & Heath SQ mixer |
| `py_backend/modules/osc_client.py` | Behringer/Yamaha mixer |
| `py_backend/modules/x32_client.py` | X32 raw UDP client (source_ip binding) |
| `py_backend/modules/atem_client.py` | ATEM video switcher |
| `py_backend/modules/visca_client.py` | PTZ cameras |
| `py_backend/modules/ws_bridge.py` | WS bridge + relay client |
| `py_backend/modules/network_scanner.py` | LAN device scanner (source_ip binding) |
| `py_backend/modules/video_capture.py` | Capture card enumeration |
| `py_backend/modules/stream_server.py` | go2rtc RTSP aggregator |
| `py_backend/modules/api_server.py` | REST API on :8080 |
| `relay/server.js` | Relay server (runs on VPS) |
| `relay/deploy.sh` | Deploy relay updates to VPS |
| `relay/deploy-relay.sh` | First-time VPS bootstrap |
| `web-operator/index.html` | Web operator SPA shell |
| `web-operator/style.css` | Web operator dark theme |
| `web-operator/app.js` | Web operator vanilla JS client |
| `src/components/SystemSetupDrawer.jsx` | Device config UI |
| `src/components/ATEMControl.jsx` | ATEM switcher UI |
| `src/components/PTZJoystick.jsx` | PTZ camera UI |
| `src/styles/main.css` | Main CSS with CSS custom properties |
| `.github/workflows/deploy-relay.yml` | Auto-deploy on push (relay + web-operator) |
| `.github/workflows/ci.yml` | Lint and syntax check |

## VPS Info

| Item | Value |
|------|-------|
| Domain | productionaio.com (behind Cloudflare) |
| Direct IP | 178.156.243.186 |
| Provider | Hetzner CPX11 (2 vCPU, 2GB RAM) |
| Relay port | 3100 (nginx proxies 443 → 3100) |
| Service | `productionaio-relay.service` |
| Deploy | Auto via GitHub Actions on push to main |
| Manual deploy | `bash relay/deploy.sh` (uses direct IP) |
| Web operator | https://bridge.productionaio.com/operator/ |
| SSH | `ssh root@178.156.243.186` |
| Logs | `ssh root@178.156.243.186 journalctl -u productionaio-relay -n 50` |

## Technical Gotchas

- **DNS via Cloudflare**: `productionaio.com` resolves to Cloudflare IPs (`172.67.x.x`, `104.21.x.x`), NOT the VPS. SSH/SCP must use direct IP `178.156.243.186`
- **Relay command format**: Data MUST be nested under `data` key: `{ type, data: {...}, id }`. Top-level spread silently fails.
- **SQ NRPN MSB**: 0x00 = Assign (mute), 0x40 = Level (fader) — don't confuse
- **SVG Y-axis flipped**: `arcStart = 135` (not -135) for 7:30 position
- **SQ zero bytes**: SQ sends nothing back on NRPN queries; user must enable MIDI feedback on mixer
- **ZMQ PUB 5556**: Shared between sq_client and osc_server (mutually exclusive)
- **Meter fallback**: Must publish for all cached channels, not just `_fader_values.items()`
- **Auto-reconnect**: Keep ZMQ PUB alive across reconnections, only recreate TCP socket
- **RELAY_SECRET vs Join Code**: RELAY_SECRET is the admin key for bridge registration (private), join codes are generated for operators (shareable)
- **Network interface binding**: `source_ip` threads through `x32_client.connect_x32()`, `network_scanner.scan_network()`, and `test_device()`. VISCA/ATEM libraries don't expose bind options (deferred — OS routing handles single-LAN)
- **Web operator static files**: `relay/server.js` auto-detects dev vs prod path for `web-operator/` directory using `fs.existsSync()`
- **GitHub Actions deploy**: Triggers on push to main when `relay/**` or `web-operator/**` change. Requires `VPS_SSH_KEY` secret (SSH private key)

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Desktop app | Electron 28 + React (Babel standalone, no bundler) |
| Backend | Python 3.11, ZeroMQ, asyncio |
| Relay server | Node.js, Express, ws (WebSocket) |
| Web operator | Vanilla HTML/CSS/JS (no framework, no build step) |
| VPS | Ubuntu 22.04, nginx, certbot, systemd |
| CI/CD | GitHub Actions |
| CSS | Custom properties (`:root` variables), no preprocessor |

## Component Architecture (Electron)

Components are global functions loaded via `<script type="text/babel">` — no import/export. State flows through React hooks, IPC bridges to main.js, ZMQ commands to Python backend.

```
App.jsx (root)
├── LoadingScreen
├── RoleSelectScreen
├── DashboardScreen
├── SetupWizard
├── ControlSurface
│   ├── ATEMControl
│   ├── MixerPanel (DraggablePanel)
│   │   └── MixerFaderStrip × N
│   ├── PTZJoystick
│   └── SceneManager
└── SystemSetupDrawer
```
