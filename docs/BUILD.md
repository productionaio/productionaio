# Building Production AIO

## Prerequisites

- Node.js 18+ and npm
- Python 3.9+
- All dependencies installed (`npm install`)

## Development

```bash
# Install dependencies
npm install
pip install -r py_backend/requirements.txt

# Start in development mode
npm start
```

## Building Distributable Packages

### All platforms (current OS)
```bash
npm run build
```

### Platform-specific
```bash
npm run build:mac     # macOS DMG + ZIP (x64, arm64)
npm run build:win     # Windows NSIS installer + portable EXE
npm run build:linux   # Linux AppImage + DEB (x64)
```

Output goes to `dist/`.

## Build Configuration

Configured in `package.json` under `build`:

- **appId**: `com.productionaio.app`
- **productName**: Production AIO
- **Python backend**: Bundled via `extraResources`
- **go2rtc**: Auto-downloaded at first run (not bundled)

## Icons

Place icons in the `build/` directory before building:
- `build/icon.icns` (macOS)
- `build/icon.ico` (Windows)
- `build/icon.png` (Linux, 512x512 recommended)

## Notes

- The Python backend is bundled as extra resources, not compiled
- Users need Python 3.9+ installed on their system
- go2rtc binary is auto-downloaded at first run (see `stream_server.py`)
- DeckLink SDK/drivers must be installed separately by the user
