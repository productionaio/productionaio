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
