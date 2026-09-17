'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { queries, ValueParser, probe } = require('../scripts/sq-readonly-probe.cjs');

test('SQ probe transmits only the two literal GET vectors, including channel offsets', () => {
  assert.equal(queries(1, 1).toString('hex'), 'b06300b06200b0607fb06340b06200b0607f');
  assert.equal(queries(16, 48).toString('hex'), 'bf6300bf622fbf607fbf6340bf622fbf607f');
  for (const [m, i] of [[0,1],[17,1],[1,0],[1,49],[1.5,1],[1,NaN]]) assert.throws(() => queries(m,i));
});

test('SQ parser handles split packets, running status, real-time bytes and MIDI channel isolation', () => {
  const parser = new ValueParser(1);
  assert.deepEqual(parser.feed(Buffer.from('b1634062000676265cb0634062', 'hex')), []);
  assert.deepEqual(parser.feed(Buffer.from('000676f8265c', 'hex')), [{msb:0x40,lsb:0,value:15196}]);
  assert.deepEqual(parser.feed(Buffer.from('6300620006002601', 'hex')), [{msb:0,lsb:0,value:1}]);
  // An incomplete coarse value must not leak across a new parameter selection.
  assert.deepEqual(parser.feed(Buffer.from('6300060162012600', 'hex')), []);
  assert.deepEqual(parser.feed(Buffer.from('f07e00f7b02600', 'hex')), []);
});

function fakeSocket(reply) {
  const socket = new EventEmitter();
  socket.sent = [];
  socket.destroy = () => { socket.destroyed = true; socket.emit('close'); };
  socket.write = bytes => { socket.sent.push(Buffer.from(bytes)); queueMicrotask(() => reply(socket)); };
  return socket;
}

test('diagnostic requests exact IP/port, returns raw values and closes without setters or retries', async () => {
  const socket = fakeSocket(s => {
    s.emit('data', Buffer.from('b0634062000676', 'hex'));
    s.emit('data', Buffer.from('265c6300620006002600', 'hex'));
  });
  const result = await probe({host:'192.0.2.6',midiChannel:1,input:1}, address => {
    assert.deepEqual(address,{host:'192.0.2.6',port:51325});
    queueMicrotask(() => socket.emit('connect')); return socket;
  });
  assert.deepEqual(result,{levelRaw:15196,muted:false});
  assert.deepEqual(socket.sent,[Buffer.from('b06300b06200b0607fb06340b06200b0607f','hex')]);
  assert.equal(socket.destroyed,true);
});

test('silence, unrelated replies, EOF and receive floods never report successful readings', async () => {
  for (const mode of ['silence','other-channel','close','flood']) {
    const socket = fakeSocket(s => {
      if (mode==='other-channel') s.emit('data',Buffer.from('b16300620006002601','hex'));
      if (mode==='close') s.emit('close');
      if (mode==='flood') s.emit('data',Buffer.alloc(65537));
    });
    await assert.rejects(probe({host:'192.0.2.6',midiChannel:1,input:1,timeoutMs:10}, () => {
      queueMicrotask(() => socket.emit('connect'));return socket;
    }));
    assert.equal(socket.destroyed,true);
    assert.equal(socket.sent.length,1);
  }
});
