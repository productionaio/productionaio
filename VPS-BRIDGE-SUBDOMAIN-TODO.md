# VPS Bridge Subdomain Migration Todo

The ProductionAIO relay server is moving from `productionaio.com` to `bridge.productionaio.com` so the main domain can be used for the sales/marketing website.

## Prerequisites (User does manually)
- [x] Add DNS A record for `bridge.productionaio.com` pointing to `178.156.243.186` (Cloudflare)

## VPS Tasks (Claude Opus Agent)

### 1. SSL Certificate for bridge.productionaio.com
```bash
ssh root@productionaio.com
certbot --nginx -d bridge.productionaio.com
```
If certbot doesn't auto-configure, run:
```bash
certbot certonly --standalone -d bridge.productionaio.com
```

### 2. Update Nginx Configuration
Create a new nginx config for the bridge subdomain. The relay server runs on `localhost:3100`.

**Create `/etc/nginx/sites-available/bridge.productionaio.com`:**
```nginx
server {
    listen 80;
    server_name bridge.productionaio.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name bridge.productionaio.com;

    ssl_certificate /etc/letsencrypt/live/bridge.productionaio.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/bridge.productionaio.com/privkey.pem;

    # WebSocket + HTTP proxy to relay server
    location / {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;

        # WebSocket upgrade
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Long timeouts for WebSocket connections
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
    }
}
```

**Enable the new config:**
```bash
ln -sf /etc/nginx/sites-available/bridge.productionaio.com /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
```

### 3. Keep productionaio.com Working (Temporary)
Keep the existing `productionaio.com` nginx config as-is for now — it still proxies to the relay. Once the sales site is ready, it will be reconfigured to point elsewhere. Both `productionaio.com` and `bridge.productionaio.com` can serve the relay simultaneously during migration.

### 4. Deploy Updated Relay Code
```bash
cd /opt/productionaio-relay
git pull origin main
npm install --production
systemctl restart productionaio-relay
```

### 5. Verify
```bash
# Check relay is running
systemctl status productionaio-relay

# Test bridge subdomain responds
curl -s https://bridge.productionaio.com/ | head -5

# Test WebSocket endpoint
curl -s -o /dev/null -w "%{http_code}" -H "Upgrade: websocket" -H "Connection: Upgrade" https://bridge.productionaio.com/bridge

# Check logs
journalctl -u productionaio-relay -n 20
```

### 6. Final Endpoints
| Purpose | URL |
|---|---|
| Bridge WebSocket | `wss://bridge.productionaio.com/bridge` |
| Operator WebSocket | `wss://bridge.productionaio.com/operate` |
| API | `https://bridge.productionaio.com/api/bridges` |
| Dashboard | `https://bridge.productionaio.com/` |
