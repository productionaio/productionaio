# Production AIO

All-in-one production control for houses of worship. One app controls your audio mixer, PTZ cameras, and video switcher — from a single screen, remotely, or fully automated by AI.

## System Architecture

```
                        SDI Outputs
┌──────────────┐   ┌──────────────────┐   ┌─────────────────┐
│  PTZ Cameras │   │  Blackmagic ATEM │   │  DeckLink Duo 2 │
│  (VISCA/IP)  │   │  SDI Extreme ISO │   │  (PCIe / Dock)  │
└──────┬───────┘   └──────┬───────────┘   └────────┬────────┘
       │                  │ PTZ 1 ISO ──────────── │ SDI In 1
       │                  │ PTZ 2 ISO ──────────── │ SDI In 2
       │                  │ Multiview ─────────────│ SDI In 3
       │                  │ Program ───────────────│ SDI In 4
       │                  │                        │
       │ VISCA            │ ATEM Protocol          │ PCIe
       │ (Ethernet)       │ (Ethernet)             │ (video frames)
       │                  │                        │
┌──────▼──────────────────▼────────────────────────▼────────┐
│                  POE Switch / Gateway                      │
└──────────────────────────┬────────────────────────────────┘
                           │ Ethernet
                ┌──────────▼──────────┐
                │  Audio Mixer        │
                │  (OSC / MIDI-TCP)   │
                └──────────┬──────────┘
                           │
       ┌───────────────────▼───────────────────────────┐
       │        PRODUCTION AIO HARDWARE                │
       │  Mac Mini / PC with DeckLink + Ethernet       │
       │                                               │
       │  ┌─────────────────────────────────────────┐  │
       │  │  Python Backend                         │  │
       │  │  • ATEM control (PyATEMMax / UDP)       │  │
       │  │  • PTZ control (VISCA-over-IP / TCP)    │  │
       │  │  • Audio mixer (OSC/UDP or MIDI/TCP)    │  │
       │  │  • DeckLink capture (ffmpeg → go2rtc)   │  │
       │  │  • REST API on :8080                    │  │
       │  │  • ZMQ PUB on :5556 (real-time events)  │  │
       │  └──────────────┬──────────────────────────┘  │
       │                 │ ZMQ                          │
       │  ┌──────────────▼──────────────────────────┐  │
       │  │  Electron + React UI                    │  │
       │  │  • SDI Multiview (DeckLink → WebRTC)    │  │
       │  │  • ATEM switcher panel + T-bar          │  │
       │  │  • PTZ joystick + presets               │  │
       │  │  • Audio rotary knobs + meters          │  │
       │  │  • Scene store/recall                   │  │
       │  └─────────────────────────────────────────┘  │
       └───────────────────┬───────────────────────────┘
                           │ Internet (Phase 2)
                ┌──────────▼──────────┐
                │  Remote Operator /  │
                │  Phone Home / AI    │
                └─────────────────────┘
```

### Signal Flow

| Signal | Path | Protocol |
|--------|------|----------|
| **Video (SDI)** | ATEM outputs → DeckLink Duo 2 → ffmpeg → go2rtc → WebRTC | SDI → PCIe → WebRTC |
| **Audio control** | App → Mixer | OSC/UDP (Behringer/Yamaha) or MIDI/TCP (A&H SQ) |
| **Video switching** | App → ATEM | PyATEMMax / UDP |
| **Camera control** | App → PTZ cameras | VISCA-over-IP / TCP |
| **Meters/feedback** | Hardware → App | ZMQ PUB/SUB on :5556 |

## Quick Start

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

Click **Demo Mode** in the connection drawer to explore without hardware.

### DeckLink Setup

1. Install [Blackmagic Desktop Video](https://www.blackmagicdesign.com/support/) drivers
2. Install ffmpeg with DeckLink support (`brew install ffmpeg` on macOS)
3. Connect ATEM SDI outputs to DeckLink inputs
4. In the app's System Setup, enable **DeckLink** and configure input assignments
5. go2rtc is auto-downloaded on first connect (~5MB)

## What Works Today

### Video Monitoring (SDI Multiview)
- **DeckLink Duo 2** capture via ffmpeg → go2rtc → WebRTC pipeline.
- ATEM Multiview feed shows all inputs (cameras, graphics, media players, aux).
- Program output feed for streaming/recording reference.
- Individual camera ISO feeds from ATEM SDI outputs.
- Tally borders: red = on program, green = on preview.
- Click any camera tile to set ATEM preview.
- go2rtc binary auto-downloaded from GitHub on first run.

### ATEM Video Switcher
- Program/preview input selection (8 inputs) with source labels.
- Cut, Auto, and Fade transitions.
- **T-bar fader** for manual transitions (drag to complete, release to abort).
- **Flip-flop mode** — preview auto-swaps to previous program after cut/auto.
- Transition rate slider in seconds (0.5s–8.0s).
- Multiple ME (Mix Effect) support.
- Background connection — ATEM handshake doesn't block app startup (60s timeout).

### Audio Mixer Control
- **Allen & Heath SQ-5/6/7** — Full MIDI-over-TCP control on port 51325. Fader level (NRPN 0x40), mute (Note On/Off), 48 input channels. Live meter arcs on rotary knobs.
- **Behringer X32/M32** — OSC control on port 10023. Fader level, channel names, real-time meter feedback.
- **Yamaha QL/CL/TF** — OSC control on port 49280.
- Rotary knob UI with drag, scroll wheel, dB readout, and color-coded meter rings.
- 8-knob pages with prev/next navigation for large channel counts (up to 48).
- Channel configurer with auto-discovery and sync.
- Auto-reconnection with exponential backoff (SQ).

### PTZ Camera Control
- VISCA-over-IP on port 52381 (Sony, Panasonic, most PTZ cameras).
- Joystick with proportional pan/tilt speed (1-24). Debounced stop on release.
- Zoom in/out buttons.
- 6 presets per camera (store and recall).
- Multi-camera support with per-camera controls.
- Camera → ATEM input mapping (click camera to set ATEM preview).

### Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `1-8` | Set ATEM preview input |
| `Shift + 1-8` | Set ATEM program input (direct) |
| `Space` | CUT transition |
| `Enter` | AUTO transition |
| `Arrow Keys` | PTZ camera control |
| `Cmd/Ctrl + K` | Open connection drawer |
| `Cmd/Ctrl + D` | Disconnect |
| `Escape` | Close drawer |

### Scenes & Profiles
- 8 scene slots capturing fader positions + ATEM program/preview state.
- Church profiles with all hardware IPs, mixer type, camera list, DeckLink config.
- Profile save/load persisted to `py_backend/config.json`.

### Demo / Simulator Mode
- Every hardware module has a built-in simulator.
- Demo mode pre-populates 8 channels with names, fader positions, and animated meters.
- No hardware or network required — runs entirely local.

### REST API (for external control / AI agents)
- `GET /api/health` — Health check
- `GET /api/state` — Full system state snapshot
- `POST /api/command` — Send any command (same format as ZMQ)
- `GET /api/events` — Server-Sent Events stream for real-time updates
- Runs on port 8080 when backend starts.

---

## Roadmap

### Phase 1: Local Production Control (current)
Single-operator, single-venue, all hardware on the same LAN.

- [x] SQ MIDI-TCP fader control + live meter arcs
- [x] Knob pagination for 48-channel mixers
- [x] Channel configurer with auto-discovery and sync
- [x] Auto-reconnection with exponential backoff
- [x] Per-device status indicators (mixer, ATEM, cameras)
- [x] PTZ joystick with proportional speed + debounced stop
- [x] ATEM flip-flop, T-bar, rate in seconds
- [x] Keyboard shortcuts for ATEM switching
- [x] DeckLink SDI multiview with tally borders
- [x] go2rtc auto-download for WebRTC streaming
- [ ] **DeckLink hardware testing** — Validate ffmpeg capture pipeline with real DeckLink Duo 2
- [ ] **PTZ preset thumbnails** — Capture snapshot from DeckLink ISO feed when saving a preset
- [ ] **Audio-follows-video** — Auto-mute/unmute mixer channels based on which camera is on program
- [ ] **Scene snapshots** — Include PTZ positions in scene store/recall
- [ ] **SQ MIDI feedback** — Guide user to enable MIDI feedback on SQ

### Phase 2: Remote Production Hub
Control any venue from anywhere. The hardware box stays on-site.

- [ ] **Bridge mode** — Production AIO hardware at the church runs as a bridge. Exposes WebSocket relay for remote operators. DeckLink feeds stream over WebRTC.
- [ ] **Homerun beacon** — Once all hardware checks pass, the bridge pings a cloud endpoint. Managers get a push notification: "Faith Community is LIVE and ready."
- [ ] **Remote operator client** — Web-based client connects to the bridge over the internet. Same UI, same controls, sub-second latency.
- [ ] **Multi-site dashboard** — Single overview screen showing status of multiple churches. "Site A: LIVE, Site B: Offline, Site C: Rehearsal."
- [ ] **Role-based access** — Director (full control), Camera Op (PTZ only), Audio Op (mixer only), Monitor (view-only).
- [ ] **Intercom/talkback** — WebRTC audio channel between remote director and local team.
- [ ] **Session recording** — Log every operator action for training AI in Phase 3.

### Phase 3: AI Agent Automation
Let an AI agent run the entire production with human monitoring.

- [ ] **Speaker detection** — Audio analysis identifies who is speaking → auto-switch to their camera.
- [ ] **Shot composition AI** — PTZ auto-framing: keep speaker centered, zoom based on number of people.
- [ ] **Service flow engine** — Upload order of service → AI knows when to switch between wide/tight/graphics.
- [ ] **Auto-gain staging** — AI maintains target levels per channel. Vocals at -12dB, music at -18dB.
- [ ] **Rules engine** — "If pastor mic > -20dB for 3s, cut to Cam 1." "If worship starts, recall Scene 2."
- [ ] **ATEM auto-switching** — Programmatic cuts/dissolves driven by audio cues and camera logic.
- [ ] **Confidence scoring** — AI shows its confidence level, human can override at any time.
- [ ] **Training from logs** — Learn from Phase 2 session recordings how human operators switch.

### Phase 4: Hardware & Distribution
Package and ship.

- [ ] **Hardware box spec** — Mac Mini M-series + Thunderbolt PCIe dock + DeckLink Duo 2. Single-box production system.
- [ ] **Multi-mixer support** — Yamaha TF/CL/QL full parity, dLive/Avantis, Midas M32.
- [ ] **Program output streaming** — DeckLink program feed encoded and streamed to YouTube/Facebook Live.
- [ ] **Electron auto-updater** — Ship updates without manual reinstall.
- [ ] **Windows/Mac/Linux installers** — Polished packaging with code signing.
- [ ] **Setup wizard** — Foolproof first-run for church IT volunteers.
- [ ] **License system** — Per-site or subscription licensing.

---

## Project Structure

```
productionaio/
├── main.js                          # Electron main process, IPC, ZMQ bridge
├── package.json                     # Dependencies and build config
├── src/
│   ├── index.html                   # HTML entry point
│   ├── App.jsx                      # Main dashboard + AudioKnob component
│   ├── components/
│   │   ├── ATEMControl.jsx          # ATEM switcher panel + T-bar
│   │   ├── MixerConfigurer.jsx      # Channel config drawer
│   │   ├── NetworkSelector.jsx      # NIC picker
│   │   ├── PTZJoystick.jsx          # Joystick with proportional speed
│   │   ├── PTZPresets.jsx           # 6-preset store/recall
│   │   ├── SceneRecall.jsx          # 8-scene store/recall
│   │   ├── SystemSetupDrawer.jsx    # Profiles + DeckLink config + Demo Mode
│   │   └── VideoPlayer.jsx          # WebRTC/HLS video (go2rtc signaling)
│   └── styles/
│       └── main.css                 # Full app styling (dark theme)
└── py_backend/
    ├── main.py                      # ZMQ server + command dispatcher
    ├── config.json                  # Profiles, scenes, channel configs
    ├── requirements.txt             # Python dependencies
    ├── bin/                         # Auto-downloaded binaries (gitignored)
    │   └── go2rtc                   # WebRTC media server
    └── modules/
        ├── api_server.py            # REST API + SSE on :8080
        ├── atem_client.py           # Blackmagic ATEM control (PyATEMMax)
        ├── decklink_capture.py      # DeckLink SDI capture (ffmpeg → go2rtc)
        ├── osc_client.py            # Behringer/Yamaha mixer (OSC/UDP)
        ├── osc_server.py            # OSC meter receiver
        ├── sq_client.py             # Allen & Heath SQ (MIDI/TCP)
        ├── stream_server.py         # go2rtc subprocess + auto-download
        └── visca_client.py          # PTZ camera (VISCA/TCP)
```

## Supported Hardware

| Device | Protocol | Port | Status |
|--------|----------|------|--------|
| Allen & Heath SQ-5/6/7 | MIDI over TCP | 51325 | Full control + meters |
| Behringer X32/M32 | OSC over UDP | 10023 | Full control + meters |
| Yamaha QL/CL/TF | OSC over UDP | 49280 | Fader control |
| Blackmagic ATEM | PyATEMMax (UDP) | Auto | Full control + flip-flop |
| Blackmagic DeckLink Duo 2 | ffmpeg (PCIe) | N/A | SDI capture → WebRTC |
| Sony/Panasonic PTZ | VISCA over IP | 52381 | Full control + presets |

## Troubleshooting

**DeckLink not capturing:** Ensure [Desktop Video](https://www.blackmagicdesign.com/support/) drivers are installed. Run `ffmpeg -f decklink -list_devices 1 -i dummy` to verify the DeckLink is detected. On macOS, you may need to grant screen recording permissions.

**go2rtc not starting:** The binary auto-downloads on first connect. If download fails (no internet), manually download from https://github.com/AlexxIT/go2rtc/releases and place in `py_backend/bin/`.

**ATEM not connecting:** Connection happens in the background (60s timeout). Watch the terminal for "ATEM Connected" message. Default IP is usually `192.168.10.240`. Ensure same subnet.

**SQ mixer not syncing fader positions:** Enable MIDI feedback on the mixer: `Setup > MIDI > TCP` and ensure "Send NRPN" is enabled.

**Meters not showing:** For SQ, meters fall back to fader-position animation when SysEx meters aren't available. Move a fader to see the arc animate.

## License

MIT
