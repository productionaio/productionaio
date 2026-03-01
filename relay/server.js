#!/usr/bin/env node
/**
 * ProductionAIO Relay Server
 *
 * Runs on the VPS at bridge.productionaio.com. Bridges connect outbound from the
 * church network, and operators connect outbound from anywhere — the relay
 * routes commands and real-time events between them.
 *
 * Architecture:
 *   Church Bridge ──WS outbound──► Relay ◄──WS outbound── Remote Operator
 *
 * No port-forwarding required at either end.
 *
 * Endpoints:
 *   WS  /bridge     — church bridge registers here (long-lived)
 *   WS  /operate    — remote operator connects here, gets proxied to a bridge
 *   GET /           — web dashboard / status page
 *   GET /join/:code — join page for operators (shows code + instructions)
 *   GET /api/bridges — list registered bridges (authenticated)
 */

const http = require('http');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const { v4: uuidv4 } = require('uuid');

// ─── Config ─────────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT || '3100', 10);
const RELAY_SECRET = process.env.RELAY_SECRET || 'changeme';
const HEARTBEAT_INTERVAL = 30000;
const BRIDGE_TIMEOUT = 90000;

// ─── Join Code Helpers ──────────────────────────────────────────────
// Generates codes like "GRACE-7X4K" — bridge name prefix + random suffix
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1 (avoid ambiguity)

function generateJoinCode(bridgeName) {
  // Take first word of bridge name, uppercase, max 6 chars
  const prefix = bridgeName.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 6) || 'BRIDGE';
  let suffix = '';
  for (let i = 0; i < 4; i++) {
    suffix += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return `${prefix}-${suffix}`;
}

// joinCodes: Map<code, bridgeId>
const joinCodes = new Map();

function findBridgeByCode(code) {
  const normalized = code.toUpperCase().trim();
  const bridgeId = joinCodes.get(normalized);
  if (bridgeId && bridges.has(bridgeId)) return bridgeId;
  // Clean up stale code
  if (bridgeId) joinCodes.delete(normalized);
  return null;
}

// ─── State ──────────────────────────────────────────────────────────
const bridges = new Map();
const operators = new Map();

// ─── Express + HTTP ─────────────────────────────────────────────────
const app = express();
app.use(express.json());

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Dashboard
app.get('/', (req, res) => {
  const bridgeList = [];
  for (const [id, b] of bridges) {
    bridgeList.push({
      id, name: b.name, joinCode: b.joinCode,
      operators: b.operators.size, connectedAt: b.connectedAt,
    });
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
                   padding: 24px 32px; min-width: 400px; max-width: 600px; width: 100%; margin-bottom: 20px; }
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
    .bridge-code { font-family: monospace; font-size: 1.2rem; color: #8b5cf6;
                   background: #1e1e30; padding: 2px 8px; border-radius: 4px; letter-spacing: 2px; }
    .bridge-meta { color: #888; font-size: 0.9rem; margin-top: 4px; }
    .empty { color: #555; font-style: italic; text-align: center; padding: 20px; }
    .join-box { background: #141420; border: 1px solid #2a2a3e; border-radius: 12px;
                padding: 24px 32px; min-width: 400px; max-width: 600px; width: 100%;
                margin-bottom: 20px; text-align: center; }
    .join-box h3 { margin-bottom: 12px; }
    .join-input { background: #1a1a2e; border: 1px solid #2a2a3e; border-radius: 8px;
                  color: #e0e0e0; font-family: monospace; font-size: 1.5rem; padding: 12px 16px;
                  text-align: center; letter-spacing: 3px; text-transform: uppercase; width: 100%;
                  outline: none; }
    .join-input:focus { border-color: #6366f1; }
    .join-input::placeholder { color: #444; letter-spacing: 1px; font-size: 1rem; }
    .join-hint { color: #666; font-size: 0.85rem; margin-top: 8px; }
  </style>
</head>
<body>
  <h1>ProductionAIO</h1>
  <p class="subtitle">Church Production Relay Server</p>

  <div class="join-box">
    <h3>Join as Operator</h3>
    <input class="join-input" type="text" placeholder="Enter join code" maxlength="12"
           id="joinCode" autocomplete="off" spellcheck="false">
    <div class="join-hint">Get the join code from your church production team</div>
  </div>

  <div class="status-card">
    <div class="status-row"><span class="label">Status</span><span class="value online">Online</span></div>
    <div class="status-row"><span class="label">Bridges Connected</span><span class="value">${bridges.size}</span></div>
    <div class="status-row"><span class="label">Operators Connected</span><span class="value">${operators.size}</span></div>
  </div>
  <div class="status-card bridges-list">
    <h3 style="margin-bottom: 12px;">Active Bridges</h3>
    ${bridgeList.length === 0 ? '<div class="empty">No bridges connected</div>' :
      bridgeList.map(b => `
      <div class="bridge-item">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <div class="bridge-name">${esc(b.name)}</div>
          <span class="bridge-code">${esc(b.joinCode)}</span>
        </div>
        <div class="bridge-meta">
          Operators: ${b.operators} &bull;
          Connected: ${new Date(b.connectedAt).toLocaleString()}
        </div>
      </div>`).join('')}
  </div>
</body>
</html>`);
});

// Join page — for future web client, currently shows instructions
app.get('/join/:code', (req, res) => {
  const code = req.params.code.toUpperCase().trim();
  const bridgeId = findBridgeByCode(code);
  const bridge = bridgeId ? bridges.get(bridgeId) : null;

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Join ${bridge ? esc(bridge.name) : 'Bridge'} — ProductionAIO</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
           background: #0a0a0f; color: #e0e0e0; min-height: 100vh;
           display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 40px 20px; }
    h1 { font-size: 2rem; margin-bottom: 8px; }
    .code { font-family: monospace; font-size: 2rem; color: #8b5cf6;
            background: #1e1e30; padding: 8px 20px; border-radius: 8px; letter-spacing: 3px; margin: 16px 0; }
    .status { font-size: 1.1rem; margin-bottom: 24px; }
    .online { color: #22c55e; }
    .offline { color: #ef4444; }
    .instructions { background: #141420; border: 1px solid #2a2a3e; border-radius: 12px;
                    padding: 24px; max-width: 500px; text-align: left; }
    .instructions li { margin: 8px 0; color: #aaa; }
    .instructions strong { color: #e0e0e0; }
  </style>
</head>
<body>
  <h1>ProductionAIO</h1>
  <div class="code">${esc(code)}</div>
  ${bridge
    ? `<div class="status online">Bridge "${esc(bridge.name)}" is online</div>`
    : `<div class="status offline">Bridge not found or offline</div>`}
  <div class="instructions">
    <h3 style="margin-bottom: 12px;">How to connect:</h3>
    <ol>
      <li>Open the <strong>ProductionAIO</strong> app</li>
      <li>Go to <strong>Project Setup</strong></li>
      <li>Select <strong>Cloud Relay</strong></li>
      <li>Enter join code: <strong>${esc(code)}</strong></li>
      <li>Click <strong>Connect</strong></li>
    </ol>
    <p style="color: #666; margin-top: 16px; font-size: 0.85rem;">
      Web-based operator interface coming soon.
    </p>
  </div>
</body>
</html>`);
});

// API: resolve a join code to bridge info (used by Electron app)
app.get('/api/join/:code', (req, res) => {
  const code = req.params.code.toUpperCase().trim();
  const bridgeId = findBridgeByCode(code);
  if (!bridgeId) {
    return res.status(404).json({ error: 'Invalid or expired join code' });
  }
  const bridge = bridges.get(bridgeId);
  if (!bridge) {
    return res.status(404).json({ error: 'Bridge is offline' });
  }
  res.json({
    bridgeId,
    name: bridge.name,
    operators: bridge.operators.size,
    joinCode: code,
  });
});

// API: list bridges (requires relay secret)
app.get('/api/bridges', (req, res) => {
  const auth = req.headers['x-relay-secret'] || req.query.secret;
  if (auth !== RELAY_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const list = [];
  for (const [id, b] of bridges) {
    list.push({
      id, name: b.name, joinCode: b.joinCode, operators: b.operators.size,
      connectedAt: b.connectedAt, lastHeartbeat: b.lastHeartbeat, metadata: b.metadata,
    });
  }
  res.json({ bridges: list, operators: operators.size });
});

// ─── HTTP Server + WebSocket Servers ────────────────────────────────
const server = http.createServer(app);
const bridgeWss = new WebSocketServer({ noServer: true });
const operatorWss = new WebSocketServer({ noServer: true });

server.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url, `http://${request.headers.host}`);
  if (url.pathname === '/bridge') {
    bridgeWss.handleUpgrade(request, socket, head, ws => bridgeWss.emit('connection', ws, request));
  } else if (url.pathname === '/operate') {
    operatorWss.handleUpgrade(request, socket, head, ws => operatorWss.emit('connection', ws, request));
  } else {
    socket.destroy();
  }
});

// ─── Bridge Connections ─────────────────────────────────────────────
bridgeWss.on('connection', (ws, req) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  console.log(`[bridge] New connection from ${ip}`);

  let bridgeId = null;
  let authenticated = false;

  const authTimeout = setTimeout(() => {
    if (!authenticated) { ws.send(JSON.stringify({ type: 'error', message: 'Registration timeout' })); ws.close(); }
  }, 10000);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON' })); return;
    }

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
      const joinCode = generateJoinCode(name);

      bridges.set(bridgeId, {
        ws, bridgeId, name, joinCode,
        token: msg.token,
        operators: new Set(),
        lastHeartbeat: Date.now(),
        connectedAt: Date.now(),
        metadata: msg.metadata || {},
      });

      joinCodes.set(joinCode, bridgeId);

      ws.send(JSON.stringify({
        type: 'registered', bridgeId, joinCode,
        message: `Registered as "${name}" — Join code: ${joinCode}`,
      }));

      console.log(`[bridge] Registered: "${name}" (${bridgeId.slice(0, 8)}...) — code: ${joinCode}`);
      return;
    }

    if (!authenticated) { ws.send(JSON.stringify({ type: 'error', message: 'Not registered' })); return; }
    const bridge = bridges.get(bridgeId);
    if (!bridge) return;

    if (msg.type === 'heartbeat') {
      bridge.lastHeartbeat = Date.now();
      ws.send(JSON.stringify({ type: 'heartbeat_ack', operators: bridge.operators.size, timestamp: Date.now() }));
      return;
    }

    if (msg.type === 'response' && msg.operatorId) {
      const op = operators.get(msg.operatorId);
      if (op && op.ws.readyState === WebSocket.OPEN) {
        op.ws.send(JSON.stringify({ ...msg, type: 'response' }));
      }
      return;
    }

    if (msg.type === 'event') {
      for (const opId of bridge.operators) {
        const op = operators.get(opId);
        if (op && op.ws.readyState === WebSocket.OPEN) op.ws.send(JSON.stringify(msg));
      }
      return;
    }

    if (msg.type === 'update_metadata') {
      bridge.metadata = { ...bridge.metadata, ...msg.metadata };
      ws.send(JSON.stringify({ type: 'metadata_updated' }));
      return;
    }
  });

  ws.on('close', () => {
    if (bridgeId) {
      const bridge = bridges.get(bridgeId);
      if (bridge) {
        // Clean up join code
        if (bridge.joinCode) joinCodes.delete(bridge.joinCode);
        // Notify operators
        for (const opId of bridge.operators) {
          const op = operators.get(opId);
          if (op && op.ws.readyState === WebSocket.OPEN) {
            op.ws.send(JSON.stringify({ type: 'bridge_disconnected', message: 'Bridge has disconnected' }));
          }
        }
      }
      bridges.delete(bridgeId);
      console.log(`[bridge] Disconnected: ${bridgeId.slice(0, 8)}...`);
    }
  });

  ws.on('error', (err) => console.error(`[bridge] Error: ${err.message}`));
});

// ─── Operator Connections ───────────────────────────────────────────
operatorWss.on('connection', (ws, req) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  console.log(`[operator] New connection from ${ip}`);

  let operatorId = null;
  let targetBridgeId = null;
  let authenticated = false;

  const authTimeout = setTimeout(() => {
    if (!authenticated) { ws.send(JSON.stringify({ type: 'error', message: 'Join timeout' })); ws.close(); }
  }, 10000);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON' })); return;
    }

    // ── Join ──
    if (!authenticated && msg.type === 'join') {
      clearTimeout(authTimeout);

      // Support join by code OR by token+bridgeId
      let resolvedBridgeId = null;

      if (msg.joinCode) {
        // Join by code — no token needed, code is the auth
        resolvedBridgeId = findBridgeByCode(msg.joinCode);
        if (!resolvedBridgeId) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid or expired join code' }));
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
        ws.send(JSON.stringify({ type: 'error', message: 'Provide a join code or token' }));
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

      operators.set(operatorId, { ws, operatorId, bridgeId: targetBridgeId, name, connectedAt: Date.now() });
      targetBridge.operators.add(operatorId);

      ws.send(JSON.stringify({
        type: 'joined', operatorId, bridgeId: targetBridgeId,
        bridgeName: targetBridge.name,
        metadata: targetBridge.metadata || {},
        message: `Connected to "${targetBridge.name}"`,
      }));

      if (targetBridge.ws.readyState === WebSocket.OPEN) {
        targetBridge.ws.send(JSON.stringify({ type: 'operator_joined', operatorId, name, totalOperators: targetBridge.operators.size }));
      }

      console.log(`[operator] "${name}" joined bridge "${targetBridge.name}" ${msg.joinCode ? `(code: ${msg.joinCode})` : ''}`);
      return;
    }

    if (!authenticated) { ws.send(JSON.stringify({ type: 'error', message: 'Not joined' })); return; }

    // ── Command → bridge ──
    if (msg.type && msg.type !== 'join') {
      const bridge = bridges.get(targetBridgeId);
      if (!bridge || bridge.ws.readyState !== WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'response', id: msg.id, status: 'error', message: 'Bridge is not connected' }));
        return;
      }
      bridge.ws.send(JSON.stringify({ ...msg, operatorId }));
    }
  });

  ws.on('close', () => {
    if (operatorId) {
      operators.delete(operatorId);
      if (targetBridgeId) {
        const bridge = bridges.get(targetBridgeId);
        if (bridge) {
          bridge.operators.delete(operatorId);
          if (bridge.ws.readyState === WebSocket.OPEN) {
            bridge.ws.send(JSON.stringify({ type: 'operator_left', operatorId, totalOperators: bridge.operators.size }));
          }
        }
      }
      console.log(`[operator] Disconnected: ${operatorId.slice(0, 8)}...`);
    }
  });

  ws.on('error', (err) => console.error(`[operator] Error: ${err.message}`));
});

// ─── Heartbeat / Cleanup ────────────────────────────────────────────
setInterval(() => {
  const now = Date.now();
  for (const [id, bridge] of bridges) {
    if (now - bridge.lastHeartbeat > BRIDGE_TIMEOUT) {
      console.log(`[cleanup] Bridge "${bridge.name}" timed out, removing`);
      if (bridge.joinCode) joinCodes.delete(bridge.joinCode);
      bridge.ws.close();
      bridges.delete(id);
    }
  }
}, HEARTBEAT_INTERVAL);

// ─── Start ──────────────────────────────────────────────────────────
server.listen(PORT, () => {
  console.log(`\n  ProductionAIO Relay Server`);
  console.log(`  ─────────────────────────`);
  console.log(`  HTTP + WS listening on port ${PORT}`);
  console.log(`  Dashboard:     http://localhost:${PORT}/`);
  console.log(`  Bridge WS:     ws://localhost:${PORT}/bridge`);
  console.log(`  Operator WS:   ws://localhost:${PORT}/operate`);
  console.log(`  Join by code:  http://localhost:${PORT}/join/CODE`);
  console.log(`  API:           http://localhost:${PORT}/api/bridges`);
  console.log(`\n  RELAY_SECRET: ${RELAY_SECRET === 'changeme' ? '⚠️  DEFAULT' : '✅ custom'}\n`);
});
