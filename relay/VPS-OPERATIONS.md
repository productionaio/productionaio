# VPS Operations Reference

**Server:** Hetzner CPX11 (IP managed in private ops repo)
**OS:** Ubuntu
**Access:** `ssh root@bridge.productionaio.com`

---

## Services

### Relay Server (WebSocket bridge)
```bash
# Service management
systemctl status productionaio-relay
systemctl restart productionaio-relay
systemctl stop productionaio-relay
journalctl -u productionaio-relay -f          # Live logs
journalctl -u productionaio-relay --since "1h ago"

# Files
/opt/productionaio-relay/server.js            # Main relay server
/opt/productionaio-relay/.env                 # PORT + RELAY_SECRET
/opt/productionaio-relay/bridge-registry.json # Known bridges (persistent)
```

### Update Mirror (auto-update file sync)
```bash
# Service management
systemctl status paio-update-mirror.timer     # Timer status
systemctl start paio-update-mirror.service    # Force immediate sync
journalctl -u paio-update-mirror -f

# Files
/opt/productionaio-updates/update-mirror.js
/opt/productionaio-updates/.env               # GITHUB_TOKEN + MIRROR_DIR
/var/www/updates/                             # Served files (latest.yml, installers)
```

### TURN Server (WebRTC video relay)
```bash
systemctl status coturn
systemctl reload coturn                       # after a turnserver.conf edit
# Config: /etc/turnserver.conf
# Ports: 3478, 5349, 443 (TCP)
#
# Auth: use-auth-secret (ephemeral REST credentials) — there is no static
# user/password any more. `static-auth-secret` in turnserver.conf must equal
# TURN_STATIC_AUTH_SECRET in /opt/productionaio-relay/.env.
#
# Mint a credential to test:
#   curl -X POST https://bridge.productionaio.com/api/turn-credentials \
#        -H "Authorization: Bearer $RELAY_SECRET"
# → {"username":"<unix-expiry>:<label>","credential":"<base64 HMAC-SHA1>", ...}
# Credentials last 6h (TURN_TTL_SECONDS) and are verified by coturn itself.
```

### Relay .env permissions

`/opt/productionaio-relay/.env` holds RELAY_SECRET, TURN_STATIC_AUTH_SECRET and
the Stripe keys. It must be root-only:

```bash
chown root:root /opt/productionaio-relay/.env
chmod 600 /opt/productionaio-relay/.env
stat -c '%a %U:%G %n' /opt/productionaio-relay/.env   # expect: 600 root:root
```

### Nginx
```bash
systemctl status nginx
nginx -t                                      # Test config
systemctl reload nginx

# Sites
/etc/nginx/sites-enabled/bridge.productionaio.com    # Relay proxy (443 → 3100)
/etc/nginx/sites-enabled/updates.productionaio.com   # Static file server
```

---

## Common Operations

### Deploy Relay Changes (from dev machine)
```bash
bash relay/deploy.sh          # Push code, npm install, restart service
bash relay/deploy.sh --dry-run
```

### Force Mirror Re-sync
```bash
ssh root@updates.productionaio.com "systemctl start paio-update-mirror.service"
```

### Clear Stale Update Manifests
```bash
ssh root@updates.productionaio.com "rm /var/www/updates/latest*.yml && systemctl start paio-update-mirror.service"
```

### Check Mirror Status
```bash
curl -s https://updates.productionaio.com/latest.yml | head -3
curl -s https://updates.productionaio.com/latest-mac.yml | head -3
```

### Check Relay Health
```bash
# From anywhere
curl -s https://bridge.productionaio.com/ | head -5

# Dashboard (requires secret)
curl -s "https://bridge.productionaio.com/dashboard?secret=RELAY_SECRET"

# Active bridges API
curl -s -H "x-relay-secret: RELAY_SECRET" https://bridge.productionaio.com/api/bridges
```

---

## Architecture Notes

### Relay Server
- **No command filtering** — the relay is a transparent proxy between bridges and operators
- All messages from operators are forwarded to their bridge verbatim (with `operatorId` attached)
- All responses/events from bridges are routed to the correct operator(s)
- Adding new app commands does NOT require relay changes
- System messages handled by relay: `register`, `join`, `heartbeat`, `event`, `response`, `relay_pong`, `update_project_state`, `update_metadata`

### Network Flow
```
Church Bridge ──outbound WSS──► bridge.productionaio.com:443 ──nginx──► localhost:3100
Operator      ──outbound WSS──► bridge.productionaio.com:443 ──nginx──► localhost:3100
```
- No port forwarding needed at church or operator side
- Both endpoints connect outbound to the relay

### SSL
- Managed by certbot (Let's Encrypt)
- Auto-renewal via systemd timer
- Domains: `bridge.productionaio.com`, `updates.productionaio.com`

---

## Troubleshooting

| Issue | Fix |
|-------|-----|
| Relay not responding | `systemctl restart productionaio-relay` |
| Mirror shows old version | Clear `.yml` files, re-sync (see above) |
| SSL cert expired | `certbot renew && systemctl reload nginx` |
| Bridge can't connect | Check `journalctl -u productionaio-relay -f` for auth errors |
| High memory | Check bridge-registry.json size, restart relay |
| TURN not working | `systemctl restart coturn`, check port 3478/5349 open |
