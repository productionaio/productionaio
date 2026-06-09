#!/usr/bin/env node
/**
 * Production AIO — License Key Generator
 *
 * Generates offline-validatable license keys signed with HMAC-SHA256.
 *
 *   Usage:
 *     node scripts/gen-license.js                    # generate one key
 *     node scripts/gen-license.js --count 5          # generate five keys
 *     node scripts/gen-license.js --note "Acme Co"   # also write a CSV row
 *
 * The validation logic in main.js MUST stay in sync with this file. If you
 * change LICENSE_SECRET, LICENSE_APP_ID, or the key format here, update
 * main.js (and any previously issued keys will need to be reissued).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const LICENSE_SECRET = 'paio-LK-2f9a4d7c1b8e5630aabd9e5f3104872e';
const LICENSE_APP_ID = 'com.productionaio.app';

function generateKey() {
    // 8 random bytes → 16 hex chars, signed by HMAC-SHA256 truncated to 12 hex
    const body = crypto.randomBytes(8).toString('hex').toUpperCase();
    const tag = crypto.createHmac('sha256', LICENSE_SECRET)
        .update(LICENSE_APP_ID + ':' + body)
        .digest('hex')
        .toUpperCase()
        .slice(0, 12);
    const raw = body + tag; // 28 hex chars
    return raw.match(/.{4}/g).join('-');
}

function validateKey(input) {
    const key = String(input || '').replace(/[\s-]+/g, '').toUpperCase();
    if (!/^[0-9A-F]{28}$/.test(key)) return false;
    const body = key.slice(0, 16);
    const tag = key.slice(16);
    const expected = crypto.createHmac('sha256', LICENSE_SECRET)
        .update(LICENSE_APP_ID + ':' + body)
        .digest('hex')
        .toUpperCase()
        .slice(0, 12);
    return tag === expected;
}

function parseArgs(argv) {
    const args = { count: 1, note: null, log: null, verify: null };
    for (let i = 2; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--count' || a === '-n') args.count = parseInt(argv[++i], 10) || 1;
        else if (a === '--note') args.note = argv[++i];
        else if (a === '--log') args.log = argv[++i];
        else if (a === '--verify') args.verify = argv[++i];
        else if (a === '--help' || a === '-h') {
            console.log('Usage: node scripts/gen-license.js [--count N] [--note "Customer"] [--log path] [--verify KEY]');
            process.exit(0);
        }
    }
    return args;
}

const args = parseArgs(process.argv);

if (args.verify) {
    const ok = validateKey(args.verify);
    console.log(ok ? 'VALID' : 'INVALID');
    process.exit(ok ? 0 : 1);
}

const generatedAt = new Date().toISOString();
const rows = [];
for (let i = 0; i < args.count; i++) {
    const key = generateKey();
    rows.push({ key, note: args.note || '', generatedAt });
    console.log(key);
}

if (args.log) {
    const logPath = path.resolve(args.log);
    const exists = fs.existsSync(logPath);
    const lines = rows.map(r =>
        [r.generatedAt, r.key, JSON.stringify(r.note)].join(',')
    );
    const out = (exists ? '' : 'generated_at,key,note\n') + lines.join('\n') + '\n';
    fs.appendFileSync(logPath, out);
    console.error(`Logged ${rows.length} key(s) to ${logPath}`);
}
