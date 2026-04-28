#!/usr/bin/env node
require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const path = require('path');
const { createClerkClient, verifyToken } = require('@clerk/backend');
const Stripe = require('stripe');

const app = express();
const PORT = parseInt(process.env.PORT || '3200', 10);

const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;

const CLERK_PK = process.env.CLERK_PUBLISHABLE_KEY || '';
const STRIPE_PK = process.env.STRIPE_PUBLISHABLE_KEY || '';
const STRIPE_PRICE_MONTHLY = process.env.STRIPE_PRICE_ID || '';
const STRIPE_PRICE_ANNUAL = process.env.STRIPE_PRICE_ID_ANNUAL || '';
const CALENDLY_URL = process.env.CALENDLY_URL || 'https://calendly.com/admin-maybeimdreaming/productionaio-discovery-call';

app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Clean URLs: 301 /foo.html → /foo, then let express.static resolve /foo via extensions option.
app.use((req, res, next) => {
  if (req.path.endsWith('.html')) {
    return res.redirect(301, req.path.slice(0, -5) + (req.query ? '?' + new URLSearchParams(req.query) : ''));
  }
  next();
});
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// Clerk auth middleware — attaches req.auth if valid session token present
async function clerkAuth(req, res, next) {
  try {
    const token = req.cookies?.['__session'] || req.headers['authorization']?.replace('Bearer ', '');
    if (token) {
      const payload = await verifyToken(token, { secretKey: process.env.CLERK_SECRET_KEY });
      req.auth = payload;
    }
  } catch {}
  next();
}

// Require auth — redirect to Clerk sign-in if not authed
function requireAuth(req, res, next) {
  if (!req.auth) return res.redirect('https://accounts.productionaio.com/sign-in?redirect_url=' + encodeURIComponent('https://productionaio.com' + req.originalUrl));
  next();
}

const cookieParser = require('cookie-parser');
app.use(cookieParser());
app.use(clerkAuth);

// ── Auth routes (Clerk-hosted) ────────────────────────────────────────────────
app.get('/login', (req, res) => {
  res.redirect('https://accounts.productionaio.com/sign-in?redirect_url=' + encodeURIComponent('https://productionaio.com/dashboard'));
});
app.get('/signup', (req, res) => {
  res.redirect('https://accounts.productionaio.com/sign-up?redirect_url=' + encodeURIComponent('https://productionaio.com/dashboard'));
});
app.get('/logout', (req, res) => {
  res.redirect('https://accounts.productionaio.com/sign-out?redirect_url=' + encodeURIComponent('https://productionaio.com'));
});

// ── Dashboard ─────────────────────────────────────────────────────────────────
app.get('/dashboard', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'dashboard.html'));
});

app.get('/api/me', requireAuth, async (req, res) => {
  try {
    const user = await clerk.users.getUser(req.auth.sub);
    res.json({
      id: user.id,
      email: user.emailAddresses[0]?.emailAddress,
      name: user.firstName + (user.lastName ? ' ' + user.lastName : ''),
      organization: user.publicMetadata?.organization || '',
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch user' });
  }
});

// ── Stripe billing ────────────────────────────────────────────────────────────
app.post('/api/checkout', requireAuth, async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Billing not configured' });
  const { plan } = req.body; // 'monthly' | 'annual'
  const priceId = plan === 'annual' ? STRIPE_PRICE_ANNUAL : STRIPE_PRICE_MONTHLY;
  try {
    const user = await clerk.users.getUser(req.auth.sub);
    const email = user.emailAddresses[0]?.emailAddress;
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer_email: email,
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: 'https://productionaio.com/dashboard?checkout=success',
      cancel_url: 'https://productionaio.com/dashboard?checkout=cancelled',
      metadata: { clerkUserId: req.auth.sub },
    });
    res.json({ url: session.url });
  } catch (err) {
    console.error('[stripe] checkout error:', err.message);
    res.status(500).json({ error: 'Failed to create checkout session' });
  }
});

app.post('/api/billing-portal', requireAuth, async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Billing not configured' });
  const customerId = req.body.customerId;
  try {
    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: 'https://productionaio.com/dashboard',
    });
    res.json({ url: session.url });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create portal session' });
  }
});

// ── Config endpoint (public keys for frontend) ────────────────────────────────
app.get('/api/config', (req, res) => {
  res.json({ clerkPk: CLERK_PK, stripePk: STRIPE_PK, calendlyUrl: CALENDLY_URL });
});

// ── Notify (email waitlist) ───────────────────────────────────────────────────
app.post('/api/notify', (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email required' });
  console.log('[notify] email:', email);
  res.json({ success: true });
});

// ── 404 ───────────────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).sendFile(path.join(__dirname, 'views', '404.html'));
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`ProductionAIO web running on port ${PORT}`);
  console.log('  Clerk:', CLERK_PK ? '✅' : '⚠️  not configured');
  console.log('  Stripe:', stripe ? '✅' : '⚠️  not configured');
  console.log('  Calendly:', CALENDLY_URL);
});
