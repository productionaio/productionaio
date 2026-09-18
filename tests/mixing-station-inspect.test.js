'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { allowed, flattenPaths, inspect } = require('../scripts/mixing-station-inspect.cjs');

function fakeApi({ state = 'connected', meter = [[-48]], meterBody, repeats = 1, omitReply = false, disconnect = false } = {}) {
  const sent = [];
  let instance;
  class Socket extends EventTarget {
    constructor(url) {
      super();
      instance = this;
      this.url = url;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    reply(data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
    send(raw) {
      const message = JSON.parse(raw);
      sent.push(message);
      queueMicrotask(() => {
        if (omitReply) return;
        if (message.method === 'POST') {
          if (disconnect) return this.reply({ path: '/app/state', body: { topState: 'reconnecting' } });
          for (let i = 0; i < repeats; i++) {
            if (meter !== null) this.reply({ path: '/console/metering2/0', body: meterBody === undefined ? { v: meter } : meterBody });
          }
          return;
        }
        let body;
        if (message.path === '/app/state') body = { topState: state, state };
        else if (message.path === '/console/data/paths') body = {
          child: { ch: { child: { 0: { val: ['name'], child: { mix: { val: ['lvl'] } } } } } },
        };
        else if (message.path.includes('/definitions2/')) body = { value: { type: 'float', unit: 'dB' } };
        else body = { value: message.path.includes('name') ? 'SLink vocal' : -90, format: 'val' };
        this.reply({ ...message, body, error: null });
      });
    }
    close() { this.closed = true; }
  }
  return { Socket, sent, instance: () => instance };
}

test('discovers paths and samples actual meter values using only permitted requests', async () => {
  const api = fakeApi();
  const result = await inspect(8080, { WebSocketClass: api.Socket, sampleMs: 5 });
  assert.equal(api.instance().url, 'ws://127.0.0.1:8080');
  assert.equal(result.values['ch.0.name'].current.value, 'SLink vocal');
  assert.deepEqual(result.meter.first, [-48]);
  assert.equal(result.meter.status, 'received');
  assert.ok(api.sent.every(allowed));
  assert.equal(api.sent.filter(request => request.method === 'POST').length, 1);
  assert.equal(api.instance().closed, true);
});

test('missing meter packets are reported as missing, not silent audio', async () => {
  const api = fakeApi({ meter: null });
  const result = await inspect(8080, { WebSocketClass: api.Socket, sampleMs: 5 });
  assert.equal(result.meter.status, 'no_samples');
  assert.equal(result.meter.minimum, null);
});

test('zero dB is valid data', async () => {
  const api = fakeApi({ meter: [[0, -12]] });
  const result = await inspect(8080, { WebSocketClass: api.Socket, sampleMs: 5 });
  assert.equal(result.meter.maximum, 0);
});

test('rejects disconnected app before console reads or subscriptions', async () => {
  const api = fakeApi({ state: 'idle' });
  await assert.rejects(inspect(8080, { WebSocketClass: api.Socket }), /Connect Mixing Station/);
  assert.equal(api.sent.length, 1);
  assert.equal(api.instance().closed, true);
});

test('disconnect during metering invalidates result', async () => {
  const api = fakeApi({ disconnect: true });
  await assert.rejects(inspect(8080, { WebSocketClass: api.Socket, sampleMs: 5 }), /disconnected/);
});

test('preserves unknown meter payload and channel metadata without inventing values', async () => {
  const api = fakeApi({ meter: [['not a meter']] });
  const result = await inspect(8081, { WebSocketClass: api.Socket, sampleMs: 5 });
  assert.equal(result.values['ch.0.name'].current.value, 'SLink vocal');
  assert.equal(result.meter.status, 'unrecognized_payload');
  assert.equal(result.meter.sampleCount, 0);
  assert.equal(result.meter.minimum, null);
  assert.deepEqual(JSON.parse(result.meter.unexpectedMeterExamples[0].raw).body, { v: [['not a meter']] });
  assert.equal(api.instance().closed, true);
});

test('empty, binary, null and extra-value payloads stay unverified and are retained', async () => {
  for (const meterBody of [{ v: [] }, { v: [[]] }, { v: [[null]] }, { b: 'AAAA' }, null, { v: [[1, 2, 3, 4]] }]) {
    const api = fakeApi({ meterBody });
    const result = await inspect(8081, { WebSocketClass: api.Socket, sampleMs: 5 });
    assert.equal(result.meter.status, 'unrecognized_payload');
    assert.equal(result.meter.sampleCount, 0);
    assert.deepEqual(JSON.parse(result.meter.unexpectedMeterExamples[0].raw).body, meterBody);
    assert.ok(api.sent.every(allowed));
  }
});

test('unknown payload diagnostic output is bounded', async () => {
  const api = fakeApi({ meterBody: { unexpected: 'x'.repeat(10000) }, repeats: 20 });
  const result = await inspect(8081, { WebSocketClass: api.Socket, sampleMs: 5 });
  assert.equal(result.meter.unexpectedMeterCount, 20);
  assert.equal(result.meter.unexpectedMeterExamples.length, 3);
  assert.ok(result.meter.unexpectedMeterExamples.every(example => example.raw.length === 2048 && example.truncated));
});

test('unanswered request times out and closes client', async () => {
  const api = fakeApi({ omitReply: true });
  await assert.rejects(inspect(8080, { WebSocketClass: api.Socket, timeoutMs: 10 }), /Timed out reading/);
  assert.equal(api.instance().closed, true);
});

test('write and app connection endpoints are not allowlisted', () => {
  for (const path of ['/console/data/set/ch.0.mix.lvl/val', '/app/connect', '/console/scene/recall']) {
    assert.equal(allowed({ method: 'POST', path, body: { value: 0 } }), false);
  }
  assert.equal(allowed({ method: 'POST', path: '/console/metering2/subscribe', body: { id: 0, params: [] } }), false);
});

test('validates port and missing native WebSocket without network access', async () => {
  await assert.rejects(inspect(0), /Port must/);
  await assert.rejects(inspect(8080, { WebSocketClass: null }), /Node.js 22/);
  assert.throws(() => flattenPaths({ val: [3] }), /Invalid value path/);
});
