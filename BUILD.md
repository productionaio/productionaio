# Building Production AIO

This guide explains how to build distributable packages for Production AIO.

## Prerequisites

- Node.js and npm installed
- Python 3.x installed (for the backend)
- All dependencies installed (`npm install`)

## Building

### Build for Current Platform

```bash
npm run build
```

This will create platform-specific installers in the `dist/` directory.

### Build for Specific Platforms

**macOS:**
```bash
npm run build:mac
```

Creates:
- `dist/Production AIO-<version>.dmg` - macOS disk image
- `dist/Production AIO-<version>-mac.zip` - macOS app bundle

**Windows:**
```bash
npm run build:win
```

Creates:
- `dist/Production AIO Setup <version>.exe` - Windows installer (NSIS)
- `dist/Production AIO-<version>-win.exe` - Portable executable

**Linux:**
```bash
npm run build:linux
```

Creates:
- `dist/Production AIO-<version>.AppImage` - AppImage (portable)
- `dist/Production AIO_<version>_amd64.deb` - Debian package

## Build Configuration

Build settings are configured in `package.json` under the `build` section. Key settings:

- **appId**: `com.productionaio.app`
- **productName**: `Production AIO`
- **Output directory**: `dist/`

## Notes

- The Python backend is bundled in `extraResources` and will be available at runtime
- Icons should be placed in the `build/` directory:
  - `build/icon.icns` (macOS)
  - `build/icon.ico` (Windows)
  - `build/icon.png` (Linux)
- The Python virtual environment is NOT included in the build (users need to set it up or use system Python)

## Troubleshooting

**Build fails with "Python not found":**
- Ensure Python 3.x is installed and in PATH
- For production builds, users will need Python installed on their system

**Build is too large:**
- Check that `node_modules` is properly filtered
- Ensure `venv` directories are excluded

**Icons not showing:**
- Create icon files in the `build/` directory
- Use appropriate formats: `.icns` (macOS), `.ico` (Windows), `.png` (Linux)
