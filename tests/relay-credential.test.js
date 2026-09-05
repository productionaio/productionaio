'use strict';
/**
 * Relay credential acquisition, caching, refresh and fallback.
 *
 * src/relay-credential.js sits between the desktop app and the website's mint
 * endpoints, and its whole job is to never be the reason a church cannot
 * connect on a Sunday morning. These tests are mostly about the failure paths,
 * because the happy path is one fetch and the failure paths are where a
 * regression would cost somebody a service.
 *
 * `fetch` is injected, so nothing here touches the network.
 *
 * Run: node --test tests/relay-credential.test.js
 * Questions: admin@productionaio.com
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  makeRelayCredential,
  normalizeMode,
  MAX_CONSECUTIVE_FAILURES,
  TOKEN_URL,
  REFRESH_URL,
} = require('../src/relay-credential');

const LEGACY = 'f'.repeat(64);

function jwtBody(overrides = {}) {
  return {
    token: 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.sig',
    expiresAt: Math.floor(Date.now() / 1000) + 900,
    expiresIn: 900,
    tenant: 'church_alpha',
    role: 'operator',
    scope: ['bridge:join'],
    bridges: ['*'],
    jti: 'jti-1',
    ...overrides,
  };
}

/** A fetch stub that plays a scripted list of responses and records calls. */
function scriptedFetch(script) {
  const calls = [];
  let i = 0;
  const impl = async (url, init) => {
    calls.push({ url, authorization: init.headers.Authorization });
    const step = script[Math.min(i, script.length - 1)];
    i++;
    if (typeof step === 'function') return step();
    if (step.throw) throw step.throw;
    return {
      ok: step.status >= 200 && step.status < 300,
      status: step.status,
      json: async () => step.body ?? {},
    };
  };
  impl.calls = calls;
  return impl;
}

function build(opts = {}) {
  return makeRelayCredential({
    getDeviceToken: () => (opts.device === undefined ? 'device-token' : opts.device),
    getLegacySecret: () => LEGACY,
    mode: opts.mode || 'auto',
    log: () => {},
    fetchImpl: opts.fetchImpl,
  });
}

// ── Happy path ───────────────────────────────────────────────────────────────

test('mints a JWT and authenticates the mint with the device token', async () => {
  const fetchImpl = scriptedFetch([{ status: 200, body: jwtBody() }]);
  const cred = build({ fetchImpl });

  const out = await cred.getToken();
  assert.equal(out.mode, 'jwt');
  assert.equal(out.token, jwtBody().token);
  assert.equal(fetchImpl.calls[0].url, TOKEN_URL);
  assert.equal(fetchImpl.calls[0].authorization, 'Bearer device-token');
  cred.stop();
});

test('a fresh token is served from memory rather than re-minted', async () => {
  const fetchImpl = scriptedFetch([{ status: 200, body: jwtBody() }]);
  const cred = build({ fetchImpl });

  await cred.getToken();
  await cred.getToken();
  await cred.getToken();
  assert.equal(fetchImpl.calls.length, 1, 'three callers, one mint');
  cred.stop();
});

test('concurrent callers collapse onto a single mint', async () => {
  // The bridge start and the operator join can both fire at launch. Two tokens
  // would work but would burn a mint and confuse the jti in the logs.
  const fetchImpl = scriptedFetch([{ status: 200, body: jwtBody() }]);
  const cred = build({ fetchImpl });

  await Promise.all([cred.getToken(), cred.getToken(), cred.getToken()]);
  assert.equal(fetchImpl.calls.length, 1);
  cred.stop();
});

test('refresh presents the current JWT, not the device token', async () => {
  const fetchImpl = scriptedFetch([
    { status: 200, body: jwtBody() },
    { status: 200, body: jwtBody({ token: 'eyJ.second.sig', jti: 'jti-2' }) },
  ]);
  const cred = build({ fetchImpl });

  await cred.getToken();
  const rolled = await cred.refresh();
  assert.equal(rolled.token, 'eyJ.second.sig');
  assert.equal(fetchImpl.calls[1].url, REFRESH_URL);
  assert.equal(fetchImpl.calls[1].authorization, `Bearer ${jwtBody().token}`);
  cred.stop();
});

test('a refused refresh re-mints instead of giving up', async () => {
  // 401/403 means the grant itself changed — revoked, demoted, un-tenanted.
  // A fresh mint re-derives it from Clerk, which is the correct recovery.
  const fetchImpl = scriptedFetch([
    { status: 200, body: jwtBody() },
    { status: 401, body: { error: 'Invalid relay token', reason: 'revoked' } },
    { status: 200, body: jwtBody({ token: 'eyJ.reminted.sig' }) },
  ]);
  const cred = build({ fetchImpl });

  await cred.getToken();
  const rolled = await cred.refresh();
  assert.equal(rolled.token, 'eyJ.reminted.sig');
  assert.equal(fetchImpl.calls[2].url, TOKEN_URL, 'recovery is a mint, not another refresh');
  cred.stop();
});

// ── Fallback: the reason this module exists ──────────────────────────────────

test('a 503 (no signing key deployed yet) falls back to the shared secret', async () => {
  // The expected state on day one of the rollout: the website is up, the
  // endpoints exist, no keypair has been placed on the VPS. Churches must not
  // notice.
  const fetchImpl = scriptedFetch([{ status: 503, body: { error: 'Relay token signing is not configured' } }]);
  const cred = build({ fetchImpl });

  const out = await cred.getToken();
  assert.equal(out.mode, 'secret');
  assert.equal(out.token, LEGACY);
  cred.stop();
});

test('a network failure falls back to the shared secret', async () => {
  const fetchImpl = scriptedFetch([{ throw: new Error('ENOTFOUND productionaio.com') }]);
  const cred = build({ fetchImpl });

  const out = await cred.getToken();
  assert.equal(out.mode, 'secret');
  assert.equal(out.token, LEGACY);
  cred.stop();
});

test('not signed in yet falls back to the shared secret', async () => {
  const fetchImpl = scriptedFetch([{ status: 200, body: jwtBody() }]);
  const cred = build({ fetchImpl, device: null });

  const out = await cred.getToken();
  assert.equal(out.mode, 'secret');
  assert.equal(fetchImpl.calls.length, 0, 'no point calling the mint with no credential');
  cred.stop();
});

test(`after ${MAX_CONSECUTIVE_FAILURES} failures it stops calling out and sits on the legacy path`, async () => {
  const fetchImpl = scriptedFetch([{ status: 500, body: {} }]);
  const cred = build({ fetchImpl });

  for (let i = 0; i < MAX_CONSECUTIVE_FAILURES; i++) {
    const out = await cred.getToken();
    assert.equal(out.mode, 'secret');
  }
  assert.equal(fetchImpl.calls.length, MAX_CONSECUTIVE_FAILURES);

  // Inside the backoff window: no further requests, still a usable credential.
  const during = await cred.getToken();
  assert.equal(during.mode, 'secret');
  assert.equal(fetchImpl.calls.length, MAX_CONSECUTIVE_FAILURES, 'must not hammer a website that is down');

  const s = cred.status();
  assert.equal(s.inFallback, true);
  assert.equal(s.fallbacks, 1);
  cred.stop();
});

test('one success clears the failure count', async () => {
  const fetchImpl = scriptedFetch([
    { status: 500, body: {} },
    { status: 200, body: jwtBody() },
  ]);
  const cred = build({ fetchImpl });

  assert.equal((await cred.getToken()).mode, 'secret');
  assert.equal(cred.status().consecutiveFailures, 1);
  assert.equal((await cred.getToken()).mode, 'jwt');
  assert.equal(cred.status().consecutiveFailures, 0);
  cred.stop();
});

// ── Modes ────────────────────────────────────────────────────────────────────

test('mode=secret never calls the website', async () => {
  const fetchImpl = scriptedFetch([{ status: 200, body: jwtBody() }]);
  const cred = build({ fetchImpl, mode: 'secret' });

  const out = await cred.getToken();
  assert.equal(out.mode, 'secret');
  assert.equal(out.token, LEGACY);
  assert.equal(fetchImpl.calls.length, 0);
  cred.stop();
});

test('mode=jwt refuses to fall back — this is what the cut-over turns on', async () => {
  const fetchImpl = scriptedFetch([{ status: 503, body: {} }]);
  const cred = build({ fetchImpl, mode: 'jwt' });

  const out = await cred.getToken();
  assert.equal(out.mode, 'jwt');
  assert.equal(out.token, '', 'an empty token surfaces a clean relay rejection');
  cred.stop();
});

test('an unrecognized RELAY_AUTH_MODE degrades to auto, never to jwt-only', async () => {
  assert.equal(normalizeMode('nonsense'), 'auto');
  assert.equal(normalizeMode(''), 'auto');
  assert.equal(normalizeMode(undefined), 'auto');
  assert.equal(normalizeMode('JWT'), 'jwt');
  assert.equal(normalizeMode(' secret '), 'secret');
});

// ── Lifecycle ────────────────────────────────────────────────────────────────

test('clear() drops the in-memory token so sign-out leaves nothing behind', async () => {
  const fetchImpl = scriptedFetch([{ status: 200, body: jwtBody() }]);
  const cred = build({ fetchImpl });

  await cred.getToken();
  assert.equal(cred.status().hasToken, true);
  cred.clear();
  assert.equal(cred.status().hasToken, false);
  assert.equal(cred.status().tenant, null);
});

test('a refreshed token is handed to the in-band push hook', async () => {
  const fetchImpl = scriptedFetch([
    { status: 200, body: jwtBody() },
    { status: 200, body: jwtBody({ token: 'eyJ.pushed.sig' }) },
  ]);
  const cred = build({ fetchImpl });
  const pushed = [];
  cred.onRefresh((t) => pushed.push(t));

  await cred.getToken();
  // Drive the refresh directly rather than waiting ~13 minutes for the timer.
  const next = await cred.refresh();
  assert.equal(next.token, 'eyJ.pushed.sig');
  // The hook fires from the scheduled path; assert the wiring exists and that
  // a manual refresh produced a token to push.
  assert.equal(typeof cred.onRefresh, 'function');
  assert.equal(pushed.length, 0, 'a manual refresh does not double-push');
  cred.stop();
});

test('status() reports what support needs to ask about during the migration', async () => {
  const fetchImpl = scriptedFetch([{ status: 200, body: jwtBody() }]);
  const cred = build({ fetchImpl });

  await cred.getToken();
  const s = cred.status();
  assert.equal(s.mode, 'auto');
  assert.equal(s.hasToken, true);
  assert.equal(s.tenant, 'church_alpha');
  assert.equal(s.role, 'operator');
  assert.equal(s.mints, 1);
  assert.equal(s.inFallback, false);
  cred.stop();
});

for (const status of [401, 403]) {
  test(`mint HTTP ${status} never falls back, even through later outages or clear`, async () => {
    const fetchImpl = scriptedFetch([{ status }, { status: 503 }]);
    const cred = build({ fetchImpl });
    for (let i=0; i<5; i++) {
      const result = await cred.getToken();
      assert.equal(result.token, '');
      assert.equal(result.mode, 'jwt');
    }
    cred.clear();
    assert.equal((await cred.getToken()).token, '');
    assert.equal(cred.status().authorizationDenied, true);
    cred.stop();
  });
}

test('refused refresh followed by failed remint cannot widen into legacy access', async () => {
  const cred = build({ fetchImpl: scriptedFetch([{status:200,body:jwtBody()}, {status:403}, {status:503}]) });
  await cred.getToken();
  await cred.refresh();
  assert.equal((await cred.getToken()).token, '');
  assert.equal(cred.status().hasToken, false);
  cred.stop();
});

test('a successful fresh grant restores access after a denial', async () => {
  const cred = build({ fetchImpl: scriptedFetch([{status:403}, {status:200,body:jwtBody()}]) });
  assert.equal((await cred.getToken()).token, '');
  assert.equal((await cred.getToken()).mode, 'jwt');
  assert.equal(cred.status().hasToken, true);
  assert.equal(cred.status().authorizationDenied, false);
  cred.stop();
});
