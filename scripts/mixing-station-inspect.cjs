#!/usr/bin/env node
'use strict';

// Read-only discovery: only the allowlisted GETs and meter subscription below.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// One type-0 meter is requested. The church SQ/API returned a finite scalar
// for its mono meter; the documented format is one nested mono/stereo group.
// Do not extrapolate the scalar mapping to multi-channel subscriptions.
function decodeSingleMeter(body) {
  const value = body?.v;
  if (Number.isFinite(value)) return { values: [value], format: 'scalar' };
  if (Array.isArray(value) && value.length === 1 && Array.isArray(value[0]) &&
      [1, 2].includes(value[0].length) && value[0].every(Number.isFinite)) {
    return { values: value[0], format: 'nested' };
  }
  return null;
}

function selectControlPaths(paths, index) {
  const prefix = `ch.${index}.`;
  const present = new Set(paths);
  // The previous alphabetical sample was filled with filter types and level
  // aliases before reaching the channel's primary controls.
  const priority = ['cfg.name', 'cfg.color', 'info.isActive', 'info.isStereo',
    'mix.lvl', 'mix.on', 'mix.mute', 'mute', 'name',
    'levelData.-1.lvl', 'headamp.gain', 'levelData.-4.lvl'];
  const selected = priority.map(suffix => prefix + suffix).filter(value => present.has(value));
  return [...new Set([...selected, ...paths.filter(value => value.startsWith(prefix) &&
    /(?:^|\.)(?:name|label|mute|muted|lvl|level|color)$/.test(value))])].slice(0, 12);
}

function flattenPaths(node, prefix = '', result = [], depth = 0) {
  if (!node || typeof node !== 'object' || depth > 24) throw new Error('Invalid data-path tree');
  for (const key of node.val || []) {
    if (typeof key !== 'string') throw new Error('Invalid value path');
    result.push(prefix ? `${prefix}.${key}` : key);
  }
  for (const [key, child] of Object.entries(node.child || {})) {
    flattenPaths(child, prefix ? `${prefix}.${key}` : key, result, depth + 1);
  }
  if (result.length > 100000) throw new Error('Data-path tree exceeds inspection limit');
  return result;
}

function allowed(message) {
  return (message.method === 'GET' && (
    ['/app/state', '/console/data/paths'].includes(message.path) ||
    /^\/console\/data\/get\/[a-zA-Z0-9_.-]+\/val$/.test(message.path) ||
    /^\/console\/data\/definitions2\/[a-zA-Z0-9_.-]+$/.test(message.path)
  ) && message.body === null) || (
    message.method === 'POST' && message.path === '/console/metering2/subscribe' &&
    Number.isInteger(message.body?.params?.[0]?.index) &&
    message.body.params[0].index >= 0 && message.body.params[0].index <= 255 &&
    JSON.stringify(message.body) === JSON.stringify({
      id: 0, interval: 100, binary: false, params: [{ type: 0, index: message.body.params[0].index }],
    })
  );
}

async function inspect(port, { WebSocketClass = globalThis.WebSocket, timeoutMs = 5000, sampleMs = 3000, channelIndex = 0 } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be 1–65535');
  if (!Number.isInteger(channelIndex) || channelIndex < 0 || channelIndex > 255) throw new Error('Channel index must be 0–255');
  if (!WebSocketClass) throw new Error('This inspector needs Node.js 22 or newer (built-in WebSocket).');
  const ws = new WebSocketClass(`ws://127.0.0.1:${port}`);
  let pending, fatal, connected = false, sampling = false, bytes = 0;
  const frames = [];
  const formats = { scalar: 0, nested: 0 };
  let unexpectedMeterCount = 0;
  const unexpectedMeterExamples = [];
  function fail(error) {
    if (fatal) return;
    fatal = error;
    if (pending) { clearTimeout(pending.timer); pending.reject(error); pending = null; }
    ws.close();
  }
  ws.addEventListener('error', () => fail(new Error(`Cannot use Mixing Station on localhost:${port}. Keep it open with HTTP REST enabled.`)));
  ws.addEventListener('close', () => fail(new Error('Mixing Station connection closed before inspection completed.')), { once: true });
  ws.addEventListener('message', event => {
    try {
      if (typeof event.data !== 'string') throw new Error('Unexpected binary API response');
      bytes += Buffer.byteLength(event.data);
      if (bytes > 8 * 1024 * 1024) throw new Error('API response exceeds inspection limit');
      const msg = JSON.parse(event.data);
      if (msg.error != null) throw new Error(`API error at ${msg.path}: ${JSON.stringify(msg.error).slice(0, 400)}`);
      if (connected && msg.path === '/app/state' && msg.body?.topState !== 'connected') {
        throw new Error('Mixer disconnected or changed state during inspection');
      }
      if (sampling && msg.path === '/console/metering2/0') {
        const values = msg.body?.v;
        const decoded = decodeSingleMeter(msg.body);
        if (!decoded) {
          unexpectedMeterCount++;
          if (unexpectedMeterExamples.length < 3) {
            // Preserve evidence without interpreting an undocumented format or
            // discarding the channel metadata already read successfully.
            const raw = JSON.stringify(msg);
            unexpectedMeterExamples.push({
              raw: raw.slice(0, 2048), truncated: raw.length > 2048,
              bodyType: msg.body === null ? 'null' : Array.isArray(msg.body) ? 'array' : typeof msg.body,
              bodyKeys: msg.body && typeof msg.body === 'object' ? Object.keys(msg.body).slice(0, 20) : [],
              valueGroupLengths: Array.isArray(values) ? values.slice(0, 12).map(value => Array.isArray(value) ? value.length : null) : null,
            });
          }
        } else if (frames.length < 100) {
          frames.push(decoded.values);
          formats[decoded.format]++;
        }
      }
      if (pending && msg.path === pending.path && msg.method === 'GET') {
        clearTimeout(pending.timer);
        const resolve = pending.resolve;
        pending = null;
        resolve(msg.body);
      }
    } catch (error) { fail(error); }
  });
  function send(message) {
    if (fatal) throw fatal;
    if (!allowed(message)) throw new Error('Request is not permitted by this read-only inspector');
    ws.send(JSON.stringify(message));
  }
  function get(apiPath) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new Error(`Timed out reading ${apiPath}`)), timeoutMs);
      pending = { path: apiPath, resolve, reject, timer };
      try { send({ path: apiPath, method: 'GET', body: null }); }
      catch (error) { fail(error); }
    });
  }
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new Error('Timed out connecting to Mixing Station')), timeoutMs);
      pending = { resolve, reject, timer };
      ws.addEventListener('open', () => { clearTimeout(timer); pending = null; resolve(); }, { once: true });
    });
    const state = await get('/app/state');
    if (state?.topState !== 'connected') throw new Error('Connect Mixing Station to the SQ first. App state: ' + JSON.stringify(state));
    connected = true;
    const paths = flattenPaths(await get('/console/data/paths')).sort();
    // Discover names before assuming channel/control mappings. No broad value dump.
    const channelPaths = paths.filter(value => value.startsWith(`ch.${channelIndex}.`));
    if (!channelPaths.length) throw new Error(`No discovered parameter paths for channel index ${channelIndex}`);
    const candidates = selectControlPaths(channelPaths, channelIndex);
    const values = {};
    for (const valuePath of candidates) {
      values[valuePath] = {
        definition: await get(`/console/data/definitions2/${valuePath}`),
        current: await get(`/console/data/get/${valuePath}/val`),
      };
    }
    sampling = true;
    send({ path: '/console/metering2/subscribe', method: 'POST', body: {
      id: 0, interval: 100, binary: false, params: [{ type: 0, index: channelIndex }],
    } });
    await new Promise(resolve => setTimeout(resolve, sampleMs));
    if (fatal) throw fatal;
    const finalState = await get('/app/state');
    if (finalState?.topState !== 'connected') throw new Error('Mixer no longer connected');
    return {
      endpoint: `127.0.0.1:${port}`, state, finalState, paths, channelIndex, channelPaths, values,
      meter: { type: 0, index: channelIndex, unit: 'dB', sampleCount: frames.length, formats,
        first: frames[0] ?? null, last: frames.at(-1) ?? null,
        minimum: frames.length ? Math.min(...frames.flat()) : null,
        maximum: frames.length ? Math.max(...frames.flat()) : null,
        status: unexpectedMeterCount ? 'unrecognized_payload' : frames.length ? 'received' : 'no_samples',
        unexpectedMeterCount, unexpectedMeterExamples,
        note: 'Channel/meter index correspondence and live-versus-offline mode need operator verification. These are meter values, not fader positions.' },
    };
  } finally {
    if (pending) clearTimeout(pending.timer);
    // Closing this dedicated client removes its meter subscription.
    ws.close();
  }
}

async function main(argv) {
  if (![2, 4].includes(argv.length) || argv[0] !== '--port' || !/^\d+$/.test(argv[1]) ||
      (argv.length === 4 && (argv[2] !== '--index' || !/^\d+$/.test(argv[3])))) {
    throw new Error('Usage: node mixing-station-inspect.cjs --port 8081 [--index 0]');
  }
  console.log('Read-only Mixing Station inspection on this computer; no fader, mute, routing or scene writes.');
  const report = await inspect(Number(argv[1]), { channelIndex: argv.length === 4 ? Number(argv[3]) : 0 });
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'paio-mixing-station-'));
  const reportPath = path.join(folder, 'inspection.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ state: report.state, pathCount: report.paths.length,
    channelIndex: report.channelIndex, channelPaths: report.channelPaths.slice(0, 80), values: report.values, meter: report.meter, reportPath }, null, 2));
  if (report.meter.status !== 'received') {
    console.error('Metadata captured; metering remains unverified. Share the report output for analysis.');
    process.exitCode = 2;
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error('Inspection incomplete: ' + error.message);
  process.exitCode = 1;
});
module.exports = { allowed, flattenPaths, inspect, decodeSingleMeter, selectControlPaths };
