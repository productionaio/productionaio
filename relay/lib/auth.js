'use strict';
/**
 * The relay's authentication front door — one function, two accepted
 * credentials, for exactly as long as the migration takes.
 *
 * ── Why two ──────────────────────────────────────────────────────────────────
 * Until Phase 1 the relay had one shared `RELAY_SECRET`, baked into every
 * desktop binary at build time. Every install ships the same string; there is
 * no per-venue identity, no expiry, and no way to revoke one contractor without
 * rebuilding and redeploying to every church.
 *
 * Phase 1 replaces it with 15-minute, tenant-scoped RS256 JWTs. But v1.4.20 is
 * live on customer machines right now and auto-update is not instant, so the
 * relay must accept BOTH while the fleet rolls forward:
 *
 *   token starts with `eyJ` and has 3 segments  →  verify as a JWT
 *   anything else                                →  constant-time compare
 *                                                   against RELAY_SECRET
 *
 * The two shapes cannot be confused: RELAY_SECRET is 64 hex characters with no
 * dots. That is what lets this be automatic rather than a mode flag someone has
 * to flip at the right moment.
 *
 * Every decision increments a counter (see `counters()`), which is the thing
 * that actually ends the migration: the cut-over PR is merged when
 * `legacySecret` has read zero for a week, not when a calendar says so.
 *
 * ── Uniform rejection ────────────────────────────────────────────────────────
 * Callers get a detailed `reason` for logs and counters, and are expected to
 * send the SAME generic message to the client for every failure. Splitting the
 * client-visible error by cause turns this into an oracle: a prober could tell
 * "valid signature but expired" from "not signed by us" and learn whether a
 * given user exists. Do not reintroduce per-case messages on the wire.
 *
 * Questions: admin@productionaio.com
 */

const crypto = require('crypto');
const jwt = require('./jwt');

/**
 * @param {object} opts
 * @param {string} opts.relaySecret  the legacy shared secret (required)
 * @param {object} opts.denylist     { isRevoked(jti) } — see lib/denylist.js
 * @param {object} [opts.log]
 */
function makeAuthenticator({ relaySecret, denylist, log = console }) {
  const secretBuf = Buffer.from(String(relaySecret || ''), 'utf8');

  const counts = {
    jwt: 0,              // accepted as a JWT
    legacySecret: 0,     // accepted as the shared secret — the migration gauge
    rejected: 0,
    revoked: 0,
    byReason: Object.create(null),
  };

  function bump(reason) {
    counts.rejected++;
    counts.byReason[reason] = (counts.byReason[reason] || 0) + 1;
  }

  /**
   * Constant-time comparison against RELAY_SECRET. Length is compared first
   * (timingSafeEqual throws on unequal lengths), which leaks the length of the
   * guess but not its content.
   */
  function secretMatches(candidate) {
    if (typeof candidate !== 'string' || candidate.length === 0) return false;
    const a = Buffer.from(candidate, 'utf8');
    if (a.length !== secretBuf.length) return false;
    return crypto.timingSafeEqual(a, secretBuf);
  }

  /**
   * Authenticate a `token` field off a register/join/refresh frame.
   *
   * @param {string} token
   * @returns {Promise<
   *   {ok: true, mode: 'jwt', claims: object, kid: string} |
   *   {ok: true, mode: 'secret', claims: null} |
   *   {ok: false, reason: string}
   * >}
   */
  async function authenticate(token) {
    if (jwt.looksLikeJwt(token)) {
      const result = jwt.verify(token);
      if (!result.ok) {
        bump(`jwt:${result.reason}`);
        return { ok: false, reason: result.reason };
      }

      // Revocation is checked AFTER the signature, never before: an unsigned
      // token has no trustworthy jti to look up, and querying Redis for
      // attacker-controlled strings is free work for them.
      if (await denylist.isRevoked(result.claims.jti)) {
        counts.revoked++;
        bump('jwt:revoked');
        log.warn(`[auth] rejected revoked jti=${result.claims.jti} sub=${result.claims.sub}`);
        return { ok: false, reason: 'revoked' };
      }

      counts.jwt++;
      return { ok: true, mode: 'jwt', claims: result.claims, kid: result.kid };
    }

    // ── Legacy path. Delete this branch at cut-over. ──
    if (secretMatches(token)) {
      counts.legacySecret++;
      return { ok: true, mode: 'secret', claims: null };
    }

    bump(token ? 'secret:mismatch' : 'secret:missing');
    return { ok: false, reason: token ? 'bad-token' : 'missing-token' };
  }

  /**
   * A short, log-safe identity string for a decision. Used on every accept so
   * the journal shows which auth path a connection took without dumping claims.
   */
  function describe(decision) {
    if (!decision || !decision.ok) return 'anon';
    if (decision.mode === 'secret') return 'legacy-secret';
    const c = decision.claims;
    return `jwt sub=${c.sub} tenant=${c.tenant} role=${c.role}`;
  }

  function counters() {
    return {
      jwt: counts.jwt,
      legacySecret: counts.legacySecret,
      rejected: counts.rejected,
      revoked: counts.revoked,
      byReason: { ...counts.byReason },
    };
  }

  return { authenticate, secretMatches, describe, counters };
}

module.exports = { makeAuthenticator };
