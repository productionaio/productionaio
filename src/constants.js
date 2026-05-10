/**
 * ProductionAIO — Shared Constants
 *
 * Single source of truth for magic strings, config, and enums
 * used across the app. Import via: const { VIEW, MODE, RELAY } = window.PAIO;
 */

// Build-time injected secrets. The release workflow writes ./secrets.js
// from a GitHub Actions secret before electron-builder runs; that file is
// gitignored so the value never lives in the repo. For local development,
// either copy ./secrets.example.js → ./secrets.js and fill it in, or set
// PAIO_RELAY_TOKEN in your environment before launching `npm start`.
let _injectedSecrets = {};
try {
    _injectedSecrets = require('./secrets');
} catch (_) { /* not present — will fall back to env var or empty */ }
const _envRelayToken = (typeof process !== 'undefined' && process && process.env)
    ? (process.env.PAIO_RELAY_TOKEN || '')
    : '';

const PAIO = {
    // ─── View States ─────────────────────────────────────────────
    VIEW: {
        LOADING:   'loading',
        HOME:      'home',
        CONTROL:   'control',
    },

    // ─── Connection Modes ────────────────────────────────────────
    MODE: {
        LOCAL:  'local',
        REMOTE: 'remote',
        RELAY:  'relay',
    },

    // ─── Relay / Bridge Config ───────────────────────────────────
    RELAY: {
        URL:   'wss://bridge.productionaio.com',
        WS:    'wss://bridge.productionaio.com/bridge',
        // Loaded from src/secrets.js (CI-injected, gitignored) or
        // process.env.PAIO_RELAY_TOKEN. Empty string in dev when neither
        // is present — the relay will reject the connection but the rest
        // of the UI still works.
        TOKEN: _injectedSecrets.RELAY_TOKEN || _envRelayToken || '',
    },

    // ─── Device Types ────────────────────────────────────────────
    DEVICE: {
        ATEM:     'atem',
        CAMERA:   'camera',
        DECKLINK: 'decklink',
    },

    // ─── Commands that should NOT trigger error toasts ───────────
    SILENT_COMMANDS: [
        'QUERY_ATEM_STATE',
        'QUERY_DEVICE_STATUS',
        'PING_DEVICES',
        'GET_JOIN_CODE',
        'START_RELAY_BRIDGE',
        'UPDATE_RELAY_METADATA',
        'GET_NETWORK_INTERFACES',
        'SAVE_OPERATOR_BRIDGE',
        'LOAD_OPERATOR_BRIDGES',
        'SAVE_OPERATOR_NAME',
        'LOAD_SCENES',
        'RENAME_SAVED_BRIDGE',
    ],

    // ─── Polling Intervals (ms) ──────────────────────────────────
    POLL: {
        ATEM:          500,   // Fast tally sync — optimistic updates handle immediate feedback
        ATEM_RELAY:   2000,   // Slower poll over relay to reduce bandwidth
        DEVICE_PING:  5000,
        BRIDGE:      10000,
        JOIN_CODE:    2000,
    },
};

// Expose globally for Babel standalone (no module system)
window.PAIO = PAIO;
