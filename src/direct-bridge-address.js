/*
 * Operator side of the direct bridge: turn what someone types into the
 * "Connect to booth" box into a WebSocket URL for main.js connectRemoteBridge.
 *
 * Operators copy the booth's tailnet address from Settings -> Connections ->
 * Remote Access (e.g. 100.101.102.103:8765) or type its MagicDNS name, so the
 * scheme and port are optional here. Returns null for anything that isn't a
 * plain host[:port], rather than guessing.
 */
(function (root) {
    const DEFAULT_PORT = 8765;

    function bridgeUrl(input) {
        let s = String(input == null ? '' : input).trim();
        if (!s) return null;
        let scheme = 'ws';
        const m = s.match(/^(wss?):\/\//i);
        if (m) {
            scheme = m[1].toLowerCase();
            s = s.slice(m[0].length);
        } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
            return null; // http://, https://, etc.
        }
        s = s.replace(/\/+$/, '');
        if (!s || /[\s/?#@]/.test(s)) return null;

        let host;
        let port;
        const v6 = s.match(/^\[([0-9a-f:.]+)\](?::(\d+))?$/i);
        if (v6) {
            host = `[${v6[1]}]`;
            port = v6[2];
        } else if (/^[0-9a-f]*:[0-9a-f:.]*$/i.test(s) && s.split(':').length > 2) {
            host = `[${s}]`; // bare IPv6, no port
        } else {
            const hp = s.match(/^([a-z0-9.-]+)(?::(\d+))?$/i);
            if (!hp) return null;
            host = hp[1];
            port = hp[2];
        }
        if (/^[.-]|[.-]$/.test(host)) return null;
        const n = port === undefined ? DEFAULT_PORT : Number(port);
        if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
        return `${scheme}://${host}:${n}`;
    }

    const api = { bridgeUrl, DEFAULT_PORT };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.PaioDirectBridge = api;
})(typeof window === 'object' ? window : globalThis);
