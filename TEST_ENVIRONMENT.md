# Test Environment Setup Guide

This guide helps you set up a complete test environment without physical hardware.

## 🚀 Quick Start

### Option 1: Automated (Recommended)

**Terminal 1 - Start Test Services:**
```bash
chmod +x start_test_services.sh
./start_test_services.sh
```

**Terminal 2 - Start The Hub:**
```bash
npm start
```

### Option 2: Manual Setup

**Terminal 1 - OSC Monitor (Audio Mixer Simulator):**
```bash
cd py_backend
source venv/bin/activate
python test_osc_monitor.py 9000
```

**Terminal 2 - VISCA Listener (PTZ Camera Simulator):**
```bash
cd py_backend
source venv/bin/activate
python test_visca_listener.py 52381
```

**Terminal 3 - Start The Hub:**
```bash
npm start
```

## 📝 Test Profile Configuration

When connecting in The Hub, use these settings:

### Basic Test Profile
- **Church Name:** `Test Church`
- **Audio Mixer IP:** `127.0.0.1`
- **Mixer Port:** `9000`
- **Mixer Type:** Any (Behringer, Yamaha, or Allen & Heath)
- **PTZ Camera:**
  - Camera ID: `cam1`
  - IP Address: `127.0.0.1`
  - Port: `52381`
- **ATEM IP:** (Leave empty for testing without ATEM)

### What You'll See

**OSC Monitor Output:**
```
📡 OSC Message received:
   Address: /ch/01/mix/fader
   Arguments: (0.75,)
```

**VISCA Listener Output:**
```
📹 VISCA Command from 127.0.0.1:52381
   Hex: 81 01 06 01 00 00 01 03 01 FF
   Length: 10 bytes
```

## 🧪 Testing Different Scenarios

### Test Audio Mixer
1. Start OSC monitor on port 9000
2. Connect with mixer IP: `127.0.0.1:9000`
3. Move faders in The Hub
4. Watch OSC monitor for messages

### Test PTZ Camera
1. Start VISCA listener on port 52381
2. Connect with camera IP: `127.0.0.1:52381`
3. Use joystick in The Hub
4. Watch VISCA listener for commands

### Test Profile Management
1. Create a profile with test IPs
2. Save it
3. Disconnect
4. Reconnect using saved profile

### Test Keyboard Shortcuts
- `Cmd/Ctrl + K` - Open connection modal
- `Cmd/Ctrl + D` - Disconnect
- `1-8` - Focus faders
- `Arrow Keys` - Control PTZ (when connected)

## 🔍 Verifying Everything Works

### Checklist:
- [ ] OSC monitor receives fader movements
- [ ] VISCA listener receives joystick commands
- [ ] Profiles save and load correctly
- [ ] Connection status updates in UI
- [ ] Keyboard shortcuts work
- [ ] Disconnect works properly

### Expected Terminal Output

**When connecting:**
```
🏛️  Connecting to church: Test Church
  ✅ OSC Connected to 127.0.0.1:9000
  ✅ VISCA Connected to camera cam1 at 127.0.0.1:52381
```

**When moving fader:**
```
🎚️  Audio Fader: Channel 1 -> 0.75
  📻 OSC: 127.0.0.1 Channel 1 -> 0.75 (-2.50 dB) [/ch/01/mix/fader]
```

**When using joystick:**
```
📹 PTZ Move: Camera cam1 -> left at speed 5
  📹 VISCA: Camera cam1 LEFT at speed 5
```

## 🐛 Troubleshooting

**Services won't start:**
- Make sure ports 9000 and 52381 are not in use
- Check that Python virtual environment is activated
- Verify test scripts are executable: `chmod +x start_test_services.sh`

**No messages received:**
- Verify test services are running
- Check IP addresses are `127.0.0.1` (localhost)
- Ensure you clicked "Connect" after filling the form
- Check terminal for connection errors

**Port already in use:**
```bash
# Find what's using the port
lsof -i :9000
lsof -i :52381

# Kill the process if needed
kill -9 <PID>
```

## 💡 Advanced Testing

### Test Multiple Cameras
Add multiple cameras in connection modal:
- cam1: 127.0.0.1:52381
- cam2: 127.0.0.1:52382 (start another VISCA listener)

### Test Different Mixer Types
Try connecting with different mixer types:
- Behringer X32/M32
- Yamaha QL/CL/TF
- Allen & Heath SQ

All will send to the same OSC monitor, but paths will differ.

### Test ATEM (Future)
When ATEM support is fully tested, you can use:
- ATEM Software Control (simulator from Blackmagic)
- Or connect to a real ATEM on the network

## 📚 Next Steps

Once test environment is working:
1. Test all UI components
2. Verify keyboard shortcuts
3. Test profile save/load
4. Try different mixer types
5. Test multi-camera scenarios
