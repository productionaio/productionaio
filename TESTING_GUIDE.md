# Testing Guide for The Hub

This guide will help you test the application without physical hardware.

## 🚀 Quick Start Testing

### 1. Start the Application

```bash
# Make sure you're in the project root
cd /Users/jordanbethel/Documents/church-remote-console

# Start the app
npm start
```

You should see:
- Electron window opens
- Python backend starts (check terminal for "🐍 Python Backend Service Started...")
- Welcome screen appears

### 2. Test UI Components (No Hardware Needed)

#### Test Connection Modal
1. Click "🔌 Connect to Church"
2. Fill in test data:
   - Church Name: "Test Church"
   - Audio Mixer IP: `127.0.0.1` (localhost for testing)
   - Mixer Port: `9000`
   - Add a camera with IP: `127.0.0.1`
3. Click "💾 Save Profile" - should see success message
4. Click "🔌 Connect" - check terminal for connection messages

#### Test Audio Faders
1. After connecting, move any fader slider
2. Check the terminal - you should see:
   ```
   🎚️  Audio Fader: Channel 1 -> 0.75
   📻 OSC: 127.0.0.1 Channel 1 -> 0.75 (-2.50 dB) [/ch/01/mix/fader]
   ```

#### Test PTZ Joystick
1. Click and drag in the joystick area
2. Check terminal for VISCA commands:
   ```
   📹 PTZ Move: Camera cam1 -> left at speed 5
   📹 VISCA: Camera cam1 LEFT at speed 5
   ```

## 🧪 Testing with Simulators

### Option 1: OSC Monitor (Recommended)

Install an OSC monitor to see OSC messages:

**macOS:**
```bash
# Install via Homebrew
brew install oscmonitor

# Or use a Python-based monitor (see test_osc_monitor.py)
```

**Windows/Linux:**
- Download [OSCulator](https://osculator.net/) (macOS/Windows)
- Or use the Python OSC monitor script below

### Option 2: VISCA Simulator

For VISCA testing, you can use a simple UDP listener to see commands.

## 📝 Test Scripts

I'll create test utilities to help you verify functionality.
