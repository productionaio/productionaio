#!/usr/bin/env node
/**
 * ProductionAIO — GitHub Release Mirror for Auto-Updates
 *
 * Syncs release artifacts from the private GitHub repo to a local directory
 * served by nginx. electron-updater's "generic" provider fetches from here.
 *
 * Runs as a systemd timer (every 5 min) or can be invoked manually.
 *
 * Required env:
 *   GITHUB_TOKEN  — Personal access token with `repo` scope
 *   MIRROR_DIR    — Local directory to write files (default: /var/www/updates)
 *
 * What it does:
 *   1. Fetches latest release from GitHub API
 *   2. Downloads platform-specific artifacts (.exe, .dmg, .zip, .blockmap, .yml)
 *   3. Writes them to MIRROR_DIR so nginx can serve them
 *   4. Skips files that already exist with matching size
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

const GITHUB_OWNER = 'productionaio';
const GITHUB_REPO = 'productionaio';
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const MIRROR_DIR = process.env.MIRROR_DIR || '/var/www/updates';

// File patterns we want to mirror (electron-updater needs these)
const WANTED_PATTERNS = [
    /\.exe$/i,
    /\.exe\.blockmap$/i,
    /\.dmg$/i,
    /\.dmg\.blockmap$/i,
    /\.zip$/i,
    /\.zip\.blockmap$/i,
    /latest.*\.yml$/i,       // latest.yml, latest-mac.yml
    /\.nupkg$/i,             // Squirrel.Windows delta
    /RELEASES$/i,
];

function isWanted(filename) {
    return WANTED_PATTERNS.some(p => p.test(filename));
}

function ghRequest(urlPath) {
    return new Promise((resolve, reject) => {
        const options = {
            hostname: 'api.github.com',
            path: urlPath,
            headers: {
                'User-Agent': 'ProductionAIO-UpdateMirror',
                'Accept': 'application/vnd.github.v3+json',
            },
        };
        if (GITHUB_TOKEN) {
            options.headers['Authorization'] = `token ${GITHUB_TOKEN}`;
        }
        const req = https.get(options, (res) => {
            if (res.statusCode === 301 || res.statusCode === 302) {
                // Follow redirect
                const redirectUrl = new URL(res.headers.location);
                const redirOptions = {
                    hostname: redirectUrl.hostname,
                    path: redirectUrl.pathname + redirectUrl.search,
                    headers: { 'User-Agent': 'ProductionAIO-UpdateMirror' },
                };
                https.get(redirOptions, (res2) => {
                    let data = '';
                    res2.on('data', c => data += c);
                    res2.on('end', () => resolve({ status: res2.statusCode, data }));
                }).on('error', reject);
                return;
            }
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => resolve({ status: res.statusCode, data }));
        });
        req.on('error', reject);
        req.setTimeout(30000, () => { req.destroy(); reject(new Error('Timeout')); });
    });
}

function downloadFile(url, destPath) {
    return new Promise((resolve, reject) => {
        const parsedUrl = new URL(url);
        const options = {
            hostname: parsedUrl.hostname,
            path: parsedUrl.pathname + parsedUrl.search,
            headers: { 'User-Agent': 'ProductionAIO-UpdateMirror' },
        };
        // GitHub asset URLs need auth token for private repos
        if (GITHUB_TOKEN && parsedUrl.hostname.includes('github')) {
            options.headers['Authorization'] = `token ${GITHUB_TOKEN}`;
            options.headers['Accept'] = 'application/octet-stream';
        }

        const follow = (opts, depth = 0) => {
            if (depth > 5) return reject(new Error('Too many redirects'));
            https.get(opts, (res) => {
                if (res.statusCode === 301 || res.statusCode === 302) {
                    const loc = new URL(res.headers.location);
                    follow({
                        hostname: loc.hostname,
                        path: loc.pathname + loc.search,
                        headers: { 'User-Agent': 'ProductionAIO-UpdateMirror' },
                    }, depth + 1);
                    return;
                }
                if (res.statusCode !== 200) {
                    return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
                }
                const stream = fs.createWriteStream(destPath);
                res.pipe(stream);
                stream.on('finish', () => { stream.close(); resolve(); });
                stream.on('error', reject);
            }).on('error', reject);
        };
        follow(options);
    });
}

async function sync() {
    if (!GITHUB_TOKEN) {
        console.error('ERROR: GITHUB_TOKEN env var is required');
        process.exit(1);
    }

    // Ensure mirror directory exists
    fs.mkdirSync(MIRROR_DIR, { recursive: true });

    // Fetch latest release
    console.log(`Checking ${GITHUB_OWNER}/${GITHUB_REPO} for latest release...`);
    const resp = await ghRequest(`/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`);
    if (resp.status === 404) {
        console.log('No releases found.');
        return;
    }
    if (resp.status !== 200) {
        console.error(`GitHub API error: HTTP ${resp.status}`);
        console.error(resp.data.slice(0, 500));
        process.exit(1);
    }

    const release = JSON.parse(resp.data);
    const tag = release.tag_name;
    console.log(`Latest release: ${tag} (${release.assets.length} assets)`);

    // Filter to wanted assets
    const wanted = release.assets.filter(a => isWanted(a.name));
    console.log(`Mirroring ${wanted.length} assets...`);

    let downloaded = 0;
    let skipped = 0;

    for (const asset of wanted) {
        const destPath = path.join(MIRROR_DIR, asset.name);

        // Skip if already downloaded with matching size
        // Always re-download .yml manifests — they're tiny and size alone
        // can't reliably detect version changes (different versions often
        // produce the same file size).
        const isManifest = /\.yml$/i.test(asset.name);
        if (!isManifest && fs.existsSync(destPath)) {
            const stat = fs.statSync(destPath);
            if (stat.size === asset.size) {
                skipped++;
                continue;
            }
        }

        console.log(`  Downloading: ${asset.name} (${(asset.size / 1024 / 1024).toFixed(1)} MB)...`);
        const assetUrl = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/assets/${asset.id}`;
        await downloadFile(assetUrl, destPath);
        downloaded++;
        console.log(`  ✓ ${asset.name}`);
    }

    console.log(`Done: ${downloaded} downloaded, ${skipped} skipped (already up to date)`);
}

sync().catch(err => {
    console.error('Mirror sync failed:', err.message);
    process.exit(1);
});
