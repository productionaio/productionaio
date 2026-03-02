/**
 * ProductionAIO — Shared Constants
 *
 * Single source of truth for magic strings, config, and enums
 * used across the app. Import via: const { VIEW, MODE, RELAY } = window.PAIO;
 */

const PAIO = {
    // ─── View States ─────────────────────────────────────────────
    VIEW: {
        LOADING:     'loading',
        ROLE_SELECT: 'role-select',
        DASHBOARD:   'dashboard',
        CONTROL:     'control',
    },

    // ─── Roles ───────────────────────────────────────────────────
    ROLE: {
        CLIENT:   'client',
        OPERATOR: 'operator',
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
        TOKEN: '8b9c1c7ee544ccf15b7670804410e473f400b95a4de877c1341d31c5e55f7c8f',
    },

    // ─── Device Types ────────────────────────────────────────────
    DEVICE: {
        MIXER:    'mixer',
        ATEM:     'atem',
        CAMERA:   'camera',
        DECKLINK: 'decklink',
    },

    // ─── Commands that should NOT trigger error toasts ───────────
    SILENT_COMMANDS: [
        'QUERY_ATEM_STATE',
        'QUERY_DEVICE_STATUS',
        'PING_DEVICES',
        'QUERY_MIXER_CHANNELS',
        'GET_JOIN_CODE',
        'UPDATE_RELAY_METADATA',
        'GET_NETWORK_INTERFACES',
    ],

    // ─── Polling Intervals (ms) ──────────────────────────────────
    POLL: {
        ATEM:         2000,
        DEVICE_PING:  5000,
        BRIDGE:      10000,
        JOIN_CODE:    2000,
    },

    // ─── Mixer Defaults ──────────────────────────────────────────
    MIXER: {
        KNOBS_PER_PAGE: 8,
        ALLEN_HEATH_TYPES: ['allenheath', 'allen_heath', 'sq'],
        MAX_CHANNELS: { allenheath: 48, behringer: 32, yamaha: 32 },
    },
};

// Expose globally for Babel standalone (no module system)
window.PAIO = PAIO;
