'use strict';
/**
 * Ephemeral TURN credentials — coturn REST API ("use-auth-secret") format.
 *
 * Replaces the long-lived hardcoded `paio` / `productionaio-turn` pair that
 * used to sit in client-side JavaScript, where anyone reading the page source
 * got unlimited free relay bandwidth off our coturn box.
 *
 * Instead, coturn is put in `use-auth-secret` mode with a `static-auth-secret`
 * shared only between coturn and this relay. A credential is then a pure
 * function of that secret and a wall-clock expiry:
 *
 *     username   = "<unix-expiry>"  or  "<unix-expiry>:<label>"
 *     credential = base64( HMAC-SHA1( static-auth-secret, username ) )
 *
 * coturn recomputes the same HMAC when the client authenticates and rejects
 * the credential once `unix-expiry` has passed. Nothing is stored server-side,
 * so there is no revocation list to keep and no state to lose on restart.
 *
 * Refs:
 *   https://github.com/coturn/coturn/wiki/turnserver  (use-auth-secret)
 *   https://datatracker.ietf.org/doc/html/draft-uberti-behave-turn-rest-00
 *
 * Questions: admin@productionaio.com
 */

const crypto = require('crypto');

// 6 hours — long enough to cover a Sunday service plus the pre-service prep
// and soundcheck, so an operator never has a credential expire mid-service.
const DEFAULT_TTL_SECONDS = 6 * 60 * 60;

// Guard rails on a caller-supplied TTL: at least a minute (anything shorter is
// unusable), at most 24 hours (past that the credential stops being ephemeral).
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 24 * 60 * 60;

/**
 * Normalize a requested TTL into the allowed window.
 * Non-numeric / missing input falls back to the 6-hour default.
 */
function clampTtl(requested, fallback = DEFAULT_TTL_SECONDS) {
  const n = Number(requested);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Math.floor(n)));
}

/**
 * Strip anything that would corrupt the `<expiry>:<label>` username shape.
 * The label is cosmetic (it shows up in coturn's logs so a session can be
 * attributed) and is never trusted for authorization.
 */
function sanitizeLabel(label) {
  if (!label || typeof label !== 'string') return '';
  return label.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48);
}

/**
 * Mint an ephemeral TURN credential.
 *
 * @param {object}  opts
 * @param {string}  opts.secret     coturn's `static-auth-secret`
 * @param {number} [opts.ttlSeconds] lifetime in seconds (default 6h, clamped)
 * @param {string} [opts.label]     optional identifier folded into the username
 * @param {number} [opts.now]       unix seconds; injectable for tests
 * @returns {{username: string, credential: string, ttl: number, expiresAt: number}}
 */
function mintTurnCredential({ secret, ttlSeconds, label, now } = {}) {
  if (!secret || typeof secret !== 'string' || !secret.trim()) {
    throw new Error('TURN static-auth-secret is not configured');
  }

  const ttl = clampTtl(ttlSeconds);
  const nowSec = Number.isFinite(now) ? Math.floor(now) : Math.floor(Date.now() / 1000);
  const expiresAt = nowSec + ttl;

  const cleanLabel = sanitizeLabel(label);
  const username = cleanLabel ? `${expiresAt}:${cleanLabel}` : String(expiresAt);

  // coturn's REST scheme is specifically HMAC-SHA1, base64-encoded. This is
  // not a password hash — SHA-1 here is a fixed part of the wire protocol and
  // coturn will not verify anything else.
  const credential = crypto
    .createHmac('sha1', secret)
    .update(username)
    .digest('base64');

  return { username, credential, ttl, expiresAt };
}

/**
 * Parse the comma-separated TURN_URLS env value into an array, falling back to
 * the standard UDP + TCP pair on the relay host.
 */
function parseTurnUrls(raw, fallbackHost = 'bridge.productionaio.com') {
  if (raw && typeof raw === 'string' && raw.trim()) {
    return raw.split(',').map(s => s.trim()).filter(Boolean);
  }
  return [
    `turn:${fallbackHost}:3478?transport=udp`,
    `turn:${fallbackHost}:3478?transport=tcp`,
  ];
}

module.exports = {
  mintTurnCredential,
  parseTurnUrls,
  clampTtl,
  sanitizeLabel,
  DEFAULT_TTL_SECONDS,
  MIN_TTL_SECONDS,
  MAX_TTL_SECONDS,
};
