#!/bin/bash
# ──────────────────────────────────────────────────────────────────────
# ProductionAIO — coturn TURN server setup
#
# Run on VPS (bridge.productionaio.com):
#   bash setup-coturn.sh
#
# This installs and configures coturn for WebRTC NAT traversal.
# Used by go2rtc (bridge) for video relay when direct P2P / STUN fails.
# ──────────────────────────────────────────────────────────────────────
set -e

VPS_IP="${VPS_IP:-}"   # Public IPv4 of this VPS (required by coturn external-ip; see private ops repo)
if [[ -z "$VPS_IP" ]]; then
    echo "  ✗ VPS_IP not set. Export the public IPv4 of this host before running, e.g.:"
    echo "      VPS_IP=\$(curl -s https://api.ipify.org) bash setup-coturn.sh"
    exit 1
fi
TURN_USER="paio"
TURN_PASS="productionaio-turn"
REALM="bridge.productionaio.com"

echo ""
echo "  ProductionAIO — coturn TURN Server Setup"
echo "  ─────────────────────────────────────────"
echo ""

# 1. Install coturn
echo "  [1/4] Installing coturn..."
apt-get update -qq
apt-get install -y -qq coturn > /dev/null 2>&1
echo "    ✓ coturn installed"

# 2. Enable coturn service
echo "  [2/4] Enabling coturn daemon..."
sed -i 's/^#TURNSERVER_ENABLED=1/TURNSERVER_ENABLED=1/' /etc/default/coturn 2>/dev/null || true
if ! grep -q "^TURNSERVER_ENABLED=1" /etc/default/coturn 2>/dev/null; then
    echo "TURNSERVER_ENABLED=1" >> /etc/default/coturn
fi
echo "    ✓ coturn enabled"

# 3. Write config
echo "  [3/4] Writing turnserver.conf..."
cat > /etc/turnserver.conf << EOF
# ProductionAIO TURN server config
listening-port=3478
tls-listening-port=5349

# NOTE: Do NOT use alt-listening-port=443 — nginx owns 443 on this VPS.

# External IP (Hetzner VPS)
external-ip=$VPS_IP

# Realm
realm=$REALM

# Static credentials (matching go2rtc config)
user=$TURN_USER:$TURN_PASS
lt-cred-mech

# Security
no-multicast-peers
no-cli

# Logging
log-file=/var/log/turnserver.log
simple-log

# Fingerprint for TURN
fingerprint

# Limit relay ports to a known range (for firewall)
min-port=49152
max-port=65535

# Total quota per server
total-quota=100
EOF
echo "    ✓ turnserver.conf written"

# 4. Open firewall ports
echo "  [4/4] Configuring firewall..."
if command -v ufw &> /dev/null; then
    ufw allow 3478/tcp > /dev/null 2>&1 || true
    ufw allow 3478/udp > /dev/null 2>&1 || true
    ufw allow 5349/tcp > /dev/null 2>&1 || true
    ufw allow 49152:65535/udp > /dev/null 2>&1 || true
    echo "    ✓ UFW rules added"
else
    echo "    ⚠ No ufw found — ensure ports 3478, 5349, 49152-65535 are open"
fi

# Start / restart
systemctl enable coturn
systemctl restart coturn

# Verify
sleep 1
STATUS=$(systemctl is-active coturn)
if [[ "$STATUS" == "active" ]]; then
    echo ""
    echo "  ✓ coturn is running"
    echo ""
    echo "  TURN endpoints:"
    echo "    turn:$VPS_IP:3478  (UDP+TCP)"
    echo "    turn:$VPS_IP:443   (TCP, firewall-friendly)"
    echo "    turns:$VPS_IP:5349 (TLS)"
    echo ""
    echo "  Credentials: $TURN_USER / $TURN_PASS"
    echo ""
else
    echo ""
    echo "  ✗ coturn status: $STATUS"
    echo "  Check: journalctl -u coturn -n 20"
    exit 1
fi
