# Production AIO

All-in-one production control for houses of worship. One app controls your PTZ cameras, and video switcher — from a single screen, locally or remotely.

## Download

Grab the latest beta from [Releases](https://github.com/productionaio/productionaio/releases):

- **Mac (Apple Silicon)** — `.dmg` installer
- **Windows** — `Installer.exe` (installs to Program Files) or `Portable.exe` (run anywhere)

> **Note:** These builds are not code-signed. On Mac, right-click the app and choose **Open** the first time. On Windows, click **More info** then **Run anyway** when SmartScreen warns.

## How It Works

Production AIO has two roles:

- **Client** — Runs at the venue, connected to hardware (ATEM switcher, PTZ cameras). Controls everything locally and hosts a relay bridge so remote operators can join.
- **Operator** — Connects remotely via an 8-character join code (e.g. `XXXX-YYYY`). Gets the same control surface as the client — audio knobs, ATEM switching, PTZ joystick.

The client's Python backend talks to hardware over the local network (OSC, MIDI/TCP, VISCA, ATEM protocol). The Electron UI communicates with the backend over ZeroMQ. For remote operation, a WebSocket relay server bridges the operator to the client's backend.

## Quick Start (Development)

```bash
# Install Node dependencies
npm install

# Set up Python environment
cd py_backend
python3 -m venv venv
source venv/bin/activate    # Windows: venv\Scripts\activate
pip install -r requirements.txt
cd ..

# Run the app
npm start
```

Toggle **Demo Mode** in the project editor to explore without hardware.

## Features

### Audio Mixer Control
- **Behringer X32/M32** — OSC on port 10023. Fader level, mute, channel names, real-time meters.
- 32-channel fader strips with DCA, Bus, and Main L/R layers.
- Stream/FOH mix view toggle (when a mix bus is configured).
- Live VU meter bars per channel.

### ATEM Video Switcher
- Program/preview input selection with source labels.
- Cut, Auto, and Fade transitions.
- T-bar fader for manual transitions.
- Flip-flop mode — preview auto-swaps after cut/auto.
- Transition rate slider (0.5s–8.0s).
- Background connection with 60s timeout.

### PTZ Camera Control
- VISCA-over-IP on port 52381 (Sony, Panasonic, most PTZ cameras).
- Joystick with proportional pan/tilt speed.
- Zoom in/out buttons.
- 6 presets per camera (store and recall).
- Camera-to-ATEM input mapping.

### SDI Video Monitoring
- DeckLink Duo 2 capture via ffmpeg, go2rtc, and WebRTC.
- ATEM Multiview, Program, and individual camera ISO feeds.
- Tally borders (red = program, green = preview).

### Remote Operation
- Client registers with relay server and gets an 8-character join code.
- Operator enters the join code to connect — no IP addresses, no port forwarding.
- Full control surface over WebSocket relay with sub-second latency.

### Audio-Follows-Video
- Auto-mute/unmute mixer channels based on which camera is on program.

### Scenes & Profiles
- 8 scene slots capturing fader positions + ATEM state.
- Church profiles with all hardware IPs, mixer type, camera list.
- Persisted to `py_backend/config.json`.

### Demo Mode
- Every hardware module has a built-in simulator.
- 8 channels with names, fader positions, and animated meters.
- No hardware or network required.

### REST API
- `GET /api/health` — Health check
- `GET /api/state` — Full system state snapshot
- `POST /api/command` — Send any command
- `GET /api/events` — Server-Sent Events stream
- Runs on port 8080.

### Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `1-8` | Set ATEM preview input |
| `Shift + 1-8` | Set ATEM program input |
| `Space` | CUT transition |
| `Enter` | AUTO transition |
| `F` | Fade to Black |
| `Arrow Keys` | PTZ camera control |
| `Cmd/Ctrl + K` | Open connection drawer |
| `Cmd/Ctrl + D` | Disconnect |

## Supported Hardware

| Device | Protocol | Port | Status |
|--------|----------|------|--------|
| Allen & Heath SQ-5/6/7 | MIDI over TCP | 51325 | Full control + meters |
| Behringer X32/M32 | OSC over UDP | 10023 | Full control + meters |
| Yamaha QL/CL/TF | OSC over UDP | 49280 | Fader control |
| Blackmagic ATEM | PyATEMMax (UDP) | Auto | Full control |
| Blackmagic DeckLink Duo 2 | ffmpeg (PCIe) | N/A | SDI capture via WebRTC |
| Sony/Panasonic PTZ | VISCA over IP | 52381 | Full control + presets |

## Project Structure

```
productionaio/
├── main.js                          # Electron main process, IPC, ZMQ bridge
├── package.json                     # Dependencies and build config
├── src/
│   ├── index.html                   # HTML entry point
│   ├── constants.js                 # PAIO constants (roles, views, ports, timing)
│   ├── App.jsx                      # Main app component
│   ├── vendor/                      # Bundled React, ReactDOM, Babel
│   ├── components/
│   │   ├── FirstLaunchSetup.jsx     # First-launch onboarding
│   │   ├── GamepadController.jsx    # Gamepad/joystick input
│   │   ├── GlobalSettingsModal.jsx  # Global app settings
│   │   ├── HomeScreen.jsx           # Home / role select
│   │   ├── MicCameraMappingModal.jsx# Audio-follows-video mapping
│   │   ├── NetworkSelector.jsx      # NIC picker
│   │   ├── SceneRecall.jsx          # Scene store/recall
│   │   ├── StreamOutputPanel.jsx    # Stream output (RTMP/SRT)
│   │   ├── SystemSetupDrawer.jsx    # Project editor + sources + demo mode
│   │   ├── Toast.jsx                # Toast notification system
│   │   ├── V1Workspace.jsx          # Unified workspace (ATEM + PTZ + mixer)
│   │   ├── VideoPlayer.jsx          # WebRTC/HLS video (go2rtc signaling)
│   │   └── WorkspaceSettings.jsx    # Per-project settings drawer
│   └── styles/
│       └── main.css                 # Full app styling (dark theme)
├── py_backend/
│   ├── main.py                      # ZMQ server + command dispatcher
│   ├── paio-backend.spec            # PyInstaller build spec
│   ├── requirements.txt             # Python dependencies
│   └── modules/
│       ├── ai_engine.py             # Audio-follows-video / scene logic
│       ├── api_server.py            # REST API + SSE on :8080
│       ├── atem_client.py           # Blackmagic ATEM control (PyATEMMax)
│       ├── network_scanner.py       # LAN device discovery
│       ├── stream_output.py         # Stream output (RTMP/SRT)
│       ├── stream_server.py         # go2rtc subprocess + auto-download
│       ├── video_capture.py         # DeckLink SDI capture (ffmpeg + go2rtc)
│       ├── visca_client.py          # PTZ camera (VISCA/TCP)
│       ├── ws_bridge.py             # WebSocket relay bridge client
│       └── x32_client.py            # Behringer X32/M32 mixer (OSC/UDP)
├── relay/
│   └── server.js                    # Relay server (VPS — bridges operators to clients)
├── build/                           # App icons (png, icns, ico)
├── scripts/
│   └── prune-updates.js             # Update-mirror retention (runs on the VPS)
└── .github/workflows/
    ├── release.yml                  # Release: PyInstaller + electron-builder
    └── sync-mirror.yml              # Push update manifests to mirror VPS + prune
```

## Update Mirror Retention

`updates.productionaio.com` serves auto-updates from `/var/www/updates` on the
VPS. `update-mirror.js` on that box only ever *adds* files — it mirrors GitHub's
`/releases/latest` and never deletes — so the directory grew to 26 GB and filled
the 38 GB root disk.

`scripts/prune-updates.js` is the delete half. `sync-mirror.yml` runs it after
every release, in this order:

1. Push the new `latest*.yml` feeds and trigger the mirror sync.
2. **Verify** the new version is live: both feeds return HTTP 200 and name the
   new version, *and* every binary they reference is downloadable. The feeds are
   pushed before the binaries finish mirroring, so checking the feed alone is not
   enough.
3. **Only then** prune.

Retention keeps the version the feeds point at, the 2 prior stable versions, and
the 2 most recent betas.

A version is deleted only when **every one of its files exists as a GitHub
release asset with an identical byte size** — blockmaps go with their base
binary. Anything that fails that check is *quarantined*: reported, never
deleted, and the script exits 2 (a warning, not a release failure). This is not
hypothetical — releases before v1.2.0 were never uploaded to GitHub Releases, so
~14 GB on the mirror is currently unrecoverable and permanently quarantined
until it is backfilled.

```bash
# on the VPS, in /opt/productionaio-updates
node prune-updates.js                          # dry run (default)
node prune-updates.js --apply                  # actually delete
node prune-updates.js --apply --expect-version 1.4.20   # gate on the live feed
```

Dry run is the default; `--apply` is required to delete anything.

## Building from Source

```bash
# Build Python backend (PyInstaller)
cd py_backend
pip install -r requirements.txt pyinstaller
pyinstaller paio-backend.spec --clean --noconfirm
cd ..

# Build Electron app
npx electron-builder --mac    # or --win
```

Installers are output to `dist/`.

## Troubleshooting

**App stuck on loading screen:** The Python backend may still be starting. The app retries for ~15 seconds. If it doesn't connect, you'll see the role selection screen. Check View > Toggle Developer Tools for errors.

**DeckLink not capturing:** Install [Desktop Video](https://www.blackmagicdesign.com/support/) drivers. Run `ffmpeg -f decklink -list_devices 1 -i dummy` to verify detection.

**go2rtc not starting:** Auto-downloads on first connect. If offline, manually download from https://github.com/AlexxIT/go2rtc/releases and place in `py_backend/bin/`.

**ATEM not connecting:** Connects in background (60s timeout). Default IP is usually `192.168.10.240`. Ensure same subnet.

**SQ faders not syncing:** Enable MIDI feedback on the mixer: Setup > MIDI > TCP, ensure "Send NRPN" is enabled.

## License

Copyright (c) 2026 Maybe Im Dreaming LLC. All rights reserved.

Production AIO is proprietary software, not open source. Access to this
repository does not grant any right to use, copy, modify, or redistribute
it. See [LICENSE](LICENSE) for full terms, including the third-party
components that carry their own licenses.

Use of the application is governed by the subscription terms at
https://productionaio.com.
