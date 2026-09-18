'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { allowed, flattenPaths, inspect, decodeSingleMeter, selectControlPaths } = require('../scripts/mixing-station-inspect.cjs');

function fakeApi({ state = 'connected', meter = [[-48]], meterBody, repeats = 1, omitReply = false, disconnect = false, channelIndex = 0 } = {}) {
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
          child: { ch: { child: { [channelIndex]: { val: ['name'], child: { mix: { val: ['lvl'] } } } } } },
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

test('decodes the exact scalar payload captured from church SQ without rescaling', async () => {
  const captured = JSON.parse('{"path":"/console/metering2/0","body":{"v":-109.99609}}');
  const api = fakeApi({ meterBody: captured.body, repeats: 29 });
  const result = await inspect(8081, { WebSocketClass: api.Socket, sampleMs: 5 });
  assert.equal(result.meter.status, 'received');
  assert.equal(result.meter.sampleCount, 29);
  assert.equal(result.meter.minimum, -109.99609);
  assert.equal(result.meter.maximum, -109.99609);
  assert.equal(result.meter.formats.scalar, 29);
  assert.deepEqual(result.meter.first, [-109.99609]);
});

test('single-meter decoder distinguishes scalar and nested values without coercion', () => {
  assert.deepEqual(decodeSingleMeter({ v: 0 }), { values: [0], format: 'scalar' });
  assert.deepEqual(decodeSingleMeter({ v: [[-12, -15]] }), { values: [-12, -15], format: 'nested' });
  for (const v of [null, false, '', '-12', NaN, Infinity, -Infinity, [], [-12], [[-12], [-15]]]) {
    assert.equal(decodeSingleMeter({ v }), null);
  }
});

test('reads and subscribes only the explicitly selected discovered channel index', async () => {
  const api = fakeApi({ channelIndex: 10, meterBody: { v: -18.5 } });
  const result = await inspect(8081, { WebSocketClass: api.Socket, channelIndex: 10, sampleMs: 5 });
  assert.equal(result.channelIndex, 10);
  assert.equal(result.meter.index, 10);
  assert.equal(result.values['ch.10.mix.lvl'].current.value, -90);
  assert.ok(api.sent.every(allowed));
  assert.deepEqual(api.sent.find(request => request.method === 'POST').body.params, [{ type: 0, index: 10 }]);
});

test('undiscovered index fails before subscribing; invalid indexes never connect', async () => {
  const api = fakeApi();
  await assert.rejects(inspect(8081, { WebSocketClass: api.Socket, channelIndex: 10 }), /No discovered parameter/);
  assert.ok(api.sent.every(request => request.method === 'GET'));
  for (const channelIndex of [-1, 256, 0.5, NaN]) {
    await assert.rejects(inspect(8081, { channelIndex }), /Channel index/);
  }
});

test('channel metadata and primary controls take priority over level aliases', () => {
  const paths = [
    ...Array.from({ length: 30 }, (_, i) => `ch.10.levelData.${i}.lvl`),
    'ch.10.cfg.name', 'ch.10.cfg.color', 'ch.10.info.isActive', 'ch.10.info.isStereo',
    'ch.10.mix.lvl', 'ch.10.mix.on', 'ch.10.mix.mute', 'ch.0.mix.lvl',
  ].sort();
  const selected = selectControlPaths(paths, 10);
  assert.equal(selected.length, 12);
  for (const suffix of ['cfg.name', 'cfg.color', 'info.isActive', 'info.isStereo', 'mix.lvl', 'mix.on', 'mix.mute']) {
    assert.ok(selected.includes(`ch.10.${suffix}`));
  }
  assert.ok(!selected.includes('ch.0.mix.lvl'));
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
  for (const params of [[{ type: 0, index: -1 }], [{ type: 0, index: 256 }], [{ type: 0, index: 0 }, { type: 0, index: 1 }]]) {
    assert.equal(allowed({ method: 'POST', path: '/console/metering2/subscribe', body: { id: 0, interval: 100, binary: false, params } }), false);
  }
});

test('validates port and missing native WebSocket without network access', async () => {
  await assert.rejects(inspect(0), /Port must/);
  await assert.rejects(inspect(8080, { WebSocketClass: null }), /Node.js 22/);
  assert.throws(() => flattenPaths({ val: [3] }), /Invalid value path/);
});
