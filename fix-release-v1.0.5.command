#!/bin/bash
set -e
cd "$(dirname "$0")"

echo "=== Deleting empty v1.0.5 release (keeping tag) ==="
gh release delete v1.0.5 --repo augusteye/productionaio --yes 2>/dev/null || echo "No existing release to delete, continuing..."

echo "=== Triggering release workflow via workflow_dispatch ==="
gh workflow run release.yml --repo augusteye/productionaio --ref v1.0.5

echo "=== Waiting 5s then checking workflow status ==="
sleep 5
gh run list --repo augusteye/productionaio --limit 3

echo ""
echo "=== Done! Monitor the workflow at: ==="
echo "https://github.com/augusteye/productionaio/actions"
echo ""
echo "When complete (~5-8 min), the release with DMG + EXE will be at:"
echo "https://github.com/augusteye/productionaio/releases/tag/v1.0.5"
