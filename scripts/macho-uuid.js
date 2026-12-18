'use strict';

/**
 * macho-uuid.js — give the packaged macOS launcher its own LC_UUID.
 *
 * Why: macOS Local Network privacy identifies an app by its main
 * executable's LC_UUID (Apple TN3179). Electron's prebuilt launcher has the
 * SAME LC_UUID for every app on the same Electron version + arch, and
 * electron-builder copies it unchanged. So on a Mac that also has another
 * Electron 39.8.x app installed (seen in the field: Engage.app), macOS
 * resolves Production AIO's LAN traffic to the *other* app's decision:
 *
 *   LocalNetwork: found bundle id com.electron.engage by UUID 4C4C44E2-…
 *   LocalNetwork: found bundle id com.productionaio.app by PID
 *   Got local network blocked notification: pid: <Production AIO> …
 *
 * Result: no prompt, no entry in Settings › Local Network, and VISCA fails
 * with EHOSTUNREACH (Errno 65). See electron/electron#55101.
 *
 * Fix: rewrite the 16-byte LC_UUID payload of Contents/MacOS/<app> before
 * signing, with a value derived from the bundle id + CPU type. Deterministic
 * (not random) so the Local Network decision survives app updates.
 */

const crypto = require('crypto');
const fs = require('fs');

const LC_UUID = 0x1b;
const MH_MAGIC_64 = 0xfeedfacf;
const MH_MAGIC = 0xfeedface;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;

function deriveUuid(seed, cputype) {
  const h = crypto.createHash('sha256').update(`${seed}:${cputype >>> 0}:main-executable`).digest();
  const u = Buffer.from(h.subarray(0, 16));
  u[6] = (u[6] & 0x0f) | 0x50; // name-based UUID version nibble
  u[8] = (u[8] & 0x3f) | 0x80; // RFC 4122 variant
  return u;
}

function formatUuid(b) {
  const x = b.toString('hex').toUpperCase();
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

// Patch one thin Mach-O image starting at `base`. Returns [{cputype, before, after}].
function patchThin(buf, base, seed) {
  const magic = buf.readUInt32LE(base);
  if (magic !== MH_MAGIC_64 && magic !== MH_MAGIC) {
    throw new Error(`Not a little-endian Mach-O image at offset ${base}`);
  }
  const cputype = buf.readInt32LE(base + 4);
  const ncmds = buf.readUInt32LE(base + 16);
  let off = base + (magic === MH_MAGIC_64 ? 32 : 28);
  for (let i = 0; i < ncmds; i++) {
    const cmd = buf.readUInt32LE(off);
    const size = buf.readUInt32LE(off + 4);
    if (size < 8) throw new Error(`Malformed load command at offset ${off}`);
    if (cmd === LC_UUID) {
      const before = formatUuid(buf.subarray(off + 8, off + 24));
      const next = deriveUuid(seed, cputype);
      next.copy(buf, off + 8);
      return [{ cputype, before, after: formatUuid(next) }];
    }
    off += size;
  }
  throw new Error(`No LC_UUID load command in image at offset ${base}`);
}

/** Patch a Mach-O buffer in place (thin or universal). */
function patchMachOBuffer(buf, seed) {
  const fatMagic = buf.readUInt32BE(0);
  if (fatMagic === FAT_MAGIC || fatMagic === FAT_MAGIC_64) {
    const n = buf.readUInt32BE(4);
    const entry = fatMagic === FAT_MAGIC_64 ? 32 : 20;
    const results = [];
    for (let i = 0; i < n; i++) {
      const e = 8 + i * entry;
      const offset = fatMagic === FAT_MAGIC_64 ? Number(buf.readBigUInt64BE(e + 8)) : buf.readUInt32BE(e + 8);
      results.push(...patchThin(buf, offset, seed));
    }
    return results;
  }
  return patchThin(buf, 0, seed);
}

function patchMachOFile(file, seed) {
  const buf = fs.readFileSync(file);
  const results = patchMachOBuffer(buf, seed);
  fs.writeFileSync(file, buf);
  return results;
}

module.exports = { deriveUuid, formatUuid, patchMachOBuffer, patchMachOFile };
