#!/bin/bash
# Test Environment Setup Script
# This sets up simulators for testing without real hardware

echo "🧪 Setting up test environment..."
echo ""

# Check if virtual environment exists
if [ ! -d "py_backend/venv" ]; then
    echo "❌ Virtual environment not found. Please run:"
    echo "   cd py_backend && python3 -m venv venv && source venv/bin/activate && pip install -r requirements.txt"
    exit 1
fi

echo "✅ Virtual environment found"
echo ""
echo "📋 Test services available:"
echo ""
echo "1. OSC Monitor (Audio Mixer Simulator)"
echo "   - Listens on port 9000"
echo "   - Run: cd py_backend && source venv/bin/activate && python test_osc_monitor.py 9000"
echo ""
echo "2. VISCA Listener (PTZ Camera Simulator)"
echo "   - Listens on port 52381"
echo "   - Run: cd py_backend && source venv/bin/activate && python test_visca_listener.py 52381"
echo ""
echo "3. Start The Hub Application"
echo "   - Run: npm start"
echo ""
echo "💡 Quick Start:"
echo "   Terminal 1: ./start_test_services.sh (runs all simulators)"
echo "   Terminal 2: npm start (runs the app)"
echo ""
echo "📝 Test Profile Configuration:"
echo "   Church Name: Test Church"
echo "   Mixer IP: 127.0.0.1"
echo "   Mixer Port: 9000"
echo "   Camera IP: 127.0.0.1"
echo "   Camera Port: 52381"
echo ""
