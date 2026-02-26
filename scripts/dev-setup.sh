#!/bin/bash
# Production AIO — Development Setup
# Run this on a fresh clone to set up everything needed for local dev.
#
# Usage: ./scripts/dev-setup.sh

set -e

echo "Production AIO — Development Setup"
echo "===================================="
echo ""

# 1. Node dependencies
echo "Installing Node dependencies..."
npm install
echo ""

# 2. Python virtual environment + dependencies
echo "Setting up Python backend..."
cd py_backend

if [ ! -d "venv" ]; then
    echo "  Creating Python virtual environment..."
    python3 -m venv venv
fi

echo "  Installing Python packages..."
source venv/bin/activate
pip install -r requirements.txt --quiet
deactivate
cd ..

echo ""

# 3. Create build dir (electron-builder needs it)
mkdir -p build

# 4. Check for ffmpeg (needed for DeckLink capture)
if command -v ffmpeg &> /dev/null; then
    echo "ffmpeg: $(ffmpeg -version 2>&1 | head -1)"
else
    echo "WARNING: ffmpeg not found. Install it for DeckLink SDI capture:"
    echo "  macOS:  brew install ffmpeg"
    echo "  Linux:  sudo apt install ffmpeg"
fi

echo ""
echo "Setup complete! Run the app with:"
echo "  npm start"
echo ""
echo "Or use Demo Mode to test without hardware."
