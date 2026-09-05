'use strict';
/**
 * Relay session tokens (Phase 1) — end-to-end.
 *
 * These boot the real server.js as a child process with a throwaway RSA
 * keypair and a known RELAY_SECRET, then drive it over real WebSockets. No
 * mocks: the assertions cover the actual wiring between lib/jwt.js,
 * lib/auth.js, lib/scopes.js and the register/join handlers, which is where a
 * scope check quietly not running would otherwise hide.
 *
 * What must not regress:
 *   • a JWT operator joins a bridge tagged for their own tenant
 *   • a JWT operator CANNOT join a bridge tagged for another tenant
 *   • an expired JWT is refused
 *   • an admin JWT crosses tenants
 *   • a volunteer JWT (no bridge:join) is refused
 *   • the LEGACY shared secret still works, on both register and join —
 *     v1.4.20 is live on customer machines and auto-update is not instant
 *   • every failure looks identical on the wire
 *
 * Revocation is exercised as a unit in lib/denylist.js's own assertions rather
 * than here; wiring a real Redis into CI to test a code path that is documented
 * as fail-open would buy less than it costs.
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

const relayJwt = require('../lib/jwt');
const scopes = require('../lib/scopes');
const { makeAuthenticator } = require('../lib/auth');
const { makeDenylist } = require('../lib/denylist');

const SECRET = 'b'.repeat(64);
const PORT = 34119;                      // distinct from relay-auth.test.js
const WS_BASE = `ws://127.0.0.1:${PORT}`;

let child;
let tmpDir;
let keyDir;
let privateKey;

// ─── Token minting (stands in for the website) ──────────────────────────────
// Deliberately a hand-rolled signer rather than an import of the website's
// lib/relay-jwt.js: the two repos deploy independently, and a test that shares
// the minting code with the verifier cannot catch them drifting apart.

function b64url(x) {
  return Buffer.from(x).toString('base64url');
}

function mint(overrides = {}, opts = {}) {
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  const payload = {
    iss: 'https://productionaio.com',
    aud: 'bridge.productionaio.com',
    sub: 'user_test',
    tenant: 'church_alpha',
    role: 'operator',
    scope: ['bridge:register', 'bridge:join', 'bridge:view'],
    bridges: ['*'],
    jti: crypto.randomUUID(),
    iat: now,
    exp: now + 900,
    ...overrides,
  };
  const header = { alg: 'RS256', typ: 'JWT', kid: opts.kid ?? currentKid() };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const key = opts.key || privateKey;
  const sig = crypto.createSign('RSA-SHA256').update(signingInput).sign(key);
  return `${signingInput}.${b64url(sig)}`;
}

function currentKid() {
  return relayJwt.computeKid(crypto.createPublicKey(privateKey));
}

// ─── Harness ────────────────────────────────────────────────────────────────

function waitForListening(proc) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('relay did not start in 10s')), 10000);
    const onData = (buf) => {
      if (buf.toString().includes('HTTP + WS listening')) {
        clearTimeout(timer);
        proc.stdout.off('data', onData);
        setTimeout(resolve, 150);
      }
    };
    proc.stdout.on('data', onData);
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`relay exited early (${code})`)); });
  });
}

/** Open a socket, send one frame, resolve on the first frame back. */
function exchange(pathname, frame, { keepOpen = false } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}${pathname}`);
    const timer = setTimeout(() => { ws.close(); reject(new Error('no reply in 5s')); }, 5000);
    ws.on('open', () => ws.send(JSON.stringify(frame)));
    ws.on('message', (raw) => {
      clearTimeout(timer);
      const msg = JSON.parse(raw.toString());
      if (keepOpen) resolve({ msg, ws });
      else { ws.close(); resolve({ msg, ws: null }); }
    });
    ws.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

function nextMessage(ws, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no reply in time')), timeoutMs);
    ws.once('message', (raw) => { clearTimeout(timer); resolve(JSON.parse(raw.toString())); });
    ws.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

/** Register a bridge and keep it connected for the length of a test. */
async function openBridge(token, { name = 'Test Bridge', persistentId } = {}) {
  const { msg, ws } = await exchange('/bridge', {
    type: 'register', token, name, persistent_id: persistentId,
  }, { keepOpen: true });
  return { msg, ws };
}

const openSockets = [];
function track(ws) { if (ws) openSockets.push(ws); return ws; }

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paio-relay-jwt-'));
  keyDir = path.join(tmpDir, 'keys');
  fs.mkdirSync(keyDir);

  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  privateKey = pair.privateKey;
  fs.writeFileSync(
    path.join(keyDir, 'relay-jwt.pub.pem'),
    pair.publicKey.export({ type: 'spki', format: 'pem' }),
  );

  // The unit-level assertions below verify through the same module the server
  // uses, so point it at the same directory.
  process.env.RELAY_JWT_PUBLIC_KEY_DIR = keyDir;
  relayJwt.loadKeys();

  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      RELAY_SECRET: SECRET,
      RELAY_JWT_PUBLIC_KEY_DIR: keyDir,
      RELAY_REGISTRY_PATH: path.join(tmpDir, 'bridge-registry.json'),
      REDIS_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', () => {});
  await waitForListening(child);
});

after(() => {
  for (const ws of openSockets) { try { ws.close(); } catch { /* already gone */ } }
  if (child && !child.killed) child.kill('SIGKILL');
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

// ─── Bridge registration ────────────────────────────────────────────────────

test('a JWT with bridge:register registers a bridge', async () => {
  const { msg, ws } = await openBridge(mint({ tenant: 'church_alpha' }), { name: 'Alpha Sanctuary' });
  track(ws);
  assert.equal(msg.type, 'registered');
  assert.match(msg.joinCode, /^[A-Z2-9]{4}-[A-Z2-9]{4,6}$/);
});

test('the LEGACY shared secret still registers a bridge', async () => {
  // The whole point of the parallel run: v1.4.20 is on customer machines and
  // auto-update is not instant. If this ever fails, churches go dark.
  const { msg, ws } = await openBridge(SECRET, { name: 'Legacy Bridge' });
  track(ws);
  assert.equal(msg.type, 'registered');
});

test('a volunteer JWT cannot register a bridge', async () => {
  // A volunteer's laptop must not be able to claim to be the church's bridge.
  const token = mint({ role: 'volunteer', scope: ['bridge:view'] });
  const { msg } = await exchange('/bridge', { type: 'register', token, name: 'Impostor' });
  assert.equal(msg.type, 'error');
  assert.equal(msg.message, 'Invalid token');
});

test('an expired JWT cannot register a bridge', async () => {
  const token = mint({}, { now: Date.now() - 60 * 60 * 1000 });
  const { msg } = await exchange('/bridge', { type: 'register', token, name: 'Stale' });
  assert.equal(msg.type, 'error');
  assert.equal(msg.message, 'Invalid token');
});

test('a JWT signed by another key cannot register a bridge', async () => {
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const token = mint({}, { key: other });
  const { msg } = await exchange('/bridge', { type: 'register', token, name: 'Forged' });
  assert.equal(msg.type, 'error');
  assert.equal(msg.message, 'Invalid token');
});

// ─── Operator join: the tenant boundary ─────────────────────────────────────

test('a JWT operator joins a bridge tagged for their own tenant', async () => {
  const bridge = await openBridge(mint({ tenant: 'church_beta', sub: 'user_beta_box' }), {
    name: 'Beta Sanctuary', persistentId: 'pid-beta',
  });
  track(bridge.ws);

  const { msg } = await exchange('/operate', {
    type: 'join',
    token: mint({ tenant: 'church_beta', sub: 'user_beta_op' }),
    persistentId: 'pid-beta',
    name: 'Beta Operator',
  });
  assert.equal(msg.type, 'joined');
  assert.equal(msg.bridgeName, 'Beta Sanctuary');
});

test('a JWT operator CANNOT join a bridge tagged for a different tenant', async () => {
  const bridge = await openBridge(mint({ tenant: 'church_gamma', sub: 'user_gamma_box' }), {
    name: 'Gamma Sanctuary', persistentId: 'pid-gamma',
  });
  track(bridge.ws);

  const { msg } = await exchange('/operate', {
    type: 'join',
    token: mint({ tenant: 'church_delta', sub: 'user_delta_op' }),
    persistentId: 'pid-gamma',
    name: 'Delta Operator',
  });
  assert.equal(msg.type, 'error');
  // Identical to a bad-signature rejection on purpose: a "wrong tenant" reply
  // would confirm to an outsider that this persistentId is a live bridge
  // belonging to somebody else.
  assert.equal(msg.message, 'Invalid credentials');
});

test('an admin JWT crosses tenant boundaries', async () => {
  const bridge = await openBridge(mint({ tenant: 'church_eps', sub: 'user_eps_box' }), {
    name: 'Epsilon Sanctuary', persistentId: 'pid-eps',
  });
  track(bridge.ws);

  const { msg } = await exchange('/operate', {
    type: 'join',
    token: mint({
      tenant: 'paio_staff', sub: 'user_jordan', role: 'admin',
      scope: ['bridge:register', 'bridge:join', 'bridge:view', 'admin:known-bridges'],
      bridges: ['*'],
    }),
    persistentId: 'pid-eps',
    name: 'Jordan',
  });
  assert.equal(msg.type, 'joined');
});

test('a volunteer JWT cannot take command control', async () => {
  const bridge = await openBridge(mint({ tenant: 'church_zeta', sub: 'user_zeta_box' }), {
    name: 'Zeta Sanctuary', persistentId: 'pid-zeta',
  });
  track(bridge.ws);

  const { msg } = await exchange('/operate', {
    type: 'join',
    token: mint({ tenant: 'church_zeta', sub: 'user_vol', role: 'volunteer', scope: ['bridge:view'] }),
    persistentId: 'pid-zeta',
    name: 'Volunteer',
  });
  assert.equal(msg.type, 'error');
  assert.equal(msg.message, 'Invalid credentials');
});

test('a bridge outside the token bridges allowlist is refused', async () => {
  const bridge = await openBridge(mint({ tenant: 'church_eta', sub: 'user_eta_box' }), {
    name: 'Eta Sanctuary', persistentId: 'pid-eta',
  });
  track(bridge.ws);

  const { msg } = await exchange('/operate', {
    type: 'join',
    token: mint({ tenant: 'church_eta', sub: 'user_eta_op', bridges: ['some-other-pid'] }),
    persistentId: 'pid-eta',
    name: 'Wrong Bridge',
  });
  assert.equal(msg.type, 'error');
  assert.equal(msg.message, 'Invalid credentials');
});

test('an expired JWT cannot join', async () => {
  const bridge = await openBridge(mint({ tenant: 'church_theta', sub: 'user_theta_box' }), {
    name: 'Theta Sanctuary', persistentId: 'pid-theta',
  });
  track(bridge.ws);

  const { msg } = await exchange('/operate', {
    type: 'join',
    token: mint({ tenant: 'church_theta' }, { now: Date.now() - 60 * 60 * 1000 }),
    persistentId: 'pid-theta',
    name: 'Stale Operator',
  });
  assert.equal(msg.type, 'error');
  assert.equal(msg.message, 'Invalid credentials');
});

// ─── Backward compatibility ─────────────────────────────────────────────────

test('the LEGACY shared secret still joins, and reaches a JWT-registered bridge', async () => {
  const bridge = await openBridge(mint({ tenant: 'church_iota', sub: 'user_iota_box' }), {
    name: 'Iota Sanctuary', persistentId: 'pid-iota',
  });
  track(bridge.ws);

  const { msg } = await exchange('/operate', {
    type: 'join', token: SECRET, persistentId: 'pid-iota', name: 'Legacy Operator',
  });
  assert.equal(msg.type, 'joined', 'a v1.4.20 operator must still reach an upgraded bridge');
});

test('a JWT operator reaches an un-tenanted LEGACY bridge (documented transition allowance)', async () => {
  const bridge = await openBridge(SECRET, { name: 'Legacy Kappa', persistentId: 'pid-kappa' });
  track(bridge.ws);

  const { msg } = await exchange('/operate', {
    type: 'join',
    token: mint({ tenant: 'church_kappa', sub: 'user_kappa_op' }),
    persistentId: 'pid-kappa',
    name: 'Upgraded Operator',
  });
  assert.equal(msg.type, 'joined',
    'a v1.4.21 operator must reach their own church box before that box has updated');
});

test('no credential at all is still refused on both paths', async () => {
  const reg = await exchange('/bridge', { type: 'register', name: 'Anon' });
  assert.equal(reg.msg.message, 'Invalid token');

  const join = await exchange('/operate', { type: 'join', persistentId: 'pid-kappa', name: 'Anon' });
  assert.equal(join.msg.message, 'Invalid credentials');
});

// ─── In-band refresh ────────────────────────────────────────────────────────

test('an operator swaps its token in-band without dropping the connection', async () => {
  const bridge = await openBridge(mint({ tenant: 'church_mu', sub: 'user_mu_box' }), {
    name: 'Mu Sanctuary', persistentId: 'pid-mu',
  });
  track(bridge.ws);

  const joined = await exchange('/operate', {
    type: 'join',
    token: mint({ tenant: 'church_mu', sub: 'user_mu_op' }),
    persistentId: 'pid-mu',
    name: 'Mu Operator',
  }, { keepOpen: true });
  track(joined.ws);
  assert.equal(joined.msg.type, 'joined');

  const fresh = mint({ tenant: 'church_mu', sub: 'user_mu_op' });
  joined.ws.send(JSON.stringify({ type: 'refresh', token: fresh }));
  const ack = await nextMessage(joined.ws);
  assert.equal(ack.type, 'refresh_ok');
  assert.ok(ack.exp > Math.floor(Date.now() / 1000));
  assert.equal(joined.ws.readyState, WebSocket.OPEN, 'refresh must not drop the socket');
});

test('a refresh to a different subject is refused, and the socket survives', async () => {
  const bridge = await openBridge(mint({ tenant: 'church_nu', sub: 'user_nu_box' }), {
    name: 'Nu Sanctuary', persistentId: 'pid-nu',
  });
  track(bridge.ws);

  const joined = await exchange('/operate', {
    type: 'join',
    token: mint({ tenant: 'church_nu', sub: 'user_nu_op' }),
    persistentId: 'pid-nu',
    name: 'Nu Operator',
  }, { keepOpen: true });
  track(joined.ws);

  // A valid token for somebody else. Accepting it would be a lateral move:
  // inherit an established join by pushing your own token down it.
  joined.ws.send(JSON.stringify({ type: 'refresh', token: mint({ tenant: 'church_nu', sub: 'user_someone_else' }) }));
  const reply = await nextMessage(joined.ws);
  assert.equal(reply.type, 'refresh_rejected');
  assert.equal(joined.ws.readyState, WebSocket.OPEN,
    'a failed refresh must not disconnect an operator mid-service');
});

test('a bridge refreshes its own token in-band', async () => {
  const bridge = await openBridge(mint({ tenant: 'church_xi', sub: 'user_xi_box' }), {
    name: 'Xi Sanctuary', persistentId: 'pid-xi',
  });
  track(bridge.ws);

  bridge.ws.send(JSON.stringify({
    type: 'refresh', token: mint({ tenant: 'church_xi', sub: 'user_xi_box' }),
  }));
  const ack = await nextMessage(bridge.ws);
  assert.equal(ack.type, 'refresh_ok');
});

// ─── Counters ───────────────────────────────────────────────────────────────

test('/api/auth-stats reports both auth paths and is gated on the relay secret', async () => {
  const unauth = await fetch(`http://127.0.0.1:${PORT}/api/auth-stats`);
  assert.equal(unauth.status, 401);

  const res = await fetch(`http://127.0.0.1:${PORT}/api/auth-stats`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  assert.equal(res.status, 200);
  const stats = await res.json();

  // These two numbers are the migration gauge: the cut-over PR lands when both
  // have read zero for a week.
  assert.ok(stats.accepted.jwt > 0, 'JWT accepts should be counted');
  assert.ok(stats.accepted.legacySecret > 0, 'legacy-secret accepts should be counted');
  assert.ok(stats.legacyBridgeJoins > 0, 'JWT-to-legacy-bridge joins should be counted');
  assert.ok(stats.rejected > 0);
  assert.equal(stats.keys.kids.length, 1);
  assert.equal(stats.denylist.configured, false);
});

// ─── Unit: verification and scope logic ─────────────────────────────────────

test('alg:none is refused before any key is consulted', () => {
  const header = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    iss: 'https://productionaio.com', aud: 'bridge.productionaio.com',
    sub: 'u', jti: 'j', tenant: 't', iat: 1, exp: 2 ** 31,
  }));
  assert.equal(relayJwt.verify(`${header}.${payload}.`).reason, 'bad-alg');
});

test('an HS256 token signed with the public key is refused (algorithm confusion)', () => {
  const pub = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    iss: 'https://productionaio.com', aud: 'bridge.productionaio.com',
    sub: 'u', jti: 'j', tenant: 't', role: 'admin', iat: 1, exp: 2 ** 31,
  }));
  const sig = crypto.createHmac('sha256', pub).update(`${header}.${payload}`).digest('base64url');
  assert.equal(relayJwt.verify(`${header}.${payload}.${sig}`).reason, 'bad-alg');
});

test('a token for another audience is refused', () => {
  assert.equal(relayJwt.verify(mint({ aud: 'somewhere.else' })).reason, 'bad-aud');
});

test('a token from another issuer is refused', () => {
  assert.equal(relayJwt.verify(mint({ iss: 'https://evil.example' })).reason, 'bad-iss');
});

test('an unknown kid still verifies against the loaded keys', () => {
  // A kid derivation mismatch must degrade to a slower verify, not to an outage.
  const out = relayJwt.verify(mint({}, { kid: 'not-a-real-kid' }));
  assert.equal(out.ok, true);
});

test('looksLikeJwt separates a JWT from the 64-hex shared secret', () => {
  assert.equal(relayJwt.looksLikeJwt(mint()), true);
  assert.equal(relayJwt.looksLikeJwt(SECRET), false);
  assert.equal(relayJwt.looksLikeJwt('eyJhbGci'), false, 'needs three segments');
  assert.equal(relayJwt.looksLikeJwt(''), false);
});

test('canJoinBridge: tenant, allowlist, admin and the legacy allowance', () => {
  const operator = { sub: 'u', tenant: 'church_a', role: 'operator', scope: ['bridge:join'], bridges: ['*'] };

  assert.equal(scopes.canJoinBridge(operator, { tenant: 'church_a', persistentId: 'p1' }).ok, true);
  assert.equal(scopes.canJoinBridge(operator, { tenant: 'church_b', persistentId: 'p1' }).reason, 'tenant-mismatch');

  const legacy = scopes.canJoinBridge(operator, { tenant: null, persistentId: 'p1' });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.legacyBridge, true, 'an un-tenanted bridge must be flagged, not silently allowed');

  const scoped = { ...operator, bridges: ['p2'] };
  assert.equal(scopes.canJoinBridge(scoped, { tenant: 'church_a', persistentId: 'p1' }).reason, 'bridge-not-allowed');
  assert.equal(scopes.canJoinBridge(scoped, { tenant: 'church_a', persistentId: 'p2' }).ok, true);

  const volunteer = { ...operator, role: 'volunteer', scope: ['bridge:view'] };
  assert.equal(scopes.canJoinBridge(volunteer, { tenant: 'church_a', persistentId: 'p1' }).reason, 'missing-scope-bridge-join');

  const admin = { sub: 'j', tenant: 'paio_staff', role: 'admin', scope: ['bridge:join'], bridges: ['*'] };
  assert.equal(scopes.canJoinBridge(admin, { tenant: 'church_z', persistentId: 'zzz' }).ok, true);
});

test('scope accepts both the array and the RFC 6749 space-delimited form', () => {
  assert.deepEqual(scopes.normalizeScope('bridge:join bridge:view'), ['bridge:join', 'bridge:view']);
  assert.deepEqual(scopes.normalizeScope(undefined), []);
  assert.equal(scopes.hasScope({ scope: 'bridge:join' }, 'bridge:join'), true);
});

test('the authenticator picks a path by token shape and counts each one', async () => {
  const a = makeAuthenticator({
    relaySecret: SECRET,
    denylist: makeDenylist({ url: null, log: { log() {}, warn() {} } }),
    log: { log() {}, warn() {} },
  });

  assert.equal((await a.authenticate(mint())).mode, 'jwt');
  assert.equal((await a.authenticate(SECRET)).mode, 'secret');
  assert.equal((await a.authenticate('wrong')).ok, false);
  assert.equal((await a.authenticate(undefined)).reason, 'missing-token');

  const c = a.counters();
  assert.equal(c.jwt, 1);
  assert.equal(c.legacySecret, 1);
  assert.equal(c.rejected, 2);
});

test('a revoked jti is refused when the denylist can answer', async () => {
  const revoked = new Set();
  const a = makeAuthenticator({
    relaySecret: SECRET,
    denylist: { isRevoked: async (jti) => revoked.has(jti) },
    log: { log() {}, warn() {} },
  });

  const jti = crypto.randomUUID();
  const token = mint({ jti });
  assert.equal((await a.authenticate(token)).ok, true);

  revoked.add(jti);
  const after = await a.authenticate(token);
  assert.equal(after.ok, false);
  assert.equal(after.reason, 'revoked');
  assert.equal(a.counters().revoked, 1);
});

test('an already joined operator cannot send commands after expiry', async () => {
  const bridge = await openBridge(mint(), { persistentId: 'expiry-command' }); track(bridge.ws);
  const exp = Math.floor(Date.now() / 1000) + 2;
  const joined = await exchange('/operate', { type: 'join', token: mint({ exp }), persistentId: 'expiry-command' }, { keepOpen: true }); track(joined.ws);
  assert.equal(joined.msg.type, 'joined');
  let forwarded = false;
  bridge.ws.on('message', raw => { if (JSON.parse(raw).type === 'TEST_COMMAND') forwarded = true; });
  await new Promise(r => setTimeout(r, exp * 1000 - Date.now() + 30));
  const reply = nextMessage(joined.ws);
  joined.ws.send(JSON.stringify({ type: 'TEST_COMMAND' }));
  assert.equal((await reply).type, 'error');
  assert.equal(forwarded, false);
});

for (const patch of [{ scope: ['bridge:view'] }, { bridges: [] }, { tenant: 'another-church' }]) {
  test(`refresh cannot preserve a join after grant reduction ${JSON.stringify(patch)}`, async () => {
    const pid = crypto.randomUUID();
    const bridge = await openBridge(mint(), { persistentId: pid }); track(bridge.ws);
    const joined = await exchange('/operate', { type: 'join', token: mint(), persistentId: pid }, { keepOpen: true }); track(joined.ws);
    assert.equal(joined.msg.type, 'joined');
    let forwarded = false;
    bridge.ws.on('message', raw => { if (JSON.parse(raw).type === 'TEST_COMMAND') forwarded = true; });
    const reply = nextMessage(joined.ws);
    joined.ws.send(JSON.stringify({ type: 'refresh', token: mint(patch) }));
    joined.ws.send(JSON.stringify({ type: 'TEST_COMMAND' }));
    assert.equal((await reply).type, 'refresh_rejected');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(forwarded, false);
  });
}

test('bridge refresh cannot shed register scope or change tenant', async () => {
  for (const patch of [{ scope: ['bridge:join'] }, { tenant: 'other' }]) {
    const bridge = await openBridge(mint()); track(bridge.ws);
    const reply = nextMessage(bridge.ws);
    bridge.ws.send(JSON.stringify({ type: 'refresh', token: mint(patch) }));
    assert.equal((await reply).type, 'refresh_rejected');
  }
});

test('session checks enforce expiry and revocation while retaining legacy access', async () => {
  const { active } = require('../lib/session');
  const identity = { mode: 'jwt', exp: 100, jti: 'revoked-id' };
  assert.equal(await active(identity, { isRevoked: async () => false }, 99999), true);
  assert.equal(await active(identity, { isRevoked: async () => false }, 100000), false);
  assert.equal(await active(identity, { isRevoked: async () => true }, 99999), false);
  assert.equal(await active({ mode: 'secret' }, { isRevoked: async () => { throw Error('must not query'); } }), true);
});

test('freshly refreshed operator can still control its original bridge', async () => {
  const pid = crypto.randomUUID();
  const bridge = await openBridge(mint(), { persistentId: pid }); track(bridge.ws);
  const joined = await exchange('/operate', { type: 'join', token: mint(), persistentId: pid }, { keepOpen: true }); track(joined.ws);
  const refreshed = nextMessage(joined.ws);
  joined.ws.send(JSON.stringify({ type: 'refresh', token: mint() }));
  assert.equal((await refreshed).type, 'refresh_ok');
  const forwarded = new Promise(resolve => bridge.ws.on('message', raw => { const msg = JSON.parse(raw); if (msg.type === 'TEST_COMMAND') resolve(msg); }));
  joined.ws.send(JSON.stringify({ type: 'TEST_COMMAND', id: 'permitted-command' }));
  assert.equal((await forwarded).id, 'permitted-command');
});

test('a fresh operator cannot send control to a bridge whose token expired', async () => {
  const exp = Math.floor(Date.now() / 1000) + 2;
  const pid = crypto.randomUUID();
  const bridge = await openBridge(mint({ exp }), { persistentId: pid }); track(bridge.ws);
  const joined = await exchange('/operate', { type: 'join', token: mint(), persistentId: pid }, { keepOpen: true }); track(joined.ws);
  await new Promise(r => setTimeout(r, exp * 1000 - Date.now() + 30));
  const reply = nextMessage(joined.ws);
  joined.ws.send(JSON.stringify({ type: 'TEST_COMMAND' }));
  assert.equal((await reply).type, 'error');
});
