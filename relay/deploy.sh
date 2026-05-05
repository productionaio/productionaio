#!/bin/bash
# ──────────────────────────────────────────────────────────────────────
# ProductionAIO Relay — Deploy updates to VPS
#
# Usage:
#   bash relay/deploy.sh              # deploy from repo root
#   bash relay/deploy.sh --dry-run    # show what would be copied
#
# Prerequisites:
#   - SSH key access to root@productionaio.com
#   - VPS already bootstrapped with deploy-relay.sh (first-time setup)
# ──────────────────────────────────────────────────────────────────────
set -e

VPS_HOST="root@bridge.productionaio.com"
VPS_DIR="/opt/productionaio-relay"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Files to deploy
FILES=(
  "server.js"
  "package.json"
)

DRY_RUN=false
if [[ "$1" == "--dry-run" ]]; then
  DRY_RUN=true
fi

echo ""
echo "  ProductionAIO Relay — Deploy"
echo "  ────────────────────────────"
echo ""

# Verify files exist
for f in "${FILES[@]}"; do
  if [[ ! -f "$SCRIPT_DIR/$f" ]]; then
    echo "  ERROR: $SCRIPT_DIR/$f not found"
    exit 1
  fi
done

if $DRY_RUN; then
  echo "  [DRY RUN] Would copy files:"
  for f in "${FILES[@]}"; do
    echo "    $SCRIPT_DIR/$f → $VPS_HOST:$VPS_DIR/$f"
  done
  echo ""
  echo "  [DRY RUN] Would run: systemctl restart productionaio-relay"
  exit 0
fi

# 1. Copy files to VPS
echo "  [1/3] Copying files to VPS..."
for f in "${FILES[@]}"; do
  scp -q "$SCRIPT_DIR/$f" "$VPS_HOST:$VPS_DIR/$f"
  echo "    ✓ $f"
done

# 2. Install any new dependencies
echo "  [2/3] Installing dependencies..."
ssh "$VPS_HOST" "cd $VPS_DIR && npm install --production 2>&1 | tail -1"

# 3. Restart the service
echo "  [3/3] Restarting relay service..."
ssh "$VPS_HOST" "systemctl restart productionaio-relay"

# Verify
echo ""
echo "  Verifying..."
sleep 2
STATUS=$(ssh "$VPS_HOST" "systemctl is-active productionaio-relay")
if [[ "$STATUS" == "active" ]]; then
  echo "  ✓ Relay service is running"
else
  echo "  ✗ Service status: $STATUS"
  echo "  Check logs: ssh $VPS_HOST journalctl -u productionaio-relay -n 20"
  exit 1
fi

echo ""
echo "  Deploy complete!"
echo "  Dashboard: https://bridge.productionaio.com"
echo ""
