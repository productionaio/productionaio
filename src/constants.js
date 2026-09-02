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
// _envRelayToken is read from the preload-exposed electronAPI (injected by CI at
// build time via process.env in the privileged preload context).
const _envRelayToken = (typeof window !== 'undefined' && window.electronAPI)
    ? (window.electronAPI.relayToken || '')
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
        // window.electronAPI.relayToken is set from process.env.PAIO_RELAY_TOKEN
        // in the preload (CI-injected). Empty string in dev when not present —
        // the relay will reject the connection but the rest of the UI still works.
        TOKEN: _envRelayToken || '',
    },

    // ─── PTZ Camera Brands ───────────────────────────────────────
    // Mirrors py_backend/modules/visca_brands.py. These tag strings are the
    // on-disk contract in saved profiles, so don't rename them. Profiles
    // written before this field existed carry no `brand` key at all; the
    // backend reads that as 'generic' and sends exactly the frames it always
    // sent, which is what keeps old workspaces working untouched.
    CAMERA_BRANDS: [
        { value: 'generic',   label: 'Generic VISCA' },
        { value: 'ptzoptics', label: 'PTZOptics'     },
        { value: 'birddog',   label: 'BirdDog'       },
        { value: 'fomako',    label: 'Fomako'        },
        { value: 'datavideo', label: 'Datavideo'     },
    ],
    CAMERA_BRAND_DEFAULT: 'generic',

    // Datavideo splits by model generation, not by brand: the PTC-150 family
    // speaks only DVIP (Datavideo's own protocol) and has no VISCA-over-IP
    // listener to find. Used to explain a failed probe instead of letting the
    // operator retype an address that was right all along.
    DATAVIDEO_MODELS: {
        VISCA: ['PTC-140', 'PTC-145', 'PTC-155', 'PTC-205', 'PTC-280',
                'PTC-285', 'PTC-300', 'PTC-305', 'PTC-325'],
        DVIP_ONLY: ['PTC-150', 'PTC-150T'],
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
        // Fires every ~13 minutes on its own; an operator mid-service should
        // never see a toast because one credential rollover was slow.
        'REFRESH_RELAY_TOKEN',
        'GET_NETWORK_INTERFACES',
        'SAVE_OPERATOR_BRIDGE',
        'LOAD_OPERATOR_BRIDGES',
        'SAVE_OPERATOR_NAME',
        'LOAD_SCENES',
        'RENAME_SAVED_BRIDGE',
        'AUTOTRACK_STATUS',
        'PTZ_PROBE',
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
