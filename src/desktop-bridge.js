/**
 * desktop-bridge.js — `window.electronAPI` for the Tauri shell.
 *
 * The renderer was written against Electron's preload surface. Under Tauri
 * this provides the same surface over the shell's single `ipc` command and
 * its event stream, so components keep calling `ipcRenderer.invoke(channel,
 * ...)` and `ipcRenderer.on(channel, cb)` unchanged. Under Electron the
 * preload has already defined `electronAPI`, and this file does nothing.
 *
 * Must load before constants.js, which reads electronAPI at load time.
 */
(function () {
    if (window.electronAPI) return;
    var tauri = window.__TAURI__;
    if (!tauri || !tauri.core || !tauri.event) return;

    var info = window.__PAIO_DESKTOP__ || {};

    // Electron's invoke takes any number of args; every channel the renderer
    // uses passes zero or one, which the shell receives as `args` as-is.
    function invoke(channel) {
        var rest = Array.prototype.slice.call(arguments, 1);
        var args = rest.length === 0 ? null : rest.length === 1 ? rest[0] : rest;
        return tauri.core.invoke('ipc', { channel: channel, args: args });
    }

    // Electron calls listeners as (event, ...args); the renderer ignores the
    // event, so it gets null, then the payload.
    function on(channel, callback) {
        var unlisten = null;
        var cancelled = false;
        tauri.event.listen(channel, function (e) { callback(null, e.payload); })
            .then(function (fn) {
                if (cancelled) fn(); else unlisten = fn;
            })
            .catch(function (err) { console.error('listen ' + channel + ' failed:', err); });
        return function () {
            cancelled = true;
            if (unlisten) { unlisten(); unlisten = null; }
        };
    }

    window.electronAPI = {
        invoke: invoke,
        on: on,
        openExternal: function (url) { return invoke('open-external', { url: url }); },
        platform: info.platform || '',
        arch: info.arch || '',
        appVersion: info.appVersion || '',
        buildDate: info.buildDate || null,
        // 2.0 has no hosted relay and ships no shared secret.
        relayToken: '',
        getRelayToken: function () { return invoke('relay:get-token'); },
        getRelayAuthStatus: function () { return invoke('relay:auth-status'); },
    };
})();
