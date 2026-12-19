'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '../src/desktop-bridge.js'), 'utf8');

function load(window) {
    vm.runInNewContext(src, { window, console });
    return window.electronAPI;
}

function fakeTauri() {
    const calls = [];
    const listeners = {};
    const unlistened = [];
    return {
        calls, listeners, unlistened,
        core: { invoke: async (cmd, payload) => { calls.push([cmd, payload]); return { status: 'ok' }; } },
        event: {
            listen: async (channel, handler) => {
                listeners[channel] = handler;
                return () => unlistened.push(channel);
            },
        },
    };
}

test('does nothing under Electron or without Tauri', () => {
    const existing = { invoke: () => 'electron' };
    assert.equal(load({ electronAPI: existing }), existing);
    assert.equal(load({}), undefined);
});

test('invoke maps Electron channels onto the single ipc command', async () => {
    const tauri = fakeTauri();
    const api = load({ __TAURI__: tauri, __PAIO_DESKTOP__: { platform: 'darwin', arch: 'arm64', appVersion: '2.0.0' } });
    assert.equal(api.platform, 'darwin');
    assert.equal(api.arch, 'arm64');
    assert.equal(api.appVersion, '2.0.0');
    assert.equal(api.relayToken, '');
    await api.invoke('send-command', { type: 'PING', data: {} });
    await api.invoke('direct-bridge:get');
    await api.openExternal('https://productionaio.com');
    // The shim builds payloads inside the vm realm; compare as plain data.
    assert.deepEqual(JSON.parse(JSON.stringify(tauri.calls)), [
        ['ipc', { channel: 'send-command', args: { type: 'PING', data: {} } }],
        ['ipc', { channel: 'direct-bridge:get', args: null }],
        ['ipc', { channel: 'open-external', args: { url: 'https://productionaio.com' } }],
    ]);
});

test('on delivers (null, payload) and unsubscribes, even before listen resolves', async () => {
    const tauri = fakeTauri();
    const api = load({ __TAURI__: tauri });
    const got = [];
    const off = api.on('backend-status', (...a) => got.push(a));
    await new Promise(r => setImmediate(r));
    tauri.listeners['backend-status']({ payload: { status: 'ready' } });
    assert.deepEqual(JSON.parse(JSON.stringify(got)), [[null, { status: 'ready' }]]);
    off();
    assert.deepEqual(tauri.unlistened, ['backend-status']);

    // Unsubscribed before the listener registered: it is removed on arrival.
    const early = api.on('atem-status', () => {});
    early();
    await new Promise(r => setImmediate(r));
    assert.deepEqual(tauri.unlistened, ['backend-status', 'atem-status']);
});

test('index.html loads the shim before constants.js reads electronAPI', () => {
    const html = fs.readFileSync(path.join(__dirname, '../src/index.html'), 'utf8');
    const shim = html.indexOf('src="desktop-bridge.js"');
    assert.ok(shim > 0);
    assert.ok(shim < html.indexOf('src="constants.js"'));
});
