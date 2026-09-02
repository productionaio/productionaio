/**
 * preload.js — Context bridge between main process and renderer.
 *
 * With contextIsolation: true and nodeIntegration: false, the renderer has no
 * direct access to Node.js or Electron internals. This file runs in a privileged
 * context and selectively exposes only the APIs the renderer actually needs via
 * contextBridge.exposeInMainWorld.
 */

const { contextBridge, ipcRenderer, shell } = require('electron');
const path = require('path');

// Read build-time info from package.json (safe — this runs in main context)
let _appVersion = '';
let _buildDate = null;
try {
    const pkg = require(path.join(__dirname, '..', 'package.json'));
    _appVersion = pkg.version || '';
    _buildDate = pkg.buildDate || null;
} catch (_) {}

// Read relay token from environment (injected by CI at build time)
const _relayToken = process.env.PAIO_RELAY_TOKEN || '';

contextBridge.exposeInMainWorld('electronAPI', {
    // ── IPC invoke (renderer → main, returns Promise) ──────────────────────
    invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),

    // ── IPC on (main → renderer push events) ───────────────────────────────
    // Returns an unsubscribe function so callers can clean up in useEffect.
    on: (channel, callback) => {
        const sub = (_event, ...args) => callback(null, ...args);
        ipcRenderer.on(channel, sub);
        return () => ipcRenderer.removeListener(channel, sub);
    },

    // ── Shell helpers ───────────────────────────────────────────────────────
    openExternal: (url) => shell.openExternal(url),

    // ── Process info (read-only, safe subset) ──────────────────────────────
    platform: process.platform,
    arch: process.arch,

    // ── App info injected at preload time ───────────────────────────────────
    appVersion: _appVersion,
    buildDate: _buildDate,

    // ── Build-time secrets ──────────────────────────────────────────────────
    // PAIO_RELAY_TOKEN is written into the environment by CI before packaging.
    // Exposing it here avoids the renderer needing process.env access.
    //
    // LEGACY. This is the single shared secret every install ships, and Phase 1
    // of the relay redesign is retiring it. Prefer getRelayToken() below for
    // anything new; this stays only so the app keeps working against a relay
    // that has not been upgraded yet.
    relayToken: _relayToken,

    // ── Relay session token (relay redesign, Phase 1) ───────────────────────
    // A round trip rather than a value captured at preload time, because a
    // session token expires: anything injected once at window creation would be
    // stale within fifteen minutes. The main process owns the cache and the
    // refresh timer; the renderer just asks for whatever is current.
    //
    // Always resolves with a usable token — in `auto` mode a failed mint
    // returns the legacy shared secret rather than nothing, so a church can
    // still connect while the backend catches up.
    getRelayToken: () => ipcRenderer.invoke('relay:get-token'),
    getRelayAuthStatus: () => ipcRenderer.invoke('relay:auth-status'),
});
