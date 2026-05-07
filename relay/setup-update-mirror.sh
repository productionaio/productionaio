#!/bin/bash
# ──────────────────────────────────────────────────────────────────────
# ProductionAIO — Setup Auto-Update Mirror on VPS
#
# Run this ONCE on the VPS to set up the update mirror service.
#
# Usage (from your dev machine):
#   ssh root@updates.productionaio.com 'bash -s' < relay/setup-update-mirror.sh
#
# Or copy to VPS and run:
#   scp relay/setup-update-mirror.sh root@updates.productionaio.com:/tmp/
#   ssh root@updates.productionaio.com 'bash /tmp/setup-update-mirror.sh'
#
# Prerequisites:
#   - Nginx already installed (from relay setup)
#   - DNS: updates.productionaio.com points at the VPS public IP (private ops repo)
#   - GitHub personal access token with `repo` scope
# ──────────────────────────────────────────────────────────────────────
set -e

echo ""
echo "  ProductionAIO — Update Mirror Setup"
echo "  ────────────────────────────────────"
echo ""

# 1. Create directories
echo "  [1/6] Creating directories..."
mkdir -p /var/www/updates
mkdir -p /opt/productionaio-updates
chown -R www-data:www-data /var/www/updates

# 2. Prompt for GitHub token
if [[ -z "$GITHUB_TOKEN" ]]; then
    echo ""
    echo "  A GitHub personal access token with 'repo' scope is required"
    echo "  to access release assets from your private repository."
    echo ""
    echo "  Create one at: https://github.com/settings/tokens/new"
    echo "  Scope needed: repo (Full control of private repositories)"
    echo ""
    read -p "  Enter your GitHub token: " GITHUB_TOKEN
    echo ""
fi

if [[ -z "$GITHUB_TOKEN" ]]; then
    echo "  ERROR: No token provided. Exiting."
    exit 1
fi

# 3. Save token securely
echo "  [2/6] Saving configuration..."
cat > /opt/productionaio-updates/.env <<EOF
GITHUB_TOKEN=${GITHUB_TOKEN}
MIRROR_DIR=/var/www/updates
EOF
chmod 600 /opt/productionaio-updates/.env

# 4. Copy the mirror script
echo "  [3/6] Installing mirror script..."
# If running via stdin pipe, the script should already be on the VPS
# via deploy. Otherwise, create a placeholder.
if [[ ! -f /opt/productionaio-updates/update-mirror.js ]]; then
    echo "  NOTE: update-mirror.js not found. Deploy it with:"
    echo "    scp relay/update-mirror.js root@updates.productionaio.com:/opt/productionaio-updates/"
fi

# 5. Install Node.js if not present
if ! command -v node &> /dev/null; then
    echo "  [4/6] Installing Node.js..."
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y nodejs
else
    echo "  [4/6] Node.js already installed: $(node --version)"
fi

# 6. Create systemd timer for periodic sync (every 5 minutes)
echo "  [5/6] Creating systemd timer..."

cat > /etc/systemd/system/paio-update-mirror.service <<'EOF'
[Unit]
Description=ProductionAIO Update Mirror Sync
After=network.target

[Service]
Type=oneshot
EnvironmentFile=/opt/productionaio-updates/.env
ExecStart=/usr/bin/node /opt/productionaio-updates/update-mirror.js
WorkingDirectory=/opt/productionaio-updates
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/paio-update-mirror.timer <<'EOF'
[Unit]
Description=Sync ProductionAIO updates from GitHub every 5 minutes

[Timer]
OnBootSec=30
OnUnitActiveSec=5min
AccuracySec=1min

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable paio-update-mirror.timer
systemctl start paio-update-mirror.timer

# 7. Setup nginx
echo "  [6/6] Configuring nginx..."
if [[ ! -f /etc/nginx/sites-available/updates.productionaio.com ]]; then
    cat > /etc/nginx/sites-available/updates.productionaio.com <<'NGINX'
server {
    listen 80;
    server_name updates.productionaio.com;

    location / {
        return 301 https://$host$request_uri;
    }
}

server {
    listen 443 ssl;
    server_name updates.productionaio.com;

    root /var/www/updates;
    autoindex off;

    location / {
        add_header Access-Control-Allow-Origin "*";
        add_header Cache-Control "public, max-age=60";
        try_files $uri =404;
    }
}
NGINX
    ln -sf /etc/nginx/sites-available/updates.productionaio.com /etc/nginx/sites-enabled/
    echo "  Nginx config created. Run certbot for SSL:"
    echo "    sudo certbot --nginx -d updates.productionaio.com"
else
    echo "  Nginx config already exists"
fi

nginx -t && systemctl reload nginx 2>/dev/null || true

echo ""
echo "  ✅ Update mirror setup complete!"
echo ""
echo "  Next steps:"
echo "    1. Deploy the mirror script:"
echo "       scp relay/update-mirror.js root@updates.productionaio.com:/opt/productionaio-updates/"
echo ""
echo "    2. Point DNS: updates.productionaio.com → VPS public IP (private ops repo)"
echo ""
echo "    3. Get SSL certificate:"
echo "       ssh root@updates.productionaio.com 'certbot --nginx -d updates.productionaio.com'"
echo ""
echo "    4. Run initial sync:"
echo "       ssh root@updates.productionaio.com 'systemctl start paio-update-mirror.service'"
echo ""
echo "    5. Verify:"
echo "       curl https://updates.productionaio.com/latest.yml"
echo ""
