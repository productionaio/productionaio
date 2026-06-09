# Testing Guide

Test Production AIO without physical hardware using built-in simulators.

## Quick Start

**Terminal 1 — Start test simulators:**
```bash
chmod +x tests/start_test_services.sh
./tests/start_test_services.sh
```

**Terminal 2 — Start the app:**
```bash
npm start
```

## Test Profile Configuration

In System Setup, create a profile with these test settings:

| Field         | Value           |
|---------------|-----------------|
| Church Name   | Test Church     |
| Mixer IP      | 127.0.0.1      |
| Mixer Port    | 9000            |
| Mixer Type    | Allen & Heath SQ |
| Camera ID     | cam1            |
| Camera IP     | 127.0.0.1      |
| Camera Port   | 52381           |
| ATEM IP       | _(leave empty)_ |

## Manual Simulator Setup

### OSC Monitor (Audio Mixer Simulator)
```bash
cd tests
python test_osc_monitor.py 9000
```

### VISCA Listener (PTZ Camera Simulator)
```bash
cd tests
python test_visca_listener.py 52381
```

## Automated Connection Test
```bash
# Requires backend running on port 5555
python tests/test_connection.py
```
Tests: load profiles, save, connect, fader command, PTZ move, disconnect.

## What to Verify

| Test                    | Expected Output                                    |
|-------------------------|----------------------------------------------------|
| Move fader              | OSC monitor shows `/ch/01/mix/fader` messages      |
| Drag PTZ joystick       | VISCA listener shows hex command bytes              |
| Save profile            | Persists across app restart                         |
| Connect/disconnect      | Status badges update in header                      |
| Keyboard shortcuts      | 1-8 = preview, Shift+1-8 = program, Space = CUT    |

## Troubleshooting

- **No Python output?** Check that the backend started (look for log output in terminal)
- **Port in use?** `lsof -i :9000` / `lsof -i :52381` to find and kill the process
- **Commands not working?** Make sure you clicked Connect after filling the form
- **DevTools:** `Cmd+Option+I` (macOS) / `Ctrl+Shift+I` (Windows/Linux) for JS errors
