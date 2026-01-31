# Quick Testing Checklist ✅

## Step-by-Step Test Procedure

### 1. Start the Application
```bash
npm start
```
✅ Electron window opens  
✅ Python backend starts (check terminal)  
✅ Welcome screen appears

### 2. Test Connection Modal
- [ ] Click "🔌 Connect to Church"
- [ ] Modal opens
- [ ] Fill in:
  - Church Name: "Test Church"
  - Mixer IP: `127.0.0.1`
  - Mixer Port: `9000`
  - Add Camera: IP `127.0.0.1`, Port `52381`
- [ ] Click "💾 Save Profile" → Success message
- [ ] Click "🔌 Connect" → Status shows "Connected"

### 3. Test Audio Faders
- [ ] Move any fader slider
- [ ] Check terminal for: `🎚️ Audio Fader: Channel X -> Y`
- [ ] Check terminal for: `📻 OSC: ...`
- [ ] Status indicator updates

### 4. Test PTZ Joystick
- [ ] Click and drag joystick
- [ ] Check terminal for: `📹 PTZ Move: Camera ...`
- [ ] Check terminal for: `📹 VISCA: Camera ...`
- [ ] Test zoom buttons (🔍+ and 🔍-)

### 5. Test Video Player
- [ ] Video placeholder appears
- [ ] Shows "Offline" status (expected - WebRTC not implemented yet)

### 6. Test Disconnect
- [ ] Click "Disconnect" button
- [ ] Returns to welcome screen
- [ ] Check terminal for disconnect messages

## Advanced Testing (With Simulators)

### Test OSC Messages
**Terminal 1:**
```bash
cd py_backend
source venv/bin/activate
python test_osc_monitor.py
```

**Terminal 2:**
```bash
npm start
# Connect with mixer IP: 127.0.0.1:9000
# Move faders - see OSC messages in Terminal 1
```

### Test VISCA Commands
**Terminal 1:**
```bash
cd py_backend
source venv/bin/activate
python test_visca_listener.py
```

**Terminal 2:**
```bash
npm start
# Connect with camera IP: 127.0.0.1:52381
# Use joystick - see VISCA commands in Terminal 1
```

## Expected Terminal Output

When everything works, you should see:

```
🐍 Python Backend Service Started...
📡 Listening on tcp://127.0.0.1:5555
🏛️  Connecting to church: Test Church
  ✅ OSC Connected to 127.0.0.1:9000
  ✅ VISCA Connected to camera cam1 at 127.0.0.1:52381
🎚️  Audio Fader: Channel 1 -> 0.75
  📻 OSC: 127.0.0.1 Channel 1 -> 0.75 (-2.50 dB) [/ch/01/mix/fader]
📹 PTZ Move: Camera cam1 -> left at speed 5
  📹 VISCA: Camera cam1 LEFT at speed 5
```

## Troubleshooting

**No Python output?**
- Check if Python backend started (look for 🐍 emoji)
- Check terminal for errors

**Commands not working?**
- Make sure you clicked "Connect" after filling the form
- Check the status indicator in the header
- Open DevTools (Cmd+Option+I) to see JavaScript errors

**OSC/VISCA not connecting?**
- Use `127.0.0.1` for testing (localhost)
- Make sure test listeners are running if using simulators
- Check that ports aren't already in use
