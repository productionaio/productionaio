/**
 * Production AIO — Stripe payments helper service
 *
 * Tiny Express server, separate from server.js, that exposes endpoints needing
 * the Stripe secret key. Listens on 127.0.0.1:3101; nginx proxies
 * /billing-portal/* on app.productionaio.com to here.
 *
 * Secrets are read from the environment, never committed:
 *   STRIPE_SECRET_KEY        sk_test_… or sk_live_…
 *   STRIPE_PORTAL_CONFIG_ID  bpc_…              (optional)
 *   CLERK_SECRET_KEY         sk_…               (TODO — used to verify session
 *                                                tokens before opening a portal
 *                                                session for an authenticated
 *                                                user. See note below.)
 *   PORT                     defaults to 3101
 *
 * Run via systemd, e.g.:
 *
 *     [Service]
 *     EnvironmentFile=/etc/productionaio-relay/payments.env
 *     ExecStart=/usr/bin/node /opt/productionaio-relay/server-payments.js
 *
 * Where /etc/productionaio-relay/payments.env is mode 0600, root-owned, and
 * contains:
 *
 *     STRIPE_SECRET_KEY=sk_test_…
 *     STRIPE_PORTAL_CONFIG_ID=bpc_…
 *     CLERK_SECRET_KEY=sk_…
 */

const express = require('express');

const PORT = parseInt(process.env.PORT, 10) || 3101;
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const STRIPE_PORTAL_CONFIG_ID = process.env.STRIPE_PORTAL_CONFIG_ID || null;

if (!STRIPE_SECRET_KEY) {
    console.error('FATAL: STRIPE_SECRET_KEY not set in environment. Refusing to start.');
    process.exit(1);
}

let stripe;
try {
    stripe = require('stripe')(STRIPE_SECRET_KEY);
} catch (err) {
    console.error('FATAL: failed to initialize stripe SDK:', err.message);
    console.error('Run `npm install stripe` in the relay/ directory.');
    process.exit(1);
}

const app = express();
app.use(express.json({ limit: '32kb' }));

// ── Auth middleware ─────────────────────────────────────────────────────────
//
// SECURITY: every endpoint here can act on behalf of a Stripe customer, so we
// MUST authenticate the caller — otherwise anyone can open a billing-portal
// session for any cus_… they can guess.
//
// The intended flow:
//   1. Browser sends `Authorization: Bearer <clerk-session-token>`
//   2. We verify the token with Clerk's backend SDK
//   3. We look up the verified user's stripe_customer_id from their Clerk
//      `publicMetadata` / `privateMetadata`
//   4. We open the portal session for that customer ID — never one supplied by
//      the client
//
// Step 2 needs CLERK_SECRET_KEY (not yet provisioned), so until that lands the
// middleware refuses every request. The endpoint is wired up but inert; the
// portal.html UI uses a mailto fallback in the meantime.
function requireAuthenticatedUser(req, res, next) {
    const auth = req.get('authorization') || '';
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (!match) {
        return res.status(401).json({ error: 'missing bearer token' });
    }

    if (!process.env.CLERK_SECRET_KEY) {
        return res.status(503).json({
            error: 'auth not configured',
            detail: 'CLERK_SECRET_KEY is not set on this server. The /billing-portal endpoint cannot resolve the caller\'s Stripe customer ID without it.'
        });
    }

    // TODO: verify match[1] against Clerk's backend SDK and look up the
    //       caller's stripe_customer_id from user metadata. For now, fail
    //       closed.
    return res.status(501).json({
        error: 'not implemented',
        detail: 'Clerk session verification not yet wired up.'
    });
}

// ── Endpoints ───────────────────────────────────────────────────────────────

app.get('/billing-portal/health', (req, res) => {
    res.json({ ok: true, service: 'server-payments', stripeMode: STRIPE_SECRET_KEY.startsWith('sk_live_') ? 'live' : 'test' });
});

app.post('/billing-portal/create-portal-session', requireAuthenticatedUser, async (req, res) => {
    // requireAuthenticatedUser populates req.stripeCustomerId from the verified
    // Clerk session — we never trust customerId from the request body.
    const customerId = req.stripeCustomerId;
    if (!customerId) {
        return res.status(400).json({ error: 'no stripe customer linked to this user' });
    }

    try {
        const session = await stripe.billingPortal.sessions.create({
            customer: customerId,
            return_url: 'https://app.productionaio.com/portal.html',
            ...(STRIPE_PORTAL_CONFIG_ID ? { configuration: STRIPE_PORTAL_CONFIG_ID } : {}),
        });
        return res.json({ url: session.url });
    } catch (err) {
        console.error('stripe portal session error:', err.message);
        return res.status(502).json({ error: 'stripe error', detail: err.message });
    }
});

app.use((req, res) => res.status(404).json({ error: 'not found' }));

const server = app.listen(PORT, '127.0.0.1', () => {
    console.log(`server-payments listening on 127.0.0.1:${PORT} (${STRIPE_SECRET_KEY.startsWith('sk_live_') ? 'live' : 'test'} mode)`);
});

const shutdown = (signal) => {
    console.log(`${signal} received — shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
