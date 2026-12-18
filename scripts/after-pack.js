'use strict';

/**
 * afterPack.js — electron-builder afterPack hook
 *
 * PyInstaller bundles Python.framework with proper symlinks, but electron-builder's
 * extraResources copy dereferences them: Versions/Current becomes a real directory,
 * Python becomes a regular file, etc. This breaks codesign's framework signing.
 *
 * This hook (runs after packaging but before signing):
 *   1. Finds all Python.framework directories in the built app
 *   2. Restores the canonical macOS versioned-framework symlinks
 *   3. Signs Python.framework as a proper bundle (using the Developer ID cert)
 *
 * package.json must have signIgnore: ["Python\\.framework"] so electron-builder
 * leaves the framework alone during outer-app signing.
 */

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { patchMachOFile } = require('./macho-uuid');

exports.default = async function afterPack(context) {
  const { appOutDir, electronPlatformName } = context;
  if (electronPlatformName !== 'darwin') {
    return;
  }

  // Give the launcher its own LC_UUID before anything is signed — otherwise
  // macOS Local Network privacy confuses us with every other app on the same
  // Electron version and never prompts. See scripts/macho-uuid.js.
  uniquifyMainExecutableUuid(context);

  const keychainPath = process.env.KEYCHAIN_PATH;
  if (!keychainPath) {
    console.log('[afterPack] KEYCHAIN_PATH not set — skipping Python.framework signing');
    return;
  }

  // Locate Developer ID Application signing identity
  const identOutput = execSync(
    `security find-identity -v -p codesigning "${keychainPath}"`,
    { encoding: 'utf8' }
  );
  const idMatch = identOutput.match(/"(Developer ID Application: [^"]+)"/);
  if (!idMatch) {
    throw new Error('[afterPack] No Developer ID Application cert found in keychain');
  }
  const signId = idMatch[1];
  console.log(`[afterPack] Signing identity: ${signId}`);

  // Find the .app bundle
  const appName = fs.readdirSync(appOutDir).find(f => f.endsWith('.app'));
  if (!appName) throw new Error(`[afterPack] No .app found in ${appOutDir}`);
  const appPath = path.join(appOutDir, appName);

  // Find all Python.framework directories inside the .app
  const frameworks = findDirs(appPath, 'Python.framework');
  console.log(`[afterPack] Found ${frameworks.length} Python.framework(s)`);

  for (const fw of frameworks) {
    console.log(`[afterPack] Fixing and signing: ${fw}`);
    fixFrameworkSymlinks(fw);
    signFramework(fw, signId, keychainPath);
  }
};

function uniquifyMainExecutableUuid(context) {
  const { appOutDir, packager } = context;
  const appName = fs.readdirSync(appOutDir).find(f => f.endsWith('.app'));
  if (!appName) throw new Error(`[afterPack] No .app found in ${appOutDir}`);
  const exeName = packager.appInfo.productFilename;
  const exe = path.join(appOutDir, appName, 'Contents', 'MacOS', exeName);
  const bundleId = packager.appInfo.id || 'com.productionaio.app';
  for (const r of patchMachOFile(exe, bundleId)) {
    console.log(`[afterPack] LC_UUID ${exeName} (cputype ${r.cputype}): ${r.before} -> ${r.after}`);
  }
}

/**
 * Restore the canonical versioned-framework symlinks that electron-builder's
 * file copy dereferenced into real files/directories.
 */
function fixFrameworkSymlinks(fw) {
  // 1. Versions/Current → 3.11 (was a real directory after dereferencing)
  const current = path.join(fw, 'Versions', 'Current');
  if (fs.existsSync(current) && !fs.lstatSync(current).isSymbolicLink()) {
    console.log(`[afterPack]   Restoring Versions/Current → 3.11`);
    fs.rmSync(current, { recursive: true, force: true });
    fs.symlinkSync('3.11', current);
  }

  // 2. Python → Versions/Current/Python (was a regular file after dereferencing)
  const topPy = path.join(fw, 'Python');
  if (fs.existsSync(topPy) && !fs.lstatSync(topPy).isSymbolicLink()) {
    console.log(`[afterPack]   Restoring Python → Versions/Current/Python`);
    fs.unlinkSync(topPy);
    fs.symlinkSync('Versions/Current/Python', topPy);
  }

  // 3. Resources → Versions/Current/Resources (may be a real directory)
  const topRes = path.join(fw, 'Resources');
  if (fs.existsSync(topRes) && !fs.lstatSync(topRes).isSymbolicLink()) {
    // Only replace if there's a proper Resources dir in Versions/3.11/
    const v311Res = path.join(fw, 'Versions', '3.11', 'Resources');
    if (fs.existsSync(v311Res)) {
      console.log(`[afterPack]   Restoring Resources → Versions/Current/Resources`);
      fs.rmSync(topRes, { recursive: true, force: true });
      fs.symlinkSync('Versions/Current/Resources', topRes);
    }
  }

  // Log the final structure
  console.log(`[afterPack]   Framework contents after fix:`);
  try {
    execSync(`ls -la "${fw}/"`, { stdio: 'inherit' });
  } catch (_) {}
}

/**
 * Sign Python.framework as a proper bundle using codesign.
 */
function signFramework(fw, signId, keychainPath) {
  console.log(`[afterPack]   Signing framework bundle...`);
  try {
    execSync(
      `codesign --sign "${signId}" --keychain "${keychainPath}" ` +
      `--force --timestamp --options runtime ` +
      `--entitlements "${path.join(__dirname, '..', 'build', 'entitlements.mac.plist')}" "${fw}"`,
      { encoding: 'utf8', stdio: 'inherit' }
    );
    execSync(`codesign --verify --verbose "${fw}"`, { encoding: 'utf8', stdio: 'inherit' });
    console.log(`[afterPack]   ✓ Framework signed successfully`);
  } catch (e) {
    console.error(`[afterPack]   ✗ Framework signing failed: ${e.message}`);
    process.exit(1);
  }
}

/**
 * Recursively find directories with the given name (does not recurse INTO those directories).
 */
function findDirs(root, name) {
  const results = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name === name) {
        results.push(path.join(dir, e.name));
        // Don't recurse into Python.framework itself
      } else {
        stack.push(path.join(dir, e.name));
      }
    }
  }
  return results;
}
