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
        'MIXER_FADER',
        'MIXER_MUTE',
        'MIXER_SET_PAN',
        'MIXER_RENAME',
        'MIXER_SET_EQ',
        'MIXER_SET_GATE',
        'MIXER_SET_DYN',
        'MIXER_SET_SOURCE',
        'QUERY_MIXER_STATE',
        'LOAD_SCENES',
        'STREAM_STATUS',
        'RENAME_SAVED_BRIDGE',
        'VIDEO_OFFER',
    ],

    // ─── Polling Intervals (ms) ──────────────────────────────────
    POLL: {
        ATEM:          500,   // Fast tally sync — optimistic updates handle immediate feedback
        ATEM_RELAY:   2000,   // Slower poll over relay to reduce bandwidth
        DEVICE_PING:  5000,
        BRIDGE:      10000,
        JOIN_CODE:    2000,
        MIXER:        5000,
    },
};

// Expose globally for Babel standalone (no module system)
window.PAIO = PAIO;
