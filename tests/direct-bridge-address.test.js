'use strict';
/**
 * "Connect to booth" address parsing (src/direct-bridge-address.js).
 *
 * Run: node --test tests/direct-bridge-address.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { bridgeUrl, DEFAULT_PORT } = require('../src/direct-bridge-address');

test('defaults to ws:// and the bridge port', () => {
  assert.equal(DEFAULT_PORT, 8765);
  assert.equal(bridgeUrl('100.101.102.103'), 'ws://100.101.102.103:8765');
  assert.equal(bridgeUrl('  booth.tail1234.ts.net  '), 'ws://booth.tail1234.ts.net:8765');
  assert.equal(bridgeUrl('booth'), 'ws://booth:8765');
});

test('keeps an explicit port and scheme', () => {
  assert.equal(bridgeUrl('100.101.102.103:9000'), 'ws://100.101.102.103:9000');
  assert.equal(bridgeUrl('ws://100.101.102.103:8765/'), 'ws://100.101.102.103:8765');
  assert.equal(bridgeUrl('WSS://booth.tail1234.ts.net'), 'wss://booth.tail1234.ts.net:8765');
});

test('brackets IPv6 tailnet addresses', () => {
  assert.equal(bridgeUrl('fd7a:115c:a1e0::5'), 'ws://[fd7a:115c:a1e0::5]:8765');
  assert.equal(bridgeUrl('[fd7a:115c:a1e0::5]:8765'), 'ws://[fd7a:115c:a1e0::5]:8765');
});

test('refuses what it cannot read instead of guessing', () => {
  for (const bad of [undefined, null, '', '   ', 'http://booth:8765', 'https://booth',
                     'booth:0', 'booth:65536', 'booth:abc', 'booth/path', 'user@booth',
                     'two words', '-booth', 'booth.', 'ws://']) {
    assert.equal(bridgeUrl(bad), null, String(bad));
  }
});

test('every URL it returns passes connectRemoteBridge\'s own check', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const check = main.match(/if \(typeof url !== 'string' \|\| !(\/.+\/i)\.test\(url\.trim\(\)\)\)/);
  assert.ok(check, 'URL check not found in connectRemoteBridge');
  const re = eval(check[1]); // eslint-disable-line no-eval
  for (const ok of ['100.64.0.1', 'booth', 'fd7a:115c:a1e0::5', 'wss://booth.ts.net:443']) {
    assert.ok(re.test(bridgeUrl(ok)), ok);
  }
});
