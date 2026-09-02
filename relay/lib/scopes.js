'use strict';
/**
 * Scope and tenant enforcement.
 *
 * The mirror of productionaio-website/lib/relay-grants.js: the website decides
 * what a user may do and writes it into the token; this file is the only place
 * that reads those claims back and says yes or no. Keeping the checks in one
 * module (rather than inline in server.js) is what makes them testable without
 * booting a WebSocket server.
 *
 * Questions: admin@productionaio.com
 */

const SCOPE_BRIDGE_REGISTER = 'bridge:register';
const SCOPE_BRIDGE_JOIN     = 'bridge:join';
const SCOPE_BRIDGE_VIEW     = 'bridge:view';
const SCOPE_ADMIN_KNOWN     = 'admin:known-bridges';

/**
 * Scope claims are minted as an array. The RFC 6749 space-delimited string is
 * also accepted, because that is what any future non-JS client is likelier to
 * produce and accepting both costs three lines.
 */
function normalizeScope(scope) {
  if (Array.isArray(scope)) return scope.filter((s) => typeof s === 'string');
  if (typeof scope === 'string') return scope.split(/\s+/).filter(Boolean);
  return [];
}

function hasScope(claims, wanted) {
  return normalizeScope(claims && claims.scope).includes(wanted);
}

function isAdmin(claims) {
  return !!claims && claims.role === 'admin';
}

/**
 * May this token register a bridge?
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
function canRegisterBridge(claims) {
  if (!hasScope(claims, SCOPE_BRIDGE_REGISTER)) return { ok: false, reason: 'missing-scope-bridge-register' };
  return { ok: true };
}

/**
 * May this token join `bridge`?
 *
 * Three gates, in order:
 *   1. scope must include bridge:join   — a volunteer never passes this
 *   2. tenant must match the bridge's   — unless role is admin
 *   3. the bridge must be in the token's `bridges` allowlist (or '*')
 *
 * ── The un-tenanted bridge allowance ─────────────────────────────────────────
 * A bridge that registered with the LEGACY shared secret has no tenant — there
 * was no tenant concept to record. During the parallel-run window a v1.4.21 JWT
 * operator must still be able to reach their own church's v1.4.20 bridge, so a
 * null bridge tenant passes gate 2 and is logged.
 *
 * This is a deliberate, temporary widening and it is the one thing in this file
 * that must be deleted at cut-over. It does not lower the bar below where it
 * already is: reaching that bridge previously took nothing but the shared
 * secret, and the JWT operator holds strictly more identity than that. But it
 * does mean cross-tenant isolation is not fully in force until every bridge is
 * registering with a JWT. `relay_legacy_bridge_joins` counts these so the
 * cut-over is driven by the number reaching zero, not by a calendar.
 *
 * @param {object} claims  verified JWT claims
 * @param {object} bridge  the relay's bridge record ({tenant, persistentId, …})
 * @returns {{ok: true, legacyBridge: boolean} | {ok: false, reason: string}}
 */
function canJoinBridge(claims, bridge) {
  if (!hasScope(claims, SCOPE_BRIDGE_JOIN)) return { ok: false, reason: 'missing-scope-bridge-join' };

  const admin = isAdmin(claims);
  const bridgeTenant = bridge && bridge.tenant ? bridge.tenant : null;
  const legacyBridge = !bridgeTenant;

  if (!admin && !legacyBridge && bridgeTenant !== claims.tenant) {
    return { ok: false, reason: 'tenant-mismatch' };
  }

  // The bridge allowlist. '*' does NOT mean "every bridge on the relay" — the
  // tenant gate above already ran, so for a non-admin it reads as "any bridge
  // belonging to my own church". That is the default a church's volunteers get
  // so nobody has to enumerate persistentIds before anyone can connect.
  if (!admin) {
    const allowed = Array.isArray(claims.bridges) ? claims.bridges : [];
    const pid = bridge && bridge.persistentId ? bridge.persistentId : null;
    const wildcard = allowed.includes('*');
    if (!wildcard && !(pid && allowed.includes(pid))) {
      return { ok: false, reason: 'bridge-not-allowed' };
    }
  }

  return { ok: true, legacyBridge };
}

module.exports = {
  SCOPE_BRIDGE_REGISTER,
  SCOPE_BRIDGE_JOIN,
  SCOPE_BRIDGE_VIEW,
  SCOPE_ADMIN_KNOWN,
  normalizeScope,
  hasScope,
  isAdmin,
  canRegisterBridge,
  canJoinBridge,
};
