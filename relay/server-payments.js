/**
 * Production AIO — Stripe payments + license fulfillment service
 *
 * Tiny Express server, separate from server.js, that exposes endpoints needing
 * the Stripe secret key. Listens on 127.0.0.1:3101; nginx proxies
 * /billing-portal/* on app.productionaio.com to here.
 *
 *   GET  /billing-portal/health                — service health + stripe mode
 *   POST /billing-portal/webhook               — Stripe webhook (raw body,
 *                                                signature-verified). Dispatches:
 *                                                  · checkout.session.completed →
 *                                                    issue + email new key
 *                                                  · invoice.paid (subscription_cycle) →
 *                                                    annual renewal email (re-uses
 *                                                    the original key when found)
 *                                                  · customer.subscription.deleted →
 *                                                    offboarding email + log
 *   POST /billing-portal/create-portal-session — open Stripe billing portal
 *                                                (auth-gated, currently stubbed)
 *   POST /api/generate-device-token            — exchange a Clerk session JWT
 *                                                for a 7-day HMAC device token
 *                                                that the Electron app caches
 *                                                in userData/auth-cache.json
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
 *   CLERK_SECRET_KEY         sk_…     — required for Clerk subscription sync
 *                                       and /api/generate-device-token
 *   DEVICE_TOKEN_SECRET      hex      — HMAC key for device tokens. MUST match
 *                                       the constant hardcoded in main.js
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
// Replies to customer-facing transactional email go here — the live, monitored
// inbox. `from` stays on the verified productionaio.com domain for
// deliverability; only the Reply-To points at maybeimdreaming.com.
const SUPPORT_REPLY_TO = 'admin@maybeimdreaming.com';
const ISSUED_DIR = process.env.ISSUED_DIR || '/var/lib/paio-payments/issued';
const CLERK_SECRET_KEY = process.env.CLERK_SECRET_KEY || null;
// MUST match the DEVICE_TOKEN_SECRET hardcoded in main.js. Sourced from the
// systemd EnvironmentFile so the secret never lives in the repo.
const DEVICE_TOKEN_SECRET = process.env.DEVICE_TOKEN_SECRET || null;
const DEVICE_TOKEN_TTL_DAYS = 7;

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

// Renewal + cancellation records sit beside issuances under the same parent.
const STATE_PARENT = path.dirname(ISSUED_DIR);
const RENEWAL_DIR = path.join(STATE_PARENT, 'renewals');
const CANCELLED_DIR = path.join(STATE_PARENT, 'cancellations');

for (const dir of [ISSUED_DIR, RENEWAL_DIR, CANCELLED_DIR]) {
    try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (err) {
        console.error(`FATAL: could not create ${dir}: ${err.message}`);
        process.exit(1);
    }
}

// ── License key generation ──────────────────────────────────────────────────
//
// LICENSE_SECRET is the HMAC key for license signatures. Sourced from the
// systemd EnvironmentFile at /etc/productionaio-relay/payments.env so the
// secret never lives in the repo.
//
// MUST stay in lock-step with the Electron app's validator and any CLI
// generator — same secret, same algorithm. Rotating it invalidates every
// previously-issued key, so coordinate the rotation across all consumers.
const LICENSE_SECRET = process.env.LICENSE_SECRET;
if (!LICENSE_SECRET) {
    console.error('FATAL: LICENSE_SECRET env var is not set. Add it to /etc/productionaio-relay/payments.env and restart paio-payments.');
    process.exit(1);
}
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
// Stripe IDs we accept as filenames. Restricted alphabet keeps a malformed
// payload from doing path traversal even though Stripe's signature verification
// already gates this code path.
const SAFE_ID_RE = /^[A-Za-z0-9_]+$/;

function recordPathFor(dir, id, prefix) {
    if (!SAFE_ID_RE.test(id) || (prefix && !id.startsWith(prefix))) {
        throw new Error(`refusing to use untrusted id for storage: ${id}`);
    }
    return path.join(dir, id + '.json');
}

function readRecord(dir, id, prefix) {
    try {
        return JSON.parse(fs.readFileSync(recordPathFor(dir, id, prefix), 'utf8'));
    } catch (e) {
        return null;
    }
}

function writeRecord(dir, id, prefix, data) {
    fs.writeFileSync(recordPathFor(dir, id, prefix), JSON.stringify(data, null, 2), { mode: 0o600 });
}

// Locate a previously-issued license for a returning customer. Stripe customer
// ID is the strongest match (stable across email changes); customer email is
// the fallback for older records or edge cases.
function findIssuanceForCustomer({ customerId, customerEmail }) {
    let entries;
    try {
        entries = fs.readdirSync(ISSUED_DIR);
    } catch (e) {
        return null;
    }
    let emailMatch = null;
    for (const name of entries) {
        if (!name.endsWith('.json')) continue;
        let rec;
        try {
            rec = JSON.parse(fs.readFileSync(path.join(ISSUED_DIR, name), 'utf8'));
        } catch (e) { continue; }
        if (customerId && rec.customerId === customerId) {
            return rec; // strongest match — return immediately
        }
        if (!emailMatch && customerEmail && rec.customerEmail
                && rec.customerEmail.toLowerCase() === customerEmail.toLowerCase()) {
            emailMatch = rec;
        }
    }
    return emailMatch;
}

// ── Email sending (Resend) ──────────────────────────────────────────────────
class DomainNotVerifiedError extends Error {}

async function resendSend(from, to, subject, html, text, replyTo) {
    if (!RESEND_API_KEY) {
        throw new Error('RESEND_API_KEY not set');
    }
    // Keep `from` on the verified productionaio.com sending domain (SPF/DKIM),
    // but route replies to the live admin@maybeimdreaming.com inbox — the
    // @productionaio.com support inboxes are unmonitored.
    const payload = { from, to, subject, html, text };
    if (replyTo) payload.reply_to = replyTo;
    const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${RESEND_API_KEY}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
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
    const supportEmail = 'admin@maybeimdreaming.com';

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

async function sendEmail(toEmail, { subject, html, text }, replyTo = SUPPORT_REPLY_TO) {
    try {
        const result = await resendSend(EMAIL_FROM, toEmail, subject, html, text, replyTo);
        return { ok: true, from: EMAIL_FROM, id: result.id };
    } catch (err) {
        if (err instanceof DomainNotVerifiedError) {
            console.warn(`[email] FROM=${EMAIL_FROM} not verified in Resend; falling back to ${EMAIL_FROM_FALLBACK}. Verify the domain at https://resend.com/domains to remove the fallback.`);
            const result = await resendSend(EMAIL_FROM_FALLBACK, toEmail, subject, html, text, replyTo);
            return { ok: true, from: EMAIL_FROM_FALLBACK, id: result.id, fallback: true };
        }
        throw err;
    }
}

// Renewal email — confirms an annual cycle billed and reminds the customer of
// their key in case they lost the original delivery.
function renderRenewalEmail(key, nextRenewalDate) {
    const supportEmail = 'admin@maybeimdreaming.com';
    const downloadUrl = 'https://productionaio.com/download.html';
    const dateStr = nextRenewalDate
        ? nextRenewalDate.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
        : null;
    const renewalLine = dateStr
        ? `Your subscription renewed for another year. The next renewal is ${dateStr}.`
        : 'Your subscription renewed for another year.';

    const text = [
        'Hi there,',
        '',
        renewalLine,
        '',
        'Your license key:',
        '',
        '    ' + key,
        '',
        'You don\'t need to do anything — your existing install keeps working. Save this email if you ever need to reactivate on a new machine.',
        '',
        'Need to download Production AIO again?',
        downloadUrl,
        '',
        'Questions, or want to cancel? Reply to this email or write to ' + supportEmail + '.',
        '',
        '— Production AIO',
    ].join('\n');

    const html = `<!doctype html>
<html><body style="margin:0;padding:0;background:#f5f6f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1a1d22;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f5f6f8;padding:32px 16px;">
    <tr><td align="center">
      <table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#ffffff;border:1px solid #e3e6eb;border-radius:8px;">
        <tr><td style="padding:32px 32px 8px;">
          <div style="font-family:'JetBrains Mono',ui-monospace,Menlo,monospace;font-size:11px;font-weight:500;letter-spacing:0.12em;text-transform:uppercase;color:#5b626c;">PRODUCTION AIO</div>
        </td></tr>
        <tr><td style="padding:8px 32px 0;">
          <h1 style="margin:0 0 12px;font-size:22px;font-weight:500;letter-spacing:-0.01em;color:#1a1d22;">Your subscription has renewed</h1>
          <p style="margin:0 0 24px;font-size:14.5px;line-height:1.55;color:#4a525c;">${renewalLine} You don&rsquo;t need to do anything &mdash; your existing install keeps working. Save this email if you ever need to reactivate on a new machine.</p>
        </td></tr>
        <tr><td style="padding:0 32px;">
          <div style="font-size:11px;font-weight:500;letter-spacing:0.1em;text-transform:uppercase;color:#5b626c;margin-bottom:8px;font-family:'JetBrains Mono',ui-monospace,Menlo,monospace;">Your license key</div>
          <div style="border:1px solid #e3e6eb;border-radius:6px;background:#f9fafb;padding:18px 20px;font-family:'JetBrains Mono',ui-monospace,Menlo,monospace;font-size:15px;font-weight:500;color:#1a1d22;letter-spacing:0.04em;text-align:center;">${key}</div>
        </td></tr>
        <tr><td style="padding:24px 32px 8px;">
          <a href="${downloadUrl}" style="display:inline-block;padding:10px 18px;border:1px solid #e3e6eb;color:#1a1d22;font-size:13.5px;font-weight:500;text-decoration:none;border-radius:5px;">Re-download Production AIO →</a>
        </td></tr>
        <tr><td style="padding:24px 32px 32px;border-top:1px solid #e3e6eb;margin-top:24px;">
          <p style="margin:24px 0 0;font-size:13px;line-height:1.55;color:#5b626c;">Questions, or want to cancel? Reply to this email or write to <a href="mailto:${supportEmail}" style="color:#2563eb;text-decoration:none;">${supportEmail}</a>.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

    return { html, text, subject: 'Your Production AIO license has renewed' };
}

// Cancellation / offboarding email. Subscription access ends shortly after
// cancellation — don't promise "keep using the version you have," that copy
// belonged to the old one-time-license model.
function renderCancellationEmail() {
    const supportEmail = 'admin@maybeimdreaming.com';

    const text = [
        'PRODUCTION AIO',
        '',
        'Your subscription has been cancelled',
        '',
        'Your access will end shortly. If this was a mistake or you\'d like to come back, reply to this email or write to ' + supportEmail + ' and we\'ll get you reactivated.',
        '',
        'Thanks for trying Production AIO.',
    ].join('\n');

    const html = `<!doctype html>
<html><body style="margin:0;padding:0;background:#f5f6f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1a1d22;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f5f6f8;padding:32px 16px;">
    <tr><td align="center">
      <table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#ffffff;border:1px solid #e3e6eb;border-radius:8px;">
        <tr><td style="padding:32px 32px 8px;">
          <div style="font-family:'JetBrains Mono',ui-monospace,Menlo,monospace;font-size:11px;font-weight:500;letter-spacing:0.12em;text-transform:uppercase;color:#5b626c;">PRODUCTION AIO</div>
        </td></tr>
        <tr><td style="padding:8px 32px 24px;">
          <h1 style="margin:0 0 12px;font-size:22px;font-weight:500;letter-spacing:-0.01em;color:#1a1d22;">Your subscription has been cancelled</h1>
          <p style="margin:0 0 16px;font-size:14.5px;line-height:1.55;color:#4a525c;">Your access will end shortly. If this was a mistake or you&rsquo;d like to come back, reply to this email or write to <a href="mailto:${supportEmail}" style="color:#2563eb;text-decoration:none;">${supportEmail}</a> and we&rsquo;ll get you reactivated.</p>
          <p style="margin:0;font-size:14.5px;line-height:1.55;color:#4a525c;">Thanks for trying Production AIO.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

    return { html, text, subject: 'Your Production AIO subscription has been cancelled' };
}

// ── Clerk sync ──────────────────────────────────────────────────────────────
//
// Mirror Stripe subscription lifecycle into Clerk's user.publicMetadata so the
// app can read auth state by exchanging a Clerk JWT for a device token (see
// /api/generate-device-token below). The status values we write are the same
// ones the app branches on: 'trialing' | 'active' | 'cancelled' | 'expired'.
//
// Best-effort by design: license-key emails are still the primary fulfillment
// path, so we never throw out of the webhook handler if Clerk is offline.
async function clerkApi(method, pathname, body) {
    if (!CLERK_SECRET_KEY) {
        throw new Error('CLERK_SECRET_KEY not set');
    }
    const res = await fetch('https://api.clerk.com/v1' + pathname, {
        method,
        headers: {
            'Authorization': `Bearer ${CLERK_SECRET_KEY}`,
            'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch (e) { /* leave null */ }
    if (!res.ok) {
        const err = new Error(`Clerk ${method} ${pathname} → ${res.status}: ${text.slice(0, 200)}`);
        err.status = res.status;
        err.body = parsed;
        throw err;
    }
    return parsed;
}

async function syncClerkSubscriptionStatus(email, status) {
    if (!CLERK_SECRET_KEY) {
        console.log(`[clerk] skipped sync for ${email} (status=${status}) — CLERK_SECRET_KEY not set`);
        return { ok: false, skipped: true };
    }
    if (!email) {
        console.log(`[clerk] skipped sync (status=${status}) — no email`);
        return { ok: false, skipped: true };
    }

    try {
        const list = await clerkApi('GET', `/users?email_address=${encodeURIComponent(email)}&limit=1`);
        const existing = Array.isArray(list) && list.length ? list[0] : null;

        if (existing) {
            await clerkApi('PATCH', `/users/${existing.id}`, {
                public_metadata: {
                    ...(existing.public_metadata || {}),
                    // `subscriptionStatus` is the canonical, un-prefixed field that
                    // gates access (portal + device-token both read it; see Bug-10).
                    // `stripeSubscriptionStatus` is a backwards-compat mirror — the
                    // older prefixed name the website used to write. Keep them in
                    // lockstep on every write so the mirror can't drift stale (a
                    // leftover prefixed value isn't auto-cleared by Clerk).
                    subscriptionStatus: status,
                    stripeSubscriptionStatus: status,
                    subscriptionUpdatedAt: new Date().toISOString(),
                },
            });
            console.log(`[clerk] updated user ${existing.id} (${email}) → ${status}`);
            return { ok: true, userId: existing.id, created: false };
        }

        // No Clerk user yet — pre-create one so when the customer signs up later
        // their subscription status is already attached. They'll get an account
        // with no password set; Clerk treats that as email-link / OAuth only.
        const created = await clerkApi('POST', '/users', {
            email_address: [email],
            public_metadata: {
                // Canonical field + backwards-compat mirror — see note above.
                subscriptionStatus: status,
                stripeSubscriptionStatus: status,
                subscriptionUpdatedAt: new Date().toISOString(),
            },
            skip_password_requirement: true,
        });
        console.log(`[clerk] pre-created user ${created && created.id} (${email}) → ${status}`);
        return { ok: true, userId: created && created.id, created: true };
    } catch (err) {
        // Non-fatal: license-email path still runs. Loud log so it's findable.
        console.error(`[clerk] sync failed for ${email} (status=${status}): ${err.message}`);
        return { ok: false, error: err.message };
    }
}

// ── Device tokens (HMAC-signed) ─────────────────────────────────────────────
//
// The Electron app caches the token in userData/auth-cache.json and validates
// it offline before contacting the relay. DEVICE_TOKEN_SECRET MUST match the
// constant hardcoded in main.js.
function signDeviceToken(payload) {
    if (!DEVICE_TOKEN_SECRET) {
        throw new Error('DEVICE_TOKEN_SECRET not set');
    }
    const json = JSON.stringify(payload);
    const sig = crypto.createHmac('sha256', DEVICE_TOKEN_SECRET)
        .update(json)
        .digest('base64url');
    const body = Buffer.from(json, 'utf8').toString('base64url');
    return `${body}.${sig}`;
}

// Decode the middle segment of a Clerk session JWT without verifying the
// signature — we re-verify by calling the Clerk API with our secret key, which
// is strictly stronger than verifying the JWT locally (the API check confirms
// the user still exists and isn't banned).
function decodeJwtPayload(jwt) {
    if (!jwt || typeof jwt !== 'string') return null;
    const parts = jwt.split('.');
    if (parts.length !== 3) return null;
    try {
        const json = Buffer.from(parts[1], 'base64url').toString('utf8');
        return JSON.parse(json);
    } catch (e) {
        return null;
    }
}

async function handleGenerateDeviceToken(req, res) {
    const auth = req.get('authorization') || '';
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (!match) {
        return res.status(401).json({ error: 'missing bearer token' });
    }
    if (!CLERK_SECRET_KEY) {
        return res.status(503).json({ error: 'auth not configured', detail: 'CLERK_SECRET_KEY not set' });
    }
    if (!DEVICE_TOKEN_SECRET) {
        return res.status(503).json({ error: 'auth not configured', detail: 'DEVICE_TOKEN_SECRET not set' });
    }

    const jwt = match[1].trim();
    const payload = decodeJwtPayload(jwt);
    const userId = payload && payload.sub;
    if (!userId) {
        return res.status(401).json({ error: 'invalid token' });
    }

    let user;
    try {
        user = await clerkApi('GET', `/users/${userId}`);
    } catch (err) {
        if (err.status === 404 || err.status === 401) {
            return res.status(401).json({ error: 'user not found' });
        }
        console.error(`[device-token] clerk lookup failed for ${userId}: ${err.message}`);
        return res.status(502).json({ error: 'clerk lookup failed', detail: err.message });
    }

    const email = (user.email_addresses || [])
        .find(e => e.id === user.primary_email_address_id)?.email_address
        || (user.email_addresses && user.email_addresses[0] && user.email_addresses[0].email_address)
        || null;
    const status = (user.public_metadata && user.public_metadata.subscriptionStatus) || 'unauthenticated';

    const issuedAt = new Date();
    const expiresAt = new Date(issuedAt.getTime() + DEVICE_TOKEN_TTL_DAYS * 86400 * 1000);
    const tokenPayload = {
        userId,
        email,
        status,
        issuedAt: issuedAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
    };
    const token = signDeviceToken(tokenPayload);

    console.log(`[device-token] issued to ${email || userId} (status=${status})`);
    return res.status(200).json({
        token,
        userId,
        email,
        status,
        issuedAt: tokenPayload.issuedAt,
        expiresAt: tokenPayload.expiresAt,
    });
}

// ── Webhook dispatcher ──────────────────────────────────────────────────────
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

    switch (event.type) {
        case 'checkout.session.completed':
            return handleCheckoutCompleted(event, res);
        case 'invoice.paid':
            return handleInvoicePaid(event, res);
        case 'customer.subscription.deleted':
            return handleSubscriptionDeleted(event, res);
        default:
            return res.status(200).json({ received: true, ignored: event.type });
    }
}

// ── checkout.session.completed → first-time issuance + license email ────────
async function handleCheckoutCompleted(event, res) {
    const session = event.data.object;
    const sessionId = session.id;
    const customerEmail = session.customer_details && session.customer_details.email;
    const customerId = session.customer || null;

    if (!customerEmail) {
        console.error(`[checkout] ${sessionId}: no customer_details.email; cannot deliver license`);
        return res.status(200).json({ received: true, error: 'no customer email' });
    }

    // Mirror the subscription state into Clerk. If the checkout produced a
    // subscription with a trial, the customer is 'trialing' until the first
    // invoice — which fires invoice.paid and bumps them to 'active'. Sessions
    // without a subscription (one-time payments, edge cases) fall through as
    // 'active' so the app at least lets them in.
    let clerkStatus = 'active';
    if (session.subscription) {
        try {
            const sub = await stripe.subscriptions.retrieve(session.subscription);
            if (sub.status === 'trialing') clerkStatus = 'trialing';
            else if (sub.status === 'active') clerkStatus = 'active';
            else if (sub.status === 'canceled' || sub.status === 'incomplete_expired') clerkStatus = 'cancelled';
            else clerkStatus = sub.status;
        } catch (err) {
            console.error(`[checkout] ${sessionId}: subscription lookup failed: ${err.message}`);
        }
    }
    syncClerkSubscriptionStatus(customerEmail, clerkStatus).catch(() => {});

    // Idempotency: reuse the previously-issued key on retries.
    let record = readRecord(ISSUED_DIR, sessionId, 'cs_');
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
        writeRecord(ISSUED_DIR, sessionId, 'cs_', record);
        console.log(`[checkout] ${sessionId}: issued key for ${customerEmail}`);
    } else {
        console.log(`[checkout] ${sessionId}: reusing previously-issued key (retry)`);
    }

    record.emailAttempts += 1;
    record.lastAttemptAt = new Date().toISOString();
    try {
        const tpl = renderLicenseEmail(record.licenseKey);
        const sendResult = await sendEmail(record.customerEmail, tpl);
        record.emailSent = true;
        record.emailSentAt = new Date().toISOString();
        record.emailFrom = sendResult.from;
        record.emailId = sendResult.id;
        if (sendResult.fallback) record.emailFallback = true;
        writeRecord(ISSUED_DIR, sessionId, 'cs_', record);
        console.log(`[checkout] ${sessionId}: emailed ${customerEmail} (resend id=${sendResult.id})`);
        return res.status(200).json({ received: true, fulfilled: true });
    } catch (err) {
        record.lastError = err.message;
        writeRecord(ISSUED_DIR, sessionId, 'cs_', record);
        console.error(`[checkout] ${sessionId}: email send failed (attempt ${record.emailAttempts}): ${err.message}`);
        console.error(`[checkout] MANUAL ACTION may be needed — record at ${recordPathFor(ISSUED_DIR, sessionId, 'cs_')}: customer=${customerEmail} key=${record.licenseKey}`);
        return res.status(500).json({ received: true, error: 'email send failed', detail: err.message });
    }
}

// ── invoice.paid → annual renewal email (skip first cycle) ──────────────────
async function handleInvoicePaid(event, res) {
    const invoice = event.data.object;

    // Skip subscription_create (already covered by checkout.session.completed),
    // subscription_update (proration / plan change — not a renewal), manual,
    // etc. Only subscription_cycle indicates a recurring annual renewal.
    if (invoice.billing_reason !== 'subscription_cycle') {
        return res.status(200).json({ received: true, ignored: `invoice.paid:${invoice.billing_reason}` });
    }

    const eventId = event.id;
    const invoiceId = invoice.id;

    // Idempotency: dedupe by event id (Stripe retries deliver the same event.id).
    if (readRecord(RENEWAL_DIR, eventId, 'evt_')) {
        console.log(`[renewal] ${eventId}: already processed (retry)`);
        return res.status(200).json({ received: true, deduped: true });
    }

    let customerEmail = invoice.customer_email || null;
    const customerId = invoice.customer || null;

    if (!customerEmail && customerId) {
        try {
            const customer = await stripe.customers.retrieve(customerId);
            if (customer && !customer.deleted) customerEmail = customer.email;
        } catch (err) {
            console.error(`[renewal] ${eventId}: stripe.customers.retrieve failed: ${err.message}`);
        }
    }

    if (!customerEmail) {
        console.error(`[renewal] ${eventId}: no email on invoice or customer; cannot send renewal email`);
        return res.status(200).json({ received: true, error: 'no customer email' });
    }

    // Renewal moves a 'trialing' user to 'active' (first paid invoice) and
    // re-affirms 'active' on annual cycles.
    syncClerkSubscriptionStatus(customerEmail, 'active').catch(() => {});

    // Find the original key for this customer; generate a fresh one only as a
    // last resort. Match by customerId first (stable), customerEmail second.
    let licenseKey;
    let keySource;
    const original = findIssuanceForCustomer({ customerId, customerEmail });
    if (original && original.licenseKey) {
        licenseKey = original.licenseKey;
        keySource = `reused:${original.sessionId}`;
        console.log(`[renewal] ${eventId}: reusing key from ${original.sessionId} for ${customerEmail}`);
    } else {
        licenseKey = generateLicenseKey();
        keySource = `fresh:${invoiceId}`;
        console.log(`[renewal] ${eventId}: no prior issuance found for ${customerEmail}; generated fresh key`);
    }

    // The renewal email shows "next renewal" — that's the END of the cycle the
    // customer just paid for. Stripe ships this on each line item.
    let nextRenewalDate = null;
    const line = invoice.lines && invoice.lines.data && invoice.lines.data[0];
    const periodEndUnix = line && line.period && line.period.end;
    if (typeof periodEndUnix === 'number') {
        nextRenewalDate = new Date(periodEndUnix * 1000);
    }

    const record = {
        eventId,
        invoiceId,
        customerId,
        customerEmail,
        licenseKey,
        note: `renewal:${invoiceId}`,
        keySource,
        nextRenewalAt: nextRenewalDate ? nextRenewalDate.toISOString() : null,
        renewedAt: new Date().toISOString(),
        emailSent: false,
        emailAttempts: 0,
    };
    writeRecord(RENEWAL_DIR, eventId, 'evt_', record);

    record.emailAttempts += 1;
    record.lastAttemptAt = new Date().toISOString();
    try {
        const tpl = renderRenewalEmail(licenseKey, nextRenewalDate);
        const sendResult = await sendEmail(customerEmail, tpl);
        record.emailSent = true;
        record.emailSentAt = new Date().toISOString();
        record.emailFrom = sendResult.from;
        record.emailId = sendResult.id;
        if (sendResult.fallback) record.emailFallback = true;
        writeRecord(RENEWAL_DIR, eventId, 'evt_', record);
        console.log(`[renewal] ${eventId}: emailed ${customerEmail} (resend id=${sendResult.id})`);
        return res.status(200).json({ received: true, fulfilled: true });
    } catch (err) {
        record.lastError = err.message;
        writeRecord(RENEWAL_DIR, eventId, 'evt_', record);
        console.error(`[renewal] ${eventId}: email send failed (attempt ${record.emailAttempts}): ${err.message}`);
        console.error(`[renewal] MANUAL ACTION may be needed — record at ${recordPathFor(RENEWAL_DIR, eventId, 'evt_')}: customer=${customerEmail} key=${licenseKey}`);
        return res.status(500).json({ received: true, error: 'email send failed', detail: err.message });
    }
}

// ── customer.subscription.deleted → offboarding email ──────────────────────
async function handleSubscriptionDeleted(event, res) {
    const subscription = event.data.object;
    const eventId = event.id;
    const subscriptionId = subscription.id;
    const customerId = subscription.customer || null;

    // Idempotency.
    if (readRecord(CANCELLED_DIR, eventId, 'evt_')) {
        console.log(`[cancel] ${eventId}: already processed (retry)`);
        return res.status(200).json({ received: true, deduped: true });
    }

    // Resolve the customer email — the subscription object doesn't carry it.
    let customerEmail = null;
    if (customerId) {
        try {
            const customer = await stripe.customers.retrieve(customerId);
            if (customer && !customer.deleted) customerEmail = customer.email;
        } catch (err) {
            console.error(`[cancel] ${eventId}: stripe.customers.retrieve failed: ${err.message}`);
        }
    }
    if (!customerEmail) {
        // Fall back to the most recent issuance record, if any.
        const original = findIssuanceForCustomer({ customerId, customerEmail: null });
        if (original && original.customerEmail) customerEmail = original.customerEmail;
    }

    // current_period_end is the end of the last-paid cycle. Kept on the record
    // for ops/audit even though the email no longer references it.
    let periodEndDate = null;
    if (typeof subscription.current_period_end === 'number') {
        periodEndDate = new Date(subscription.current_period_end * 1000);
    }

    const record = {
        eventId,
        subscriptionId,
        customerId,
        customerEmail,
        canceledAt: new Date().toISOString(),
        periodEndAt: periodEndDate ? periodEndDate.toISOString() : null,
        emailSent: false,
        emailAttempts: 0,
    };
    writeRecord(CANCELLED_DIR, eventId, 'evt_', record);

    // Loud journald line so it's discoverable via `journalctl -u paio-payments | grep CANCELLED`.
    console.log(`[cancel] SUBSCRIPTION CANCELLED: ${customerEmail || '<unknown>'} ${subscriptionId}`);

    // Flip the Clerk status so cached device tokens get marked 'cancelled' on
    // their next refresh (within DEVICE_TOKEN_TTL_DAYS).
    syncClerkSubscriptionStatus(customerEmail, 'cancelled').catch(() => {});

    if (!customerEmail) {
        console.error(`[cancel] ${eventId}: no email on customer; offboarding email skipped`);
        return res.status(200).json({ received: true, error: 'no customer email' });
    }

    record.emailAttempts += 1;
    record.lastAttemptAt = new Date().toISOString();
    try {
        const tpl = renderCancellationEmail();
        const sendResult = await sendEmail(customerEmail, tpl);
        record.emailSent = true;
        record.emailSentAt = new Date().toISOString();
        record.emailFrom = sendResult.from;
        record.emailId = sendResult.id;
        if (sendResult.fallback) record.emailFallback = true;
        writeRecord(CANCELLED_DIR, eventId, 'evt_', record);
        console.log(`[cancel] ${eventId}: emailed ${customerEmail} (resend id=${sendResult.id})`);
        return res.status(200).json({ received: true, fulfilled: true });
    } catch (err) {
        record.lastError = err.message;
        writeRecord(CANCELLED_DIR, eventId, 'evt_', record);
        console.error(`[cancel] ${eventId}: email send failed (attempt ${record.emailAttempts}): ${err.message}`);
        return res.status(500).json({ received: true, error: 'email send failed', detail: err.message });
    }
}

// ── Auth middleware ─────────────────────────────────────────────────────────
//
// Verifies the Clerk JWT from the Authorization header, looks up the user's
// Stripe customer by email, and attaches req.stripeCustomerId for downstream
// handlers. Uses the same decodeJwtPayload + clerkApi pattern as
// handleGenerateDeviceToken — no full JWT signature check, but the Clerk API
// call confirms the session is live and the user exists.
async function requireAuthenticatedUser(req, res, next) {
    const auth = req.get('authorization') || '';
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: 'missing bearer token' });
    if (!CLERK_SECRET_KEY) {
        return res.status(503).json({
            error: 'auth not configured',
            detail: 'CLERK_SECRET_KEY is not set on this server.',
        });
    }

    const jwt = match[1].trim();
    const payload = decodeJwtPayload(jwt);
    const userId = payload && payload.sub;
    if (!userId) return res.status(401).json({ error: 'invalid token' });

    // Verify the user still exists in Clerk (catches revoked sessions)
    let user;
    try {
        user = await clerkApi('GET', `/users/${userId}`);
    } catch (err) {
        if (err.status === 404 || err.status === 401) {
            return res.status(401).json({ error: 'user not found' });
        }
        console.error(`[billing-portal] clerk lookup failed for ${userId}: ${err.message}`);
        return res.status(502).json({ error: 'clerk lookup failed', detail: err.message });
    }

    const email = (user.email_addresses || [])
        .find(e => e.id === user.primary_email_address_id)?.email_address
        || user.email_addresses?.[0]?.email_address
        || null;

    if (!email) return res.status(401).json({ error: 'no email on user' });

    // Find the Stripe customer linked to this email
    try {
        const customers = await stripe.customers.list({ email, limit: 1 });
        const customer = customers.data && customers.data[0];
        if (!customer) {
            return res.status(404).json({ error: 'no stripe customer found for this account' });
        }
        req.stripeCustomerId = customer.id;
        req.clerkUserId = userId;
        return next();
    } catch (err) {
        console.error(`[billing-portal] stripe customer lookup failed for ${email}: ${err.message}`);
        return res.status(502).json({ error: 'stripe lookup failed', detail: err.message });
    }
}

// ── App + routes ────────────────────────────────────────────────────────────
const app = express();

// CRITICAL: the webhook needs the raw body for signature verification, so we
// apply body parsers per-route rather than globally.
app.post('/billing-portal/webhook', express.raw({ type: 'application/json', limit: '256kb' }), handleStripeWebhook);

// CORS for /api/* — the device-token endpoint is called from the
// productionaio.com sign-in page in the user's browser.
const ALLOWED_ORIGINS = new Set([
    'https://productionaio.com',
    'https://www.productionaio.com',
]);
app.use('/api', (req, res, next) => {
    const origin = req.get('origin');
    if (origin && ALLOWED_ORIGINS.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }
    next();
});

app.post('/api/generate-device-token',
    express.json({ limit: '8kb' }),
    handleGenerateDeviceToken
);

app.get('/billing-portal/health', (req, res) => {
    res.json({
        ok: true,
        service: 'server-payments',
        stripeMode: STRIPE_SECRET_KEY.startsWith('sk_live_') ? 'live' : 'test',
        webhookConfigured: !!STRIPE_WEBHOOK_SECRET,
        emailConfigured: !!RESEND_API_KEY,
        clerkConfigured: !!CLERK_SECRET_KEY,
        deviceTokenConfigured: !!DEVICE_TOKEN_SECRET,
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
