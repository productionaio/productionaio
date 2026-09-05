'use strict';
/**
 * Relay session tokens — verification side.
 *
 * The website (productionaio-website, lib/relay-jwt.js) mints these; this file
 * only ever verifies. That asymmetry is the point: the relay is the
 * internet-facing half of the system, so a compromise of THIS process must not
 * yield the ability to mint tokens for other tenants. We hold public keys only.
 * There is no code path here that can sign anything.
 *
 * Zero dependencies. node's own `crypto` does RS256 in about a dozen lines, the
 * website has the mirror-image implementation, and neither process should grow
 * a supply-chain surface for a format this small.
 *
 * Format spec (canonical): productionaio-website/docs/relay-token-spec.md
 *
 * ── Rotation ─────────────────────────────────────────────────────────────────
 * Every public key in the key directory is loaded and indexed by `kid` — the
 * first 16 base64url chars of SHA-256 over the DER SPKI, the same derivation
 * the website applies to the private half. To rotate: drop the new public key
 * in beside the old one, restart, then swap the website's private key. Tokens
 * signed by the old key keep verifying until they expire (15 min), after which
 * the old public key can be deleted. No flag day.
 *
 * A token whose `kid` is unknown is still tried against every loaded key
 * before being rejected, so a `kid` derivation mismatch degrades to a slower
 * verify rather than to a site-wide auth outage.
 *
 * Questions: admin@productionaio.com
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ── Protocol constants — a contract with the website ─────────────────────────
// Changing any of these without changing the minting side is a hard auth
// outage, not a soft failure.
const ISSUER = 'https://productionaio.com';
const AUDIENCE = 'bridge.productionaio.com';
const ALG = 'RS256';

// Clock skew allowance between the website host and this box. Only ever widens
// acceptance at the edges; it is not a substitute for NTP on either machine.
const CLOCK_SKEW_SECONDS = 120;

const DEFAULT_KEY_DIR = '/etc/paio/relay-keys';
// Fallback for dev and for a VPS where the ops runbook has not been followed
// yet: keys/ sits next to server.js and ships with the relay. In production the
// env var should point at /etc/paio/relay-keys.
const BUNDLED_KEY_DIR = path.join(__dirname, '..', 'keys');

/**
 * Cheap pre-check: does this look like a JWT at all?
 *
 * `eyJ` is base64url for `{"`, so every JSON-header JWS starts with it. The
 * legacy RELAY_SECRET is 64 hex characters with no dots, so the two token
 * shapes cannot be confused — which is what lets the relay accept both during
 * the parallel-run window without a mode flag.
 */
function looksLikeJwt(token) {
  return typeof token === 'string'
    && token.startsWith('eyJ')
    && token.split('.').length === 3;
}

function computeKid(publicKey) {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('base64url').slice(0, 16);
}

// ── Key loading ──────────────────────────────────────────────────────────────
let keyStore = null;   // { dir, keys: Map<kid, KeyObject>, loadedAt }

function keyDir() {
  return process.env.RELAY_JWT_PUBLIC_KEY_DIR || DEFAULT_KEY_DIR;
}

function readKeysFrom(dir) {
  const found = new Map();
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return found;   // missing directory is not an error — see loadKeys()
  }
  for (const name of entries) {
    if (!/\.pem$/i.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const key = crypto.createPublicKey(fs.readFileSync(full, 'utf8'));
      if (key.asymmetricKeyType !== 'rsa') {
        console.warn(`[jwt] skipping ${full}: ${key.asymmetricKeyType} key, expected rsa`);
        continue;
      }
      found.set(computeKid(key), key);
    } catch (e) {
      // A malformed file must not stop the other keys from loading — that is
      // the difference between "one bad rotation artifact" and "nobody can
      // authenticate".
      console.warn(`[jwt] skipping ${full}: ${e.message}`);
    }
  }
  return found;
}

/**
 * Load every public key from the configured directory (and the bundled
 * fallback). Called once at startup and re-callable for rotation without a
 * restart.
 *
 * An empty key set is NOT fatal. During the parallel-run window the relay is
 * expected to run with no keys at all and serve only shared-secret clients;
 * making this fail-closed would mean the JWT rollout could take the relay down
 * before a single JWT client existed.
 */
function loadKeys() {
  const dir = keyDir();
  const keys = readKeysFrom(dir);
  if (dir !== BUNDLED_KEY_DIR) {
    for (const [kid, key] of readKeysFrom(BUNDLED_KEY_DIR)) {
      if (!keys.has(kid)) keys.set(kid, key);
    }
  }
  keyStore = { dir, keys, loadedAt: Date.now() };
  return keyStore;
}

function getKeys() {
  if (!keyStore) loadKeys();
  return keyStore;
}

/** kids of every loaded key — for the startup banner and the dashboard. */
function loadedKids() {
  return [...getKeys().keys.keys()];
}

// ── Verification ─────────────────────────────────────────────────────────────
function decodeJson(segment) {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

/**
 * Verify a relay session token.
 *
 * Every failure returns `{ok:false, reason}`. The reason is for OUR logs and
 * counters only — callers must send one uniform error to the client regardless
 * of which check failed, so a prober cannot use the error text as an oracle to
 * distinguish "wrong signature" from "expired" from "wrong audience".
 *
 * @returns {{ok: true, claims: object, kid: string} | {ok: false, reason: string}}
 */
function verify(token, opts = {}) {
  if (!looksLikeJwt(token)) return { ok: false, reason: 'not-a-jwt' };

  const [headerB64, payloadB64, sigB64] = token.split('.');

  let header, payload;
  try {
    header = decodeJson(headerB64);
    payload = decodeJson(payloadB64);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!header || typeof payload !== 'object' || payload === null) {
    return { ok: false, reason: 'malformed' };
  }

  // Algorithm confusion is the classic JWT break: {"alg":"none"} skips the
  // signature entirely, and {"alg":"HS256"} tricks a naive verifier into
  // HMAC-ing with the *public* key, which an attacker also has. The algorithm
  // is decided here, never read from the token.
  if (header.alg !== ALG) return { ok: false, reason: 'bad-alg' };

  const { keys } = getKeys();
  if (keys.size === 0) return { ok: false, reason: 'no-keys' };

  const signingInput = `${headerB64}.${payloadB64}`;
  let sig;
  try {
    sig = Buffer.from(sigB64, 'base64url');
  } catch {
    return { ok: false, reason: 'malformed' };
  }

  const tryKey = (key) => {
    try {
      return crypto.createVerify('RSA-SHA256').update(signingInput).verify(key, sig);
    } catch {
      return false;
    }
  };

  let matchedKid = null;
  const hinted = typeof header.kid === 'string' ? keys.get(header.kid) : undefined;
  if (hinted && tryKey(hinted)) {
    matchedKid = header.kid;
  } else {
    // Unknown or wrong kid — try every key before giving up, so a kid mismatch
    // is a slow verify rather than a site-wide outage.
    for (const [kid, key] of keys) {
      if (tryKey(key)) { matchedKid = kid; break; }
    }
  }
  if (!matchedKid) return { ok: false, reason: 'bad-signature' };

  // ── Claim checks. Signature-valid is not the same as acceptable. ──
  if (payload.iss !== ISSUER) return { ok: false, reason: 'bad-iss' };
  // Without the audience check, a token minted for some other productionaio.com
  // service would be replayable here.
  if (payload.aud !== AUDIENCE) return { ok: false, reason: 'bad-aud' };

  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  if (typeof payload.exp !== 'number') return { ok: false, reason: 'no-exp' };
  if (now > payload.exp + CLOCK_SKEW_SECONDS) return { ok: false, reason: 'expired' };
  if (typeof payload.iat === 'number' && payload.iat > now + CLOCK_SKEW_SECONDS) {
    return { ok: false, reason: 'future-iat' };
  }
  if (typeof payload.sub !== 'string' || !payload.sub) return { ok: false, reason: 'no-sub' };
  if (typeof payload.jti !== 'string' || !payload.jti) return { ok: false, reason: 'no-jti' };
  if (typeof payload.tenant !== 'string' || !payload.tenant) return { ok: false, reason: 'no-tenant' };

  return { ok: true, claims: payload, kid: matchedKid };
}

module.exports = {
  ISSUER,
  AUDIENCE,
  ALG,
  CLOCK_SKEW_SECONDS,
  DEFAULT_KEY_DIR,
  BUNDLED_KEY_DIR,
  looksLikeJwt,
  computeKid,
  keyDir,
  loadKeys,
  loadedKids,
  verify,
};
