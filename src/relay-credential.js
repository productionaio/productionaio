'use strict';
/**
 * Relay credentials — the desktop side of relay redesign Phase 1.
 *
 * Until now the app authenticated to bridge.productionaio.com with a single
 * shared secret baked into the binary at build time (src/secrets.js →
 * PAIO_RELAY_TOKEN → RELAY.TOKEN). Every install ships the same string, it
 * never expires, and revoking one person's access means rebuilding and
 * redeploying to every church.
 *
 * This module fetches a short-lived, tenant-scoped JWT from productionaio.com
 * instead, keeps it in memory, and rolls it over before it expires.
 *
 * ── Three rules it exists to enforce ─────────────────────────────────────────
 *
 * 1. **Memory only.** The token is never written to disk. It lives 15 minutes
 *    and dies with the process; persisting it would create a stealable
 *    credential with a longer effective life than the design allows, for no
 *    benefit — a relaunch can always mint a fresh one.
 *
 * 2. **Never leave the operator stranded.** The relay accepts BOTH the JWT and
 *    the legacy shared secret during the parallel-run window. So every failure
 *    here — website down, no signing key deployed yet, three refreshes in a row
 *    lost to a flaky church uplink — falls back to the secret rather than
 *    failing the connection. The point of Phase 1 is to make auth better, not
 *    to make Sunday morning more fragile.
 *
 * 3. **Fall back, then keep trying.** A fallback is not permanent. After the
 *    backoff the module tries the JWT path again on its own, so the app heals
 *    once the backend catches up without anyone restarting anything.
 *
 * Behaviour is gated on RELAY_AUTH_MODE (env, or `relayAuthMode` in config):
 *
 *   auto   (default)  try JWT, fall back to the shared secret
 *   jwt               JWT only — no fallback. For testing, and what the
 *                     cut-over will make the default.
 *   secret            legacy only. The escape hatch if any of this misbehaves
 *                     in front of a customer.
 *
 * Format spec: productionaio-website/docs/relay-token-spec.md
 * Questions: admin@productionaio.com
 */

const TOKEN_URL = 'https://productionaio.com/api/relay/token';
const REFRESH_URL = 'https://productionaio.com/api/relay/refresh';

// Roll over two minutes before expiry. The token lives 15 minutes, so this
// leaves a wide margin for a retry or two on a slow church uplink while still
// spending most of the token's life not talking to the website.
const REFRESH_LEAD_MS = 2 * 60 * 1000;

// Never schedule a refresh closer than this — protects against a clock skew or
// a server-side TTL change turning the timer into a hot loop.
const MIN_REFRESH_DELAY_MS = 15 * 1000;

// Three consecutive failures and we stop trying for a while and use the legacy
// secret. Three rather than one because a single failed request over a church's
// DSL is unremarkable; three in a row means something is actually wrong.
const MAX_CONSECUTIVE_FAILURES = 3;

// How long to sit on the legacy path before attempting the JWT again. Long
// enough not to hammer a website that is down, short enough that a deploy which
// fixes the backend heals the fleet within the hour.
const FALLBACK_RETRY_MS = 10 * 60 * 1000;

const REQUEST_TIMEOUT_MS = 15 * 1000;

const MODES = ['auto', 'jwt', 'secret'];

function normalizeMode(raw) {
  const m = String(raw || '').trim().toLowerCase();
  return MODES.includes(m) ? m : 'auto';
}

/**
 * @param {object} opts
 * @param {() => (string|null)} opts.getDeviceToken  the cached HMAC entitlement
 *   token. It is what authenticates the mint call: the Electron main process
 *   has no Clerk session (only the auth-gate renderer loads Clerk-JS), and this
 *   is the same credential the 6-hour entitlement recheck already uses.
 * @param {() => string} opts.getLegacySecret  the build-time shared secret.
 * @param {string} [opts.mode]  RELAY_AUTH_MODE.
 * @param {(msg: string, isError?: boolean) => void} [opts.log]
 * @param {typeof fetch} [opts.fetchImpl]  injected in tests.
 */
function makeRelayCredential(opts) {
  const getDeviceToken = opts.getDeviceToken;
  const getLegacySecret = opts.getLegacySecret || (() => '');
  const log = opts.log || (() => {});
  const doFetch = opts.fetchImpl || ((...a) => fetch(...a));
  const mode = normalizeMode(opts.mode !== undefined ? opts.mode : process.env.RELAY_AUTH_MODE);

  // In memory, deliberately. See rule 1 above.
  let authorizationDenied = false; // Cleared only by a successful fresh grant.
  let cached = null;          // { token, expiresAt (epoch s), tenant, role, jti }
  let refreshTimer = null;
  let fallbackUntil = 0;      // epoch ms; before this, don't attempt the JWT path
  let consecutiveFailures = 0;
  let inFlight = null;        // dedupes concurrent callers during a mint
  let onRefreshed = null;     // pushes a new token into live sockets
  const stats = { mints: 0, refreshes: 0, failures: 0, fallbacks: 0 };

  function legacy(reason) {
    if (authorizationDenied) return { token: '', mode: 'jwt', reason: 'authorization denied; legacy fallback blocked' };
    return { token: getLegacySecret() || '', mode: 'secret', reason };
  }

  function nowMs() { return Date.now(); }

  function cachedIsFresh() {
    return !!cached && cached.expiresAt * 1000 - nowMs() > MIN_REFRESH_DELAY_MS;
  }

  async function postJson(url, bearer) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const resp = await doFetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
        body: '{}',
        signal: controller.signal,
      });
      let body = null;
      try { body = await resp.json(); } catch { /* non-JSON error page */ }
      return { status: resp.status, ok: resp.ok, body };
    } finally {
      clearTimeout(timer);
    }
  }

  function adopt(body) {
    if (!body || typeof body.token !== 'string' || !body.token) return false;
    cached = {
      token: body.token,
      expiresAt: Number(body.expiresAt) || Math.floor(nowMs() / 1000) + 900,
      tenant: body.tenant || null,
      role: body.role || null,
      jti: body.jti || null,
    };
    authorizationDenied = false;
    consecutiveFailures = 0;
    fallbackUntil = 0;
    return true;
  }

  function noteFailure(what, detail) {
    stats.failures++;
    consecutiveFailures++;
    log(`🔐 relay token ${what} failed (${detail}) — attempt ${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}`, true);
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      // The token we have (if any) is now untrustworthy for scheduling — drop
      // it so getToken() cannot hand out something about to expire with no
      // refresh behind it.
      cached = null;
      fallbackUntil = nowMs() + FALLBACK_RETRY_MS;
      stats.fallbacks++;
      log(`🔐 relay auth: ${MAX_CONSECUTIVE_FAILURES} failures in a row — using the legacy shared secret, ` +
        `retrying the JWT path in ${Math.round(FALLBACK_RETRY_MS / 60000)} min`, true);
    }
  }

  /** Mint a brand-new token from the device (entitlement) token. */
  async function mint() {
    const device = getDeviceToken();
    if (!device) {
      noteFailure('mint', 'no device token — not signed in yet');
      return null;
    }
    let resp;
    try {
      resp = await postJson(TOKEN_URL, device);
    } catch (e) {
      noteFailure('mint', e.name === 'AbortError' ? 'timeout' : e.message);
      return null;
    }
    if (resp.status === 401 || resp.status === 403) {
      authorizationDenied = true;
      cached = null;
      stop();
    }
    if (!resp.ok) {
      // 503 is the expected, benign case during rollout: the website has no
      // signing key on disk yet. Treated like any other failure so the counter
      // trips and we settle onto the legacy path rather than retrying forever.
      noteFailure('mint', `HTTP ${resp.status}${resp.body?.reason ? ` ${resp.body.reason}` : ''}`);
      return null;
    }
    if (!adopt(resp.body)) {
      noteFailure('mint', 'response had no token');
      return null;
    }
    stats.mints++;
    log(`🔐 relay token minted (tenant=${cached.tenant} role=${cached.role}, expires in ` +
      `${Math.round((cached.expiresAt * 1000 - nowMs()) / 1000)}s)`);
    return cached;
  }

  /** Roll the current token over. Falls back to a full mint if it is refused. */
  async function refresh() {
    if (!cached) return mint();
    let resp;
    try {
      resp = await postJson(REFRESH_URL, cached.token);
    } catch (e) {
      noteFailure('refresh', e.name === 'AbortError' ? 'timeout' : e.message);
      return null;
    }
    if (resp.status === 401 || resp.status === 403) {
      authorizationDenied = true;
      stop();
      // The grant itself changed — revoked, demoted, un-tenanted, or the token
      // aged past even the server's grace window. A fresh mint is the correct
      // recovery, and it re-derives the grant from Clerk.
      log(`🔐 relay token refresh refused (HTTP ${resp.status}) — re-minting`);
      cached = null;
      return mint();
    }
    if (!resp.ok || !adopt(resp.body)) {
      noteFailure('refresh', resp.ok ? 'response had no token' : `HTTP ${resp.status}`);
      return null;
    }
    stats.refreshes++;
    log(`🔐 relay token refreshed (expires in ${Math.round((cached.expiresAt * 1000 - nowMs()) / 1000)}s)`);
    return cached;
  }

  function scheduleRefresh() {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    if (!cached) return;
    const delay = Math.max(MIN_REFRESH_DELAY_MS, cached.expiresAt * 1000 - nowMs() - REFRESH_LEAD_MS);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refresh()
        .then((next) => {
          if (next && onRefreshed) {
            // Hand the new token to whoever holds live sockets so they can push
            // it in-band. The relay swaps the socket's identity underneath;
            // nothing reconnects, so an active service is undisturbed.
            try { onRefreshed(next.token); } catch (e) { log(`relay refresh hook failed: ${e.message}`, true); }
          }
          scheduleRefresh();
        })
        .catch((e) => { log(`relay refresh threw: ${e.message}`, true); scheduleRefresh(); });
    }, delay);
    // Never hold the app open just to refresh a token.
    if (typeof refreshTimer.unref === 'function') refreshTimer.unref();
  }

  /**
   * The credential to put on the wire right now.
   *
   * Always resolves — there is no failure mode that returns nothing, because a
   * church that cannot connect is a worse outcome than a church connecting with
   * the credential it has been using all along.
   *
   * @returns {Promise<{token: string, mode: 'jwt'|'secret', reason?: string}>}
   */
  async function getToken() {
    if (mode === 'secret') return legacy('mode=secret');

    if (cachedIsFresh()) return { token: cached.token, mode: 'jwt' };

    if (mode === 'auto' && nowMs() < fallbackUntil) {
      return legacy('in fallback window');
    }

    // Collapse concurrent callers (bridge start and operator join can race at
    // launch) onto one mint rather than minting two tokens.
    if (!inFlight) {
      inFlight = (cached ? refresh() : mint()).finally(() => { inFlight = null; });
    }
    const result = await inFlight;

    if (result) {
      scheduleRefresh();
      return { token: result.token, mode: 'jwt' };
    }
    if (mode === 'jwt') {
      // No fallback in this mode — surface the empty token so the caller sees a
      // clean relay rejection instead of silently using the legacy path. This
      // is the mode the cut-over turns on.
      return { token: '', mode: 'jwt', reason: 'mint failed and fallback is disabled' };
    }
    return legacy('mint failed');
  }

  /**
   * Register a callback that receives every refreshed token, so live sockets
   * can push `{type:'refresh', token}` without reconnecting.
   */
  function onRefresh(fn) { onRefreshed = fn; }

  /** Prime the cache at startup. Safe to call before the user has signed in. */
  async function prime() {
    if (mode === 'secret') return legacy('mode=secret');
    return getToken();
  }

  function stop() {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  }

  /** Wipe the in-memory token — called on sign-out. */
  function clear() {
    stop();
    cached = null;
    inFlight = null;
    consecutiveFailures = 0;
    fallbackUntil = 0;
  }

  function status() {
    return {
      mode,
      hasToken: !!cached,
      authorizationDenied,
      expiresAt: cached ? cached.expiresAt : null,
      tenant: cached ? cached.tenant : null,
      role: cached ? cached.role : null,
      consecutiveFailures,
      inFallback: nowMs() < fallbackUntil,
      ...stats,
    };
  }

  return { getToken, prime, onRefresh, refresh, stop, clear, status, mode };
}

module.exports = {
  makeRelayCredential,
  normalizeMode,
  TOKEN_URL,
  REFRESH_URL,
  REFRESH_LEAD_MS,
  MAX_CONSECUTIVE_FAILURES,
  FALLBACK_RETRY_MS,
  MODES,
};
