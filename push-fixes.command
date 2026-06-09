#!/bin/bash
set -e
cd "$(dirname "$0")"

# Clear any stale lock file from a previous aborted git run
rm -f .git/index.lock

# --- Commit 1: graceful shutdown (main.js + py_backend/main.py) ---
git add main.js py_backend/main.py
git commit -m "fix: graceful shutdown — SHUTDOWN IPC command, _shutdown_event, before-quit handler"

# --- Commit 2: feature parity fixes + CSS polish ---
git add src/App.jsx src/components/V1Workspace.jsx src/styles/workspace.css
git commit -m "fix: handoff banner layout, scene rename, relay reconnect status, CSS polish"

# --- Push ---
git push origin claude/clean-shutdown

echo ""
echo "Done. Verifying..."
gh run list --repo augusteye/productionaio --limit 3
