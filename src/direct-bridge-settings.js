/*
 * Direct bridge settings (remote access option A).
 *
 * The booth machine can expose its backend's WebSocket bridge on :8765 to
 * operators on the same Tailscale/Headscale tailnet. The backend already
 * refuses non-tailnet peers and requires a token; this module owns the
 * booth-side switch and that token.
 *
 * Stored as JSON in Electron's userData dir, file mode 0600. The token is a
 * 32-byte random value, generated on first enable and kept until the operator
 * regenerates it, so remote clients don't need re-pairing after every restart.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FILE_NAME = 'direct-bridge.json';
const PORT = 8765;

// Tailscale/Headscale default ranges; mirrors _ALLOWED_PEER_NETS in
// py_backend/modules/ws_bridge.py.
function isTailnetIPv4(addr) {
    const m = String(addr || '').match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
    return !!m && Number(m[1]) === 100 && Number(m[2]) >= 64 && Number(m[2]) <= 127;
}

function isTailnetIPv6(addr) {
    return /^fd7a:115c:a1e0:/i.test(String(addr || ''));
}

function newToken() {
    return crypto.randomBytes(32).toString('base64url');
}

function create(dir) {
    const file = path.join(dir, FILE_NAME);

    function read() {
        try {
            const data = JSON.parse(fs.readFileSync(file, 'utf8'));
            return {
                enabled: data.enabled === true,
                token: typeof data.token === 'string' && data.token.length >= 32 ? data.token : null,
            };
        } catch (_) {
            return { enabled: false, token: null };
        }
    }

    function write(state) {
        fs.mkdirSync(dir, { recursive: true });
        const tmp = `${file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, file);
        try { fs.chmodSync(file, 0o600); } catch (_) {}
    }

    return {
        get: read,

        /** Turn the bridge on or off. Enabling mints a token if none exists. */
        setEnabled(enabled) {
            const state = read();
            state.enabled = enabled === true;
            if (state.enabled && !state.token) state.token = newToken();
            write(state);
            return state;
        },

        /** Replace the token; every remote client must re-enter it. */
        regenerateToken() {
            const state = read();
            state.token = newToken();
            write(state);
            return state;
        },

        /**
         * Extra argv and env for the Python backend; both empty when the
         * bridge is off. The token rides in the environment, not argv, so it
         * doesn't show up in `ps` for other local users.
         */
        backendLaunch() {
            const { enabled, token } = read();
            if (!enabled || !token) return { args: [], env: {} };
            return {
                args: ['--bridge', '--bridge-port', String(PORT)],
                env: { PAIO_BRIDGE_TOKEN: token },
            };
        },
    };
}

/** Tailnet addresses on this machine, from os.networkInterfaces() output. */
function tailnetAddresses(interfaces) {
    const out = [];
    for (const addrs of Object.values(interfaces || {})) {
        for (const a of addrs || []) {
            if (a.internal) continue;
            if (isTailnetIPv4(a.address) || isTailnetIPv6(a.address)) out.push(a.address);
        }
    }
    return out;
}

module.exports = { create, tailnetAddresses, isTailnetIPv4, isTailnetIPv6, PORT, FILE_NAME };
