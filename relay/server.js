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
 *   WS  /bridge       — church bridge registers here (long-lived)
 *   WS  /operate      — remote operator connects here, gets proxied to a bridge
 *   GET /             — public splash page (no connection details)
 *   GET /dashboard    — admin dashboard (requires ?secret=RELAY_SECRET)
 *   GET /join/:code   — join page for operators (shows code + instructions)
 *   GET /api/bridges  — list registered bridges (requires x-relay-secret header)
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
// Generates fully random codes like "XKPT-M7WN" — easy to read aloud
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1 (avoid ambiguity)

function generateJoinCode() {
  let a = '', b = '';
  for (let i = 0; i < 4; i++) {
    a += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    b += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return `${a}-${b}`;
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
const path = require('path');
const app = express();
app.use(express.json());

// Serve the web-based operator client at /operator
// In dev: web-operator/ is a sibling to relay/ in the repo
// In prod: web-operator/ is copied alongside server.js in /opt/productionaio-relay/
const webOperatorPath = require('fs').existsSync(path.join(__dirname, 'web-operator'))
  ? path.join(__dirname, 'web-operator')           // prod (deployed)
  : path.join(__dirname, '..', 'web-operator');     // dev (repo structure)
app.use('/operator', express.static(webOperatorPath));

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Dashboard
// ─── Public splash page — no connection details exposed ───────────
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ProductionAIO</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
           background: #050508; color: #e0e0e0; min-height: 100vh;
           display: flex; flex-direction: column; align-items: center; justify-content: center; }
    .splash { text-align: center; max-width: 600px; padding: 40px 20px; }
    .logo { width: 72px; height: 72px; margin: 0 auto 24px; border-radius: 18px;
            background: linear-gradient(135deg, #0077cc, #8b5cf6); display: flex;
            align-items: center; justify-content: center; }
    .logo svg { color: #fff; }
    h1 { font-size: 2.4rem; font-weight: 700; margin-bottom: 12px;
         background: linear-gradient(135deg, #00aaff, #8b5cf6);
         -webkit-background-clip: text; -webkit-text-fill-color: transparent; }
    .tagline { font-size: 1.15rem; color: #888; line-height: 1.5; margin-bottom: 32px; }
    .badge { display: inline-block; padding: 6px 16px; border-radius: 20px;
             background: rgba(139, 92, 246, 0.1); border: 1px solid rgba(139, 92, 246, 0.2);
             color: #8b5cf6; font-size: 0.8rem; font-weight: 600; letter-spacing: 0.05em; }
  </style>
</head>
<body>
  <div class="splash">
    <div class="logo">
      <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="10" />
        <polygon points="10,8 16,12 10,16" fill="currentColor" stroke="none" />
      </svg>
    </div>
    <h1>ProductionAIO</h1>
    <p class="tagline">The future of production is here.</p>
    <span class="badge">Relay Online</span>
  </div>
</body>
</html>`);
});

// ─── Dashboard — requires RELAY_SECRET to access ─────────────────
app.get('/dashboard', (req, res) => {
  const auth = req.query.secret || req.headers['x-relay-secret'];
  if (auth !== RELAY_SECRET) {
    return res.status(401).send(`<!DOCTYPE html>
<html><head><title>Unauthorized</title>
<style>body{font-family:sans-serif;background:#050508;color:#e0e0e0;display:flex;align-items:center;justify-content:center;height:100vh;}
.box{text-align:center;}.box h2{color:#ef4444;margin-bottom:8px;}.box p{color:#888;}</style></head>
<body><div class="box"><h2>Unauthorized</h2><p>Access the dashboard with ?secret=YOUR_RELAY_SECRET</p></div></body></html>`);
  }

  const bridgeList = [];
  for (const [id, b] of bridges) {
    bridgeList.push({
      id, name: b.name, joinCode: b.joinCode,
      operators: b.operators.size, connectedAt: b.connectedAt,
      hasProject: b.hasProject || false, projectName: b.projectName || '',
    });
  }
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Dashboard — ProductionAIO</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
           background: #050508; color: #e0e0e0; min-height: 100vh; padding: 40px 20px; }
    .container { max-width: 700px; margin: 0 auto; }
    h1 { font-size: 1.5rem; margin-bottom: 4px; }
    .subtitle { color: #888; font-size: 0.9rem; margin-bottom: 24px; }
    .card { background: #0a0a0e; border: 1px solid rgba(255,255,255,0.06); border-radius: 10px;
            padding: 20px 24px; margin-bottom: 16px; }
    .stat-row { display: flex; justify-content: space-between; padding: 6px 0;
                border-bottom: 1px solid rgba(255,255,255,0.04); font-size: 0.9rem; }
    .stat-row:last-child { border-bottom: none; }
    .label { color: #606878; }
    .value { font-weight: 600; }
    .online { color: #22c55e; }
    h3 { margin-bottom: 12px; font-size: 1rem; }
    .bridge-item { background: #131317; border-radius: 8px; padding: 14px 18px;
                   margin-bottom: 8px; border-left: 3px solid #8b5cf6; }
    .bridge-name { font-weight: 600; }
    .bridge-code { font-family: monospace; color: #8b5cf6; background: rgba(139,92,246,0.1);
                   padding: 2px 8px; border-radius: 4px; letter-spacing: 1.5px; font-size: 0.9rem; }
    .bridge-meta { color: #606878; font-size: 0.8rem; margin-top: 4px; }
    .empty { color: #555; font-style: italic; text-align: center; padding: 16px; }
  </style>
</head>
<body>
  <div class="container">
    <h1>ProductionAIO Dashboard</h1>
    <p class="subtitle">Relay server status — bridge.productionaio.com</p>
    <div class="card">
      <div class="stat-row"><span class="label">Status</span><span class="value online">Online</span></div>
      <div class="stat-row"><span class="label">Bridges</span><span class="value">${bridges.size}</span></div>
      <div class="stat-row"><span class="label">Operators</span><span class="value">${operators.size}</span></div>
    </div>
    <div class="card">
      <h3>Active Bridges</h3>
      ${bridgeList.length === 0 ? '<div class="empty">No bridges connected</div>' :
        bridgeList.map(b => `
        <div class="bridge-item">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span class="bridge-name">${esc(b.name)}</span>
            <span class="bridge-code">${esc(b.joinCode)}</span>
          </div>
          <div class="bridge-meta">
            ${b.operators} operator${b.operators !== 1 ? 's' : ''} &bull;
            ${b.hasProject ? 'Project: ' + esc(b.projectName || 'Yes') : 'No project'} &bull;
            Since ${new Date(b.connectedAt).toLocaleString()}
          </div>
        </div>`).join('')}
    </div>
  </div>
</body>
</html>`);
});

// Join page — minimal, no bridge details exposed
app.get('/join/:code', (req, res) => {
  const code = req.params.code.toUpperCase().trim();
  const bridgeId = findBridgeByCode(code);
  const found = !!bridgeId;

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Join — ProductionAIO</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
           background: #050508; color: #e0e0e0; min-height: 100vh;
           display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 40px 20px; }
    h1 { font-size: 1.8rem; margin-bottom: 16px; }
    .code { font-family: monospace; font-size: 1.8rem; color: #8b5cf6;
            background: rgba(139,92,246,0.1); padding: 8px 20px; border-radius: 8px;
            letter-spacing: 3px; margin-bottom: 16px; border: 1px solid rgba(139,92,246,0.2); }
    .status { font-size: 0.95rem; margin-bottom: 24px; }
    .ok { color: #22c55e; }
    .nope { color: #ef4444; }
    .hint { background: #0a0a0e; border: 1px solid rgba(255,255,255,0.06); border-radius: 10px;
            padding: 20px; max-width: 420px; text-align: left; }
    .hint li { margin: 6px 0; color: #888; font-size: 0.9rem; }
    .hint strong { color: #c0c8d8; }
  </style>
</head>
<body>
  <h1>ProductionAIO</h1>
  <div class="code">${esc(code)}</div>
  ${found
    ? '<div class="status ok">Bridge is online</div>'
    : '<div class="status nope">Bridge not found or offline</div>'}
  <div class="hint">
    <ol>
      <li><a href="/operator/?code=${esc(code)}" style="color:#8b5cf6;text-decoration:none;font-weight:600;">Open Web Operator</a> (control from your browser)</li>
      <li>Or open the <strong>ProductionAIO</strong> desktop app</li>
      <li>Select <strong>Operator</strong></li>
      <li>Enter join code: <strong>${esc(code)}</strong></li>
      <li>Click <strong>Connect</strong></li>
    </ol>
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
      const joinCode = generateJoinCode();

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
      // Include operator list so bridge can sync state
      const operatorList = [];
      for (const opId of bridge.operators) {
        const op = operators.get(opId);
        if (op) operatorList.push({ operatorId: opId, name: op.name });
      }
      ws.send(JSON.stringify({
        type: 'heartbeat_ack',
        operators: bridge.operators.size,
        operatorList,
        hasProject: bridge.hasProject || false,
        timestamp: Date.now(),
      }));
      return;
    }

    // Bridge reports its project state (called after CONNECT_CHURCH succeeds)
    if (msg.type === 'update_project_state') {
      bridge.hasProject = !!msg.hasProject;
      bridge.projectName = msg.projectName || '';
      return;
    }

    // Relay ping/pong — lightweight latency measurement (operator ↔ bridge)
    if (msg.type === 'relay_pong' && msg.operatorId) {
      const op = operators.get(msg.operatorId);
      if (op && op.ws.readyState === WebSocket.OPEN) {
        op.ws.send(JSON.stringify(msg));
      }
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
        hasProject: targetBridge.hasProject || false,
        projectName: targetBridge.projectName || '',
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
      // Capture name before deleting the record
      const opRecord = operators.get(operatorId);
      const opName = opRecord?.name || 'Unknown';
      operators.delete(operatorId);
      if (targetBridgeId) {
        const bridge = bridges.get(targetBridgeId);
        if (bridge) {
          bridge.operators.delete(operatorId);
          if (bridge.ws.readyState === WebSocket.OPEN) {
            bridge.ws.send(JSON.stringify({
              type: 'operator_left', operatorId, name: opName,
              totalOperators: bridge.operators.size,
            }));
          }
        }
      }
      console.log(`[operator] "${opName}" disconnected (${operatorId.slice(0, 8)}...)`);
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
  console.log(`  Web Operator:  http://localhost:${PORT}/operator/`);
  console.log(`  API:           http://localhost:${PORT}/api/bridges`);
  console.log(`\n  RELAY_SECRET: ${RELAY_SECRET === 'changeme' ? '⚠️  DEFAULT' : '✅ custom'}\n`);
});
