# Production AIO

All-in-one remote production control for houses of worship. One app controls your audio mixer, PTZ cameras, and video switcher — with a path toward fully remote and AI-automated production.

## Architecture

```
┌─────────────────────────────────────────────────────┐
│  Electron + React UI                                │
│  Rotary knobs, PTZ joystick, ATEM switcher panel    │
└──────────────┬──────────────────────────────────────┘
               │ IPC
┌──────────────▼──────────────────────────────────────┐
│  Electron Main Process                              │
│  ZMQ REQ (commands) + ZMQ SUB (real-time feedback)  │
└──────────────┬──────────────────────────────────────┘
               │ ZMQ tcp://127.0.0.1:5555
┌──────────────▼──────────────────────────────────────┐
│  Python Backend                                     │
│  Command dispatcher + hardware protocol modules     │
│  REST API on :8080 (for external agents)            │
│  ZMQ PUB on :5556 (meter/fader/name broadcast)      │
└──────────────┬──────────────────────────────────────┘
               │ UDP/TCP
┌──────────────▼──────────────────────────────────────┐
│  Production Hardware                                │
│  Audio: Behringer X32 (OSC), A&H SQ (MIDI-TCP)     │
│  Video: Blackmagic ATEM (PyATEMMax)                 │
│  Camera: Any VISCA-over-IP PTZ                      │
└─────────────────────────────────────────────────────┘
```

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

## What Works Today

### Audio Mixer Control
- **Allen & Heath SQ-5/6/7** — Full MIDI-over-TCP control on port 51325. Fader level (NRPN 0x40), mute (Note On/Off), 48 input channels. Live meter arcs on rotary knobs with jitter animation.
- **Behringer X32/M32** — OSC control on port 10023. Fader level, channel names, real-time meter feedback.
- **Yamaha QL/CL/TF** — OSC control on port 49280.
- Rotary knob UI with drag, scroll wheel, dB readout, and color-coded meter rings (blue/yellow/red).
- 8-knob pages with prev/next navigation for large channel counts (up to 48).
- Channel configurer drawer: auto-discover all channels, rename, select active subset.
- Sync from mixer button for pulling current fader positions.

### PTZ Camera Control
- VISCA-over-IP on port 52381 (Sony, Panasonic, most PTZ cameras).
- Joystick with proportional pan/tilt speed (1-24).
- Zoom in/out buttons.
- 6 presets per camera (store and recall).
- Multi-camera support with per-camera controls.

### ATEM Video Switcher
- Program/preview input selection (8 inputs).
- Cut, Auto, and Fade transitions with configurable rate.
- Multiple ME (Mix Effect) support.
- State query for scene storage.

### Scenes & Profiles
- 8 scene slots capturing fader positions + ATEM program/preview state.
- Church profiles with all hardware IPs, mixer type, camera list.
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

### Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `Cmd/Ctrl + K` or `N` | Open connection drawer |
| `Cmd/Ctrl + D` | Disconnect |
| `Escape` | Close drawer |
| `1-8` | Focus audio channel |
| `Arrow Keys` | PTZ camera control |

---

## Roadmap

### Phase 1: Reliability & Polish (current)
Make the app rock-solid for on-site use before adding remote features.

- [x] SQ MIDI-TCP fader control (NRPN 0x40 for Level)
- [x] Live meter arcs with fallback when SQ doesn't support SysEx meters
- [x] Knob pagination for 48-channel mixers
- [x] Channel configurer with auto-discovery and sync
- [ ] **Auto-reconnection** — If mixer, ATEM, or PTZ drops mid-service, detect and reconnect automatically with backoff. No manual intervention needed.
- [ ] **Per-device status indicators** — Show connection state for each device independently (mixer: connected, ATEM: reconnecting, cam1: offline). Currently only one global status string.
- [ ] **Graceful degradation** — If the mixer drops, PTZ and ATEM should keep working. Each device module operates independently.
- [ ] **SQ MIDI feedback** — Guide user to enable MIDI feedback on the SQ (or auto-enable via SysEx). Without this, fader sync only works when physically touching faders on the board.
- [ ] **Behringer X32 full parity** — X32 OSC already works for faders, but needs real-time NRPN-style feedback parity with SQ module (channel names, meters via `/meters/1`).

### Phase 2: Remote Production
The core differentiator — mix from anywhere.

- [ ] **Bridge mode** — Local machine at the church runs as a "bridge" that talks to all hardware on the LAN. Exposes a WebSocket relay for remote operators.
- [ ] **Homerun beacon** — Once all hardware checks pass (mixer connected, ATEM online, cameras responding), the bridge pings a cloud endpoint. Managers get a push notification: "Faith Community is LIVE and ready."
- [ ] **Remote operator client** — A second instance of the app connects to the bridge over the internet. Fader moves, PTZ commands, and ATEM cuts are relayed with <100ms latency.
- [ ] **Audio monitoring stream** — WebRTC audio feed from the mixer's USB or Dante output so the remote operator can actually hear the mix. Video monitoring via NDI or RTMP relay.
- [ ] **Multi-site dashboard** — Single overview screen showing status of multiple churches/venues. "Site A: LIVE, Site B: Offline, Site C: Rehearsal."

### Phase 3: AI Agent Automation
Let an AI agent do the mixing and switching.

- [ ] **Audio analysis engine** — Real-time level monitoring from meter data. Detect clipping, silence, feedback, and gain drift. Publish alerts via SSE.
- [ ] **Rules engine** — Configurable automation: "If pastor mic > -20dB for 3s, cut to Cam 1." "If worship band starts, recall Scene 2." Start simple, evolve toward ML.
- [ ] **Auto-gain staging** — AI maintains target levels per channel. Vocals at -12dB, music bed at -18dB. Adjusts faders gradually to avoid jumps.
- [ ] **Camera automation** — AI selects PTZ presets based on audio cues or a schedule. Speaker at podium → wide shot. Worship starts → band cam. Offering → slides cam.
- [ ] **ATEM auto-switching** — Programmatic cuts/dissolves driven by camera selection logic. Configurable transition style and rate per cue type.
- [ ] **Agent dashboard** — Single pane for monitoring what the AI is doing across all sites. Override controls for human operators.
- [ ] **Alerting** — Push notifications for audio issues (clipping, silence >10s), camera offline, switcher errors, network degradation.

### Phase 4: Multi-Mixer & Distribution
Broaden hardware support and ship it.

- [ ] **Yamaha TF/CL/QL full support** — Parity with X32 module.
- [ ] **Allen & Heath dLive/Avantis** — Also MIDI-TCP, similar to SQ but different NRPN mapping.
- [ ] **Midas M32** — Same OSC protocol as X32 (already works, needs testing).
- [ ] **NDI video sources** — Display NDI feeds in the multiview grid.
- [ ] **Dante/AES67 audio monitoring** — Tap into Dante streams for remote audio.
- [ ] **Electron auto-updater** — Ship updates without manual reinstall.
- [ ] **Windows/Mac/Linux installers** — Polished packaging with code signing.
- [ ] **Setup wizard** — Foolproof first-run experience for church IT volunteers.
- [ ] **License system** — Per-site or subscription licensing for commercial deployment.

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
│   │   ├── ATEMControl.jsx          # ATEM switcher panel
│   │   ├── AudioMeter.jsx           # Vertical meter bar (legacy)
│   │   ├── MixerConfigurer.jsx      # Channel config drawer
│   │   ├── NetworkSelector.jsx      # NIC picker
│   │   ├── PTZJoystick.jsx          # Joystick with proportional speed
│   │   ├── PTZPresets.jsx           # 6-preset store/recall
│   │   ├── SceneRecall.jsx          # 8-scene store/recall
│   │   ├── SystemSetupDrawer.jsx    # Connection profiles + Demo Mode
│   │   └── VideoPlayer.jsx          # WebRTC/HLS video (placeholder)
│   └── styles/
│       └── main.css                 # Full app styling (dark theme)
└── py_backend/
    ├── main.py                      # ZMQ server + command dispatcher
    ├── config.json                  # Profiles, scenes, channel configs
    ├── requirements.txt             # Python dependencies
    └── modules/
        ├── api_server.py            # REST API + SSE on :8080
        ├── atem_client.py           # Blackmagic ATEM control
        ├── osc_client.py            # Behringer/Yamaha mixer (OSC/UDP)
        ├── osc_server.py            # OSC meter receiver
        ├── sq_client.py             # Allen & Heath SQ (MIDI/TCP)
        └── visca_client.py          # PTZ camera (VISCA/TCP)
```

## Supported Hardware

| Device | Protocol | Port | Status |
|--------|----------|------|--------|
| Allen & Heath SQ-5/6/7 | MIDI over TCP | 51325 | Full control + meters |
| Behringer X32/M32 | OSC over UDP | 10023 | Full control + meters |
| Yamaha QL/CL/TF | OSC over UDP | 49280 | Fader control |
| Blackmagic ATEM | PyATEMMax | Auto | Full control |
| Sony/Panasonic PTZ | VISCA over IP | 52381 | Full control + presets |

## Troubleshooting

**Python backend not starting:** Ensure Python 3.8+ is installed. Check `pip install -r py_backend/requirements.txt`. Look for import errors in the terminal.

**ZMQ connection errors:** The app auto-detects the ZMQ port. If port 5555 is in use, it falls back to 5557. Wait 2-3 seconds after launch.

**SQ mixer not syncing fader positions:** The SQ needs MIDI feedback enabled. On the mixer: `Setup > MIDI > TCP` and ensure "Send NRPN" is enabled for the LR bus. Without this, faders only update when physically moved on the board.

**ATEM not connecting:** Default IP is usually `192.168.10.240`. Ensure the ATEM is on the same subnet. PyATEMMax handles discovery automatically.

**Meters not showing:** For SQ, meters fall back to fader-position animation (the SQ doesn't support SysEx meter requests on all firmware versions). Move a fader on the app or the board to see the arc animate.

## License

MIT
