'use strict';
/**
 * Direct bridge client (main.js connectRemoteBridge) must fail closed.
 *
 * The bridge runs every backend command for whoever authenticates, so the
 * desktop client has no "no token" mode: it refuses to dial without a token,
 * refuses to tear down the local backend on bad input, and only treats the
 * socket as live after an explicit auth_ok from the bridge.
 *
 * Run: node --test tests/direct-bridge-client.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const start = main.indexOf('function connectRemoteBridge(url, authToken) {');
const end = main.indexOf('\nfunction disconnectRemoteBridge()', start);
assert.ok(start > 0 && end > start, 'connectRemoteBridge not found in main.js');
const source = main.slice(start, end);

function harness() {
  const sockets = [];
  class FakeSocket extends EventEmitter {
    constructor(url) { super(); this.url = url; this.sent = []; this.closed = false; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; }
  }
  const killed = [];
  const ctx = {
    WebSocket: FakeSocket,
    remoteBridgeMode: false,
    remoteBridgeSocket: null,
    remotePendingRequests: new Map(),
    pythonProcess: { kill: (sig) => killed.push(sig) },
    zmqSocket: null,
    mainWindow: null,
    safeLog: () => {},
    stopBackendEventStream: () => {},
    forwardBackendEvent: () => {},
    startPythonBackend: () => {},
    setTimeout: () => 0, // never fire the 10s connect timeout in tests
  };
  vm.runInNewContext(source + '\nthis.connectRemoteBridge = connectRemoteBridge;', ctx);
  const msg = (sock, obj) => sock.emit('message', Buffer.from(JSON.stringify(obj)));
  return { ctx, sockets, killed, msg };
}

// Results built inside the vm context carry its prototypes; compare plain data.
const plain = (v) => structuredClone(v);

test('missing or blank token is rejected before touching the local backend', async () => {
  for (const token of [undefined, null, '', '   ', 42]) {
    const h = harness();
    await assert.rejects(h.ctx.connectRemoteBridge('ws://100.64.0.5:8765', token), /token required/i);
    assert.equal(h.sockets.length, 0, 'must not dial');
    assert.equal(h.killed.length, 0, 'must not kill the local backend');
    assert.equal(h.ctx.remoteBridgeMode, false);
  }
});

test('non-websocket address is rejected before touching the local backend', async () => {
  for (const url of [undefined, '', '100.64.0.5:8765', 'http://100.64.0.5:8765', 'ws://']) {
    const h = harness();
    await assert.rejects(h.ctx.connectRemoteBridge(url, 'secret'), /ws:\/\/ or wss:\/\//);
    assert.equal(h.sockets.length, 0);
    assert.equal(h.killed.length, 0);
  }
});

test('always sends the token on open and connects only after auth_ok', async () => {
  const h = harness();
  const p = h.ctx.connectRemoteBridge('  ws://booth.tailnet:8765 ', ' secret ');
  const sock = h.sockets[0];
  assert.equal(sock.url, 'ws://booth.tailnet:8765');
  sock.emit('open');
  assert.deepEqual(sock.sent, [{ token: 'secret' }]);
  h.msg(sock, { type: 'auth_ok' });
  h.msg(sock, { type: 'connected', message: 'ok', clients: 1 });
  assert.deepEqual(plain(await p), {
    status: 'ok', remote: true, bridgeName: null, hasProject: undefined, projectName: null, metadata: {},
  });
});

test('passes the booth welcome through, dropping wrongly typed fields', async () => {
  const h = harness();
  const p = h.ctx.connectRemoteBridge('ws://booth.tailnet:8765', 'secret');
  const sock = h.sockets[0];
  sock.emit('open');
  h.msg(sock, { type: 'auth_ok' });
  h.msg(sock, {
    type: 'connected', clients: 1, bridgeName: 'Booth-Mac', hasProject: true,
    projectName: 'Sunday', metadata: { atem_ip: '10.0.0.5', cameras: [] },
  });
  assert.deepEqual(plain(await p), {
    status: 'ok', remote: true, bridgeName: 'Booth-Mac', hasProject: true,
    projectName: 'Sunday', metadata: { atem_ip: '10.0.0.5', cameras: [] },
  });

  const h2 = harness();
  const p2 = h2.ctx.connectRemoteBridge('ws://booth.tailnet:8765', 'secret');
  const sock2 = h2.sockets[0];
  sock2.emit('open');
  h2.msg(sock2, { type: 'auth_ok' });
  h2.msg(sock2, { type: 'connected', bridgeName: 7, hasProject: 'yes', projectName: {}, metadata: 'x' });
  assert.deepEqual(plain(await p2), {
    status: 'ok', remote: true, bridgeName: null, hasProject: undefined, projectName: null, metadata: {},
  });
});

test('a bridge that skips auth_ok is refused and closed', async () => {
  const h = harness();
  const p = h.ctx.connectRemoteBridge('ws://booth.tailnet:8765', 'secret');
  const sock = h.sockets[0];
  sock.emit('open');
  h.msg(sock, { type: 'connected', message: 'ok', clients: 1 });
  await assert.rejects(p, /did not authenticate/);
  assert.equal(sock.closed, true);
});

test('auth error from the bridge rejects the connect', async () => {
  const h = harness();
  const p = h.ctx.connectRemoteBridge('ws://booth.tailnet:8765', 'wrong');
  const sock = h.sockets[0];
  sock.emit('open');
  h.msg(sock, { type: 'error', message: 'Authentication failed' });
  await assert.rejects(p, /Authentication failed/);
});
