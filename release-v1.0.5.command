#!/bin/bash
set -e
cd "$(dirname "$0")"

echo "=== Clearing stale lock files ==="
rm -f .git/index.lock .git/HEAD.lock

echo "=== Creating tag v1.0.5 ==="
# Delete local tag if it already exists (idempotent)
git tag -d v1.0.5 2>/dev/null || true
git tag v1.0.5 6cc2df2 -m "v1.0.5 - Global Settings panel, joystick z-index fix, license key support"

echo "=== Pushing tag to origin ==="
git push origin v1.0.5

echo "=== Creating GitHub release ==="
gh release create v1.0.5 \
  --title "v1.0.5 - Global Settings" \
  --notes "## What's new
- Real Global Settings panel (Cmd/Ctrl+,) with sections: Shortcuts, Interface, Connections, Updates, License, About
- PTZ joystick thumbstick now renders above crosshair layer
- License key entry and validation in Settings → License
- Keyboard shortcut remapping UI"

echo ""
echo "=== Done! Release URL above. ==="
