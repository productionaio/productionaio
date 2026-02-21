#!/usr/bin/env node
/**
 * ProductionAIO Relay Server
 *
 * Runs on the VPS at productionaio.com. Bridges connect outbound from the
 * church network, and operators connect outbound from anywhere — the relay
 * routes commands and real-time events between them.
 *
 * Architecture:
 *   Church Bridge ──WS outbound──► Relay ◄──WS outbound── Remote Operator
 *
 * No port-forwarding required at either end.
 *
 * Endpoints:
 *   WS  /bridge   — church bridge registers here (long-lived)
 *   WS  /operate  — remote operator connects here, gets proxied to a bridge
 *   GET /          — web dashboard / status page
 *   GET /api/bridges — list registered bridges (authenticated)
 */

const http = require('http');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');

// ─── Config ─────────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT || '3100', 10);
const RELAY_SECRET = process.env.RELAY_SECRET || 'changeme';  // Admin API key
const HEARTBEAT_INTERVAL = 30000; // 30s
const BRIDGE_TIMEOUT = 90000;     // 90s no heartbeat = dead

// ─── State ──────────────────────────────────────────────────────────

/**
 * bridges: Map<bridgeId, {
 *   ws: WebSocket,           // the bridge's WS connection
 *   bridgeId: string,        // unique ID (assigned on registration)
 *   name: string,            // human-readable name (e.g. "Grace Church")
 *   token: string,           // auth token the bridge uses
 *   operators: Set<string>,  // connected operator IDs
 *   lastHeartbeat: number,
 *   connectedAt: number,
 *   metadata: object         // extra info from bridge (version, devices, etc.)
 * }>
 */
const bridges = new Map();

/**
 * operators: Map<operatorId, {
 *   ws: WebSocket,
 *   operatorId: string,
 *   bridgeId: string,        // which bridge they're connected to
 *   name: string,
 *   connectedAt: number
 * }>
 */
const operators = new Map();

// ─── Express + HTTP ─────────────────────────────────────────────────
const app = express();
app.use(express.json());

// Status page
app.get('/', (req, res) => {
  const bridgeList = [];
  for (const [id, b] of bridges) {
    bridgeList.push({
      id,
      name: b.name,
      operators: b.operators.size,
      connectedAt: b.connectedAt,
      lastHeartbeat: b.lastHeartbeat,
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
    <div class="status-row">
      <span class="label">Status</span>
      <span class="value online">Online</span>
    </div>
    <div class="status-row">
      <span class="label">Bridges Connected</span>
      <span class="value">${bridges.size}</span>
    </div>
    <div class="status-row">
      <span class="label">Operators Connected</span>
      <span class="value">${operators.size}</span>
    </div>
  </div>
  <div class="status-card bridges-list">
    <h3 style="margin-bottom: 12px;">Active Bridges</h3>
    ${bridgeList.length === 0 ? '<div class="empty">No bridges connected</div>' :
      bridgeList.map(b => `
      <div class="bridge-item">
        <div class="bridge-name">${escapeHtml(b.name)}</div>
        <div class="bridge-meta">
          ID: ${b.id.slice(0, 8)}... &bull;
          Operators: ${b.operators} &bull;
          Connected: ${new Date(b.connectedAt).toLocaleString()}
        </div>
      </div>`).join('')}
  </div>
</body>
</html>`);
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
      id,
      name: b.name,
      operators: b.operators.size,
      connectedAt: b.connectedAt,
      lastHeartbeat: b.lastHeartbeat,
      metadata: b.metadata,
    });
  }
  res.json({ bridges: list, operators: operators.size });
});

// API: get specific bridge info
app.get('/api/bridges/:id', (req, res) => {
  const auth = req.headers['x-relay-secret'] || req.query.secret;
  if (auth !== RELAY_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const bridge = bridges.get(req.params.id);
  if (!bridge) {
    return res.status(404).json({ error: 'Bridge not found' });
  }
  res.json({
    id: bridge.bridgeId,
    name: bridge.name,
    operators: bridge.operators.size,
    connectedAt: bridge.connectedAt,
    lastHeartbeat: bridge.lastHeartbeat,
    metadata: bridge.metadata,
  });
});

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ─── HTTP Server + WebSocket Servers ────────────────────────────────
const server = http.createServer(app);

// Two separate WS servers on different paths
const bridgeWss = new WebSocketServer({ noServer: true });
const operatorWss = new WebSocketServer({ noServer: true });

server.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url, `http://${request.headers.host}`);
  const pathname = url.pathname;

  if (pathname === '/bridge') {
    bridgeWss.handleUpgrade(request, socket, head, (ws) => {
      bridgeWss.emit('connection', ws, request);
    });
  } else if (pathname === '/operate') {
    operatorWss.handleUpgrade(request, socket, head, (ws) => {
      operatorWss.emit('connection', ws, request);
    });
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

  // Expect registration message within 10s
  const authTimeout = setTimeout(() => {
    if (!authenticated) {
      ws.send(JSON.stringify({ type: 'error', message: 'Registration timeout' }));
      ws.close();
    }
  }, 10000);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON' }));
      return;
    }

    // ── Registration (first message) ──
    if (!authenticated && msg.type === 'register') {
      clearTimeout(authTimeout);

      const token = msg.token;
      const name = msg.name || 'Unnamed Bridge';
      const metadata = msg.metadata || {};

      // Validate token (bridge must provide a token, relay checks it matches RELAY_SECRET
      // or we could allow per-bridge tokens — for now, use relay secret)
      if (token !== RELAY_SECRET) {
        ws.send(JSON.stringify({ type: 'error', message: 'Invalid token' }));
        ws.close();
        return;
      }

      bridgeId = uuidv4();
      authenticated = true;

      bridges.set(bridgeId, {
        ws,
        bridgeId,
        name,
        token,
        operators: new Set(),
        lastHeartbeat: Date.now(),
        connectedAt: Date.now(),
        metadata,
      });

      ws.send(JSON.stringify({
        type: 'registered',
        bridgeId,
        message: `Registered as "${name}"`,
      }));

      console.log(`[bridge] Registered: "${name}" (${bridgeId.slice(0, 8)}...)`);
      return;
    }

    if (!authenticated) {
      ws.send(JSON.stringify({ type: 'error', message: 'Not registered' }));
      return;
    }

    const bridge = bridges.get(bridgeId);
    if (!bridge) return;

    // ── Heartbeat ──
    if (msg.type === 'heartbeat') {
      bridge.lastHeartbeat = Date.now();
      ws.send(JSON.stringify({
        type: 'heartbeat_ack',
        operators: bridge.operators.size,
        timestamp: Date.now(),
      }));
      return;
    }

    // ── Response to operator command (bridge → relay → operator) ──
    if (msg.type === 'response' && msg.operatorId) {
      const operator = operators.get(msg.operatorId);
      if (operator && operator.ws.readyState === WebSocket.OPEN) {
        operator.ws.send(JSON.stringify({
          type: 'response',
          id: msg.id,
          status: msg.status,
          message: msg.message,
          ...msg,
        }));
      }
      return;
    }

    // ── Broadcast event to all connected operators ──
    if (msg.type === 'event') {
      for (const opId of bridge.operators) {
        const operator = operators.get(opId);
        if (operator && operator.ws.readyState === WebSocket.OPEN) {
          operator.ws.send(JSON.stringify(msg));
        }
      }
      return;
    }

    // ── Metadata update ──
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
        // Notify all connected operators that the bridge is gone
        for (const opId of bridge.operators) {
          const operator = operators.get(opId);
          if (operator && operator.ws.readyState === WebSocket.OPEN) {
            operator.ws.send(JSON.stringify({
              type: 'bridge_disconnected',
              message: 'Bridge has disconnected',
            }));
          }
        }
      }
      bridges.delete(bridgeId);
      console.log(`[bridge] Disconnected: ${bridgeId.slice(0, 8)}...`);
    }
  });

  ws.on('error', (err) => {
    console.error(`[bridge] Error: ${err.message}`);
  });
});

// ─── Operator Connections ───────────────────────────────────────────
operatorWss.on('connection', (ws, req) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  console.log(`[operator] New connection from ${ip}`);

  let operatorId = null;
  let targetBridgeId = null;
  let authenticated = false;

  // Expect join message within 10s
  const authTimeout = setTimeout(() => {
    if (!authenticated) {
      ws.send(JSON.stringify({ type: 'error', message: 'Join timeout' }));
      ws.close();
    }
  }, 10000);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON' }));
      return;
    }

    // ── Join (first message) ──
    if (!authenticated && msg.type === 'join') {
      clearTimeout(authTimeout);

      const requestedBridgeId = msg.bridgeId;
      const token = msg.token;
      const name = msg.name || 'Unnamed Operator';

      // Validate token
      if (token !== RELAY_SECRET) {
        ws.send(JSON.stringify({ type: 'error', message: 'Invalid token' }));
        ws.close();
        return;
      }

      // Find the bridge
      const bridge = bridges.get(requestedBridgeId);
      if (!bridge) {
        // If no bridge ID specified, try to find any available bridge
        if (!requestedBridgeId && bridges.size === 1) {
          targetBridgeId = bridges.keys().next().value;
        } else {
          // Send available bridges list
          const available = [];
          for (const [id, b] of bridges) {
            available.push({ id, name: b.name, operators: b.operators.size });
          }
          ws.send(JSON.stringify({
            type: 'bridge_list',
            bridges: available,
            message: requestedBridgeId
              ? 'Requested bridge not found'
              : 'Choose a bridge to connect to',
          }));
          // Don't close — let them send another join with a bridge ID
          return;
        }
      } else {
        targetBridgeId = requestedBridgeId;
      }

      const targetBridge = bridges.get(targetBridgeId);
      if (!targetBridge) {
        ws.send(JSON.stringify({ type: 'error', message: 'No bridges available' }));
        ws.close();
        return;
      }

      operatorId = uuidv4();
      authenticated = true;

      operators.set(operatorId, {
        ws,
        operatorId,
        bridgeId: targetBridgeId,
        name,
        connectedAt: Date.now(),
      });

      targetBridge.operators.add(operatorId);

      ws.send(JSON.stringify({
        type: 'joined',
        operatorId,
        bridgeId: targetBridgeId,
        bridgeName: targetBridge.name,
        message: `Connected to "${targetBridge.name}"`,
      }));

      // Notify bridge that an operator joined
      if (targetBridge.ws.readyState === WebSocket.OPEN) {
        targetBridge.ws.send(JSON.stringify({
          type: 'operator_joined',
          operatorId,
          name,
          totalOperators: targetBridge.operators.size,
        }));
      }

      console.log(`[operator] "${name}" joined bridge "${targetBridge.name}"`);
      return;
    }

    if (!authenticated) {
      ws.send(JSON.stringify({ type: 'error', message: 'Not joined' }));
      return;
    }

    // ── Command from operator → relay → bridge ──
    if (msg.type && msg.type !== 'join') {
      const bridge = bridges.get(targetBridgeId);
      if (!bridge || bridge.ws.readyState !== WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'response',
          id: msg.id,
          status: 'error',
          message: 'Bridge is not connected',
        }));
        return;
      }

      // Forward to bridge with operator ID for response routing
      bridge.ws.send(JSON.stringify({
        ...msg,
        operatorId,
      }));
      return;
    }
  });

  ws.on('close', () => {
    if (operatorId) {
      operators.delete(operatorId);
      if (targetBridgeId) {
        const bridge = bridges.get(targetBridgeId);
        if (bridge) {
          bridge.operators.delete(operatorId);
          // Notify bridge
          if (bridge.ws.readyState === WebSocket.OPEN) {
            bridge.ws.send(JSON.stringify({
              type: 'operator_left',
              operatorId,
              totalOperators: bridge.operators.size,
            }));
          }
        }
      }
      console.log(`[operator] Disconnected: ${operatorId.slice(0, 8)}...`);
    }
  });

  ws.on('error', (err) => {
    console.error(`[operator] Error: ${err.message}`);
  });
});

// ─── Heartbeat / Cleanup ────────────────────────────────────────────
setInterval(() => {
  const now = Date.now();
  for (const [id, bridge] of bridges) {
    if (now - bridge.lastHeartbeat > BRIDGE_TIMEOUT) {
      console.log(`[cleanup] Bridge "${bridge.name}" timed out, removing`);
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
  console.log(`  Dashboard:  http://localhost:${PORT}/`);
  console.log(`  Bridge WS:  ws://localhost:${PORT}/bridge`);
  console.log(`  Operator WS: ws://localhost:${PORT}/operate`);
  console.log(`  API:        http://localhost:${PORT}/api/bridges`);
  console.log(`\n  Set RELAY_SECRET env var for production (current: ${RELAY_SECRET === 'changeme' ? '⚠️  DEFAULT' : '✅ custom'})\n`);
});
