#!/bin/bash
# Quick test runner for The Hub

echo "🧪 The Hub - Test Runner"
echo "========================"
echo ""

# Check if app is running
echo "Checking if backend is running..."
if lsof -Pi :5555 -sTCP:LISTEN -t >/dev/null 2>&1 ; then
    echo "✅ Backend is running on port 5555"
    echo ""
    echo "Running automated tests..."
    cd py_backend
    source venv/bin/activate
    python ../test_connection.py
else
    echo "❌ Backend not running"
    echo ""
    echo "Please start the app first:"
    echo "  npm start"
    echo ""
    echo "Then in another terminal, run:"
    echo "  ./run_tests.sh"
fi
