'use strict';
/**
 * Regression tests for the operator-join auth hole and the endpoints around it.
 *
 * Background — what these tests exist to stop coming back:
 *   The `join` handler used to branch on joinCode / persistentId / token and
 *   only check RELAY_SECRET inside the `token` branch. An attacker could read
 *   a persistentId off the then-public GET /api/known-bridges and send
 *   {type:'join', persistentId:'…'} to take full command control of a live
 *   church rig. All three shapes must now require the secret.
 *
 * These are black-box tests: they boot the real server.js as a child process
 * on an ephemeral port with a known RELAY_SECRET, then drive it over real HTTP
 * and real WebSockets. No mocks, so the assertions cover the actual wiring.
 *
 * Run: cd relay && npm test
 * Questions: admin@productionaio.com
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const WebSocket = require('ws');
const { mintTurnCredential, clampTtl, sanitizeLabel } = require('../lib/turn');

const SECRET = 'a'.repeat(64);          // stand-in RELAY_SECRET
const TURN_SECRET = 'turn-test-secret';
const PORT = 34117;                     // fixed high port for the test relay
const BASE = `http://127.0.0.1:${PORT}`;

let child;
let tmpDir;

// ─── Harness ────────────────────────────────────────────────────────

function waitForListening(proc) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('relay did not start in 10s')), 10000);
    const onData = (buf) => {
      if (buf.toString().includes('HTTP + WS listening')) {
        clearTimeout(timer);
        proc.stdout.off('data', onData);
        // Give the listener a beat to actually accept connections.
        setTimeout(resolve, 150);
      }
    };
    proc.stdout.on('data', onData);
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`relay exited early (${code})`)); });
  });
}

before(async () => {
  // The server writes bridge-registry.json next to server.js. Point it at a
  // throwaway path so the tests never touch the real registry.
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paio-relay-test-'));

  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      RELAY_SECRET: SECRET,
      TURN_STATIC_AUTH_SECRET: TURN_SECRET,
      TURN_TTL_SECONDS: '21600',
      RELAY_REGISTRY_PATH: path.join(tmpDir, 'bridge-registry.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', () => {});  // swallow; failures surface as assertion errors
  await waitForListening(child);
});

after(() => {
  if (child && !child.killed) child.kill('SIGKILL');
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

/** Open /operate, send one join frame, resolve with the first reply. */
function joinOperator(joinMsg, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/operate`);
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('join timed out')); }, timeoutMs);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'join', ...joinMsg })));
    ws.on('message', (raw) => {
      clearTimeout(timer);
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch (e) { return reject(e); }
      ws.close();
      resolve(msg);
    });
    ws.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

/** Register a bridge and keep the socket open; resolves with the registered frame. */
function registerBridge({ token = SECRET, name = 'Test Sanctuary', persistentId } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/bridge`);
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('register timed out')); }, 5000);
    ws.on('open', () => ws.send(JSON.stringify({
      type: 'register', token, name, persistent_id: persistentId,
    })));
    ws.on('message', (raw) => {
      clearTimeout(timer);
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch (e) { return reject(e); }
      resolve({ ws, msg });
    });
    ws.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

// ─── The three join-path bugs ───────────────────────────────────────

test('join by persistentId WITHOUT a token is rejected', async () => {
  const { ws, msg } = await registerBridge({ persistentId: 'pid-regression-1' });
  assert.equal(msg.type, 'registered', 'bridge should register with a valid token');

  const reply = await joinOperator({ persistentId: 'pid-regression-1' });
  assert.equal(reply.type, 'error');
  assert.equal(reply.message, 'Invalid credentials');
  ws.close();
});

test('join by joinCode WITHOUT a token is rejected', async () => {
  const { ws, msg } = await registerBridge({ persistentId: 'pid-regression-2' });
  assert.equal(msg.type, 'registered');
  assert.ok(msg.joinCode, 'registration should return a join code');

  const reply = await joinOperator({ joinCode: msg.joinCode });
  assert.equal(reply.type, 'error');
  assert.equal(reply.message, 'Invalid credentials');
  ws.close();
});

test('join with a WRONG token is rejected', async () => {
  const { ws, msg } = await registerBridge({ persistentId: 'pid-regression-3' });
  const reply = await joinOperator({ joinCode: msg.joinCode, token: 'b'.repeat(64) });
  assert.equal(reply.type, 'error');
  assert.equal(reply.message, 'Invalid credentials');
  ws.close();
});

test('join with no target and no token is rejected', async () => {
  const reply = await joinOperator({});
  assert.equal(reply.type, 'error');
  assert.equal(reply.message, 'Invalid credentials');
});

test('rejection message does not distinguish missing from wrong token', async () => {
  const { ws, msg } = await registerBridge({ persistentId: 'pid-regression-4' });
  const missing = await joinOperator({ persistentId: 'pid-regression-4' });
  const wrong = await joinOperator({ persistentId: 'pid-regression-4', token: 'c'.repeat(64) });
  assert.equal(missing.message, wrong.message,
    'a prober must not be able to tell a missing token from a wrong one');
  ws.close();
});

test('a token that is a PREFIX of the secret is rejected', async () => {
  const { ws, msg } = await registerBridge({ persistentId: 'pid-regression-5' });
  const reply = await joinOperator({ joinCode: msg.joinCode, token: SECRET.slice(0, 10) });
  assert.equal(reply.type, 'error');
  assert.equal(reply.message, 'Invalid credentials');
  ws.close();
});

// ─── The happy paths still work ─────────────────────────────────────

test('join by joinCode WITH the token succeeds', async () => {
  const { ws, msg } = await registerBridge({ persistentId: 'pid-ok-1', name: 'Good Church' });
  const reply = await joinOperator({ joinCode: msg.joinCode, token: SECRET, name: 'Operator' });
  assert.equal(reply.type, 'joined');
  assert.equal(reply.bridgeName, 'Good Church');
  ws.close();
});

test('join by persistentId WITH the token succeeds', async () => {
  const { ws } = await registerBridge({ persistentId: 'pid-ok-2', name: 'Second Church' });
  const reply = await joinOperator({ persistentId: 'pid-ok-2', token: SECRET, name: 'Operator' });
  assert.equal(reply.type, 'joined');
  assert.equal(reply.bridgeName, 'Second Church');
  ws.close();
});

test('bridge registration with a bad token still fails', async () => {
  const { ws, msg } = await registerBridge({ token: 'nope', persistentId: 'pid-bad' });
  assert.equal(msg.type, 'error');
  ws.close();
});

// ─── /api/known-bridges ─────────────────────────────────────────────

test('GET /api/known-bridges without auth returns 401', async () => {
  const res = await fetch(`${BASE}/api/known-bridges`);
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.error, 'Unauthorized');
  assert.equal(body.bridges, undefined, 'must not leak the bridge list in the 401 body');
});

test('GET /api/known-bridges with a wrong bearer returns 401', async () => {
  const res = await fetch(`${BASE}/api/known-bridges`, {
    headers: { Authorization: `Bearer ${'z'.repeat(64)}` },
  });
  assert.equal(res.status, 401);
});

test('GET /api/known-bridges with the bearer token returns 200', async () => {
  const { ws } = await registerBridge({ persistentId: 'pid-listed', name: 'Listed Church' });
  const res = await fetch(`${BASE}/api/known-bridges`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.bridges));
  ws.close();
});

test('GET /api/known-bridges still accepts the legacy x-relay-secret header', async () => {
  const res = await fetch(`${BASE}/api/known-bridges`, { headers: { 'x-relay-secret': SECRET } });
  assert.equal(res.status, 200);
});

test('GET /api/bridges without auth returns 401', async () => {
  const res = await fetch(`${BASE}/api/bridges`);
  assert.equal(res.status, 401);
});

// ─── /api/turn-credentials ──────────────────────────────────────────

test('POST /api/turn-credentials without auth returns 401', async () => {
  const res = await fetch(`${BASE}/api/turn-credentials`, { method: 'POST' });
  assert.equal(res.status, 401);
});

test('POST /api/turn-credentials returns a verifiable HMAC credential', async () => {
  const res = await fetch(`${BASE}/api/turn-credentials`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'operator' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();

  // username is "<unix-expiry>:<label>" per the coturn REST spec
  const [expiryStr, label] = body.username.split(':');
  const expiry = Number(expiryStr);
  assert.ok(Number.isFinite(expiry), 'username must start with a unix expiry');
  assert.equal(label, 'operator');
  assert.equal(body.ttl, 21600, 'default TTL is 6 hours');
  assert.equal(expiry, body.expiresAt);

  // Recompute the HMAC the way coturn will, and require an exact match.
  const expected = crypto.createHmac('sha1', TURN_SECRET).update(body.username).digest('base64');
  assert.equal(body.credential, expected, 'credential must be base64(HMAC-SHA1(secret, username))');

  // The expiry must actually be ~6h out, not a constant.
  const now = Math.floor(Date.now() / 1000);
  assert.ok(expiry > now + 21000 && expiry <= now + 21601, `expiry ${expiry} not ~6h from now`);

  // Shape the client can hand straight to RTCPeerConnection.
  assert.ok(Array.isArray(body.iceServers) && body.iceServers.length === 1);
  assert.equal(body.iceServers[0].username, body.username);
  assert.equal(body.iceServers[0].credential, body.credential);
  assert.ok(body.iceServers[0].urls.every(u => u.startsWith('turn:')));
});

test('POST /api/turn-credentials never returns the static auth secret', async () => {
  const res = await fetch(`${BASE}/api/turn-credentials`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  const text = await res.text();
  assert.ok(!text.includes(TURN_SECRET), 'response body must not contain the TURN static secret');
  assert.ok(!text.includes(SECRET), 'response body must not contain RELAY_SECRET');
});

test('a caller-supplied TTL is honoured but clamped', async () => {
  const res = await fetch(`${BASE}/api/turn-credentials`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl: 999999999 }),
  });
  const body = await res.json();
  assert.equal(body.ttl, 24 * 60 * 60, 'TTL over 24h clamps to 24h');
});

// ─── lib/turn.js units ──────────────────────────────────────────────

test('mintTurnCredential matches the coturn REST format exactly', () => {
  const out = mintTurnCredential({ secret: 'shhh', ttlSeconds: 3600, label: 'ops', now: 1_700_000_000 });
  assert.equal(out.username, '1700003600:ops');
  assert.equal(out.expiresAt, 1_700_003_600);
  assert.equal(out.ttl, 3600);
  assert.equal(out.credential,
    crypto.createHmac('sha1', 'shhh').update('1700003600:ops').digest('base64'));
});

test('mintTurnCredential omits the label separator when there is no label', () => {
  const out = mintTurnCredential({ secret: 'shhh', ttlSeconds: 60, now: 1_700_000_000 });
  assert.equal(out.username, '1700000060');
  assert.ok(!out.username.includes(':'));
});

test('mintTurnCredential refuses to run without a secret', () => {
  assert.throws(() => mintTurnCredential({ secret: '' }), /not configured/);
  assert.throws(() => mintTurnCredential({}), /not configured/);
});

test('label sanitization strips separators that would corrupt the username', () => {
  assert.equal(sanitizeLabel('ops:injected'), 'opsinjected');
  assert.equal(sanitizeLabel('a b/c'), 'abc');
  assert.equal(sanitizeLabel(null), '');
  assert.equal(sanitizeLabel('x'.repeat(100)).length, 48);
});

test('clampTtl bounds and defaults', () => {
  assert.equal(clampTtl(undefined), 21600);
  assert.equal(clampTtl(0), 21600);
  assert.equal(clampTtl('nonsense'), 21600);
  assert.equal(clampTtl(5), 60);
  assert.equal(clampTtl(999999), 86400);
  assert.equal(clampTtl(3600), 3600);
});
