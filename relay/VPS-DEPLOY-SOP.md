# ProductionAIO Relay — VPS Deployment SOP

> This document covers first-time VPS setup. For ongoing deployment workflow, see [WORKFLOW.md](WORKFLOW.md).

## VPS Details

| Item | Value |
|------|-------|
| Provider | Hetzner CPX11 (2 vCPU, 2GB RAM, 40GB) |
| IP | (managed in private ops repo) |
| Domain | productionaio.com |
| OS | Ubuntu (Debian-based) |
| SSL | certbot + nginx auto-renew |

## First-Time Setup

### 1. DNS

Point `productionaio.com` A record to the VPS public IP (managed in the private ops repo).

### 2. SSH into VPS

```bash
ssh root@productionaio.com
```

### 3. Install nginx + SSL

```bash
apt update && apt install -y nginx certbot python3-certbot-nginx

# Create nginx config
cat > /etc/nginx/sites-available/bridge.productionaio.com << 'EOF'
server {
    server_name bridge.productionaio.com;

    location / {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 86400;
        proxy_send_timeout 86400;
    }
}
EOF

ln -sf /etc/nginx/sites-available/bridge.productionaio.com /etc/nginx/sites-enabled/
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx

# Get SSL cert
certbot --nginx -d bridge.productionaio.com
```

### 4. Bootstrap the relay service

Copy `deploy-relay.sh` to the VPS and run it:

```bash
# From dev machine:
scp relay/deploy-relay.sh root@productionaio.com:/tmp/
ssh root@productionaio.com bash /tmp/deploy-relay.sh
```

This installs Node.js, creates `/opt/productionaio-relay`, generates `RELAY_SECRET`, and sets up the systemd service.

**Save the RELAY_SECRET** it outputs — you'll need it for bridge registration.

### 5. Deploy the server code

From your dev machine:

```bash
bash relay/deploy.sh
```

This copies `server.js` + `package.json` to the VPS, runs `npm install`, and starts the service.

### 6. Verify

```bash
# Check service
ssh root@productionaio.com systemctl status productionaio-relay

# Check dashboard
curl -s https://bridge.productionaio.com/ | head -5

# Check logs
ssh root@productionaio.com journalctl -u productionaio-relay -n 20
```

## Updating the Relay

After making changes to `relay/server.js` or `relay/package.json`:

```bash
bash relay/deploy.sh
```

That's it. See [WORKFLOW.md](WORKFLOW.md) for the full development workflow.

## Troubleshooting

| Problem | Fix |
|---------|-----|
| 502 Bad Gateway | Relay not running: `systemctl start productionaio-relay` |
| WebSocket fails | nginx missing upgrade headers (check config above) |
| Connection refused | Check logs: `journalctl -u productionaio-relay -n 50` |
| SSL cert expired | `certbot renew` |
| Can't SSH | Check Hetzner firewall rules, ensure port 22 open |
