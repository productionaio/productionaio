# Production AIO

All-in-one production control for houses of worship. One app controls your PTZ cameras, and video switcher — from a single screen, locally or remotely.

## Download

Grab the latest beta from [Releases](https://github.com/productionaio/productionaio/releases):

- **Mac (Apple Silicon)** — `.dmg` installer
- **Windows** — `Installer.exe` (installs to Program Files) or `Portable.exe` (run anywhere)

> **Note:** These builds are not code-signed. On Mac, right-click the app and choose **Open** the first time. On Windows, click **More info** then **Run anyway** when SmartScreen warns.

## How It Works

Production AIO has two roles:

- **Booth** — Runs at the venue, connected to hardware (ATEM switcher, PTZ cameras). Controls everything locally and can host a bridge so remote operators can connect.
- **Operator** — Connects to a booth over a private Tailscale/Headscale network with the booth's address and token. Gets the same control surface as the booth — audio knobs, ATEM switching, PTZ joystick.

The booth's Python backend talks to hardware over the local network (OSC, MIDI/TCP, VISCA, ATEM protocol). The desktop shell (`rust/paio-app`, Tauri 2) hosts the React UI and talks to the backend over ZeroMQ. For remote operation the operator's app connects straight to the booth's WebSocket bridge on port 8765; the bridge requires a token and accepts only tailnet and loopback peers. There is no hosted relay.

## Quick Start (Development)

```bash
# Rust toolchain: https://rustup.rs

# Set up Python environment
cd py_backend
python3 -m venv venv
source venv/bin/activate    # Windows: venv\Scripts\activate
pip install -r requirements.txt
cd ..

# Run the app (cargo run -p paio-app)
npm run dev

# Tests
npm test                                   # renderer helpers
cd rust && cargo test -p paio-app          # desktop shell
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
- Peer-to-peer over Tailscale or a self-hosted Headscale tailnet — no hosted relay, no port forwarding.
- The booth turns on hosting and shares its tailnet address and token; the operator enters both under **Connect to booth**.
- The bridge requires the token and refuses anything that isn't a tailnet or loopback peer.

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
├── rust/paio-app/                   # Tauri desktop shell: IPC, ZMQ bridge, updater
│   ├── tauri.conf.json              # App + bundle config (updater pubkey lives here)
│   └── release/{macos,windows}.json # Release overlays: bundled backend + go2rtc
├── package.json                     # Version + test scripts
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
│   └── server.js                    # 1.x hosted relay (unused by 2.0)
├── build/                           # App icons (png, icns, ico), entitlements
└── .github/workflows/
    └── release.yml                  # Release: PyInstaller + go2rtc + tauri-action
```

## Updates

2.0 checks GitHub Releases for `latest.json`, which the release workflow
signs and attaches to every release. Installed apps verify each update
against the public key in `rust/paio-app/tauri.conf.json`
(`plugins.updater.pubkey`); the matching private key lives only in the
`TAURI_SIGNING_PRIVATE_KEY` repository secret. Prereleases (`v2.0.1-beta.1`)
are only offered to beta installs.

1.x installs (Electron) read a different feed and cannot update to 2.0 by
themselves; install 2.0 once by hand.

## Building from Source

```bash
# Build Python backend (PyInstaller)
cd py_backend
pip install -r requirements.txt pyinstaller
pyinstaller paio-backend.spec --clean --noconfirm
cd ..

# Fetch go2rtc (writes build/bin/)
bash scripts/download-go2rtc.sh

# Build the app with the backend and go2rtc bundled
cd rust/paio-app
cargo tauri build --config release/macos.json    # or release/windows.json
```

Installers are output to `rust/target/release/bundle/`. Local builds are
unsigned; signed and notarized builds come from the release workflow.

## Troubleshooting

**App stuck on loading screen:** The Python backend may still be starting. The app retries for ~15 seconds. If it doesn't connect, you'll see the role selection screen. In a debug build (`npm run dev`), right-click › Inspect shows renderer errors; the backend log is in the app data folder.

**DeckLink not capturing:** Install [Desktop Video](https://www.blackmagicdesign.com/support/) drivers. Run `ffmpeg -f decklink -list_devices 1 -i dummy` to verify detection.

**go2rtc not starting:** Auto-downloads on first connect. If offline, manually download from https://github.com/AlexxIT/go2rtc/releases and place in `py_backend/bin/`.

**ATEM not connecting:** Connects in background (60s timeout). Default IP is usually `192.168.10.240`. Ensure same subnet.

**SQ faders not syncing:** Enable MIDI feedback on the mixer: Setup > MIDI > TCP, ensure "Send NRPN" is enabled.

## License

Copyright (C) 2026 Maybe Im Dreaming LLC.

Production AIO is free software, licensed under the
[GNU General Public License v3.0](LICENSE). You can use, study, change and
share it; if you distribute a modified version, you must release your changes
under the same license. See [NOTICE](NOTICE) for third-party components that
carry their own licenses.
