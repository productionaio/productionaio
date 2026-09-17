'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { allowed, flattenPaths, inspect } = require('../scripts/mixing-station-inspect.cjs');

function fakeApi({ state = 'connected', meter = [[-48]], omitReply = false, disconnect = false } = {}) {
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
          if (meter !== null) this.reply({ path: '/console/metering2/0', body: { v: meter } });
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

test('rejects malformed meter payload', async () => {
  const api = fakeApi({ meter: [['not a meter']] });
  await assert.rejects(inspect(8080, { WebSocketClass: api.Socket, sampleMs: 5 }), /Unexpected meter payload/);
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
