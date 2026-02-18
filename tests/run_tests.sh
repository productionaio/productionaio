#!/bin/bash
# Automated test runner for Production AIO

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

echo "Production AIO - Test Runner"
echo "============================"
echo ""

# Check if backend is running
echo "Checking if backend is running..."
if lsof -Pi :5555 -sTCP:LISTEN -t >/dev/null 2>&1 ; then
    echo "Backend is running on port 5555"
    echo ""
    echo "Running automated tests..."
    if [ -d "$PROJECT_DIR/py_backend/venv" ]; then
        source "$PROJECT_DIR/py_backend/venv/bin/activate"
    fi
    python "$SCRIPT_DIR/test_connection.py"
else
    echo "Backend not running."
    echo ""
    echo "Start the app first:  npm start"
    echo "Then run:             ./tests/run_tests.sh"
fi
