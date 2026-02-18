#!/bin/bash
# Start all test services for local development
# Run this in a separate terminal before starting the app

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

echo "Starting Test Services..."
echo ""

# Activate venv if available
if [ -d "$PROJECT_DIR/py_backend/venv" ]; then
    source "$PROJECT_DIR/py_backend/venv/bin/activate"
fi

cleanup() {
    echo ""
    echo "Stopping test services..."
    kill $OSC_PID $VISCA_PID 2>/dev/null
    exit 0
}

trap cleanup SIGINT SIGTERM

echo "Starting OSC Monitor on port 9000..."
python "$SCRIPT_DIR/test_osc_monitor.py" 9000 &
OSC_PID=$!

sleep 1

echo "Starting VISCA Listener on port 52381..."
python "$SCRIPT_DIR/test_visca_listener.py" 52381 &
VISCA_PID=$!

echo ""
echo "Test services running!"
echo "  OSC Monitor:    PID $OSC_PID (port 9000)"
echo "  VISCA Listener: PID $VISCA_PID (port 52381)"
echo ""
echo "Now start the app in another terminal: npm start"
echo "Press Ctrl+C to stop all services"
echo ""

wait
