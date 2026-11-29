'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { patchMachOBuffer, deriveUuid, formatUuid } = require('../scripts/macho-uuid');

const STOCK = Buffer.from('4C4C44E255553144A1E496FF6D8E37B0', 'hex');
const CPU_ARM64 = 0x0100000c;
const CPU_X64 = 0x01000007;

// Minimal thin 64-bit Mach-O: header + LC_SEGMENT_64-ish filler + LC_UUID.
function thin(cputype) {
  const buf = Buffer.alloc(32 + 16 + 24);
  buf.writeUInt32LE(0xfeedfacf, 0);
  buf.writeInt32LE(cputype, 4);
  buf.writeUInt32LE(2, 16); // ncmds
  buf.writeUInt32LE(40, 20); // sizeofcmds
  buf.writeUInt32LE(0x19, 32); // unrelated load command
  buf.writeUInt32LE(16, 36);
  buf.writeUInt32LE(0x1b, 48); // LC_UUID
  buf.writeUInt32LE(24, 52);
  STOCK.copy(buf, 56);
  return buf;
}

test('replaces the stock Electron LC_UUID with a deterministic per-app one', () => {
  const a = thin(CPU_ARM64);
  const [r] = patchMachOBuffer(a, 'com.productionaio.app');
  assert.equal(r.before, formatUuid(STOCK));
  assert.notEqual(r.after, r.before);
  assert.equal(r.after, formatUuid(a.subarray(56, 72)));
  // Same seed + arch -> same UUID, so the Local Network decision survives updates.
  const b = thin(CPU_ARM64);
  patchMachOBuffer(b, 'com.productionaio.app');
  assert.deepEqual(a, b);
  // Different app or arch -> different UUID.
  assert.notEqual(formatUuid(deriveUuid('com.electron.engage', CPU_ARM64)), r.after);
  assert.notEqual(formatUuid(deriveUuid('com.productionaio.app', CPU_X64)), r.after);
});

test('patches every slice of a universal binary', () => {
  const s1 = thin(CPU_ARM64);
  const s2 = thin(CPU_X64);
  const fat = Buffer.alloc(4096 + s1.length + 4096 + s2.length);
  fat.writeUInt32BE(0xcafebabe, 0);
  fat.writeUInt32BE(2, 4);
  [[s1, 4096], [s2, 8192 + s1.length]].forEach(([s, off], i) => {
    const e = 8 + i * 20;
    fat.writeUInt32BE(off, e + 8);
    fat.writeUInt32BE(s.length, e + 12);
    s.copy(fat, off);
  });
  const res = patchMachOBuffer(fat, 'com.productionaio.app');
  assert.equal(res.length, 2);
  assert.notEqual(res[0].after, res[1].after);
});

test('refuses non-Mach-O input instead of corrupting it', () => {
  assert.throws(() => patchMachOBuffer(Buffer.alloc(64), 'x'), /Mach-O/);
});
