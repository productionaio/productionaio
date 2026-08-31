#!/usr/bin/env node
/**
 * ProductionAIO — Update Mirror Retention
 *
 * Prunes old release artifacts from the nginx-served update mirror
 * (/var/www/updates) so the VPS root disk does not fill up.
 *
 * Companion to update-mirror.js, which only ever ADDS files (it mirrors
 * GitHub's /releases/latest and never deletes) — that is why the mirror grew
 * to 26 GB. This script is the delete half.
 *
 * Runs as a oneshot on the VPS, invoked by .github/workflows/sync-mirror.yml
 * AFTER the new release has been mirrored and verified as reachable.
 *
 * Required env:
 *   GITHUB_TOKEN  — token with `repo` scope (same one update-mirror.js uses)
 *   MIRROR_DIR    — directory to prune (default: /var/www/updates)
 *
 * Usage:
 *   node prune-updates.js                          # dry run (default)
 *   node prune-updates.js --apply                  # actually delete
 *   node prune-updates.js --expect-version 1.4.20  # gate on feed serving that version
 *
 * Safety model — a file is deletable ONLY if all of these hold:
 *   1. It belongs to a version that is not in the keep set.
 *   2. Every file of that version exists as a GitHub release asset with a
 *      byte-identical size (i.e. the version is fully recoverable).
 *   3. It is not a latest*.yml feed file.
 * A version that fails (2) is quarantined, never deleted, and reported. The
 * process exits 2 so CI surfaces it without failing the release.
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

const GITHUB_OWNER = 'productionaio';
const GITHUB_REPO = 'productionaio';
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const MIRROR_DIR = process.env.MIRROR_DIR || '/var/www/updates';

// How many versions to retain beyond the one the feeds currently point at.
const KEEP_PRIOR_STABLE = 2; // differential/blockmap fallback for slow updaters
const KEEP_BETA = 2;

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const VERIFY_URL = argValue('--verify-url') || 'https://updates.productionaio.com/latest-mac.yml';
const EXPECT_VERSION = argValue('--expect-version');

function argValue(flag) {
    const i = args.indexOf(flag);
    return i !== -1 && args[i + 1] ? args[i + 1] : null;
}

// ── semver-ish helpers ────────────────────────────────────────────────────
// Artifact names look like:
//   Production-AIO-1.4.19-Mac-x64.dmg
//   Production-AIO-1.4.20-beta.2-Mac-arm64.zip
//   Production.AIO-0.6.2-Mac-arm64.zip.blockmap   (older dotted prefix)
// The version is anchored against the trailing platform token so that a
// bare "-Mac" is never mistaken for a "-beta.2"-style prerelease suffix.
// Getting this wrong would group 1.4.19's binaries under a phantom version
// "1.4.19-Mac", which would not match the feed and would make the CURRENT
// stable build look prunable.
const VERSION_RE = /[-.](\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)-(?:Mac|Windows|Linux)\b/;
// Pre-1.2 Windows installers used a different convention with no platform
// token: Production-AIO-Setup-0.8.20.exe / .exe.blockmap
const LEGACY_SETUP_RE = /-Setup-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\.exe(\.blockmap)?$/;

function parseVersion(v) {
    const [core, pre] = v.split('-');
    const [major, minor, patch] = core.split('.').map(Number);
    return { major, minor, patch, pre: pre || null };
}

function compareVersions(a, b) {
    const pa = parseVersion(a);
    const pb = parseVersion(b);
    for (const k of ['major', 'minor', 'patch']) {
        if (pa[k] !== pb[k]) return pa[k] - pb[k];
    }
    // A version without a prerelease tag outranks one with it (1.4.20 > 1.4.20-beta.2)
    if (!pa.pre && pb.pre) return 1;
    if (pa.pre && !pb.pre) return -1;
    if (!pa.pre && !pb.pre) return 0;
    return pa.pre.localeCompare(pb.pre, 'en', { numeric: true });
}

const isPrerelease = (v) => parseVersion(v).pre !== null;
// Returns null for anything that does not match the artifact convention;
// unrecognised files are reported and left untouched rather than guessed at.
const versionOf = (filename) => {
    const m = filename.match(VERSION_RE) || filename.match(LEGACY_SETUP_RE);
    return m ? m[1] : null;
};
const isFeedFile = (filename) => /^latest.*\.yml(\.bak.*)?$/i.test(filename);

function human(bytes) {
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let n = bytes;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(i === 0 ? 0 : 2)} ${u[i]}`;
}

// ── HTTP ──────────────────────────────────────────────────────────────────
function httpsGet(url, headers = {}, depth = 0) {
    return new Promise((resolve, reject) => {
        if (depth > 5) return reject(new Error('Too many redirects'));
        const u = new URL(url);
        const req = https.get({
            hostname: u.hostname,
            path: u.pathname + u.search,
            headers: { 'User-Agent': 'ProductionAIO-UpdatePrune', ...headers },
        }, (res) => {
            if (res.statusCode === 301 || res.statusCode === 302) {
                res.resume();
                return resolve(httpsGet(res.headers.location, headers, depth + 1));
            }
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode, data }));
        });
        req.on('error', reject);
        req.setTimeout(30000, () => { req.destroy(); reject(new Error(`Timeout for ${url}`)); });
    });
}

async function ghPaginate(pathname) {
    const out = [];
    for (let page = 1; page <= 20; page++) {
        const res = await httpsGet(
            `https://api.github.com${pathname}?per_page=100&page=${page}`,
            {
                Accept: 'application/vnd.github.v3+json',
                Authorization: `token ${GITHUB_TOKEN}`,
            },
        );
        if (res.status !== 200) {
            throw new Error(`GitHub API ${res.status} for ${pathname}: ${res.data.slice(0, 200)}`);
        }
        const batch = JSON.parse(res.data);
        out.push(...batch);
        if (batch.length < 100) break;
    }
    return out;
}

// ── feed parsing ──────────────────────────────────────────────────────────
function feedVersion(file) {
    try {
        const text = fs.readFileSync(path.join(MIRROR_DIR, file), 'utf8');
        const m = text.match(/^version:\s*(.+)$/m);
        return m ? m[1].trim() : null;
    } catch {
        return null;
    }
}

// ── main ──────────────────────────────────────────────────────────────────
async function main() {
    if (!GITHUB_TOKEN) {
        console.error('ERROR: GITHUB_TOKEN env var is required');
        process.exit(1);
    }

    console.log(`ProductionAIO update-mirror retention — ${APPLY ? 'APPLY (deleting)' : 'DRY RUN (no deletions)'}`);
    console.log(`Mirror dir: ${MIRROR_DIR}\n`);

    // 1. Verify the live feed is healthy before we delete anything.
    console.log(`Verifying update feed: ${VERIFY_URL}`);
    const feed = await httpsGet(VERIFY_URL);
    if (feed.status !== 200) {
        console.error(`ABORT: feed returned HTTP ${feed.status}, expected 200. Nothing pruned.`);
        process.exit(1);
    }
    const servedVersion = (feed.data.match(/^version:\s*(.+)$/m) || [])[1]?.trim();
    console.log(`  HTTP 200, serving version: ${servedVersion}`);
    if (EXPECT_VERSION) {
        const want = EXPECT_VERSION.replace(/^v/, '');
        if (servedVersion !== want) {
            console.error(`ABORT: feed serves "${servedVersion}" but expected "${want}". Nothing pruned.`);
            process.exit(1);
        }
        console.log(`  Matches expected version ${want}`);
    }
    console.log('');

    // 2. Build the keep set from the feed files actually on disk.
    const allFiles = fs.readdirSync(MIRROR_DIR).filter((f) => {
        return fs.statSync(path.join(MIRROR_DIR, f)).isFile();
    });

    const feedFiles = allFiles.filter(isFeedFile);
    const currentVersions = new Set();
    for (const f of feedFiles) {
        if (/\.bak/.test(f)) continue; // backups do not pin retention
        const v = feedVersion(f);
        if (v) {
            currentVersions.add(v);
            console.log(`Feed ${f} -> ${v}`);
        }
    }
    if (currentVersions.size === 0) {
        console.error('ABORT: no version could be read from any latest*.yml feed. Nothing pruned.');
        process.exit(1);
    }

    // 3. Group mirror files by version.
    const byVersion = new Map();
    const unversioned = [];
    for (const f of allFiles) {
        if (isFeedFile(f)) continue;
        const v = versionOf(f);
        if (!v) { unversioned.push(f); continue; }
        if (!byVersion.has(v)) byVersion.set(v, []);
        byVersion.get(v).push(f);
    }

    const stableOnDisk = [...byVersion.keys()].filter((v) => !isPrerelease(v)).sort(compareVersions).reverse();
    const betaOnDisk = [...byVersion.keys()].filter(isPrerelease).sort(compareVersions).reverse();

    const keep = new Set(currentVersions);
    // Last N stable strictly older than every version the feeds point at.
    const newestCurrentStable = [...currentVersions].filter((v) => !isPrerelease(v)).sort(compareVersions).pop();
    if (newestCurrentStable) {
        stableOnDisk
            .filter((v) => compareVersions(v, newestCurrentStable) < 0)
            .slice(0, KEEP_PRIOR_STABLE)
            .forEach((v) => keep.add(v));
    }
    // Last N betas (no beta feed exists today; this keeps the rule correct if one lands).
    betaOnDisk.slice(0, KEEP_BETA).forEach((v) => keep.add(v));

    console.log(`\nRetention: current ${[...currentVersions].join(', ')} + ${KEEP_PRIOR_STABLE} prior stable + ${KEEP_BETA} beta`);
    console.log(`Keeping ${keep.size} version(s): ${[...keep].sort(compareVersions).reverse().join(', ')}`);

    // 4. Index every GitHub release asset by name so we can prove recoverability.
    console.log('\nIndexing GitHub release assets...');
    const releases = await ghPaginate(`/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases`);
    const ghAssets = new Map(); // name -> { tag, size }
    for (const r of releases) {
        for (const a of r.assets || []) {
            ghAssets.set(a.name, { tag: r.tag_name, size: a.size });
        }
    }
    console.log(`  ${releases.length} releases, ${ghAssets.size} distinct assets`);

    // 5. Classify each non-kept version.
    const deletable = [];
    const quarantined = [];
    for (const [version, files] of [...byVersion.entries()].sort((a, b) => compareVersions(a[0], b[0]))) {
        if (keep.has(version)) continue;
        const missing = [];
        for (const f of files) {
            const asset = ghAssets.get(f);
            const localSize = fs.statSync(path.join(MIRROR_DIR, f)).size;
            if (!asset) missing.push(`${f} (absent from GitHub Releases)`);
            else if (asset.size !== localSize) missing.push(`${f} (size ${localSize} != GitHub ${asset.size})`);
        }
        const bytes = files.reduce((s, f) => s + fs.statSync(path.join(MIRROR_DIR, f)).size, 0);
        if (missing.length) quarantined.push({ version, files, bytes, missing });
        else deletable.push({ version, files, bytes });
    }

    // 6. Report + act.
    if (quarantined.length) {
        console.log(`\n${'='.repeat(72)}`);
        console.log(`QUARANTINED — on the mirror but NOT recoverable from GitHub Releases`);
        console.log(`These are NEVER deleted. Back them up to GitHub first.`);
        console.log('='.repeat(72));
        let qBytes = 0;
        for (const q of quarantined) {
            qBytes += q.bytes;
            console.log(`  ${q.version.padEnd(16)} ${human(q.bytes).padStart(10)}  ${q.missing.length}/${q.files.length} file(s) unrecoverable`);
        }
        console.log(`  ${'TOTAL'.padEnd(16)} ${human(qBytes).padStart(10)} across ${quarantined.length} version(s)`);
    }

    if (unversioned.length) {
        console.log(`\nUnversioned files left untouched: ${unversioned.join(', ')}`);
    }

    let reclaimed = 0;
    console.log(`\n${'='.repeat(72)}`);
    console.log(APPLY ? 'DELETING' : 'WOULD DELETE (dry run — pass --apply to act)');
    console.log('='.repeat(72));
    if (deletable.length === 0) {
        console.log('  nothing to prune');
    }
    for (const d of deletable) {
        console.log(`  ${d.version} — ${d.files.length} file(s), ${human(d.bytes)} [on GitHub as v${d.version}]`);
        for (const f of d.files.sort()) {
            const full = path.join(MIRROR_DIR, f);
            const size = fs.statSync(full).size;
            console.log(`      ${APPLY ? 'rm' : '--'} ${f} (${human(size)})`);
            if (APPLY) fs.unlinkSync(full);
            reclaimed += size;
        }
    }

    console.log(`\n${'='.repeat(72)}`);
    console.log(`${APPLY ? 'Reclaimed' : 'Would reclaim'}: ${human(reclaimed)} across ${deletable.length} version(s)`);
    if (quarantined.length) {
        console.log(`Quarantined (needs GitHub backfill before it can ever be pruned): ${quarantined.length} version(s)`);
    }
    console.log('='.repeat(72));

    // Exit 2 signals "pruned fine, but there is unrecoverable content here".
    // Callers treat this as a warning, not a release failure.
    if (quarantined.length) process.exit(2);
}

main().catch((err) => {
    console.error('Prune failed:', err.message);
    process.exit(1);
});
