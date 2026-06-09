# ProductionAIO Relay Server — VPS Deployment SOP

## Context
You are deploying the ProductionAIO relay server to a Hetzner VPS at `178.156.243.186` (`productionaio.com`).

**SSL is already configured** via certbot + nginx. The nginx config at `/etc/nginx/sites-enabled/bridge.productionaio.com` proxies HTTPS/WSS to `localhost:3100`.

## What This Server Does
- Routes WebSocket connections between church bridges and remote operators
- Bridges connect outbound to `wss://bridge.productionaio.com/bridge` and register
- Operators connect outbound to `wss://bridge.productionaio.com/operate` and get proxied to a bridge
- Web dashboard at `https://bridge.productionaio.com/` shows online bridges
- No port forwarding needed at either end

## Steps

### 1. Install Node.js 20
```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
apt-get install -y nodejs
node -v  # Should show v20.x
```

### 2. Create App Directory
```bash
mkdir -p /opt/productionaio-relay
cd /opt/productionaio-relay
```

### 3. Write package.json
```bash
cat > /opt/productionaio-relay/package.json << 'EOF'
{
  "name": "productionaio-relay",
  "version": "1.0.0",
  "main": "server.js",
  "dependencies": {
    "ws": "^8.16.0",
    "express": "^4.18.2",
    "uuid": "^9.0.0"
  }
}
EOF
```

### 4. Write server.js
Write the relay server code to `/opt/productionaio-relay/server.js`. The full source is below:

```javascript
#!/usr/bin/env node
const http = require('http');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const { v4: uuidv4 } = require('uuid');

const PORT = parseInt(process.env.PORT || '3100', 10);
const RELAY_SECRET = process.env.RELAY_SECRET || 'changeme';
const HEARTBEAT_INTERVAL = 30000;
const BRIDGE_TIMEOUT = 90000;

const bridges = new Map();
const operators = new Map();

const app = express();
app.use(express.json());

function esc(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

app.get('/', (req, res) => {
  const bridgeList = [];
  for (const [id, b] of bridges) {
    bridgeList.push({ id, name: b.name, operators: b.operators.size, connectedAt: b.connectedAt });
  }
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ProductionAIO</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
           background: #0a0a0f; color: #e0e0e0; min-height: 100vh;
           display: flex; flex-direction: column; align-items: center; padding: 60px 20px; }
    h1 { font-size: 2.5rem; background: linear-gradient(135deg, #6366f1, #8b5cf6);
         -webkit-background-clip: text; -webkit-text-fill-color: transparent; margin-bottom: 8px; }
    .subtitle { color: #888; font-size: 1.1rem; margin-bottom: 40px; }
    .status-card { background: #141420; border: 1px solid #2a2a3e; border-radius: 12px;
                   padding: 24px 32px; min-width: 400px; margin-bottom: 20px; }
    .status-row { display: flex; justify-content: space-between; padding: 8px 0;
                  border-bottom: 1px solid #1e1e30; }
    .status-row:last-child { border-bottom: none; }
    .label { color: #888; }
    .value { font-weight: 600; }
    .online { color: #22c55e; }
    .bridges-list { margin-top: 20px; }
    .bridge-item { background: #1a1a2e; border-radius: 8px; padding: 16px 20px;
                   margin-bottom: 10px; border-left: 3px solid #6366f1; }
    .bridge-name { font-weight: 600; font-size: 1.1rem; }
    .bridge-meta { color: #888; font-size: 0.9rem; margin-top: 4px; }
    .empty { color: #555; font-style: italic; text-align: center; padding: 20px; }
  </style>
</head>
<body>
  <h1>ProductionAIO</h1>
  <p class="subtitle">Church Production Relay Server</p>
  <div class="status-card">
    <div class="status-row"><span class="label">Status</span><span class="value online">Online</span></div>
    <div class="status-row"><span class="label">Bridges Connected</span><span class="value">${bridges.size}</span></div>
    <div class="status-row"><span class="label">Operators Connected</span><span class="value">${operators.size}</span></div>
  </div>
  <div class="status-card bridges-list">
    <h3 style="margin-bottom: 12px;">Active Bridges</h3>
    ${bridgeList.length === 0 ? '<div class="empty">No bridges connected</div>' :
      bridgeList.map(b => '<div class="bridge-item"><div class="bridge-name">' + esc(b.name) + '</div><div class="bridge-meta">ID: ' + b.id.slice(0,8) + '... &bull; Operators: ' + b.operators + ' &bull; Connected: ' + new Date(b.connectedAt).toLocaleString() + '</div></div>').join('')}
  </div>
</body>
</html>`);
});

app.get('/api/bridges', (req, res) => {
  const auth = req.headers['x-relay-secret'] || req.query.secret;
  if (auth !== RELAY_SECRET) return res.status(401).json({ error: 'Unauthorized' });
  const list = [];
  for (const [id, b] of bridges) list.push({ id, name: b.name, operators: b.operators.size, connectedAt: b.connectedAt, lastHeartbeat: b.lastHeartbeat, metadata: b.metadata });
  res.json({ bridges: list, operators: operators.size });
});

const server = http.createServer(app);
const bridgeWss = new WebSocketServer({ noServer: true });
const operatorWss = new WebSocketServer({ noServer: true });

server.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url, `http://${request.headers.host}`);
  if (url.pathname === '/bridge') bridgeWss.handleUpgrade(request, socket, head, ws => bridgeWss.emit('connection', ws, request));
  else if (url.pathname === '/operate') operatorWss.handleUpgrade(request, socket, head, ws => operatorWss.emit('connection', ws, request));
  else socket.destroy();
});

bridgeWss.on('connection', (ws, req) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  console.log(`[bridge] Connection from ${ip}`);
  let bridgeId = null, authenticated = false;
  const authTimeout = setTimeout(() => { if (!authenticated) { ws.send(JSON.stringify({ type: 'error', message: 'Registration timeout' })); ws.close(); } }, 10000);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON' })); return; }

    if (!authenticated && msg.type === 'register') {
      clearTimeout(authTimeout);
      if (msg.token !== RELAY_SECRET) { ws.send(JSON.stringify({ type: 'error', message: 'Invalid token' })); ws.close(); return; }
      bridgeId = uuidv4(); authenticated = true;
      bridges.set(bridgeId, { ws, bridgeId, name: msg.name || 'Unnamed Bridge', token: msg.token, operators: new Set(), lastHeartbeat: Date.now(), connectedAt: Date.now(), metadata: msg.metadata || {} });
      ws.send(JSON.stringify({ type: 'registered', bridgeId, message: `Registered as "${msg.name || 'Unnamed Bridge'}"` }));
      console.log(`[bridge] Registered: "${msg.name}" (${bridgeId.slice(0,8)}...)`);
      return;
    }
    if (!authenticated) { ws.send(JSON.stringify({ type: 'error', message: 'Not registered' })); return; }
    const bridge = bridges.get(bridgeId);
    if (!bridge) return;
    if (msg.type === 'heartbeat') { bridge.lastHeartbeat = Date.now(); ws.send(JSON.stringify({ type: 'heartbeat_ack', operators: bridge.operators.size, timestamp: Date.now() })); return; }
    if (msg.type === 'response' && msg.operatorId) { const op = operators.get(msg.operatorId); if (op && op.ws.readyState === WebSocket.OPEN) op.ws.send(JSON.stringify({ ...msg, type: 'response' })); return; }
    if (msg.type === 'event') { for (const opId of bridge.operators) { const op = operators.get(opId); if (op && op.ws.readyState === WebSocket.OPEN) op.ws.send(JSON.stringify(msg)); } return; }
    if (msg.type === 'update_metadata') { bridge.metadata = { ...bridge.metadata, ...msg.metadata }; ws.send(JSON.stringify({ type: 'metadata_updated' })); return; }
  });

  ws.on('close', () => {
    if (bridgeId) {
      const bridge = bridges.get(bridgeId);
      if (bridge) { for (const opId of bridge.operators) { const op = operators.get(opId); if (op && op.ws.readyState === WebSocket.OPEN) op.ws.send(JSON.stringify({ type: 'bridge_disconnected', message: 'Bridge has disconnected' })); } }
      bridges.delete(bridgeId);
      console.log(`[bridge] Disconnected: ${bridgeId.slice(0,8)}...`);
    }
  });
  ws.on('error', (err) => console.error(`[bridge] Error: ${err.message}`));
});

operatorWss.on('connection', (ws, req) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  console.log(`[operator] Connection from ${ip}`);
  let operatorId = null, targetBridgeId = null, authenticated = false;
  const authTimeout = setTimeout(() => { if (!authenticated) { ws.send(JSON.stringify({ type: 'error', message: 'Join timeout' })); ws.close(); } }, 10000);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON' })); return; }

    if (!authenticated && msg.type === 'join') {
      clearTimeout(authTimeout);
      if (msg.token !== RELAY_SECRET) { ws.send(JSON.stringify({ type: 'error', message: 'Invalid token' })); ws.close(); return; }
      const bridge = bridges.get(msg.bridgeId);
      if (!bridge) {
        if (!msg.bridgeId && bridges.size === 1) { targetBridgeId = bridges.keys().next().value; }
        else { const avail = []; for (const [id, b] of bridges) avail.push({ id, name: b.name, operators: b.operators.size }); ws.send(JSON.stringify({ type: 'bridge_list', bridges: avail, message: msg.bridgeId ? 'Requested bridge not found' : 'Choose a bridge' })); return; }
      } else { targetBridgeId = msg.bridgeId; }
      const tb = bridges.get(targetBridgeId);
      if (!tb) { ws.send(JSON.stringify({ type: 'error', message: 'No bridges available' })); ws.close(); return; }
      operatorId = uuidv4(); authenticated = true;
      operators.set(operatorId, { ws, operatorId, bridgeId: targetBridgeId, name: msg.name || 'Unnamed Operator', connectedAt: Date.now() });
      tb.operators.add(operatorId);
      ws.send(JSON.stringify({ type: 'joined', operatorId, bridgeId: targetBridgeId, bridgeName: tb.name, message: `Connected to "${tb.name}"` }));
      if (tb.ws.readyState === WebSocket.OPEN) tb.ws.send(JSON.stringify({ type: 'operator_joined', operatorId, name: msg.name || 'Unnamed Operator', totalOperators: tb.operators.size }));
      console.log(`[operator] "${msg.name}" joined bridge "${tb.name}"`);
      return;
    }
    if (!authenticated) { ws.send(JSON.stringify({ type: 'error', message: 'Not joined' })); return; }
    if (msg.type && msg.type !== 'join') {
      const bridge = bridges.get(targetBridgeId);
      if (!bridge || bridge.ws.readyState !== WebSocket.OPEN) { ws.send(JSON.stringify({ type: 'response', id: msg.id, status: 'error', message: 'Bridge is not connected' })); return; }
      bridge.ws.send(JSON.stringify({ ...msg, operatorId }));
    }
  });

  ws.on('close', () => {
    if (operatorId) {
      operators.delete(operatorId);
      if (targetBridgeId) { const bridge = bridges.get(targetBridgeId); if (bridge) { bridge.operators.delete(operatorId); if (bridge.ws.readyState === WebSocket.OPEN) bridge.ws.send(JSON.stringify({ type: 'operator_left', operatorId, totalOperators: bridge.operators.size })); } }
      console.log(`[operator] Disconnected: ${operatorId.slice(0,8)}...`);
    }
  });
  ws.on('error', (err) => console.error(`[operator] Error: ${err.message}`));
});

setInterval(() => { const now = Date.now(); for (const [id, bridge] of bridges) { if (now - bridge.lastHeartbeat > BRIDGE_TIMEOUT) { console.log(`[cleanup] Bridge "${bridge.name}" timed out`); bridge.ws.close(); bridges.delete(id); } } }, HEARTBEAT_INTERVAL);

server.listen(PORT, () => {
  console.log(`\n  ProductionAIO Relay Server`);
  console.log(`  HTTP + WS on port ${PORT}`);
  console.log(`  RELAY_SECRET: ${RELAY_SECRET === 'changeme' ? 'WARNING DEFAULT' : 'custom (good)'}\n`);
});
```

### 5. Install npm Dependencies
```bash
cd /opt/productionaio-relay
npm install --production
```

### 6. Generate RELAY_SECRET and Create .env
```bash
RELAY_SECRET=$(openssl rand -hex 32)
cat > /opt/productionaio-relay/.env << ENVEOF
PORT=3100
RELAY_SECRET=$RELAY_SECRET
ENVEOF
echo "RELAY_SECRET=$RELAY_SECRET"
echo "SAVE THIS SECRET — needed for bridge config and operator app"
```

### 7. Create systemd Service
```bash
cat > /etc/systemd/system/productionaio-relay.service << 'EOF'
[Unit]
Description=ProductionAIO Relay Server
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/productionaio-relay
EnvironmentFile=/opt/productionaio-relay/.env
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable productionaio-relay
systemctl start productionaio-relay
```

### 8. Verify
```bash
# Check service is running
systemctl status productionaio-relay

# Check logs
journalctl -u productionaio-relay --no-pager -n 20

# Test the dashboard (should return HTML)
curl -s https://bridge.productionaio.com/ | head -5

# Test WebSocket upgrade on bridge endpoint
curl -s -o /dev/null -w "%{http_code}" -H "Upgrade: websocket" -H "Connection: Upgrade" https://bridge.productionaio.com/bridge
# Should return 400 or similar (not 502/503)
```

### 9. Verify nginx Config
The existing nginx config should already proxy to port 3100. Verify WebSocket support:
```bash
cat /etc/nginx/sites-enabled/bridge.productionaio.com
```
Ensure it has these lines in the `location /` block:
```
proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection "upgrade";
proxy_read_timeout 86400s;
proxy_send_timeout 86400s;
```
If missing, add them and `nginx -t && systemctl reload nginx`.

## Verification Checklist
- [ ] `https://bridge.productionaio.com/` shows the ProductionAIO dashboard page
- [ ] `systemctl status productionaio-relay` shows active (running)
- [ ] RELAY_SECRET is saved securely
- [ ] nginx proxies WebSocket connections (Upgrade headers present)

## Important Values
- **VPS IP**: 178.156.243.186
- **Relay port**: 3100 (internal, nginx proxies externally)
- **Bridge endpoint**: wss://bridge.productionaio.com/bridge
- **Operator endpoint**: wss://bridge.productionaio.com/operate
- **API endpoint**: https://bridge.productionaio.com/api/bridges (requires X-Relay-Secret header)
- **RELAY_SECRET**: Generated in step 6 — print with `cat /opt/productionaio-relay/.env`

## Troubleshooting
- **502 Bad Gateway**: Relay not running. `systemctl start productionaio-relay`
- **WebSocket fails**: nginx missing upgrade headers. Check step 9.
- **Connection refused on 3100**: `journalctl -u productionaio-relay -f` to see errors
- **"Invalid token"**: RELAY_SECRET mismatch between .env and client config
