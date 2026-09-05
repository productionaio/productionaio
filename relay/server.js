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
 *   WS  /bridge       — church bridge registers here (long-lived, needs a token)
 *   WS  /operate      — remote operator connects here (long-lived, needs a token)
 *   GET /             — public splash page (no connection details)
 *   GET /dashboard    — admin dashboard (requires relay secret)
 *   GET /join/:code   — join page for operators (shows code + instructions)
 *   GET /api/bridges  — list registered bridges (requires relay secret)
 *   GET /api/bridge/:persistentId/status — check bridge online status (public)
 *   GET /api/known-bridges — list all known bridges from registry (requires relay secret)
 *   GET /api/auth-stats — JWT vs legacy-secret counters (requires relay secret)
 *   POST /api/turn-credentials — mint ephemeral TURN creds (requires relay secret)
 *
 * Authenticated HTTP routes accept the secret as either
 *   Authorization: Bearer <RELAY_SECRET>     (preferred)
 *   x-relay-secret: <RELAY_SECRET>           (legacy, still supported)
 *
 * Questions: admin@productionaio.com
 */

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const path = require('path');
const { mintTurnCredential, parseTurnUrls, DEFAULT_TTL_SECONDS } = require('./lib/turn');
const relayJwt = require('./lib/jwt');
const scopes = require('./lib/scopes');
const { makeDenylist } = require('./lib/denylist');
const { makeAuthenticator } = require('./lib/auth');

// ─── Config ─────────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT || '3100', 10);
// Fail closed: no default. A blank/missing RELAY_SECRET in production would
// otherwise let the relay accept a well-known default token. Refuse to start.
const RELAY_SECRET = process.env.RELAY_SECRET;
if (!RELAY_SECRET || !RELAY_SECRET.trim()) {
  console.error('\n  ✖ RELAY_SECRET is not set.');
  console.error('    Set it in the relay .env (see .env.example):');
  console.error('      RELAY_SECRET=<32 bytes hex; openssl rand -hex 32>');
  console.error('    Refusing to start without it.\n');
  process.exit(1);
}
const HEARTBEAT_INTERVAL = 30000;
const BRIDGE_TIMEOUT = 90000;

// ─── TURN (ephemeral credentials) ───────────────────────────────────
// coturn's `static-auth-secret` when it runs in `use-auth-secret` mode. Kept
// separate from RELAY_SECRET so the two can be rotated independently. Unlike
// RELAY_SECRET this is NOT fail-closed at startup: an unconfigured TURN secret
// only disables /api/turn-credentials (503), it must not stop churches from
// connecting their bridges.
const TURN_STATIC_AUTH_SECRET = process.env.TURN_STATIC_AUTH_SECRET || '';
const TURN_TTL_SECONDS = parseInt(process.env.TURN_TTL_SECONDS || String(DEFAULT_TTL_SECONDS), 10);
const TURN_URLS = parseTurnUrls(process.env.TURN_URLS);
const TURN_REALM = process.env.TURN_REALM || 'bridge.productionaio.com';

// ─── Auth helpers ───────────────────────────────────────────────────
// Constant-time comparison so a caller can't recover the secret byte-by-byte
// from response timing. Length is compared first (Buffer.compare on unequal
// lengths throws), which leaks only the length of the guess, not its content.
function secretMatches(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(RELAY_SECRET, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// ─── Session tokens (relay redesign, Phase 1) ───────────────────────
// The shared secret above is being replaced by 15-minute, tenant-scoped RS256
// JWTs minted by the website. Both are accepted here for the duration of the
// migration — see lib/auth.js for why that is automatic rather than a flag,
// and productionaio-website/docs/relay-token-spec.md for the token format.
//
// Public keys only. This process cannot sign a token, which is the point: it is
// the internet-facing half, and a compromise here must not yield the ability to
// mint credentials for other tenants.
const session = require('./lib/session');
const denylist = makeDenylist();
const auth = makeAuthenticator({ relaySecret: RELAY_SECRET, denylist });

// How many times a JWT operator has been let onto a bridge that registered with
// the legacy shared secret and therefore has no tenant to check against. This
// counter, and `legacySecret` in auth.counters(), are the two numbers that
// decide when the cut-over PR can land — both must sit at zero for a week
// before the legacy branch is deleted. See lib/scopes.js canJoinBridge().
let legacyBridgeJoins = 0;

/**
 * Re-authenticate an already-open socket from a `{type:'refresh', token}` frame
 * and hand back the new identity, without touching the connection.
 *
 * Two rules beyond ordinary verification, both about what a refresh must NOT be
 * able to do:
 *
 *   • It cannot change who the socket is. A JWT socket may only refresh to a
 *     token with the same `sub`. Otherwise a refresh becomes a lateral move:
 *     hold any valid token, push it down someone else's established connection,
 *     inherit their bridge registration or their join.
 *   • It cannot downgrade. A socket that authenticated with a JWT may not
 *     refresh to the legacy shared secret — which every binary carries — and
 *     thereby shed its tenant scoping. The reverse (legacy → JWT) is allowed
 *     and is exactly how a v1.4.20 socket upgrades in place after auto-update.
 *
 * @returns {Promise<{ok: true, identity: object} | {ok: false, reason: string}>}
 */
async function applyRefresh(token, current, label) {
  const decision = await auth.authenticate(token);
  if (!decision.ok) {
    console.warn(`[refresh] ${label}: rejected — ${decision.reason}`);
    return { ok: false, reason: decision.reason };
  }
  if (decision.mode === 'secret') {
    if (current && current.mode === 'jwt') {
      console.warn(`[refresh] ${label}: rejected — refused downgrade from jwt to shared secret`);
      return { ok: false, reason: 'downgrade' };
    }
    return { ok: true, identity: { mode: 'secret', claims: null, tenant: null, sub: null, jti: null, exp: null } };
  }
  if (current && current.mode === 'jwt' && current.sub && decision.claims.sub !== current.sub) {
    console.warn(`[refresh] ${label}: rejected — subject changed ${current.sub} → ${decision.claims.sub}`);
    return { ok: false, reason: 'subject-changed' };
  }
  console.log(`[refresh] ${label}: ${auth.describe(decision)} exp=${decision.claims.exp}`);
  return {
    ok: true,
    identity: {
      mode: 'jwt',
      claims: decision.claims,
      tenant: decision.claims.tenant,
      sub: decision.claims.sub,
      jti: decision.claims.jti,
      exp: decision.claims.exp,
    },
  };
}

// Pull the relay secret out of a request. `Authorization: Bearer <secret>` is
// the documented form; `x-relay-secret` is kept because the dashboard and the
// existing ops runbooks use it.
function extractRequestSecret(req) {
  const authz = req.headers['authorization'];
  if (typeof authz === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(authz.trim());
    if (m) return m[1].trim();
  }
  const legacy = req.headers['x-relay-secret'];
  return typeof legacy === 'string' ? legacy : '';
}

// Express middleware: 401 unless the caller presented RELAY_SECRET.
function requireRelaySecret(req, res, next) {
  if (!secretMatches(extractRequestSecret(req))) {
    console.warn(`[auth] 401 ${req.method} ${req.originalUrl} from ` +
      `${req.headers['x-forwarded-for'] || req.socket.remoteAddress}`);
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// ─── Join Code Helpers ──────────────────────────────────────────────
// Generates fully random codes like "XKPT-M7WN" — easy to read aloud
// No I/O/0/1 (visual ambiguity) and no vowels A/E/U (prevents accidental words)
const CODE_CHARS = 'BCDFGHJKLMNPQRSTVWXYZ23456789';

function generateJoinCode() {
  let attempts = 0;
  while (attempts < 20) {
    let a = '', b = '';
    for (let i = 0; i < 4; i++) {
      a += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
      b += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    }
    const code = `${a}-${b}`;
    if (!joinCodes.has(code)) return code;
    attempts++;
  }
  // Fallback: 6-char suffix if all 4-char codes collide (extremely unlikely)
  let a = '', b = '';
  for (let i = 0; i < 4; i++) a += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  for (let i = 0; i < 6; i++) b += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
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

// ─── Persistent Bridge Registry ─────────────────────────────────────
// Stores known bridges so operators can reconnect after code expires
// Overridable so the test harness can point a throwaway relay at a temp file
// instead of stomping the live registry sitting next to server.js.
const REGISTRY_PATH = process.env.RELAY_REGISTRY_PATH
  || path.join(__dirname, 'bridge-registry.json');

let bridgeRegistry = {};  // { persistentId: { name, lastSeen, lastJoinCode } }
const persistentToBridgeId = new Map();  // persistentId → current bridgeId (online lookup)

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

// Async registry write with a "pending" flag to coalesce rapid saves and
// avoid blocking the event loop with synchronous I/O.
let _saveRegistryPending = false;
let _saveRegistryDirty = false;

function saveRegistry() {
  if (_saveRegistryPending) {
    _saveRegistryDirty = true;  // Flush again when current write completes
    return;
  }
  _saveRegistryPending = true;
  _saveRegistryDirty = false;
  const data = JSON.stringify(bridgeRegistry, null, 2);
  fs.writeFile(REGISTRY_PATH, data, 'utf8', (err) => {
    _saveRegistryPending = false;
    if (err) console.error('  Registry: failed to save:', err.message);
    if (_saveRegistryDirty) saveRegistry();  // Flush coalesced writes
  });
}

loadRegistry();

// ─── Express + HTTP ─────────────────────────────────────────────────
const app = express();
// Skip JSON parsing for Stripe webhook (needs raw body for signature verification)
app.use((req, res, next) => {
  if (req.originalUrl === '/stripe-webhook') return next();
  express.json()(req, res, next);
});

// Serve the web-based operator client at /operator
// In dev: web-operator/ is a sibling to relay/ in the repo
// In prod: web-operator/ is copied alongside server.js in /opt/productionaio-relay/
const webOperatorPath = fs.existsSync(path.join(__dirname, 'web-operator'))
  ? path.join(__dirname, 'web-operator')           // prod (deployed)
  : path.join(__dirname, '..', 'web-operator');     // dev (repo structure)
app.use('/operator', express.static(webOperatorPath));

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Dashboard

// ─── Stripe Billing ──────────────────────────────────────────────────
// Env vars required:
//   STRIPE_SECRET_KEY      — sk_live_... or sk_test_...
//   STRIPE_WEBHOOK_SECRET  — whsec_...
//   STRIPE_PRICE_ID        — price_...
//   STRIPE_PUBLISHABLE_KEY — pk_live_... or pk_test_...
//   APP_URL                — https://app.productionaio.com

const STRIPE_SECRET_KEY     = process.env.STRIPE_SECRET_KEY     || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const STRIPE_PRICE_ID       = process.env.STRIPE_PRICE_ID       || '';
const STRIPE_PUBLISHABLE_KEY = process.env.STRIPE_PUBLISHABLE_KEY || '';
const APP_URL               = process.env.APP_URL               || 'https://app.productionaio.com';

let stripe = null;
if (STRIPE_SECRET_KEY) {
  stripe = require('stripe')(STRIPE_SECRET_KEY);
  console.log('  Stripe: initialized');
} else {
  console.log('  Stripe: ⚠️  STRIPE_SECRET_KEY not set — billing disabled');
}

// Subscriptions store: { [orgId]: { status, customerId, subscriptionId, updatedAt } }
const SUBS_PATH = path.join(__dirname, 'subscriptions.json');
let subscriptions = {};

function loadSubscriptions() {
  try {
    if (fs.existsSync(SUBS_PATH)) {
      subscriptions = JSON.parse(fs.readFileSync(SUBS_PATH, 'utf8'));
      console.log(`  Subscriptions: loaded ${Object.keys(subscriptions).length} records`);
    }
  } catch (e) {
    console.error('  Subscriptions: failed to load:', e.message);
    subscriptions = {};
  }
}

function saveSubscriptions() {
  try {
    fs.writeFileSync(SUBS_PATH, JSON.stringify(subscriptions, null, 2), 'utf8');
  } catch (e) {
    console.error('  Subscriptions: failed to save:', e.message);
  }
}

loadSubscriptions();

// GET /api/billing-config — return public Stripe config to portal
app.get('/api/billing-config', (req, res) => {
  res.json({
    publishableKey: STRIPE_PUBLISHABLE_KEY,
    priceId: STRIPE_PRICE_ID,
    enabled: !!stripe,
  });
});

// GET /api/subscription-status?orgId=xxx
app.get('/api/subscription-status', async (req, res) => {
  const { orgId } = req.query;
  if (!orgId) return res.status(400).json({ error: 'orgId required' });

  const sub = subscriptions[orgId];
  if (!sub) return res.json({ status: 'none', orgId });

  // If we have a Stripe subscription ID, verify against Stripe for freshness
  if (stripe && sub.subscriptionId) {
    try {
      const stripeSub = await stripe.subscriptions.retrieve(sub.subscriptionId);
      const liveStatus = stripeSub.status; // 'active', 'canceled', 'past_due', etc.
      if (liveStatus !== sub.status) {
        sub.status = liveStatus;
        sub.updatedAt = new Date().toISOString();
        saveSubscriptions();
      }
    } catch (e) {
      // Subscription may have been deleted — return cached status
      console.error('[stripe] Failed to refresh subscription:', e.message);
    }
  }

  res.json({ status: sub.status || 'none', orgId, customerId: sub.customerId });
});

// POST /api/create-checkout-session  body: { orgId, orgName, userEmail }
app.post('/api/create-checkout-session', async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Billing not configured' });

  const { orgId, orgName, userEmail } = req.body;
  if (!orgId) return res.status(400).json({ error: 'orgId required' });

  try {
    // Reuse existing customer if we have one
    let customerId = subscriptions[orgId]?.customerId;

    if (!customerId) {
      // Create a new Stripe customer for this org
      const customer = await stripe.customers.create({
        email: userEmail || undefined,
        name: orgName || orgId,
        metadata: { orgId },
      });
      customerId = customer.id;
      // Pre-save so we have the customer even if checkout isn't completed
      subscriptions[orgId] = {
        ...(subscriptions[orgId] || {}),
        customerId,
        status: 'none',
        updatedAt: new Date().toISOString(),
      };
      saveSubscriptions();
    }

    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      payment_method_types: ['card'],
      mode: 'subscription',
      line_items: [{ price: STRIPE_PRICE_ID, quantity: 1 }],
      success_url: `${APP_URL}/?billing=success`,
      cancel_url: `${APP_URL}/?billing=canceled`,
      metadata: { orgId },
      subscription_data: { metadata: { orgId } },
      allow_promotion_codes: true,
    });

    res.json({ url: session.url });
  } catch (e) {
    console.error('[stripe] Checkout session error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/create-portal-session  body: { orgId }
app.post('/api/create-portal-session', async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Billing not configured' });

  const { orgId } = req.body;
  if (!orgId) return res.status(400).json({ error: 'orgId required' });

  const sub = subscriptions[orgId];
  if (!sub?.customerId) {
    return res.status(404).json({ error: 'No billing account found for this organization' });
  }

  try {
    const session = await stripe.billingPortal.sessions.create({
      customer: sub.customerId,
      return_url: APP_URL,
    });
    res.json({ url: session.url });
  } catch (e) {
    console.error('[stripe] Portal session error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /stripe-webhook — Stripe sends events here
// Must use raw body — express.json() must NOT parse this route
app.post('/stripe-webhook', express.raw({ type: 'application/json' }), (req, res) => {
  if (!stripe) return res.status(503).send('Billing not configured');

  const sig = req.headers['stripe-signature'];
  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
  } catch (e) {
    console.error('[webhook] Signature verification failed:', e.message);
    return res.status(400).send(`Webhook Error: ${e.message}`);
  }

  console.log(`[webhook] Received: ${event.type}`);

  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object;
      const orgId = session.metadata?.orgId;
      if (orgId && session.subscription) {
        subscriptions[orgId] = {
          ...(subscriptions[orgId] || {}),
          status: 'active',
          customerId: session.customer,
          subscriptionId: session.subscription,
          updatedAt: new Date().toISOString(),
        };
        saveSubscriptions();
        console.log(`[billing] Org ${orgId} subscribed — sub: ${session.subscription}`);
      }
      break;
    }

    case 'customer.subscription.updated': {
      const sub = event.data.object;
      const orgId = sub.metadata?.orgId;
      if (orgId) {
        subscriptions[orgId] = {
          ...(subscriptions[orgId] || {}),
          status: sub.status,
          subscriptionId: sub.id,
          customerId: sub.customer,
          updatedAt: new Date().toISOString(),
        };
        saveSubscriptions();
        console.log(`[billing] Org ${orgId} subscription updated: ${sub.status}`);
      }
      break;
    }

    case 'customer.subscription.deleted': {
      const sub = event.data.object;
      const orgId = sub.metadata?.orgId;
      if (orgId) {
        subscriptions[orgId] = {
          ...(subscriptions[orgId] || {}),
          status: 'canceled',
          subscriptionId: sub.id,
          customerId: sub.customer,
          updatedAt: new Date().toISOString(),
        };
        saveSubscriptions();
        console.log(`[billing] Org ${orgId} subscription canceled`);
      }
      break;
    }

    case 'invoice.payment_failed': {
      const invoice = event.data.object;
      const orgId = invoice.subscription_details?.metadata?.orgId;
      if (orgId) {
        subscriptions[orgId] = {
          ...(subscriptions[orgId] || {}),
          status: 'past_due',
          updatedAt: new Date().toISOString(),
        };
        saveSubscriptions();
        console.log(`[billing] Org ${orgId} payment failed`);
      }
      break;
    }

    default:
      // Unhandled event type
      break;
  }

  res.json({ received: true });
});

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
  if (!secretMatches(extractRequestSecret(req))) {
    return res.status(401).send(`<!DOCTYPE html>
<html><head><title>Unauthorized</title>
<style>body{font-family:sans-serif;background:#050508;color:#e0e0e0;display:flex;align-items:center;justify-content:center;height:100vh;}
.box{text-align:center;}.box h2{color:#ef4444;margin-bottom:8px;}.box p{color:#888;}</style></head>
<body><div class="box"><h2>Unauthorized</h2><p>Access the dashboard with the x-relay-secret header</p></div></body></html>`);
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
    <div class="card">
      <h3>Known Bridges (Registry)</h3>
      ${Object.entries(bridgeRegistry).length === 0
        ? '<div class="empty">No bridges have connected yet</div>'
        : Object.entries(bridgeRegistry).map(([pid, entry]) => {
            const currentBridgeId = persistentToBridgeId.get(pid);
            const bridge = currentBridgeId ? bridges.get(currentBridgeId) : null;
            return `
        <div class="bridge-item" style="border-left-color: ${bridge ? '#22c55e' : '#555'};">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span class="bridge-name">${esc(entry.name)}</span>
            ${bridge
              ? '<span style="color:#22c55e;font-weight:600;font-size:0.85rem;">ONLINE</span>'
              : '<span style="color:#555;font-size:0.85rem;">Offline</span>'}
          </div>
          <div class="bridge-meta">
            Last seen: ${entry.lastSeen} &bull;
            ID: ${pid.slice(0, 8)}...
          </div>
        </div>`;
          }).join('')}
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
app.get('/api/bridges', requireRelaySecret, (req, res) => {
  const list = [];
  for (const [id, b] of bridges) {
    list.push({
      id, name: b.name, joinCode: b.joinCode, operators: b.operators.size,
      connectedAt: b.connectedAt, lastHeartbeat: b.lastHeartbeat, metadata: b.metadata,
    });
  }
  res.json({ bridges: list, operators: operators.size });
});

// API: auth-path counters (requires relay secret)
//
// The instrument that drives the migration. `legacySecret` counts connections
// that still authenticated with the old shared secret and `legacyBridgeJoins`
// counts JWT operators admitted to an un-tenanted bridge; when both have read
// zero for a week, every install has auto-updated and the legacy branch in
// lib/auth.js can be deleted. Cutting over on a calendar instead of on these
// numbers is how you kick a church off mid-service.
//
//   curl -s https://bridge.productionaio.com/api/auth-stats \
//        -H "Authorization: Bearer $RELAY_SECRET" | jq
app.get('/api/auth-stats', requireRelaySecret, (req, res) => {
  const c = auth.counters();
  const live = { jwt: 0, secret: 0 };
  for (const b of bridges.values()) live[b.authMode === 'jwt' ? 'jwt' : 'secret']++;
  for (const o of operators.values()) live[o.authMode === 'jwt' ? 'jwt' : 'secret']++;

  res.json({
    accepted: { jwt: c.jwt, legacySecret: c.legacySecret },
    rejected: c.rejected,
    revoked: c.revoked,
    rejectionsByReason: c.byReason,
    legacyBridgeJoins,
    liveConnections: live,
    keys: { dir: relayJwt.keyDir(), kids: relayJwt.loadedKids() },
    denylist: denylist.status(),
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

// API: check if a bridge is online by persistent ID (no auth needed)
app.get('/api/bridge/:persistentId/status', (req, res) => {
  const pid = req.params.persistentId;
  const currentBridgeId = persistentToBridgeId.get(pid);
  const bridge = currentBridgeId ? bridges.get(currentBridgeId) : null;
  const registryEntry = bridgeRegistry[pid];

  if (!registryEntry) {
    return res.status(404).json({ error: 'Unknown bridge', online: false });
  }

  res.json({
    persistentId: pid,
    name: registryEntry.name,
    online: !!bridge,
    lastSeen: registryEntry.lastSeen,
    joinCode: bridge ? bridge.joinCode : null,
    operators: bridge ? bridge.operators.size : 0,
  });
});

// API: list all known bridges from registry.
//
// This used to be unauthenticated ("public info only"). It is not public info:
// it enumerates every church's persistentId, which combined with the old
// unauthenticated operator-join path was a direct route from an anonymous HTTP
// GET to full command control of a live rig. Requires the relay secret now.
app.get('/api/known-bridges', requireRelaySecret, (req, res) => {
  const result = [];
  for (const [pid, entry] of Object.entries(bridgeRegistry)) {
    const currentBridgeId = persistentToBridgeId.get(pid);
    const bridge = currentBridgeId ? bridges.get(currentBridgeId) : null;
    result.push({
      persistentId: pid,
      name: entry.name,
      online: !!bridge,
      lastSeen: entry.lastSeen,
    });
  }
  res.json({ bridges: result });
});

// API: mint ephemeral TURN credentials (requires relay secret)
//
// Replaces the hardcoded `paio` / `productionaio-turn` pair that used to be
// embedded in client-side JavaScript — i.e. public, i.e. free relay bandwidth
// for anyone who read the page source. Clients now fetch a short-lived
// credential on demand and hand it straight to RTCPeerConnection.
//
//   curl -X POST https://bridge.productionaio.com/api/turn-credentials \
//        -H "Authorization: Bearer $RELAY_SECRET" \
//        -H 'Content-Type: application/json' -d '{"label":"operator"}'
app.post('/api/turn-credentials', requireRelaySecret, (req, res) => {
  if (!TURN_STATIC_AUTH_SECRET.trim()) {
    console.warn('[turn] /api/turn-credentials called but TURN_STATIC_AUTH_SECRET is unset');
    return res.status(503).json({
      error: 'TURN is not configured on this relay',
      detail: 'Set TURN_STATIC_AUTH_SECRET in the relay .env and put coturn in use-auth-secret mode.',
    });
  }

  const body = req.body || {};
  let creds;
  try {
    creds = mintTurnCredential({
      secret: TURN_STATIC_AUTH_SECRET,
      ttlSeconds: body.ttl != null ? body.ttl : TURN_TTL_SECONDS,
      label: body.label,
    });
  } catch (e) {
    console.error('[turn] mint failed:', e.message);
    return res.status(500).json({ error: 'Failed to mint TURN credential' });
  }

  res.json({
    username: creds.username,
    credential: creds.credential,
    ttl: creds.ttl,
    expiresAt: creds.expiresAt,
    realm: TURN_REALM,
    urls: TURN_URLS,
    // Ready to drop straight into `new RTCPeerConnection({ iceServers })`
    iceServers: [{ urls: TURN_URLS, username: creds.username, credential: creds.credential }],
  });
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
  // Set while an auth decision is awaiting I/O (JWT verify + a denylist round
  // trip). The message handler is async now, so without this a client that
  // pipelined two `register` frames could race two decisions against one
  // socket. No real client does that; a hostile one would.
  let authInFlight = false;
  // Identity attached to this socket. Rewritten in place by an in-band
  // `refresh`, which is why it is a mutable object rather than a set of consts.
  let identity = { mode: null, claims: null, tenant: null, sub: null, jti: null, exp: null };

  const authTimeout = setTimeout(() => {
    if (!authenticated) { ws.send(JSON.stringify({ type: 'error', message: 'Registration timeout' })); ws.close(); }
  }, 10000);

  session.receive(ws, async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON' })); return;
    }

    // ── Registration ──
    if (!authenticated && msg.type === 'register') {
      if (authInFlight) return;
      authInFlight = true;
      clearTimeout(authTimeout);

      // Two accepted credentials for the length of the migration: a JWT minted
      // by productionaio.com, or the legacy shared RELAY_SECRET that every
      // v1.4.20 binary carries. lib/auth.js picks by token shape.
      //
      // Every failure below sends the SAME message. Splitting it by cause
      // ("expired" vs "not signed by us" vs "revoked") would hand a prober an
      // oracle; the detail goes to the journal and the counters instead.
      let decision;
      try {
        decision = await auth.authenticate(msg.token);
      } finally {
        authInFlight = false;
      }
      if (!decision.ok) {
        console.warn(`[bridge] register REJECTED from ${ip} — ${decision.reason}`);
        ws.send(JSON.stringify({ type: 'error', message: 'Invalid token' }));
        ws.close(); return;
      }

      // Scope check, JWT path only. A legacy shared-secret registration has no
      // claims to check against and is accepted exactly as it was before — that
      // is what keeps v1.4.20 bridges online through the transition.
      if (decision.mode === 'jwt') {
        const allowed = scopes.canRegisterBridge(decision.claims);
        if (!allowed.ok) {
          console.warn(`[bridge] register REJECTED from ${ip} — ${allowed.reason} ` +
            `(sub=${decision.claims.sub} role=${decision.claims.role})`);
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid token' }));
          ws.close(); return;
        }
        identity = {
          mode: 'jwt',
          claims: decision.claims,
          tenant: decision.claims.tenant,
          sub: decision.claims.sub,
          jti: decision.claims.jti,
          exp: decision.claims.exp,
        };
      } else {
        identity = { mode: 'secret', claims: null, tenant: null, sub: null, jti: null, exp: null };
      }

      bridgeId = uuidv4();
      authenticated = true;
      const name = msg.name || 'Unnamed Bridge';
      const persistentId = msg.persistent_id || null;
      const joinCode = generateJoinCode();

      // Kick any existing bridge with the same persistent_id to prevent duplicates
      if (persistentId) {
        const oldBridgeId = persistentToBridgeId.get(persistentId);
        if (oldBridgeId && oldBridgeId !== bridgeId) {
          const oldBridge = bridges.get(oldBridgeId);
          if (oldBridge) {
            console.log(`[bridge] Kicking stale bridge ${oldBridgeId.slice(0, 8)}... (same persistent_id reconnected)`);
            if (oldBridge.joinCode) joinCodes.delete(oldBridge.joinCode);
            try { oldBridge.ws.close(4001, 'Replaced by new connection'); } catch (_) {}
            bridges.delete(oldBridgeId);
          }
        }
      }

      bridges.set(bridgeId, {
        ws, bridgeId, name, joinCode, persistentId,
        token: msg.token,
        // Who this bridge belongs to. `tenant` is null for a legacy
        // shared-secret registration — there was no tenant concept to record —
        // and lib/scopes.js has a documented, temporary allowance for that.
        // Delete the allowance, not this field, at cut-over.
        sessionIdentity: identity,
        authMode: identity.mode,
        tenant: identity.tenant,
        ownerSub: identity.sub,
        tokenExp: identity.exp,
        operators: new Set(),
        lastHeartbeat: Date.now(),
        connectedAt: Date.now(),
        metadata: msg.metadata || {},
      });

      joinCodes.set(joinCode, bridgeId);

      // Track persistent ID for reconnection
      if (persistentId) {
        persistentToBridgeId.set(persistentId, bridgeId);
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
        (persistentId ? ` — persistent: ${persistentId.slice(0, 8)}...` : '') +
        ` — auth: ${auth.describe(decision)}`);
      return;
    }

    if (!authenticated) { ws.send(JSON.stringify({ type: 'error', message: 'Not registered' })); return; }
    const bridge = bridges.get(bridgeId);
    if (!bridge) return;

    // ── In-band token refresh ──
    // A 15-minute token on a connection that must survive a two-hour service
    // cannot be renewed by reconnecting: the socket carries the bridge's
    // registration, its join code, and (from Phase 3) a live WebRTC session.
    // So the client pushes a fresh token down the open socket and we swap the
    // identity underneath it without dropping anything.
    if (msg.type === 'refresh') {
      const swapped = await applyRefresh(msg.token, identity, `bridge ${bridgeId.slice(0, 8)}`);
      if (!swapped.ok) {
        // A failed refresh is NOT a disconnect. The current token is still
        // valid until its own expiry, and killing a church's bridge mid-service
        // over one bad refresh would be a self-inflicted outage. The client
        // retries; if it never succeeds the token simply expires.
        ws.send(JSON.stringify({ type: 'refresh_rejected', message: 'Invalid token' }));
        return;
      }
      if (!session.permitted(swapped.identity, 'bridge', bridge) ||
          (identity.mode === 'jwt' && swapped.identity.tenant !== identity.tenant)) {
        ws.send(JSON.stringify({ type: 'refresh_rejected', message: 'Invalid token' }));
        ws.close(1008, 'Access changed');
        return;
      }
      identity = swapped.identity;
      bridge.sessionIdentity = identity;
      bridge.authMode = identity.mode;
      bridge.tenant = identity.tenant;
      bridge.ownerSub = identity.sub;
      bridge.tokenExp = identity.exp;
      ws.send(JSON.stringify({ type: 'refresh_ok', exp: identity.exp || null }));
      return;
    }

    if (!(await session.active(identity, denylist)) || !session.permitted(identity, 'bridge', bridge)) {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid token' }));
      ws.close(1008, 'Session expired or access changed');
      return;
    }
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
      // Throttle meter events at the relay to ~10fps per bridge to protect operators
      // on slow connections. Other events pass through immediately.
      if (msg.event === 'METER_UPDATE') {
        const now = Date.now();
        if (!bridge.lastMeterForward || now - bridge.lastMeterForward >= 100) {
          bridge.lastMeterForward = now;
          for (const opId of bridge.operators) {
            const op = operators.get(opId);
            if (op && op.ws.readyState === WebSocket.OPEN) op.ws.send(JSON.stringify(msg));
          }
        }
      } else {
        for (const opId of bridge.operators) {
          const op = operators.get(opId);
          if (op && op.ws.readyState === WebSocket.OPEN) op.ws.send(JSON.stringify(msg));
        }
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
        // Clean up persistent mapping (only if still pointing to this bridge)
        if (bridge.persistentId) {
          if (persistentToBridgeId.get(bridge.persistentId) === bridgeId) {
            persistentToBridgeId.delete(bridge.persistentId);
          }
          if (bridgeRegistry[bridge.persistentId]) {
            bridgeRegistry[bridge.persistentId].lastSeen = new Date().toISOString();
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
              persistentId: bridge.persistentId || null,
            }));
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
  let authInFlight = false;
  let identity = { mode: null, claims: null, tenant: null, sub: null, jti: null, exp: null };

  const authTimeout = setTimeout(() => {
    if (!authenticated) { ws.send(JSON.stringify({ type: 'error', message: 'Join timeout' })); ws.close(); }
  }, 10000);

  session.receive(ws, async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON' })); return;
    }

    // ── Join ──
    if (!authenticated && msg.type === 'join') {
      if (authInFlight) return;
      authInFlight = true;
      clearTimeout(authTimeout);

      // ─────────────────────────────────────────────────────────────
      // AUTH GATE — runs before any join path is considered.
      //
      // This check used to live inside the `msg.token` branch only, which
      // meant `{type:'join', persistentId:'…'}` or `{type:'join',
      // joinCode:'…'}` reached full command control with no secret at all.
      // Combined with the (previously public) /api/known-bridges listing,
      // that was an anonymous internet path to a church's console, cameras
      // and switcher. The secret is now mandatory on EVERY join shape.
      //
      // The error is deliberately generic — "Invalid credentials" for every
      // failure, credential-shaped or authorization-shaped — so it doesn't
      // tell a prober which half they got wrong. That now covers the JWT
      // reasons too: expired, revoked, wrong tenant and unsigned all look
      // identical on the wire and are distinguished only in our journal.
      // Do not split this back into per-case messages.
      //
      // As of Phase 1 the accepted credential is EITHER a session JWT minted
      // by productionaio.com or the legacy shared secret, chosen by token
      // shape (lib/auth.js). Both are honoured through the migration.
      // ─────────────────────────────────────────────────────────────
      let decision;
      try {
        decision = await auth.authenticate(msg.token);
      } finally {
        authInFlight = false;
      }
      if (!decision.ok) {
        console.warn(`[operator] join REJECTED from ${ip} — ${decision.reason} ` +
          `(joinCode:${msg.joinCode ? 'y' : 'n'} persistentId:${msg.persistentId ? 'y' : 'n'})`);
        ws.send(JSON.stringify({ type: 'error', message: 'Invalid credentials' }));
        ws.close(); return;
      }

      if (decision.mode === 'jwt') {
        identity = {
          mode: 'jwt',
          claims: decision.claims,
          tenant: decision.claims.tenant,
          sub: decision.claims.sub,
          jti: decision.claims.jti,
          exp: decision.claims.exp,
        };
      } else {
        identity = { mode: 'secret', claims: null, tenant: null, sub: null, jti: null, exp: null };
      }

      // Token verified. Now resolve WHICH bridge: by code, persistent ID,
      // or explicit bridgeId (legacy).
      let resolvedBridgeId = null;

      if (msg.joinCode) {
        resolvedBridgeId = findBridgeByCode(msg.joinCode);
        if (!resolvedBridgeId) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid or expired join code' }));
          ws.close(); return;
        }
      } else if (msg.persistentId) {
        // Join by persistent bridge ID
        resolvedBridgeId = persistentToBridgeId.get(msg.persistentId);
        if (!resolvedBridgeId) {
          const known = bridgeRegistry[msg.persistentId];
          if (known) {
            ws.send(JSON.stringify({
              type: 'error',
              message: `"${known.name}" is currently offline. Last seen ${known.lastSeen}.`,
              offline: true, bridgeName: known.name, persistentId: msg.persistentId,
            }));
          } else {
            ws.send(JSON.stringify({ type: 'error', message: 'Unknown bridge ID' }));
          }
          ws.close(); return;
        }
      } else if (msg.bridgeId) {
        // Explicit bridge ID (token already verified above)
        resolvedBridgeId = msg.bridgeId;
      } else if (bridges.size === 1) {
        // Single bridge connected — unambiguous, pick it
        resolvedBridgeId = bridges.keys().next().value;
      } else {
        // Authenticated but no target given and more than one to choose from.
        // Note this path stays open (no ws.close()) so the client can pick.
        //
        // Scoped to the caller's own tenant. Before Phase 1 this listed every
        // bridge on the relay to anyone holding the shared secret — which,
        // once churches other than Jordan's are on the box, is a cross-tenant
        // disclosure of who else is a customer and which of their rigs is
        // live. A legacy shared-secret caller still sees everything, because
        // that is the access level the secret already grants and narrowing it
        // would break v1.4.20 mid-migration.
        const available = [];
        for (const [id, b] of bridges) {
          if (identity.mode === 'jwt' && !scopes.isAdmin(identity.claims) && b.tenant && b.tenant !== identity.tenant) continue;
          available.push({ id, name: b.name, joinCode: b.joinCode, operators: b.operators.size });
        }
        ws.send(JSON.stringify({ type: 'bridge_list', bridges: available, message: 'Choose a bridge to connect to' }));
        return;
      }

      const targetBridge = bridges.get(resolvedBridgeId);
      if (!targetBridge) {
        ws.send(JSON.stringify({ type: 'error', message: 'Bridge not found or offline' }));
        ws.close(); return;
      }

      // ── Authorization. Authentication said WHO; this says WHETHER. ──
      // Skipped for the legacy shared-secret path, which has no claims to
      // check and is exactly as permissive as it was before Phase 1. That
      // asymmetry is the migration: it disappears when the legacy branch does.
      if (identity.mode === 'jwt') {
        const allowed = scopes.canJoinBridge(identity.claims, targetBridge);
        if (!allowed.ok) {
          // Same generic wire message as a bad signature. A tenant-mismatch
          // reply that said so would confirm to an outsider that a given
          // persistentId is a live bridge belonging to somebody else.
          console.warn(`[operator] join REJECTED from ${ip} — ${allowed.reason} ` +
            `(sub=${identity.claims.sub} tenant=${identity.tenant} role=${identity.claims.role} ` +
            `→ bridge "${targetBridge.name}" tenant=${targetBridge.tenant || 'legacy'})`);
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid credentials' }));
          ws.close(); return;
        }
        if (allowed.legacyBridge) {
          // The transition allowance in lib/scopes.js fired: a JWT operator
          // reached a bridge that registered with the old shared secret and so
          // carries no tenant. Counted, not silent — this number reaching zero
          // is the signal that cross-tenant isolation is fully in force and the
          // allowance can be deleted.
          legacyBridgeJoins++;
          console.warn(`[operator] legacy-bridge join: sub=${identity.claims.sub} ` +
            `tenant=${identity.tenant} → un-tenanted bridge "${targetBridge.name}" ` +
            `(total ${legacyBridgeJoins})`);
        }
      }

      targetBridgeId = resolvedBridgeId;
      operatorId = uuidv4();
      authenticated = true;
      const name = msg.name || 'Unnamed Operator';

      operators.set(operatorId, {
        ws, operatorId, bridgeId: targetBridgeId, name, connectedAt: Date.now(),
        sessionIdentity: identity,
        authMode: identity.mode,
        tenant: identity.tenant,
        sub: identity.sub,
        role: identity.claims ? identity.claims.role : null,
        tokenExp: identity.exp,
      });
      targetBridge.operators.add(operatorId);

      ws.send(JSON.stringify({
        type: 'joined', operatorId, bridgeId: targetBridgeId,
        bridgeName: targetBridge.name,
        persistentId: targetBridge.persistentId || null,
        metadata: targetBridge.metadata || {},
        hasProject: targetBridge.hasProject || false,
        projectName: targetBridge.projectName || '',
        message: `Connected to "${targetBridge.name}"`,
      }));

      if (targetBridge.ws.readyState === WebSocket.OPEN) {
        targetBridge.ws.send(JSON.stringify({ type: 'operator_joined', operatorId, name, totalOperators: targetBridge.operators.size }));
      }

      console.log(`[operator] "${name}" joined bridge "${targetBridge.name}" ` +
        `${msg.joinCode ? `(code: ${msg.joinCode})` : msg.persistentId ? `(persistent: ${msg.persistentId.slice(0, 8)}...)` : ''} ` +
        `— auth: ${auth.describe(decision)}`);
      return;
    }

    if (!authenticated) { ws.send(JSON.stringify({ type: 'error', message: 'Not joined' })); return; }

    // ── In-band token refresh ──
    // Renewed over the open socket rather than by reconnecting: the connection
    // carries the join, the operator's subscriptions and (from Phase 3) a live
    // WebRTC session, none of which should be torn down every 15 minutes.
    if (msg.type === 'refresh') {
      const swapped = await applyRefresh(msg.token, identity, `operator ${operatorId.slice(0, 8)}`);
      if (!swapped.ok) {
        // Not a disconnect — the existing token is still good until its own
        // expiry, and dropping an operator mid-service over one failed refresh
        // is a worse outcome than a token that simply runs out.
        ws.send(JSON.stringify({ type: 'refresh_rejected', message: 'Invalid token' }));
        return;
      }
      if (!session.permitted(swapped.identity, 'operator', bridges.get(targetBridgeId))) {
        ws.send(JSON.stringify({ type: 'refresh_rejected', message: 'Invalid token' }));
        ws.close(1008, 'Access changed');
        return;
      }
      identity = swapped.identity;
      const rec = operators.get(operatorId);
      if (rec) {
        rec.authMode = identity.mode;
        rec.tenant = identity.tenant;
        rec.sub = identity.sub;
        rec.role = identity.claims ? identity.claims.role : null;
        rec.tokenExp = identity.exp;
      }
      ws.send(JSON.stringify({ type: 'refresh_ok', exp: identity.exp || null }));
      return;
    }

    const destination = bridges.get(targetBridgeId);
    if (!(await session.active(identity, denylist)) || !session.permitted(identity, 'operator', destination) ||
        (destination && !(await session.active(destination.sessionIdentity, denylist)))) {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid credentials' }));
      ws.close(1008, 'Session expired or access changed');
      return;
    }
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
  let registryDirty = false;
  for (const [id, bridge] of bridges) {
    if (now - bridge.lastHeartbeat > BRIDGE_TIMEOUT) {
      console.log(`[cleanup] Bridge "${bridge.name}" timed out, removing`);
      if (bridge.joinCode) joinCodes.delete(bridge.joinCode);
      // Clean up persistent mapping (guard: only if still pointing to this bridge)
      if (bridge.persistentId) {
        if (persistentToBridgeId.get(bridge.persistentId) === id) {
          persistentToBridgeId.delete(bridge.persistentId);
        }
        if (bridgeRegistry[bridge.persistentId]) {
          bridgeRegistry[bridge.persistentId].lastSeen = new Date().toISOString();
          registryDirty = true;
        }
      }
      // Notify operators and remove them from the operators map
      for (const opId of bridge.operators) {
        const op = operators.get(opId);
        if (op) {
          if (op.ws.readyState === WebSocket.OPEN) {
            op.ws.send(JSON.stringify({
              type: 'bridge_disconnected',
              message: 'Bridge timed out',
              persistentId: bridge.persistentId || null,
            }));
          }
          operators.delete(opId);
        }
      }
      bridge.ws.close();
      bridges.delete(id);
    }
  }
  if (registryDirty) saveRegistry();
}, HEARTBEAT_INTERVAL);

// ─── Registry Maintenance — prune entries older than 90 days ────────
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
  console.log(`  Known bridges: http://localhost:${PORT}/api/known-bridges  (auth)`);
  console.log(`  TURN creds:    POST http://localhost:${PORT}/api/turn-credentials  (auth)`);
  console.log(`  Auth stats:    http://localhost:${PORT}/api/auth-stats  (auth)`);
  console.log(`\n  RELAY_SECRET: ✅ set`);
  // Not fail-closed, on purpose. During the parallel-run window the relay is
  // expected to run with no keys at all and serve only shared-secret clients;
  // refusing to start without them would let the JWT rollout take the relay
  // down before a single JWT client existed.
  const kids = relayJwt.loadedKids();
  console.log(`  Relay JWT:    ${kids.length
    ? `✅ ${kids.length} public key(s) from ${relayJwt.keyDir()} — kid ${kids.join(', ')}`
    : `⚠️  no public keys in ${relayJwt.keyDir()} — JWT clients will be rejected, shared secret still works`}`);
  console.log(`  Denylist:     ${process.env.REDIS_URL
    ? '✅ REDIS_URL set'
    : '⚠️  REDIS_URL unset — revoked tokens are NOT rejected (they expire within 15 min)'}`);
  console.log(`  TURN secret:  ${TURN_STATIC_AUTH_SECRET.trim()
    ? `✅ set (ttl ${TURN_TTL_SECONDS}s, realm ${TURN_REALM})`
    : '⚠️  unset — /api/turn-credentials will return 503'}`);
  console.log(`  Registry:    ${Object.keys(bridgeRegistry).length} known bridges\n`);
});
