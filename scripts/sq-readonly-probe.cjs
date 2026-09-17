'use strict';
// SQ MIDI Protocol Issue 5 (firmware >=1.5.0), sections 3.3, 3.7 and tables.
// Default is read-only. Explicit --test-mute adds a guarded input-mute round trip.
// No fader, DCA, routing or scene writes and no discovery scan.
const net = require('node:net');

function queries(midiChannel, input) {
  if (!Number.isInteger(midiChannel) || midiChannel < 1 || midiChannel > 16) throw Error('MIDI channel must be 1–16.');
  if (!Number.isInteger(input) || input < 1 || input > 48) throw Error('Input must be 1–48.');
  const status = 0xb0 + midiChannel - 1;
  // CC96 value127 is GET. Value0 would change the parameter: never send it.
  return Buffer.from([0x00, 0x40].flatMap(msb => [status, 0x63, msb, status, 0x62, input - 1, status, 0x60, 0x7f]));
}

class ValueParser {
  constructor(midiChannel) {
    this.channel = midiChannel - 1;
    this.status = null;
    this.bytes = [];
    this.parameter = {};
  }
  feed(chunk) {
    const values = [];
    for (const byte of chunk) {
      if (byte >= 0xf8) continue; // Real-time bytes can interrupt any message.
      if (byte >= 0x80) {
        this.status = byte < 0xf0 ? byte : null;
        this.bytes = [];
        if (byte >= 0xf0) this.parameter = {};
        continue;
      }
      if (this.status === null) continue;
      this.bytes.push(byte);
      const kind = this.status & 0xf0;
      const size = kind === 0xc0 || kind === 0xd0 ? 1 : 2;
      if (this.bytes.length < size) continue;
      const [cc, value] = this.bytes;
      this.bytes = [];
      if (kind !== 0xb0 || (this.status & 15) !== this.channel) continue;
      const p = this.parameter;
      if (cc === 0x63) this.parameter = { msb: value };
      else if (cc === 0x62) { p.lsb = value; delete p.coarse; }
      else if (cc === 0x06) p.coarse = value;
      else if (cc === 0x26 && p.msb !== undefined && p.lsb !== undefined && p.coarse !== undefined) {
        values.push({ msb: p.msb, lsb: p.lsb, value: (p.coarse << 7) | value });
        delete p.coarse;
      } else if (cc === 0x64 || cc === 0x65) this.parameter = {}; // RPN selection cancels our NRPN state.
    }
    return values;
  }
}

function probe({ host, midiChannel, input, timeoutMs = 5000 }, connect = net.createConnection) {
  if (!net.isIP(host)) throw Error('Use the SQ console’s exact IP address, not a hostname or subnet.');
  const request = queries(midiChannel, input);
  const parser = new ValueParser(midiChannel);
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port: 51325 });
    let received = 0, finished = false;
    const results = {};
    const finish = error => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(results);
    };
    const timer = setTimeout(() => finish(Error('Timed out before both values arrived. Check the SQ IP and MIDI channel; an open port alone does not identify an SQ.')), timeoutMs);
    socket.once('connect', () => socket.write(request));
    socket.on('error', error => finish(error));
    socket.on('close', () => finish(Error('Connection closed before both values arrived.')));
    socket.on('data', chunk => {
      received += chunk.length;
      if (received > 65536) return finish(Error('Receive limit reached; diagnostic stopped.'));
      for (const v of parser.feed(chunk)) {
        if (v.lsb !== input - 1) continue;
        if (v.msb === 0 && (v.value === 0 || v.value === 1)) results.muted = v.value === 1;
        if (v.msb === 0x40) results.levelRaw = v.value;
      }
      if (results.muted !== undefined && results.levelRaw !== undefined) finish();
    });
  });
}

async function main(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--connect') { options.connect = true; continue; }
    if (key === '--test-mute') { options.testMute = true; continue; }
    if (!['--host', '--midi-channel', '--input'].includes(key) || args[i + 1] === undefined) throw Error('Usage: node scripts/sq-readonly-probe.cjs --host SQ_IP --midi-channel N --input N [--connect] [--test-mute]');
    options[key.slice(2)] = args[++i];
  }
  const config = { host: options.host, midiChannel: Number(options['midi-channel']), input: Number(options.input) };
  if (!net.isIP(config.host || '')) throw Error('An exact SQ IP address is required.');
  const bytes = queries(config.midiChannel, config.input);
  console.log(`Target ${config.host}:51325; MIDI ${config.midiChannel}; input ${config.input}. ${options.testMute ? 'Guarded mute ON / restore OFF test; fader must remain at zero.' : 'Two GET queries only.'}`);
  if (!options.connect) { console.log(`Dry run; no connection. Bytes: ${bytes.toString('hex')}. Add --connect to read.`); return; }
  if (options.testMute) {
    console.log(JSON.stringify(await muteTest(config), null, 2));
    return;
  }
  const result = await probe(config);
  console.log(JSON.stringify({ input: config.input, ...result, note: 'Raw fader position, not an audio meter or verified dB value. Console identity is operator-confirmed.' }, null, 2));
}

function muteFrame(midiChannel, input, muted) {
  queries(midiChannel, input); // Use the same strict range validation.
  if (typeof muted !== 'boolean') throw Error('Mute must be a boolean.');
  const status = 0xb0 + midiChannel - 1;
  return Buffer.from([status, 0x63, 0, status, 0x62, input - 1, status, 0x06, 0, status, 0x26, Number(muted)]);
}

function sendMute(config, muted, connect = net.createConnection) {
  if (!net.isIP(config.host || '')) throw Error('Exact SQ IP required.');
  const frame = muteFrame(config.midiChannel, config.input, muted);
  return new Promise((resolve, reject) => {
    const socket = connect({host: config.host, port:51325});
    let finished = false;
    const finish = error => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => finish(Error('Mute write timed out.')), config.timeoutMs || 5000);
    socket.on('error', finish);
    socket.on('close', () => finish(Error('Connection closed during mute write.')));
    socket.once('connect', () => socket.end(frame, () => finish()));
  });
}

async function muteTest(config, { read = probe, write = sendMute } = {}) {
  const before = await read(config);
  if (before.levelRaw !== 0) throw Error('Refused: input fader is not fully down. No mute writes sent.');
  if (before.muted !== false) throw Error('Refused: input is already muted or mute state is unknown. No mute writes sent.');
  try {
    await write(config, true);
    const on = await read(config);
    if (on.muted !== true) throw Error('Mute ON read-back did not match.');
    if (on.levelRaw !== 0) throw Error('Fader moved during test; leaving the channel muted.');
    await write(config, false);
    const restored = await read(config);
    if (restored.muted !== false || restored.levelRaw !== 0) throw Error('Restored state did not match the starting state.');
    return {input:config.input, before, muteOnVerified:true, restored, passed:true, note:'Individual mute only. No fader or DCA commands were sent.'};
  } catch (error) {
    throw Error(`Test incomplete: ${error.message} Input ${config.input} may still be muted; check its individual Mute button on the SQ. Original mute was OFF. No blind retry or automatic recovery will be sent.`);
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { queries, ValueParser, probe, muteFrame, sendMute, muteTest };
