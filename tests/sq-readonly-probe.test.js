'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { queries, ValueParser, probe, muteFrame, openSession, muteTest } = require('../scripts/sq-readonly-probe.cjs');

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

test('SQ input mute writes match manufacturer literal examples and only touch input mute', async () => {
  assert.equal(muteFrame(1,1,true).toString('hex'),'b06300b06200b00600b02601');
  assert.equal(muteFrame(1,1,false).toString('hex'),'b06300b06200b00600b02600');
  assert.throws(()=>muteFrame(1,1,1));

});

const config={host:'192.0.2.6',midiChannel:1,input:1};
test('guarded mute test verifies ON then restores and verifies the exact original state',async()=>{
  const states=[{muted:false,levelRaw:0},{muted:true,levelRaw:0},{muted:false,levelRaw:0}];
  const operations=[];
  const result=await muteTest(config,{
    read:async()=>{operations.push('read');return states.shift();},
    write:async(c,m)=>{assert.equal(c,config);operations.push(m);}
  });
  assert.equal(result.passed,true);
  assert.deepEqual(operations,['read',true,'read',false,'read']);
});

test('mute test refuses an up fader, existing mute or unknown state without any write',async()=>{
  for(const state of [{muted:false,levelRaw:1},{muted:true,levelRaw:0},{levelRaw:0},{muted:false}]){
    let writes=0;
    await assert.rejects(muteTest(config,{read:async()=>state,write:async()=>{writes++;}}),/No mute writes/);
    assert.equal(writes,0);
  }
});

test('failed ON confirmation or fader movement does not trigger a blind unmute',async()=>{
  for(const state of [{muted:false,levelRaw:0},{muted:true,levelRaw:1},null]){
    let reads=0;const writes=[];
    await assert.rejects(muteTest(config,{
      read:async()=>{if(reads++===0)return {muted:false,levelRaw:0};if(!state)throw Error('offline');return state;},
      write:async(c,m)=>writes.push(m)
    }),/may still be muted/);
    assert.deepEqual(writes,[true]);
  }
});

test('restore failure never reports success or retries',async()=>{
  let reads=0;const writes=[];
  await assert.rejects(muteTest(config,{
    read:async()=>({muted:reads++!==0,levelRaw:0}),
    write:async(c,m)=>writes.push(m)
  }),/Restored state did not match/);
  assert.deepEqual(writes,[true,false]);
});


test('hardware diagnostic keeps one TCP stream open until ON and restoration read-backs finish',async()=>{
  const socket=new EventEmitter();let connects=0,muted=false;const sent=[];
  socket.destroy=()=>{socket.destroyed=true;socket.emit('close');};
  socket.end=()=>{throw Error('must not end the stream before verification');};
  socket.write=(bytes,done)=>{
    assert.notEqual(socket.destroyed,true);
    sent.push(bytes.toString('hex'));
    if(bytes.length===12){muted=bytes[11]===1;queueMicrotask(()=>done());}
    else queueMicrotask(()=>socket.emit('data',Buffer.from(
      'b063006200060026'+(muted?'01':'00')+'6340620006002600','hex')));
  };
  const session=await openSession({...config,settleMs:0},address=>{
    connects++;assert.deepEqual(address,{host:'192.0.2.6',port:51325});
    queueMicrotask(()=>socket.emit('connect'));return socket;
  });
  try {
    const result=await muteTest(config,session);
    assert.equal(result.passed,true);
    assert.equal(socket.destroyed,undefined);
    assert.equal(connects,1);
    assert.deepEqual(sent,[
      'b06300b06200b0607fb06340b06200b0607f',
      'b06300b06200b00600b02601',
      'b06300b06200b0607fb06340b06200b0607f',
      'b06300b06200b00600b02600',
      'b06300b06200b0607fb06340b06200b0607f'
    ]);
  } finally {session.close();}
  assert.equal(socket.destroyed,true);
});

test('persistent connection timeout closes the session without any mute write',async()=>{
  const socket=new EventEmitter();let writes=0;
  socket.destroy=()=>{socket.destroyed=true;socket.emit('close');};
  socket.write=bytes=>{writes++;assert.equal(bytes.length,18);};
  const session=await openSession({...config,timeoutMs:10},()=>{
    queueMicrotask(()=>socket.emit('connect'));return socket;
  });
  try {await assert.rejects(muteTest(config,session),/timed out/);}
  finally {session.close();}
  assert.equal(writes,1);assert.equal(socket.destroyed,true);
});
