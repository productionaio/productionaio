# ProductionAIO Relay — VPS Task List

> **Server:** `178.156.243.186` (root@productionaio.com)
> **Relay path:** `/opt/productionaio-relay`
> **Service name:** `productionaio-relay`
> **Main file:** `server.js`
> **Port:** 3100 (behind nginx reverse proxy)
> **RELAY_SECRET:** Set via environment variable in systemd unit

This document contains ALL tasks for the VPS Claude agent. The relay server is a Node.js/Express/WebSocket app that bridges church production hardware (audio mixers, PTZ cameras, ATEM switchers) to remote operators. Clients register outbound, operators join with a code — no port-forwarding needed at either end.

---

## Task 1: Bridge Subdomain Migration

The relay is moving from `productionaio.com` to `bridge.productionaio.com` so the main domain can host the marketing/sales site.

### 1a. DNS (Already Done)
DNS A record for `bridge.productionaio.com` → `178.156.243.186` has been added in Cloudflare.

### 1b. SSL Certificate
```bash
certbot --nginx -d bridge.productionaio.com
```
If certbot doesn't auto-configure nginx, use standalone mode:
```bash
certbot certonly --standalone -d bridge.productionaio.com
```

### 1c. Nginx Configuration
Create `/etc/nginx/sites-available/bridge.productionaio.com`:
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

Enable and reload:
```bash
ln -sf /etc/nginx/sites-available/bridge.productionaio.com /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
```

Keep the existing `productionaio.com` nginx config as-is for now — it can still proxy to the relay during migration. Both domains work simultaneously.

### 1d. Verify Subdomain
```bash
curl -s https://bridge.productionaio.com/ | head -5
curl -s -o /dev/null -w "%{http_code}" https://bridge.productionaio.com/api/bridges?secret=$RELAY_SECRET
```

---

## Task 2: Ensure Join Code Uniqueness

The current `generateJoinCode()` function creates codes like `GRACE-7X4K` (bridge name prefix + 4 random chars). There's a small collision risk if two bridges with the same name prefix connect simultaneously.

### What to change in `server.js`:

Replace the current `generateJoinCode` function (around line 37-45) with a version that checks for collisions:

```javascript
function generateJoinCode(bridgeName) {
  const prefix = bridgeName.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 6) || 'BRIDGE';
  let attempts = 0;
  while (attempts < 20) {
    let suffix = '';
    for (let i = 0; i < 4; i++) {
      suffix += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    }
    const code = `${prefix}-${suffix}`;
    if (!joinCodes.has(code)) return code;
    attempts++;
  }
  // Fallback: use longer suffix if all 4-char codes collide (extremely unlikely)
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return `${prefix}-${suffix}`;
}
```

This ensures codes are unique across all currently active bridges.

---

## Task 3: Persistent Operator-Client Connections (New Feature)

### Problem
Currently, every time a client (church) reconnects to the relay, it gets a new ephemeral UUID and a new join code. If an operator previously connected to "Grace Church" using code `GRACE-7X4K`, and the church's app restarts, that code is gone. The operator has to ask for the new code every time.

### Solution: Persistent Bridge IDs

Each church profile has a stable `persistent_id` (a UUID generated once and stored on the client side). When the bridge registers with the relay, it sends this `persistent_id`. The relay:
1. Recognizes returning bridges by their `persistent_id`
2. Stores a registry of known bridges (name + persistent_id + last seen)
3. Allows operators to join by `persistent_id` (not just join code), if the bridge is currently online
4. Provides an API for operators to look up previously connected bridges

### 3a. Add Persistent Storage

Create a simple JSON file for the bridge registry. Add this near the top of `server.js` after the config section:

```javascript
const fs = require('fs');
const path = require('path');

// ─── Persistent Bridge Registry ─────────────────────────────────────
// Stores known bridges so operators can reconnect after code expires
const REGISTRY_PATH = path.join(__dirname, 'bridge-registry.json');

let bridgeRegistry = {};  // { persistentId: { name, lastSeen, lastJoinCode } }

function loadRegistry() {
  try {
    if (fs.existsSync(REGISTRY_PATH)) {
      bridgeRegistry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
      console.log(`  Registry: loaded ${Object.keys(bridgeRegistry).length} known bridges`);
    }
  } catch (e) {
    console.error('  Registry: failed to load:', e.message);
    bridgeRegistry = {};
  }
}

function saveRegistry() {
  try {
    fs.writeFileSync(REGISTRY_PATH, JSON.stringify(bridgeRegistry, null, 2));
  } catch (e) {
    console.error('  Registry: failed to save:', e.message);
  }
}

// persistentId → current bridgeId (for online lookup)
const persistentToBridgeId = new Map();

loadRegistry();
```

### 3b. Modify Bridge Registration

In the bridge `register` handler (around line 281-311 in current server.js), modify it to accept and track `persistent_id`:

```javascript
// ── Registration ──
if (!authenticated && msg.type === 'register') {
  clearTimeout(authTimeout);

  if (msg.token !== RELAY_SECRET) {
    ws.send(JSON.stringify({ type: 'error', message: 'Invalid token' }));
    ws.close(); return;
  }

  bridgeId = uuidv4();
  authenticated = true;
  const name = msg.name || 'Unnamed Bridge';
  const persistentId = msg.persistent_id || null;  // ← NEW: accept persistent ID from client
  const joinCode = generateJoinCode(name);

  bridges.set(bridgeId, {
    ws, bridgeId, name, joinCode, persistentId,  // ← store persistentId
    token: msg.token,
    operators: new Set(),
    lastHeartbeat: Date.now(),
    connectedAt: Date.now(),
    metadata: msg.metadata || {},
  });

  joinCodes.set(joinCode, bridgeId);

  // Track persistent ID → current bridge session
  if (persistentId) {
    persistentToBridgeId.set(persistentId, bridgeId);
    // Update registry
    bridgeRegistry[persistentId] = {
      name,
      lastSeen: new Date().toISOString(),
      lastJoinCode: joinCode,
    };
    saveRegistry();
  }

  ws.send(JSON.stringify({
    type: 'registered', bridgeId, joinCode, persistentId,
    message: `Registered as "${name}" — Join code: ${joinCode}`,
  }));

  console.log(`[bridge] Registered: "${name}" (${bridgeId.slice(0, 8)}...) — code: ${joinCode}` +
    (persistentId ? ` — persistent: ${persistentId.slice(0, 8)}...` : ''));
  return;
}
```

### 3c. Clean Up Persistent Tracking on Disconnect

In the bridge `ws.on('close')` handler (around line 347-364), also clean up the persistent mapping:

```javascript
ws.on('close', () => {
  if (bridgeId) {
    const bridge = bridges.get(bridgeId);
    if (bridge) {
      // Clean up join code
      if (bridge.joinCode) joinCodes.delete(bridge.joinCode);
      // Clean up persistent mapping (bridge is now offline)
      if (bridge.persistentId) {
        persistentToBridgeId.delete(bridge.persistentId);
        // Update registry last-seen
        if (bridgeRegistry[bridge.persistentId]) {
          bridgeRegistry[bridge.persistentId].lastSeen = new Date().toISOString();
          bridgeRegistry[bridge.persistentId].online = false;
          saveRegistry();
        }
      }
      // Notify operators
      for (const opId of bridge.operators) {
        const op = operators.get(opId);
        if (op && op.ws.readyState === WebSocket.OPEN) {
          op.ws.send(JSON.stringify({
            type: 'bridge_disconnected',
            message: 'Bridge has disconnected',
            persistentId: bridge.persistentId,  // ← so operator can save for reconnect
          }));
        }
      }
    }
    bridges.delete(bridgeId);
    console.log(`[bridge] Disconnected: ${bridgeId.slice(0, 8)}...`);
  }
});
```

### 3d. Allow Operators to Join by Persistent ID

In the operator `join` handler (around line 389-450), add a third join method — by `persistentId`:

```javascript
// ── Join ──
if (!authenticated && msg.type === 'join') {
  clearTimeout(authTimeout);

  let resolvedBridgeId = null;

  if (msg.joinCode) {
    // Join by code — no token needed, code is the auth
    resolvedBridgeId = findBridgeByCode(msg.joinCode);
    if (!resolvedBridgeId) {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid or expired join code' }));
      ws.close(); return;
    }
  } else if (msg.persistentId) {
    // ← NEW: Join by persistent bridge ID — no token needed
    resolvedBridgeId = persistentToBridgeId.get(msg.persistentId);
    if (!resolvedBridgeId) {
      // Bridge exists in registry but is offline
      const known = bridgeRegistry[msg.persistentId];
      if (known) {
        ws.send(JSON.stringify({
          type: 'error',
          message: `"${known.name}" is currently offline. It was last seen ${known.lastSeen}.`,
          offline: true,
          bridgeName: known.name,
          persistentId: msg.persistentId,
        }));
      } else {
        ws.send(JSON.stringify({ type: 'error', message: 'Unknown bridge ID' }));
      }
      ws.close(); return;
    }
  } else if (msg.token) {
    // Legacy: join by token + optional bridgeId
    if (msg.token !== RELAY_SECRET) {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid token' }));
      ws.close(); return;
    }
    if (msg.bridgeId) {
      resolvedBridgeId = msg.bridgeId;
    } else if (bridges.size === 1) {
      resolvedBridgeId = bridges.keys().next().value;
    } else {
      const available = [];
      for (const [id, b] of bridges) available.push({ id, name: b.name, joinCode: b.joinCode, operators: b.operators.size });
      ws.send(JSON.stringify({ type: 'bridge_list', bridges: available, message: 'Choose a bridge to connect to' }));
      return;
    }
  } else {
    ws.send(JSON.stringify({ type: 'error', message: 'Provide a join code, persistent ID, or token' }));
    ws.close(); return;
  }

  const targetBridge = bridges.get(resolvedBridgeId);
  if (!targetBridge) {
    ws.send(JSON.stringify({ type: 'error', message: 'Bridge not found or offline' }));
    ws.close(); return;
  }

  targetBridgeId = resolvedBridgeId;
  operatorId = uuidv4();
  authenticated = true;
  const name = msg.name || 'Unnamed Operator';

  operators.set(operatorId, {
    ws, operatorId, bridgeId: targetBridgeId, name, connectedAt: Date.now()
  });
  targetBridge.operators.add(operatorId);

  ws.send(JSON.stringify({
    type: 'joined', operatorId, bridgeId: targetBridgeId,
    bridgeName: targetBridge.name,
    persistentId: targetBridge.persistentId || null,  // ← include persistent ID so operator can save it
    metadata: targetBridge.metadata || {},
    message: `Connected to "${targetBridge.name}"`,
  }));

  if (targetBridge.ws.readyState === WebSocket.OPEN) {
    targetBridge.ws.send(JSON.stringify({
      type: 'operator_joined', operatorId, name, totalOperators: targetBridge.operators.size
    }));
  }

  console.log(`[operator] "${name}" joined bridge "${targetBridge.name}" ` +
    `${msg.joinCode ? `(code: ${msg.joinCode})` : msg.persistentId ? `(persistent: ${msg.persistentId.slice(0, 8)}...)` : ''}`);
  return;
}
```

### 3e. New API Endpoints

Add these API routes in `server.js` (after the existing `/api/bridges` route):

```javascript
// API: check if a bridge is online by persistent ID (no auth needed)
app.get('/api/bridge/:persistentId/status', (req, res) => {
  const persistentId = req.params.persistentId;
  const currentBridgeId = persistentToBridgeId.get(persistentId);
  const bridge = currentBridgeId ? bridges.get(currentBridgeId) : null;
  const registryEntry = bridgeRegistry[persistentId];

  if (!registryEntry) {
    return res.status(404).json({ error: 'Unknown bridge', online: false });
  }

  res.json({
    persistentId,
    name: registryEntry.name,
    online: !!bridge,
    lastSeen: registryEntry.lastSeen,
    joinCode: bridge ? bridge.joinCode : null,  // Only show code if online
    operators: bridge ? bridge.operators.size : 0,
  });
});

// API: list all known bridges from registry (no auth needed, public info only)
app.get('/api/known-bridges', (req, res) => {
  const result = [];
  for (const [persistentId, entry] of Object.entries(bridgeRegistry)) {
    const currentBridgeId = persistentToBridgeId.get(persistentId);
    const bridge = currentBridgeId ? bridges.get(currentBridgeId) : null;
    result.push({
      persistentId,
      name: entry.name,
      online: !!bridge,
      lastSeen: entry.lastSeen,
    });
  }
  res.json({ bridges: result });
});
```

### 3f. Update the Web Dashboard

In the root `/` GET handler, update the "Join as Operator" section to also show a list of known bridges with their online/offline status. Add a "Reconnect" button for online bridges and an "Offline" badge for offline ones. The operator can click a known bridge to reconnect without needing a new code.

Add this HTML block after the existing `join-box` div:

```html
<div class="status-card" style="margin-bottom: 20px;">
  <h3 style="margin-bottom: 12px;">Known Bridges</h3>
  ${Object.entries(bridgeRegistry).length === 0
    ? '<div class="empty">No bridges have connected yet</div>'
    : Object.entries(bridgeRegistry).map(([pid, entry]) => {
        const currentBridgeId = persistentToBridgeId.get(pid);
        const bridge = currentBridgeId ? bridges.get(currentBridgeId) : null;
        return `
        <div class="bridge-item">
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <div class="bridge-name">${esc(entry.name)}</div>
            ${bridge
              ? `<span class="bridge-code" style="color: #22c55e;">ONLINE</span>`
              : `<span style="color: #555; font-size: 0.85rem;">Offline — last seen ${entry.lastSeen}</span>`}
          </div>
        </div>`;
      }).join('')}
</div>
```

---

## Task 4: Deploy Updated Relay Code

After making the changes above to `server.js`:

```bash
cd /opt/productionaio-relay
# Back up current server.js
cp server.js server.js.bak

# Either pull from git or copy the updated file
# Option A: If the repo is cloned
git pull origin main

# Option B: Manual copy (the updated server.js will be provided)
# scp server.js root@productionaio.com:/opt/productionaio-relay/server.js

npm install --production
systemctl restart productionaio-relay
```

### Verify:
```bash
# Check service is running
systemctl status productionaio-relay

# Check for errors
journalctl -u productionaio-relay -n 30

# Test bridge subdomain
curl -s https://bridge.productionaio.com/ | head -5

# Test new API endpoint
curl -s https://bridge.productionaio.com/api/known-bridges

# Check registry file was created
ls -la /opt/productionaio-relay/bridge-registry.json
```

---

## Task 5: Registry Maintenance

Add a periodic cleanup to `server.js` to prune bridges that haven't been seen in 90+ days. Add this near the existing heartbeat/cleanup `setInterval`:

```javascript
// Clean up stale registry entries (every 24 hours)
setInterval(() => {
  const now = Date.now();
  const NINETY_DAYS = 90 * 24 * 60 * 60 * 1000;
  let pruned = 0;
  for (const [pid, entry] of Object.entries(bridgeRegistry)) {
    const lastSeen = new Date(entry.lastSeen).getTime();
    if (now - lastSeen > NINETY_DAYS) {
      delete bridgeRegistry[pid];
      pruned++;
    }
  }
  if (pruned > 0) {
    saveRegistry();
    console.log(`[registry] Pruned ${pruned} stale entries (>90 days)`);
  }
}, 24 * 60 * 60 * 1000);  // Every 24 hours
```

---

## Summary of All Changes to `server.js`

| Section | Change |
|---|---|
| **Imports** | Add `fs`, `path` |
| **Config** | Add `REGISTRY_PATH`, `bridgeRegistry`, `persistentToBridgeId`, `loadRegistry()`, `saveRegistry()` |
| **`generateJoinCode()`** | Add uniqueness check loop (no duplicate codes) |
| **Bridge `register` handler** | Accept `msg.persistent_id`, store in bridge object, update `persistentToBridgeId` map, save to registry |
| **Bridge `close` handler** | Clean up `persistentToBridgeId`, update registry `lastSeen`, send `persistentId` in disconnect notice to operators |
| **Operator `join` handler** | Add third join method: `msg.persistentId` — look up in `persistentToBridgeId`, return helpful error if offline. Include `persistentId` in `joined` response |
| **API routes** | Add `GET /api/bridge/:persistentId/status` and `GET /api/known-bridges` |
| **Dashboard HTML** | Add "Known Bridges" section showing online/offline status |
| **Cleanup interval** | Add 24-hour registry pruning for entries >90 days old |

---

## What the Client App Sends (for reference)

The client-side (Electron app, NOT on the VPS) will be updated to send a `persistent_id` during registration:

```json
{
  "type": "register",
  "token": "<RELAY_SECRET>",
  "name": "Grace Church",
  "persistent_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "metadata": {}
}
```

The `persistent_id` is a UUID stored in the church's config.json profile. It's generated once when the profile is created and never changes. This is NOT a VPS task — it will be done in the Electron app separately.

The operator app will save the `persistentId` from the `joined` response and use it for future reconnections:

```json
{
  "type": "join",
  "persistentId": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "name": "Jordan (Operator)"
}
```

---

## Final Endpoints After All Tasks

| Purpose | URL |
|---|---|
| Bridge WebSocket | `wss://bridge.productionaio.com/bridge` |
| Operator WebSocket | `wss://bridge.productionaio.com/operate` |
| Web Dashboard | `https://bridge.productionaio.com/` |
| Join Page | `https://bridge.productionaio.com/join/CODE` |
| API: List Bridges (auth) | `https://bridge.productionaio.com/api/bridges` |
| API: Resolve Code | `https://bridge.productionaio.com/api/join/CODE` |
| API: Bridge Status | `https://bridge.productionaio.com/api/bridge/:persistentId/status` |
| API: Known Bridges | `https://bridge.productionaio.com/api/known-bridges` |
