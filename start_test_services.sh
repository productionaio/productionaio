#!/bin/bash
# Start all test services in one script
# Run this in a separate terminal before starting the app

echo "🧪 Starting Test Services..."
echo ""

cd py_backend
source venv/bin/activate

# Function to cleanup on exit
cleanup() {
    echo ""
    echo "🛑 Stopping test services..."
    kill $OSC_PID $VISCA_PID 2>/dev/null
    exit 0
}

trap cleanup SIGINT SIGTERM

# Start OSC Monitor
echo "📻 Starting OSC Monitor on port 9000..."
python test_osc_monitor.py 9000 &
OSC_PID=$!

# Wait a moment
sleep 1

# Start VISCA Listener
echo "📹 Starting VISCA Listener on port 52381..."
python test_visca_listener.py 52381 &
VISCA_PID=$!

echo ""
echo "✅ Test services running!"
echo "   OSC Monitor: PID $OSC_PID (port 9000)"
echo "   VISCA Listener: PID $VISCA_PID (port 52381)"
echo ""
echo "💡 Now start the app in another terminal: npm start"
echo "   Press Ctrl+C to stop all services"
echo ""

# Wait for services
wait
