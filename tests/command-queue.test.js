'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { enqueue } = require('../src/command-queue');

const move = (cam, direction, extra = {}) => ({ type: 'PTZ_MOVE', data: { camera_id: cam, direction, ...extra } });
const other = (type) => ({ type, data: {} });
const labels = q => q.map(r => r.type === 'PTZ_MOVE' ? `${r.data.camera_id}:${r.data.direction}` : r.type);

test('non-motion commands keep FIFO order', () => {
  const q = [];
  for (const t of ['A', 'B', 'C']) assert.deepEqual(enqueue(q, other(t)), []);
  assert.deepEqual(labels(q), ['A', 'B', 'C']);
});

test('a held stick collapses to the newest move instead of piling up', () => {
  const q = [other('PING')];
  for (let i = 0; i < 60; i++) enqueue(q, move('cam1', 'left', { speed: 1 + (i % 5) }));
  assert.equal(q.length, 2);
  assert.equal(q[1].data.speed, 1 + (59 % 5));
});

test('stop jumps ahead of queued moves and cancels them for that camera', () => {
  const q = [other('PING_DEVICES'), move('cam1', 'left'), move('cam2', 'up'), other('ATEM_CUT')];
  const gone = enqueue(q, move('cam1', 'stop'));
  assert.deepEqual(labels(gone), ['cam1:left']);
  assert.deepEqual(labels(q), ['cam1:stop', 'PING_DEVICES', 'cam2:up', 'ATEM_CUT']);
});

test('full stop cancels queued zoom too; zoom_stop leaves pan/tilt alone', () => {
  const q = [move('cam1', 'pantilt'), move('cam1', 'zoom_in')];
  assert.deepEqual(labels(enqueue(q, move('cam1', 'zoom_stop'))), ['cam1:zoom_in']);
  assert.deepEqual(labels(q), ['cam1:zoom_stop', 'cam1:pantilt']);
  // zoom_stop is a narrower stop, so the full stop replaces it as well
  assert.deepEqual(labels(enqueue(q, move('cam1', 'stop'))), ['cam1:zoom_stop', 'cam1:pantilt']);
  assert.deepEqual(labels(q), ['cam1:stop']);
});

test('a move never cancels a queued stop', () => {
  const q = [];
  enqueue(q, move('cam1', 'stop'));
  assert.deepEqual(enqueue(q, move('cam1', 'right')), []);
  assert.deepEqual(labels(q), ['cam1:stop', 'cam1:right']);
});

test('stops for different cameras stay FIFO among themselves', () => {
  const q = [move('cam1', 'left'), move('cam2', 'left')];
  enqueue(q, move('cam1', 'stop'));
  enqueue(q, move('cam2', 'stop'));
  assert.deepEqual(labels(q), ['cam1:stop', 'cam2:stop']);
});

test('main.js routes every request through the admission policy', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../main.js'), 'utf8');
  assert.match(src, /PaioCommandQueue\.enqueue\(requestQueue,/);
  assert.doesNotMatch(src, /requestQueue\.push\(/);
});
