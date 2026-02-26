#!/bin/bash
# ──────────────────────────────────────────────────────────────────────
# ProductionAIO Relay Server — First-time VPS bootstrap
#
# Run on a fresh VPS:  bash deploy-relay.sh
#
# This sets up Node.js, the app directory, systemd service, and .env.
# After running this, use deploy.sh from the dev machine to push
# server.js and package.json.
# ──────────────────────────────────────────────────────────────────────
set -e

APP_DIR="/opt/productionaio-relay"

echo ""
echo "  ProductionAIO Relay — Bootstrap"
echo "  ───────────────────────────────"
echo ""

# 1. Install Node.js 20 if not present
if ! command -v node &> /dev/null; then
    echo "[1/4] Installing Node.js 20..."
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y nodejs
else
    echo "[1/4] Node.js already installed: $(node -v)"
fi

# 2. Create app directory
echo "[2/4] Creating $APP_DIR..."
mkdir -p "$APP_DIR"

# 3. Generate .env (only if it doesn't already exist)
if [[ -f "$APP_DIR/.env" ]]; then
    echo "[3/4] .env already exists, keeping it"
else
    echo "[3/4] Generating RELAY_SECRET..."
    RELAY_SECRET=$(openssl rand -hex 32)
    cat > "$APP_DIR/.env" << ENVFILE
PORT=3100
RELAY_SECRET=$RELAY_SECRET
ENVFILE
    echo ""
    echo "  ┌──────────────────────────────────────────────────────────────────┐"
    echo "  │  RELAY_SECRET (save this!):                                      │"
    echo "  │  $RELAY_SECRET  │"
    echo "  └──────────────────────────────────────────────────────────────────┘"
    echo ""
fi

# 4. Create systemd service
echo "[4/4] Creating systemd service..."
cat > /etc/systemd/system/productionaio-relay.service << SYSTEMD
[Unit]
Description=ProductionAIO Relay Server
After=network.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
EnvironmentFile=$APP_DIR/.env
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
SYSTEMD

systemctl daemon-reload
systemctl enable productionaio-relay

echo ""
echo "  Bootstrap complete!"
echo "  ──────────────────"
echo ""
echo "  Next steps:"
echo "    1. From your dev machine, run:  bash relay/deploy.sh"
echo "       This copies server.js + package.json and starts the service."
echo ""
echo "    2. Set up nginx to proxy 443 → localhost:3100"
echo "       (see relay/WORKFLOW.md for details)"
echo ""
echo "  Manage:"
echo "    systemctl status productionaio-relay"
echo "    journalctl -u productionaio-relay -f"
echo ""
