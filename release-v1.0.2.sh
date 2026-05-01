#!/bin/bash
# Run this from the productionaio repo root to commit, tag, and push v1.0.2
set -e
cd "$(dirname "$0")"

git add -A
git commit -m "feat: v1.0.2 — AF mode, mouseup fade, AI panel, PTZ auto-tracking, dead code cleanup"
git tag v1.0.2
git push origin main --tags

echo "✅ v1.0.2 pushed and tagged."
