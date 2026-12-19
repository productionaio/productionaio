'use strict';
// Release guard: the tag, every version field and the updater key must agree
// before CI builds anything. Run by release.yml with RELEASE_TAG set.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const pkg = require('../package.json');
const lock = require('../package-lock.json');
const tauri = JSON.parse(fs.readFileSync(path.join(root, 'rust/paio-app/tauri.conf.json'), 'utf8'));
const cargo = fs.readFileSync(path.join(root, 'rust/paio-app/Cargo.toml'), 'utf8');
const cargoVersion = (cargo.match(/^version\s*=\s*"([^"]+)"/m) || [])[1];

const tag = process.env.RELEASE_TAG;
assert.match(tag || '', /^v\d+\.\d+\.\d+(?:-(?:beta|alpha|rc)\.\d+)?$/, 'Release must run from a version tag');
assert.equal(tag, `v${pkg.version}`, 'Tag must match the packaged app version');
assert.equal(lock.version, pkg.version, 'Lockfile version must match');
assert.equal(lock.packages[''].version, pkg.version, 'Root lockfile package version must match');
assert.equal(tauri.version, pkg.version, 'tauri.conf.json version must match');
assert.equal(cargoVersion, pkg.version, 'rust/paio-app/Cargo.toml version must match');

// An empty pubkey makes every installed copy reject every future update.
const pubkey = (tauri.plugins && tauri.plugins.updater && tauri.plugins.updater.pubkey) || '';
assert.ok(pubkey.trim().length > 0, 'plugins.updater.pubkey is empty: add the release public key before tagging');
assert.equal(tauri.bundle.createUpdaterArtifacts, true, 'bundle.createUpdaterArtifacts must be on so releases carry .sig files');

console.log(`Validated ${tag}`);
