'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DB = require('../src/direct-bridge-settings');

function tmpdir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'paio-direct-bridge-'));
}

test('off by default, and launches the backend with no bridge flags', () => {
    const s = DB.create(tmpdir());
    assert.deepEqual(s.get(), { enabled: false, token: null });
    assert.deepEqual(s.backendLaunch(), { args: [], env: {} });
});

test('enabling mints a strong token that survives disable/re-enable', () => {
    const dir = tmpdir();
    const s = DB.create(dir);
    const { token } = s.setEnabled(true);
    assert.ok(token.length >= 43, 'expected 32 random bytes, base64url');
    s.setEnabled(false);
    assert.equal(DB.create(dir).setEnabled(true).token, token);
});

test('token goes to the backend via env, never argv', () => {
    const s = DB.create(tmpdir());
    const { token } = s.setEnabled(true);
    const launch = s.backendLaunch();
    assert.deepEqual(launch.args, ['--bridge', '--bridge-port', '8765']);
    assert.deepEqual(launch.env, { PAIO_BRIDGE_TOKEN: token });
    assert.ok(!launch.args.join(' ').includes(token));
});

test('regenerating replaces the token', () => {
    const s = DB.create(tmpdir());
    const first = s.setEnabled(true).token;
    assert.notEqual(s.regenerateToken().token, first);
});

test('settings file is private to the user', { skip: process.platform === 'win32' }, () => {
    const dir = tmpdir();
    DB.create(dir).setEnabled(true);
    assert.equal(fs.statSync(path.join(dir, DB.FILE_NAME)).mode & 0o777, 0o600);
});

test('corrupt or weak settings fall back to off / no token', () => {
    const dir = tmpdir();
    fs.writeFileSync(path.join(dir, DB.FILE_NAME), '{not json');
    assert.deepEqual(DB.create(dir).get(), { enabled: false, token: null });
    fs.writeFileSync(path.join(dir, DB.FILE_NAME), JSON.stringify({ enabled: 'yes', token: 'short' }));
    assert.deepEqual(DB.create(dir).get(), { enabled: false, token: null });
    // Enabled with no usable token never launches a token-less bridge.
    fs.writeFileSync(path.join(dir, DB.FILE_NAME), JSON.stringify({ enabled: true, token: 'short' }));
    assert.deepEqual(DB.create(dir).backendLaunch(), { args: [], env: {} });
});

test('tailnet address detection matches the backend peer filter ranges', () => {
    for (const a of ['100.64.0.1', '100.101.102.103', '100.127.255.254']) assert.ok(DB.isTailnetIPv4(a), a);
    for (const a of ['100.63.255.255', '100.128.0.1', '192.168.1.5', '10.0.0.1', '']) assert.ok(!DB.isTailnetIPv4(a), a);
    assert.ok(DB.isTailnetIPv6('fd7a:115c:a1e0::5'));
    assert.ok(!DB.isTailnetIPv6('fd7a:115c:a1e1::5'));
    assert.deepEqual(DB.tailnetAddresses({
        lo0: [{ address: '127.0.0.1', internal: true }],
        en0: [{ address: '192.168.1.20', internal: false }],
        utun4: [{ address: '100.88.1.2', internal: false }, { address: 'fd7a:115c:a1e0::9', internal: false }],
    }), ['100.88.1.2', 'fd7a:115c:a1e0::9']);
});

test('main.js wires the bridge into both backend launch paths', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    assert.equal((src.match(/const bridge = directBridgeLaunch\(\);/g) || []).length, 2);
    assert.match(src, /spawn\(binaryPath, \['--config-dir', configDir, \.\.\.bridge\.args\]/);
    assert.match(src, /spawn\(pythonPath, \['-u', scriptPath, \.\.\.bridge\.args\]/);
    for (const ch of ['direct-bridge:get', 'direct-bridge:set-enabled', 'direct-bridge:regenerate-token']) {
        assert.ok(src.includes(`ipcMain.handle('${ch}'`), ch);
    }
});
