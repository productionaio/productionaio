/**
 * ProductionAIO — Shared Constants
 *
 * Single source of truth for magic strings, config, and enums
 * used across the app. Import via: const { VIEW, MODE } = window.PAIO;
 */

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
