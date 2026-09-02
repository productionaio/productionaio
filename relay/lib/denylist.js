'use strict';
/**
 * Revoked relay tokens, by `jti`.
 *
 * The read side of the denylist the website writes (its lib/relay-denylist.js
 * uses the same key prefix and the same TTL semantics). A relay token is
 * verified offline — that is what makes it cheap — so this Redis set is the
 * only thing standing between a revoked contractor and a live console for the
 * remainder of their token's 15-minute life.
 *
 * ── Redis is optional ────────────────────────────────────────────────────────
 * REDIS_URL unset ⇒ every check returns "not revoked", plus a warning at
 * startup and once per process. That is a real weakening, not a formality:
 * POST /api/relay/revoke on the website has no effect here at all. It is
 * offered because the VPS has already hit 100% disk once this year and adding a
 * daemon is Jordan's call. Exposure stays bounded by the 15-minute TTL either
 * way — revocation shortens that window, it is not what creates it.
 *
 * ── Fails open, deliberately ─────────────────────────────────────────────────
 * An unreachable Redis returns "not revoked". A denylist outage must not lock
 * every church out of their own console mid-service; that is a far more likely
 * and far more damaging failure than a revoked token living out its last few
 * minutes. Every degradation is loud in the logs and counted.
 *
 * Questions: admin@productionaio.com
 */

const KEY_PREFIX = 'paio:relay:revoked:';

function makeDenylist(options = {}) {
  const url = options.url !== undefined ? options.url : process.env.REDIS_URL;
  const log = options.log || console;
  let client = null;
  let connecting = null;
  let degraded = !url;
  let warned = false;
  const counters = { checks: 0, hits: 0, errors: 0 };

  function warnOnce(message) {
    if (warned) return;
    warned = true;
    log.warn(message);
  }

  async function connect() {
    if (!url) return null;
    if (client) return client;
    if (connecting) return connecting;

    connecting = (async () => {
      let createClient;
      try {
        ({ createClient } = require('redis'));
      } catch (e) {
        degraded = true;
        warnOnce(`[denylist] redis module not installed (${e.code || e.message}) — revocation checks disabled`);
        return null;
      }
      try {
        const c = createClient({ url });
        // Without a handler a dropped connection emits an unhandled 'error' and
        // takes the relay down, disconnecting every venue at once. A denylist
        // problem must degrade, never do that.
        c.on('error', (err) => {
          if (!degraded) log.warn(`[denylist] redis error: ${err.message} — failing open`);
          degraded = true;
          counters.errors++;
        });
        c.on('ready', () => { degraded = false; });
        await c.connect();
        client = c;
        degraded = false;
        log.log('  Denylist: redis connected');
        return c;
      } catch (e) {
        degraded = true;
        counters.errors++;
        warnOnce(`[denylist] redis connect failed (${e.message}) — revocation checks disabled`);
        return null;
      } finally {
        connecting = null;
      }
    })();
    return connecting;
  }

  /** True only when Redis affirmatively says this jti is revoked. */
  async function isRevoked(jti) {
    if (!jti) return false;
    counters.checks++;
    if (!url) {
      warnOnce('[denylist] REDIS_URL not set — revoked tokens are NOT rejected (they expire within 15 min). ' +
        'Set REDIS_URL to make POST /api/relay/revoke take effect here.');
      return false;
    }
    const c = await connect();
    if (!c || degraded) return false;
    try {
      const hit = await c.get(KEY_PREFIX + jti);
      if (hit) { counters.hits++; return true; }
      return false;
    } catch (e) {
      degraded = true;
      counters.errors++;
      log.warn(`[denylist] redis GET failed (${e.message}) — failing open`);
      return false;
    }
  }

  function status() {
    return {
      configured: !!url,
      connected: !!client && !degraded,
      degraded,
      ...counters,
    };
  }

  async function close() {
    if (client) {
      try { await client.quit(); } catch { /* already gone */ }
      client = null;
    }
  }

  return { isRevoked, status, close, KEY_PREFIX };
}

module.exports = { makeDenylist, KEY_PREFIX };
