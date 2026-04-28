/**
 * Production AIO — Stripe payments + license fulfillment service
 *
 * Tiny Express server, separate from server.js, that exposes endpoints needing
 * the Stripe secret key. Listens on 127.0.0.1:3101; nginx proxies
 * /billing-portal/* on app.productionaio.com to here.
 *
 *   GET  /billing-portal/health                — service health + stripe mode
 *   POST /billing-portal/webhook               — Stripe webhook (raw body,
 *                                                signature-verified). Generates a
 *                                                license key on
 *                                                checkout.session.completed and
 *                                                emails it to the customer.
 *   POST /billing-portal/create-portal-session — open Stripe billing portal
 *                                                (auth-gated, currently stubbed)
 *
 * Secrets are read from the environment, never committed:
 *   STRIPE_SECRET_KEY        sk_test_… or sk_live_…
 *   STRIPE_WEBHOOK_SECRET    whsec_…  — required for /webhook
 *   STRIPE_PORTAL_CONFIG_ID  bpc_…    — optional
 *   RESEND_API_KEY           re_…     — required to send license emails
 *   EMAIL_FROM               address  — defaults to noreply@productionaio.com.
 *                                       Falls back to onboarding@resend.dev if
 *                                       Resend reports the domain isn't verified
 *                                       (verify productionaio.com at
 *                                       https://resend.com/domains).
 *   CLERK_SECRET_KEY         sk_…     — optional, gates /create-portal-session
 *   ISSUED_DIR               path     — defaults to /var/lib/paio-payments/issued
 *   PORT                     defaults to 3101
 *
 * Run via systemd:
 *
 *     [Service]
 *     EnvironmentFile=/etc/productionaio-relay/payments.env
 *     ExecStart=/usr/bin/node /opt/productionaio-relay/server-payments.js
 *
 * Where /etc/productionaio-relay/payments.env is mode 0600, root-owned.
 */

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ── Config ───────────────────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT, 10) || 3101;
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || null;
const STRIPE_PORTAL_CONFIG_ID = process.env.STRIPE_PORTAL_CONFIG_ID || null;
const RESEND_API_KEY = process.env.RESEND_API_KEY || null;
const EMAIL_FROM = process.env.EMAIL_FROM || 'noreply@productionaio.com';
const EMAIL_FROM_FALLBACK = 'onboarding@resend.dev';
const ISSUED_DIR = process.env.ISSUED_DIR || '/var/lib/paio-payments/issued';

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

try {
    fs.mkdirSync(ISSUED_DIR, { recursive: true, mode: 0o700 });
} catch (err) {
    console.error(`FATAL: could not create ISSUED_DIR=${ISSUED_DIR}: ${err.message}`);
    process.exit(1);
}

// ── License key generation ──────────────────────────────────────────────────
//
// MUST stay in lock-step with main.js (Electron app validator) and
// scripts/gen-license.js (CLI generator). Same secret, same algorithm.
// Rotating LICENSE_SECRET invalidates every previously issued key, so all three
// copies must update together if you ever change it.
const LICENSE_SECRET = 'paio-LK-2f9a4d7c1b8e5630aabd9e5f3104872e';
const LICENSE_APP_ID = 'com.productionaio.app';

function generateLicenseKey() {
    const body = crypto.randomBytes(8).toString('hex').toUpperCase();
    const tag = crypto.createHmac('sha256', LICENSE_SECRET)
        .update(LICENSE_APP_ID + ':' + body)
        .digest('hex')
        .toUpperCase()
        .slice(0, 12);
    return (body + tag).match(/.{4}/g).join('-');
}

// ── Idempotency: per-session issuance records ───────────────────────────────
//
// Stripe will retry webhook delivery for ~3 days on any non-2xx response.
// We persist the generated key keyed by session.id so retries reuse the same
// key instead of issuing a new one each time, and so a manual fulfillment
// fallback has the data even if the email send permanently fails.
function recordPath(sessionId) {
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
        throw new Error(`refusing to use untrusted session id: ${sessionId}`);
    }
    return path.join(ISSUED_DIR, sessionId + '.json');
}

function readRecord(sessionId) {
    try {
        return JSON.parse(fs.readFileSync(recordPath(sessionId), 'utf8'));
    } catch (e) {
        return null;
    }
}

function writeRecord(sessionId, data) {
    fs.writeFileSync(recordPath(sessionId), JSON.stringify(data, null, 2), { mode: 0o600 });
}

// ── Email sending (Resend) ──────────────────────────────────────────────────
class DomainNotVerifiedError extends Error {}

async function resendSend(from, to, subject, html, text) {
    if (!RESEND_API_KEY) {
        throw new Error('RESEND_API_KEY not set');
    }
    const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${RESEND_API_KEY}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ from, to, subject, html, text }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
        const message = (body && body.message) || `Resend HTTP ${res.status}`;
        // Resend returns 403 with name=validation_error / message includes
        // "domain is not verified" when the FROM address's domain hasn't been
        // verified in the Resend dashboard.
        if (res.status === 403 && /domain.*not\s*verified|verify.*domain/i.test(message)) {
            throw new DomainNotVerifiedError(message);
        }
        throw new Error(message);
    }
    return body; // { id: '...' }
}

function renderLicenseEmail(key) {
    const downloadUrl = 'https://productionaio.com/download.html';
    const supportEmail = 'support@productionaio.com';

    const text = [
        'Hi there,',
        '',
        'Thanks for subscribing to Production AIO. Here is your license key:',
        '',
        '    ' + key,
        '',
        'Open Production AIO and paste it into the trial banner at the top of the app, or enter it when prompted on the license screen.',
        '',
        'Don\'t have it installed yet?',
        downloadUrl,
        '',
        'Questions? Reply to this email or write to ' + supportEmail + '.',
        '',
        '— Production AIO',
    ].join('\n');

    // Light email body. Inline styles only — many clients strip <style> tags.
    const html = `<!doctype html>
<html><body style="margin:0;padding:0;background:#f5f6f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1a1d22;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f5f6f8;padding:32px 16px;">
    <tr><td align="center">
      <table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#ffffff;border:1px solid #e3e6eb;border-radius:8px;">
        <tr><td style="padding:32px 32px 8px;">
          <div style="font-family:'JetBrains Mono',ui-monospace,Menlo,monospace;font-size:11px;font-weight:500;letter-spacing:0.12em;text-transform:uppercase;color:#5b626c;">PRODUCTION AIO</div>
        </td></tr>
        <tr><td style="padding:8px 32px 0;">
          <h1 style="margin:0 0 12px;font-size:22px;font-weight:500;letter-spacing:-0.01em;color:#1a1d22;">Your license key is ready</h1>
          <p style="margin:0 0 24px;font-size:14.5px;line-height:1.55;color:#4a525c;">Thanks for subscribing. Paste the key below into the trial banner at the top of Production AIO, or enter it on the license screen.</p>
        </td></tr>
        <tr><td style="padding:0 32px;">
          <div style="border:1px solid #e3e6eb;border-radius:6px;background:#f9fafb;padding:18px 20px;font-family:'JetBrains Mono',ui-monospace,Menlo,monospace;font-size:15px;font-weight:500;color:#1a1d22;letter-spacing:0.04em;text-align:center;">${key}</div>
        </td></tr>
        <tr><td style="padding:24px 32px 8px;">
          <a href="${downloadUrl}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;font-size:13.5px;font-weight:500;text-decoration:none;border-radius:5px;">Download Production AIO →</a>
        </td></tr>
        <tr><td style="padding:24px 32px 32px;border-top:1px solid #e3e6eb;margin-top:24px;">
          <p style="margin:24px 0 0;font-size:13px;line-height:1.55;color:#5b626c;">Questions? Reply to this email or write to <a href="mailto:${supportEmail}" style="color:#2563eb;text-decoration:none;">${supportEmail}</a>.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

    return { html, text, subject: 'Your Production AIO license key' };
}

async function sendLicenseEmail(toEmail, key) {
    const { html, text, subject } = renderLicenseEmail(key);
    try {
        const result = await resendSend(EMAIL_FROM, toEmail, subject, html, text);
        return { ok: true, from: EMAIL_FROM, id: result.id };
    } catch (err) {
        if (err instanceof DomainNotVerifiedError) {
            console.warn(`[email] FROM=${EMAIL_FROM} not verified in Resend; falling back to ${EMAIL_FROM_FALLBACK}. Verify the domain at https://resend.com/domains to remove the fallback.`);
            const result = await resendSend(EMAIL_FROM_FALLBACK, toEmail, subject, html, text);
            return { ok: true, from: EMAIL_FROM_FALLBACK, id: result.id, fallback: true };
        }
        throw err;
    }
}

// ── Webhook handler ─────────────────────────────────────────────────────────
async function handleStripeWebhook(req, res) {
    if (!STRIPE_WEBHOOK_SECRET) {
        console.error('[webhook] STRIPE_WEBHOOK_SECRET not set; rejecting');
        return res.status(503).send('webhook secret not configured');
    }
    const signature = req.get('stripe-signature');
    if (!signature) {
        return res.status(400).send('missing stripe-signature header');
    }

    let event;
    try {
        event = stripe.webhooks.constructEvent(req.body, signature, STRIPE_WEBHOOK_SECRET);
    } catch (err) {
        console.error(`[webhook] signature verification failed: ${err.message}`);
        return res.status(400).send(`invalid signature: ${err.message}`);
    }

    if (event.type !== 'checkout.session.completed') {
        // Not a fulfillment event — acknowledge so Stripe doesn't retry.
        return res.status(200).json({ received: true, ignored: event.type });
    }

    const session = event.data.object;
    const sessionId = session.id;
    const customerEmail = session.customer_details && session.customer_details.email;
    const customerId = session.customer || null;

    if (!customerEmail) {
        console.error(`[webhook] ${sessionId}: no customer_details.email; cannot deliver license`);
        // 200 — retrying won't help, this needs manual intervention.
        return res.status(200).json({ received: true, error: 'no customer email' });
    }

    // Idempotency: reuse the previously-issued key on retries.
    let record = readRecord(sessionId);
    if (!record) {
        record = {
            sessionId,
            customerId,
            customerEmail,
            licenseKey: generateLicenseKey(),
            note: `stripe:${sessionId}`,
            issuedAt: new Date().toISOString(),
            emailSent: false,
            emailAttempts: 0,
        };
        writeRecord(sessionId, record);
        console.log(`[webhook] ${sessionId}: issued key for ${customerEmail}`);
    } else {
        console.log(`[webhook] ${sessionId}: reusing previously-issued key (retry)`);
    }

    // Try to send the email. If it fails, return 500 so Stripe retries.
    record.emailAttempts += 1;
    record.lastAttemptAt = new Date().toISOString();
    try {
        const sendResult = await sendLicenseEmail(record.customerEmail, record.licenseKey);
        record.emailSent = true;
        record.emailSentAt = new Date().toISOString();
        record.emailFrom = sendResult.from;
        record.emailId = sendResult.id;
        if (sendResult.fallback) record.emailFallback = true;
        writeRecord(sessionId, record);
        console.log(`[webhook] ${sessionId}: emailed ${customerEmail} (resend id=${sendResult.id})`);
        return res.status(200).json({ received: true, fulfilled: true });
    } catch (err) {
        record.lastError = err.message;
        writeRecord(sessionId, record);
        console.error(`[webhook] ${sessionId}: email send failed (attempt ${record.emailAttempts}): ${err.message}`);
        console.error(`[webhook] MANUAL ACTION may be needed — record at ${recordPath(sessionId)}: customer=${customerEmail} key=${record.licenseKey}`);
        // 500 lets Stripe retry. Idempotency above ensures no duplicate keys.
        return res.status(500).json({ received: true, error: 'email send failed', detail: err.message });
    }
}

// ── Auth middleware (existing) ──────────────────────────────────────────────
function requireAuthenticatedUser(req, res, next) {
    const auth = req.get('authorization') || '';
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: 'missing bearer token' });
    if (!process.env.CLERK_SECRET_KEY) {
        return res.status(503).json({
            error: 'auth not configured',
            detail: 'CLERK_SECRET_KEY is not set on this server. The /billing-portal endpoint cannot resolve the caller\'s Stripe customer ID without it.'
        });
    }
    return res.status(501).json({
        error: 'not implemented',
        detail: 'Clerk session verification not yet wired up.'
    });
}

// ── App + routes ────────────────────────────────────────────────────────────
const app = express();

// CRITICAL: the webhook needs the raw body for signature verification, so we
// apply body parsers per-route rather than globally.
app.post('/billing-portal/webhook', express.raw({ type: 'application/json', limit: '256kb' }), handleStripeWebhook);

app.get('/billing-portal/health', (req, res) => {
    res.json({
        ok: true,
        service: 'server-payments',
        stripeMode: STRIPE_SECRET_KEY.startsWith('sk_live_') ? 'live' : 'test',
        webhookConfigured: !!STRIPE_WEBHOOK_SECRET,
        emailConfigured: !!RESEND_API_KEY,
    });
});

app.post('/billing-portal/create-portal-session',
    express.json({ limit: '32kb' }),
    requireAuthenticatedUser,
    async (req, res) => {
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
    }
);

app.use((req, res) => res.status(404).json({ error: 'not found' }));

const server = app.listen(PORT, '127.0.0.1', () => {
    console.log(`server-payments listening on 127.0.0.1:${PORT} (${STRIPE_SECRET_KEY.startsWith('sk_live_') ? 'live' : 'test'} mode, webhook=${!!STRIPE_WEBHOOK_SECRET}, email=${!!RESEND_API_KEY})`);
});

const shutdown = (signal) => {
    console.log(`${signal} received — shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
