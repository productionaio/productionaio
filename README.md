# Production AIO - Universal Remote Console

A desktop application for remote church production control, combining Electron (UI) and Python (hardware control) in a hybrid architecture.

## 🏗️ Architecture

- **Frontend:** Electron + React (UI layer)
- **Backend:** Python 3 (hardware protocol handlers)
- **Communication:** ZeroMQ (inter-process communication)

## 📋 Prerequisites

- Node.js (v16 or higher)
- Python 3.8 or higher
- npm or yarn

## 🚀 Setup Instructions

### 1. Install Node.js Dependencies

```bash
npm install
```

### 2. Set Up Python Environment

```bash
cd py_backend
python3 -m venv venv
source venv/bin/activate  # On Windows: venv\Scripts\activate
pip install -r requirements.txt
```

### 3. Run the Application

```bash
npm start
```

This will:
- Start the Python backend service
- Launch the Electron window
- Connect the UI to the backend via ZeroMQ

## 🧪 Testing the Application

### Quick Visual Test (No Hardware Needed)

1. Start the app: `npm start`
2. Click "🔌 Connect to Church"
3. Fill in test data (use `127.0.0.1` for IPs)
4. Save profile and connect
5. Move faders and joystick - check terminal for command output

### Test with Simulators

**Test OSC (Audio Mixer):**
```bash
# Terminal 1: Start OSC monitor
cd py_backend
source venv/bin/activate
python test_osc_monitor.py 9000

# Terminal 2: Start the app
npm start
# Then connect with mixer IP: 127.0.0.1:9000
```

**Test VISCA (PTZ Camera):**
```bash
# Terminal 1: Start VISCA listener
cd py_backend
source venv/bin/activate
python test_visca_listener.py 52381

# Terminal 2: Start the app
npm start
# Then connect with camera IP: 127.0.0.1:52381
```

### Automated Backend Test

Test the Python backend directly:
```bash
# Make sure the app is running first (npm start)
cd py_backend
source venv/bin/activate
python ../test_connection.py
```

See `TESTING_GUIDE.md` for detailed testing instructions.

## 📁 Project Structure

```
productionaio/
├── main.js                 # Electron main process
├── src/
│   ├── index.html          # React entry point
│   ├── App.jsx             # Main dashboard
│   ├── components/         # React components
│   └── styles/             # CSS styling
└── py_backend/
    ├── main.py             # Python ZMQ listener
    ├── modules/            # Protocol handlers (OSC, VISCA, ATEM)
    └── config.json         # Church profiles
```

## 🔧 Development

The Python backend runs as a child process spawned by Electron. Communication happens via ZeroMQ on `tcp://127.0.0.1:5555`.

### Command Format

Commands sent from UI to Python backend:

**Audio Fader:**
```json
{
  "type": "AUDIO_FADER",
  "data": {
    "ch": 1,
    "val": 0.75,
    "mixer_type": "behringer"
  }
}
```

**Real-Time Audio Meters:**
The application receives real-time audio meter data from mixers via OSC. To enable meter feedback:

- **Behringer X32/M32:** Configure the mixer to send meter data to your computer's IP on port 10000 (default). In X32-Edit, go to Setup > Remote and enable OSC meter output.
- **Yamaha QL/CL/TF:** Enable OSC meter transmission in the mixer's network settings.
- **Allen & Heath SQ:** Not currently supported via OSC. SQ uses MIDI over TCP/IP (see Supported Hardware section).

Meter data is automatically received and displayed on the audio faders in real-time.

**PTZ Camera:**
```json
{
  "type": "PTZ_MOVE",
  "data": {
    "camera_id": "cam1",
    "direction": "left",
    "speed": 5
  }
}
```

**ATEM Switcher:**
```json
{
  "type": "ATEM_COMMAND",
  "data": {
    "atem_id": "atem1",
    "command": "program",
    "input": 1,
    "me": 0
  }
}
```

### Supported ATEM Commands
- `program` - Set program input
- `preview` - Set preview input
- `cut` - Perform cut transition
- `auto` - Perform auto transition
- `fade` - Perform fade transition (with rate)

## ⌨️ Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `Cmd/Ctrl + K` or `Cmd/Ctrl + N` | Open connection modal |
| `Cmd/Ctrl + D` | Disconnect from current church |
| `Escape` | Close modal/dialog |
| `1-8` | Focus audio fader (when connected) |
| `Arrow Keys` | Control PTZ camera (when connected) |

**Note:** On macOS, use `Cmd`; on Windows/Linux, use `Ctrl`.

## 🎛️ Supported Hardware

### Audio Mixers (via OSC)
- ✅ **Behringer X32/M32** - Port 9000
- ✅ **Yamaha QL/CL/TF Series** - Port 10023
- ⚠️ **Allen & Heath SQ Series** - Does NOT support OSC natively (see note below)

> **Allen & Heath SQ Note:** The SQ series uses **MIDI over TCP/IP** (port 51325) as its documented external control protocol — not OSC. The proprietary protocol used by SQ MixPad runs on port 51326 and is undocumented. [Mixing Station](https://mixingstation.app/) has reverse-engineered this protocol and can act as a bridge (OSC/REST API), but requires a paid A&H license. Native MIDI-TCP support is planned for a future release.

### PTZ Cameras (via VISCA-over-IP)
- ✅ **Sony PTZ Cameras** - Port 52381 (default)
- ✅ **Panasonic PTZ Cameras** - Port 52381 (default)
- ✅ **Most VISCA-compatible cameras**

### Video Switchers
- ✅ **Blackmagic Design ATEM** - Via PyATEMMax library

## 🚀 Phase 2 Features

### ✅ Completed
- [x] OSC client for audio mixers (Behringer, Yamaha, Allen & Heath)
- [x] VISCA client for PTZ cameras
- [x] Connection modal for church profiles
- [x] PTZ joystick component with throttling and centering fixes
- [x] ATEM video switcher control (backend + UI)
- [x] ATEM UI controls (program/preview/cut/auto/fade buttons)
- [x] Keyboard shortcuts (Cmd+K/N, Cmd+D, Arrow keys, 1-8)
- [x] Multi-camera support
- [x] Profile save/load functionality
- [x] Network interface selector (similar to Dante configurer)
- [x] WebRTC video streaming structure (HTTP/HLS support)
- [x] PTZ preset store and recall (6 presets per camera)
- [x] Audio meter visualization (VU meters on faders)
- [x] Scene store/recall functionality (8 scenes)
- [x] Compact single-screen layout (no scrolling)
- [x] Test environment with simulators

### 🔄 Future Enhancements

**Immediate:**
- [x] Real-time audio meter feedback from mixers
- [x] Demo/simulation mode for all hardware
- [ ] Allen & Heath SQ MIDI-TCP control module (replace OSC placeholder)
- [ ] Fix A&H SQ meter data via MIDI SysEx or Mixing Station bridge
- [ ] Full WebRTC signaling server integration

**AI Agent Automation (Core Goal):**
- [x] Headless/API mode — REST/SSE API on port 8080 (GET /api/state, POST /api/command, GET /api/events)
- [ ] Multi-site session manager — connect to multiple production systems simultaneously
- [ ] Audio analysis pipeline — real-time level monitoring, clipping detection, silence alerts
- [ ] Automated mix adjustments — AI-driven gain staging based on meter analysis
- [ ] Camera automation — AI-triggered preset recalls based on production cues
- [ ] ATEM automation — programmatic scene switching on schedule or audio triggers
- [ ] Event/cue system — time-based and trigger-based automation sequences
- [ ] Agent dashboard — single overview for monitoring multiple live productions
- [ ] Alerting — push notifications for audio issues, camera offline, switcher errors

**Hardware & Protocol:**
- [ ] Multi-ME (Mix Effect) support for ATEM
- [ ] Advanced PTZ features (focus, iris control)
- [ ] Allen & Heath dLive/Avantis support (also MIDI-TCP)
- [ ] Dante/AES67 audio monitoring integration
- [ ] NDI video source support

## 🐛 Troubleshooting

**Python backend not starting:**
- Ensure Python 3 is installed and in PATH
- Check that all Python dependencies are installed: `pip install -r py_backend/requirements.txt`
- Verify the `py_backend/main.py` file exists
- Check terminal for Python import errors

**ZMQ connection errors:**
- Wait 2-3 seconds after app launch for Python to initialize
- Check that port 5555 is not in use by another application
- Verify virtual environment is activated

**OSC/VISCA not connecting:**
- Verify IP addresses are correct
- Check network connectivity (ping the device)
- Ensure ports are not blocked by firewall
- For testing, use `127.0.0.1` with test listeners

**ATEM not connecting:**
- Ensure ATEM is on the same network
- Default ATEM IP is usually `192.168.10.240` (check ATEM settings)
- Verify PyATEMMax library is installed: `pip install PyATEMMax`

**UI not responding:**
- Open DevTools (Cmd+Option+I on macOS, Ctrl+Shift+I on Windows/Linux)
- Check console for JavaScript errors
- Verify Electron IPC is working
- Try restarting the application

## 📄 License

MIT
