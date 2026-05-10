const { app, BrowserWindow, ipcMain, Menu, dialog, powerSaveBlocker, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const zmq = require('zeromq');

const WebSocket = require('ws');

// Augment PATH on macOS packaged builds. The .app bundle does not inherit the
// user's shell PATH, so Homebrew-installed binaries (ffmpeg, go2rtc) are
// invisible to shutil.which() and any exec() calls in child processes.
// Prepending here covers every spawn() in this process and all children.
if (process.platform === 'darwin') {
  const extraPaths = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin'];
  const existing = process.env.PATH || '';
  process.env.PATH = [...extraPaths, existing].join(':');
}

// ─── paio:// protocol registration ─────────────────────────────────────────
// The Clerk sign-in page redirects back to paio://auth/callback?token=… so
// the OS needs to associate this app with the scheme. On Windows the launcher
// path must include argv[1] in dev to handle deep links during `electron .`.
if (process.defaultApp) {
    if (process.argv.length >= 2) {
        app.setAsDefaultProtocolClient('paio', process.execPath, [path.resolve(process.argv[1])]);
    }
} else {
    app.setAsDefaultProtocolClient('paio');
}

// Single-instance lock — required for Windows deep-link delivery (deep links
// arrive as argv on a second-instance launch). On macOS the OS routes them
// through 'open-url' on the running instance, but the lock is harmless there.
const _gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!_gotSingleInstanceLock) {
    app.quit();
} else {
    app.on('second-instance', (event, argv) => {
        const url = argv.find(a => typeof a === 'string' && a.startsWith('paio://'));
        if (url) handleAuthCallback(url);
        if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
        } else if (authGateWindow && !authGateWindow.isDestroyed()) {
            authGateWindow.focus();
        }
    });
}

// macOS deep-link delivery — fires whether the app was already running or
// launched by the link. event.preventDefault() suppresses Electron's default
// new-window behavior.
app.on('open-url', (event, url) => {
    event.preventDefault();
    if (url && url.startsWith('paio://')) handleAuthCallback(url);
});

let pythonProcess = null;
let mainWindow = null;
let zmqSocket = null;
let zmqMeterSubSocket = null;
let requestQueue = [];
let isProcessing = false;
let pythonRestartAttempts = 0;
let maxRestartAttempts = 5;
let restartDelay = 3000; // 3 seconds
let connectionHealthCheckInterval = null;

// Set to true once we've started the graceful quit sequence; prevents the
// Python 'close' handler from treating a SIGTERM we sent as a crash.
let _quitting = false;

// Remote bridge state
let remoteBridgeSocket = null;
let remoteBridgeMode = false;
let remotePendingRequests = new Map(); // id -> { resolve, reject, timeout }
let remoteRequestId = 0;
let relayPingInterval = null;
let relayPingPending = null; // { pingId, ts }

// Operator relay reconnect state
let relayIntentionalDisconnect = false;
let relayReconnectAttempt = 0;
let relayReconnectTimer = null;
let relayOperatorParams = null; // { relayUrl, token, bridgeId, operatorName, joinCode, persistentId }
const RELAY_RECONNECT_CAP_MS = 30000;
const RELAY_RECONNECT_MAX = 10;

// Power-save blocker keeps the OS from sleeping the display while the app is
// running. Critical during long services where the operator may not interact
// with the keyboard for many minutes but cameras / ATEM control must stay live.
let powerSaveBlockerId = null;

// Safe logging function that handles EPIPE errors (module-level so all functions can use it)
// On Windows, also writes to a log file in userData so crashes are diagnosable without DevTools.
let _logStream = null;
if (process.platform === 'win32') {
    try {
        const logDir = app.getPath('userData');
        const logPath = path.join(logDir, 'paio-backend.log');
        _logStream = fs.createWriteStream(logPath, { flags: 'a' });
        _logStream.write(`\n--- Session started ${new Date().toISOString()} ---\n`);
    } catch (e) { _logStream = null; }
}

const safeLog = (message, isError = false) => {
    try {
        if (isError) {
            process.stderr.write(message + '\n');
        } else {
            process.stdout.write(message + '\n');
        }
    } catch (error) {
        if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') {
            try {
                process.stderr.write(`Logging error: ${error.message}\n`);
            } catch (e) {
                // Even error logging failed, ignore
            }
        }
    }
    if (_logStream) {
        try { _logStream.write(`[${new Date().toISOString()}] ${message}\n`); } catch (e) {}
    }
};

// ─── Licensing & Trial ────────────────────────────────────────────────────────
// 30-day trial, then offline license-key gate. Keys are HMAC-SHA256 over a
// random body, signed with LICENSE_SECRET. Generated by scripts/gen-license.js.
// The secret is intentionally embedded — this is offline validation, so anyone
// determined enough can extract it from the binary. The real defense is the
// purchase flow, not unbreakable cryptography.
const LICENSE_SECRET = 'paio-LK-2f9a4d7c1b8e5630aabd9e5f3104872e';
const LICENSE_APP_ID = 'com.productionaio.app';
const TRIAL_DAYS = 30;
const LICENSE_CONTACT_EMAIL = 'hello@productionaio.com';
let licenseState = null; // { state: 'trial' | 'licensed' | 'expired', daysRemaining, key, installedAt }
let licenseGateWindow = null;

// ─── Clerk-backed account auth ─────────────────────────────────────────────
// Account-based auth via Clerk + Stripe subscriptions. The renderer signs in on
// productionaio.com/app-auth, the relay exchanges the Clerk JWT for a 7-day
// device token, and the page redirects back via paio:// deep link.
// We keep the legacy LICENSE key path alive as a fallback for existing
// customers — see evaluateAuth().
const AUTH_SIGN_IN_URL = 'https://productionaio.com/app-auth';
const AUTH_PRICING_URL = 'https://productionaio.com/pricing.html';
const AUTH_SUBSCRIBE_ANNUAL_URL = 'https://buy.stripe.com/3cIbJ2gBjeu3d0t5MbfEk01';
const AUTH_SUBSCRIBE_MONTHLY_URL = 'https://buy.stripe.com/bJefZibgZ1Hh4tXa2rfEk02';
const DEVICE_TOKEN_OFFLINE_GRACE_DAYS = 7;
let authState = null; // { source, state, email?, status?, offline?, daysRemaining? }
let authGateWindow = null;

function getLicenseFilePath() {
    return path.join(app.getPath('userData'), 'license.json');
}

function readLicenseFile() {
    try {
        const p = getLicenseFilePath();
        if (!fs.existsSync(p)) return null;
        return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) {
        safeLog(`⚠️  Could not read license file: ${e.message}`, true);
        return null;
    }
}

function writeLicenseFile(data) {
    try {
        fs.writeFileSync(getLicenseFilePath(), JSON.stringify(data, null, 2), 'utf8');
        return true;
    } catch (e) {
        safeLog(`⚠️  Could not write license file: ${e.message}`, true);
        return false;
    }
}

function normalizeLicenseKey(input) {
    if (!input) return '';
    return String(input).replace(/[\s-]+/g, '').toUpperCase();
}

// Key format: 28 hex chars = 16-char body + 12-char tag (truncated HMAC-SHA256).
// Displayed as 7 hyphenated groups of 4: XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX.
function validateLicenseKey(input) {
    const key = normalizeLicenseKey(input);
    if (!/^[0-9A-F]{28}$/.test(key)) return false;
    const body = key.slice(0, 16);
    const tag = key.slice(16);
    const expected = crypto.createHmac('sha256', LICENSE_SECRET)
        .update(LICENSE_APP_ID + ':' + body)
        .digest('hex')
        .toUpperCase()
        .slice(0, 12);
    // Constant-time compare guards against timing-based key forgery
    const a = Buffer.from(tag);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function evaluateLicense() {
    let data = readLicenseFile();
    if (!data) {
        data = { installedAt: new Date().toISOString(), key: null };
        writeLicenseFile(data);
    } else if (!data.installedAt) {
        data.installedAt = new Date().toISOString();
        writeLicenseFile(data);
    }

    if (data.key && validateLicenseKey(data.key)) {
        licenseState = {
            state: 'licensed',
            daysRemaining: null,
            key: data.key,
            installedAt: data.installedAt,
        };
        return licenseState;
    }
    if (data.key) {
        // Stored key didn't validate — corrupted or tampered. Clear it.
        data.key = null;
        writeLicenseFile(data);
    }

    const installed = new Date(data.installedAt).getTime();
    const elapsedDays = Math.floor((Date.now() - installed) / 86400000);
    // Cap so a backwards-set system clock can't extend the trial past TRIAL_DAYS
    const daysRemaining = Math.max(0, Math.min(TRIAL_DAYS, TRIAL_DAYS - elapsedDays));
    licenseState = {
        state: daysRemaining > 0 ? 'trial' : 'expired',
        daysRemaining,
        key: null,
        installedAt: data.installedAt,
    };
    return licenseState;
}

function activateLicenseKey(input) {
    const normalized = normalizeLicenseKey(input);
    if (!validateLicenseKey(normalized)) {
        return { ok: false, error: 'That license key isn\'t valid. Double-check the key from your purchase email, or contact support.' };
    }
    const data = readLicenseFile() || { installedAt: new Date().toISOString() };
    data.key = normalized;
    data.activatedAt = new Date().toISOString();
    writeLicenseFile(data);
    licenseState = {
        state: 'licensed',
        daysRemaining: null,
        key: normalized,
        installedAt: data.installedAt,
    };
    return { ok: true };
}

// ─── Auth cache (Clerk device tokens) ─────────────────────────────────────
function getAuthCachePath() {
    return path.join(app.getPath('userData'), 'auth-cache.json');
}

function readAuthCache() {
    try {
        const p = getAuthCachePath();
        if (!fs.existsSync(p)) return null;
        return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) {
        safeLog(`⚠️  Could not read auth cache: ${e.message}`, true);
        return null;
    }
}

function writeAuthCache(data) {
    try {
        fs.writeFileSync(getAuthCachePath(), JSON.stringify(data, null, 2), 'utf8');
        return true;
    } catch (e) {
        safeLog(`⚠️  Could not write auth cache: ${e.message}`, true);
        return false;
    }
}

function clearAuthCache() {
    try {
        const p = getAuthCachePath();
        if (fs.existsSync(p)) fs.unlinkSync(p);
        return true;
    } catch (e) {
        safeLog(`⚠️  Could not clear auth cache: ${e.message}`, true);
        return false;
    }
}

// Verify the HMAC produced by relay/server-payments.js signDeviceToken().
// Returns the decoded payload on success or null on failure. Constant-time
// signature compare prevents timing attacks.
function validateDeviceToken(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [bodyB64, sig] = parts;
    let json;
    try {
        json = Buffer.from(bodyB64, 'base64url').toString('utf8');
    } catch (e) { return null; }
    const expected = crypto.createHmac('sha256', LICENSE_SECRET)
        .update(json)
        .digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
        return JSON.parse(json);
    } catch (e) { return null; }
}

function evaluateAuth() {
    // Legacy HMAC license key path — existing customers keep working without
    // signing in. License keys never expire in main.js so we always honor them.
    const license = evaluateLicense();
    if (license.state === 'licensed') {
        authState = { source: 'license', state: 'licensed' };
        return authState;
    }

    // Clerk device token path.
    const cache = readAuthCache();
    if (cache && cache.token) {
        const decoded = validateDeviceToken(cache.token);
        if (decoded && decoded.userId) {
            const expiresAt = new Date(decoded.expiresAt).getTime();
            const now = Date.now();
            if (expiresAt > now) {
                authState = {
                    source: 'clerk',
                    state: cache.status || decoded.status || 'unauthenticated',
                    email: decoded.email || cache.email || null,
                    userId: decoded.userId,
                    expiresAt: decoded.expiresAt,
                };
                return authState;
            }
            // Expired — but still within the offline grace window? Honor it so a
            // network-down launch doesn't lock the user out.
            const graceMs = DEVICE_TOKEN_OFFLINE_GRACE_DAYS * 86400 * 1000;
            if (now - expiresAt < graceMs) {
                authState = {
                    source: 'clerk',
                    state: cache.status || decoded.status || 'unauthenticated',
                    email: decoded.email || cache.email || null,
                    userId: decoded.userId,
                    expiresAt: decoded.expiresAt,
                    offline: true,
                };
                return authState;
            }
        }
    }

    // Trial path — keep the legacy 30-day trial alive for users who haven't
    // signed up yet. The auth-gate UI is what we show when both license and
    // device-token checks fail.
    if (license.state === 'trial') {
        authState = {
            source: 'license',
            state: 'trial',
            daysRemaining: license.daysRemaining,
        };
        return authState;
    }

    authState = { source: 'none', state: 'unauthenticated' };
    return authState;
}

// State indicating the app should run normally vs. show the gate window.
function authAllowsApp(state) {
    if (!state) return false;
    if (state.source === 'license') {
        return state.state === 'licensed' || state.state === 'trial';
    }
    if (state.source === 'clerk') {
        return state.state === 'active' || state.state === 'trialing';
    }
    return false;
}

function handleAuthCallback(rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch (e) {
        safeLog(`⚠️  Invalid auth callback URL: ${rawUrl}`, true);
        return;
    }
    if (parsed.protocol !== 'paio:') return;
    // host/pathname differ across platforms — accept either /auth/callback or
    // host=auth/path=/callback shapes.
    const isAuthCallback = (parsed.hostname === 'auth' && parsed.pathname.startsWith('/callback'))
        || parsed.pathname === '//auth/callback'
        || parsed.pathname.endsWith('/auth/callback');
    if (!isAuthCallback) return;

    const token = parsed.searchParams.get('token');
    const status = parsed.searchParams.get('status');
    const email = parsed.searchParams.get('email');

    if (!token) {
        safeLog('⚠️  Auth callback missing token', true);
        return;
    }
    const decoded = validateDeviceToken(token);
    if (!decoded || !decoded.userId) {
        safeLog('⚠️  Auth callback token failed HMAC validation', true);
        if (authGateWindow && !authGateWindow.isDestroyed()) {
            authGateWindow.webContents.send('auth:callback-error', { error: 'Invalid token signature' });
        }
        return;
    }

    writeAuthCache({
        token,
        userId: decoded.userId,
        email: email || decoded.email || null,
        status: status || decoded.status || 'unauthenticated',
        expiresAt: decoded.expiresAt,
        issuedAt: decoded.issuedAt,
    });
    safeLog(`🔐 Auth callback received for ${email || decoded.userId} (status=${status})`);

    const state = evaluateAuth();
    if (authAllowsApp(state)) {
        // Bring up the app and tear down the gate.
        if (authGateWindow && !authGateWindow.isDestroyed()) {
            const w = authGateWindow;
            authGateWindow = null;
            try { w.close(); } catch (e) {}
        }
        if (!mainWindow || mainWindow.isDestroyed()) {
            startPythonBackend();
            createWindow();
        } else {
            mainWindow.focus();
            try { mainWindow.webContents.send('auth:status-changed', state); } catch (e) {}
        }
    } else if (authGateWindow && !authGateWindow.isDestroyed()) {
        // Token resolved but subscription is cancelled/expired — re-render the
        // gate in the appropriate state.
        try { authGateWindow.webContents.send('auth:status-changed', state); } catch (e) {}
    }
}

function createAuthGateWindow() {
    authGateWindow = new BrowserWindow({
        title: 'Production AIO — Sign In',
        width: 540,
        height: 560,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
        },
    });
    if (typeof authGateWindow.removeMenu === 'function') {
        authGateWindow.removeMenu();
    }
    authGateWindow.loadFile(path.join(__dirname, 'src', 'auth-gate.html'));
    authGateWindow.on('closed', () => { authGateWindow = null; });
    return authGateWindow;
}

// Kept for back-compat — main.js used to call this directly. Now routes
// through the unified gate.
function createLicenseGateWindow() {
    return createAuthGateWindow();
}

// Kill zombie Python processes holding our ports (best-effort, all platforms)
function killZombiePython() {
    try {
        const { execSync } = require('child_process');
        if (process.platform === 'win32') {
            // Windows: find processes using port 5555 via netstat, then taskkill
            try {
                const output = execSync('netstat -ano | findstr :5555 | findstr LISTENING', { timeout: 5000 }).toString().trim();
                if (output) {
                    const pids = new Set();
                    output.split('\n').forEach(line => {
                        const parts = line.trim().split(/\s+/);
                        const pid = parseInt(parts[parts.length - 1]);
                        if (pid && pid !== 0) pids.add(pid);
                    });
                    pids.forEach(pid => {
                        try {
                            safeLog(`🧹 Killing zombie process ${pid} on port 5555`);
                            execSync(`taskkill /PID ${pid} /F`, { timeout: 5000 });
                        } catch (e) { /* already dead */ }
                    });
                }
            } catch (e) { /* no process on port or command failed */ }
            // Also kill any orphaned paio-backend.exe processes
            try {
                execSync('taskkill /IM paio-backend.exe /F 2>nul', { timeout: 5000 });
            } catch (e) { /* none running */ }
        } else {
            // macOS/Linux: use lsof
            const output = execSync('lsof -ti:5555 2>/dev/null || true').toString().trim();
            if (output) {
                output.split('\n').forEach(pid => {
                    try {
                        safeLog(`🧹 Killing zombie process ${pid} on port 5555`);
                        process.kill(parseInt(pid), 'SIGTERM');
                    } catch (e) { /* already dead */ }
                });
                // Give it a moment to release the port
                execSync('sleep 0.5');
            }
        }
    } catch (e) {
        // Best effort — not fatal
    }
}

// 1. Spawn Python Backend
function startPythonBackend() {
    const isPackaged = app.isPackaged;

    // Kill any zombie Python backend from a previous run
    killZombiePython();

    safeLog(`🐍 Backend startup — platform: ${process.platform}, packaged: ${isPackaged}, resourcesPath: ${process.resourcesPath || 'N/A'}`);

    if (isPackaged) {
        // ── Packaged mode: spawn the PyInstaller-built binary ──
        const pyDistDir = path.join(process.resourcesPath, 'py_backend_dist', 'paio-backend');
        const binaryName = process.platform === 'win32' ? 'paio-backend.exe' : 'paio-backend';
        const binaryPath = path.join(pyDistDir, binaryName);

        safeLog(`🐍 Looking for backend at: ${binaryPath}`);
        safeLog(`🐍 pyDistDir exists: ${fs.existsSync(pyDistDir)}`);

        if (!fs.existsSync(binaryPath)) {
            // Log directory contents for debugging
            try {
                const parentDir = path.dirname(pyDistDir);
                const parentExists = fs.existsSync(parentDir);
                safeLog(`🐍 Parent dir (${parentDir}) exists: ${parentExists}`, true);
                if (parentExists) {
                    const contents = fs.readdirSync(parentDir);
                    safeLog(`🐍 Parent dir contents: ${contents.join(', ')}`, true);
                }
                if (fs.existsSync(pyDistDir)) {
                    const distContents = fs.readdirSync(pyDistDir).slice(0, 20);
                    safeLog(`🐍 pyDistDir contents (first 20): ${distContents.join(', ')}`, true);
                }
            } catch (e) {
                safeLog(`🐍 Could not list directories: ${e.message}`, true);
            }

            safeLog(`❌ FATAL: Python backend binary not found at: ${binaryPath}`, true);
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('backend-error', {
                    message: `Backend binary missing: ${binaryPath}`,
                    fatal: true
                });
            }
            return;
        }

        // Check file size to detect if antivirus emptied/quarantined the binary
        try {
            const stats = fs.statSync(binaryPath);
            safeLog(`🐍 Backend binary size: ${(stats.size / 1024 / 1024).toFixed(1)} MB`);
            if (stats.size < 1000) {
                safeLog(`⚠️  Backend binary is suspiciously small (${stats.size} bytes) — may have been quarantined by antivirus`, true);
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('backend-error', {
                        message: 'Backend may have been quarantined by antivirus. Add an exclusion for the app folder in Windows Security.',
                        fatal: true
                    });
                }
                return;
            }
        } catch (e) {
            safeLog(`⚠️  Could not stat backend binary: ${e.message}`, true);
        }

        // Ensure execute permission on macOS/Linux (DMG extraction can strip it)
        if (process.platform !== 'win32') {
            try {
                fs.chmodSync(binaryPath, 0o755);
            } catch (e) {
                safeLog(`⚠️  Could not set execute permission: ${e.message}`);
            }
        }

        const configDir = app.getPath('userData');
        safeLog(`🐍 Launching packaged backend: ${binaryPath} (config: ${configDir})`);
        try {
            pythonProcess = spawn(binaryPath, ['--config-dir', configDir], {
                cwd: pyDistDir,
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,   // prevent console window flash on Windows
                env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1', PAIO_RESOURCES_PATH: process.resourcesPath }
            });
        } catch (spawnError) {
            safeLog(`❌ spawn() failed: ${spawnError.message}`, true);
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('backend-error', {
                    message: `Failed to launch backend: ${spawnError.message}`,
                    fatal: true
                });
            }
            return;
        }
    } else {
        // ── Development mode: use venv or system Python ──
        const pyBackendDir = path.join(__dirname, 'py_backend');
        const venvPython = process.platform === 'win32'
            ? path.join(pyBackendDir, 'venv', 'Scripts', 'python.exe')
            : path.join(pyBackendDir, 'venv', 'bin', 'python3');
        const systemPython = process.platform === 'win32' ? 'python' : 'python3';
        const pythonPath = fs.existsSync(venvPython) ? venvPython : systemPython;
        const scriptPath = path.join(pyBackendDir, 'main.py');

        safeLog(`🐍 Launching dev backend: ${pythonPath} ${scriptPath}`);
        pythonProcess = spawn(pythonPath, ['-u', scriptPath], {
            cwd: pyBackendDir,
            stdio: ['ignore', 'pipe', 'pipe']
        });
    }

    if (!pythonProcess || !pythonProcess.pid) {
        safeLog('❌ Python process failed to start (no PID)', true);
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('backend-error', {
                message: 'Python backend failed to start. Check antivirus settings.',
                fatal: true
            });
        }
        return;
    }

    safeLog(`🐍 Python process started with PID: ${pythonProcess.pid}`);

    // Handle spawn errors (e.g., EACCES, ENOENT on Windows)
    pythonProcess.on('error', (err) => {
        safeLog(`❌ Python process error: ${err.message} (code: ${err.code})`, true);
        if (mainWindow && !mainWindow.isDestroyed()) {
            const hint = err.code === 'EACCES' ? ' — try running as Administrator'
                       : err.code === 'ENOENT' ? ' — binary not found'
                       : '';
            mainWindow.webContents.send('backend-error', {
                message: `Backend failed: ${err.message}${hint}`,
                fatal: true
            });
        }
    });

    let zmqConnected = false;

    pythonProcess.stdout.on('data', (data) => {
        const text = data.toString();
        safeLog(`Python Output: ${text}`);

        // Parse the machine-readable port signal from Python
        // Format: __ZMQ_PORT__:5555  (or 5557 if fallback)
        if (!zmqConnected) {
            const match = text.match(/__ZMQ_PORT__:(\d+)/);
            if (match) {
                const port = parseInt(match[1]);
                safeLog(`🔌 Python backend is on ZMQ port ${port}`);
                zmqConnected = true;
                setupZMQConnection(port);
                setupMeterSubscription();
                startConnectionHealthCheck();
            }
        }
    });

    pythonProcess.stderr.on('data', (data) => {
        safeLog(`Python Error: ${data.toString()}`, true);
    });

    pythonProcess.on('close', (code, signal) => {
        safeLog(`Python process exited with code ${code}${signal ? `, signal ${signal}` : ''}`);
        zmqConnected = false;
        // Treat as clean if:
        //   code=0         — normal exit (SHUTDOWN command path)
        //   signal=SIGTERM — we sent SIGTERM in will-quit (should now be code 0
        //                    after the fix, but guard for the old path too)
        //   code=143       — 128+SIGTERM from the old signal handler (legacy)
        //   _quitting      — app is shutting down; never restart during quit
        const isClean = code === 0 || signal === 'SIGTERM' || code === 143 || _quitting;
        if (isClean) {
            pythonRestartAttempts = 0;
        } else {
            // Crashed (non-zero code) or killed by unexpected signal
            safeLog(`Python backend crashed${signal ? ` (${signal})` : ''}. Attempting to restart...`, true);
            restartPythonBackend();
        }
    });

    // Fallback: if we haven't detected the port after 5 seconds, connect to default
    setTimeout(() => {
        if (!zmqConnected) {
            safeLog('⚠️  No port signal from Python after 5s, defaulting to 5555');
            zmqConnected = true;
            setupZMQConnection(5555);
            setupMeterSubscription();
            startConnectionHealthCheck();
        }
    }, 5000);
}

// Restart Python backend with exponential backoff
function restartPythonBackend() {
    if (pythonRestartAttempts >= maxRestartAttempts) {
        safeLog(`❌ Python backend failed to start after ${maxRestartAttempts} attempts. Please check the logs.`, true);
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('backend-error', {
                message: 'Python backend failed to start. Please check the logs.',
                fatal: true
            });
        }
        return;
    }

    pythonRestartAttempts++;
    const delay = restartDelay * Math.pow(2, pythonRestartAttempts - 1); // Exponential backoff
    
    safeLog(`🔄 Restarting Python backend (attempt ${pythonRestartAttempts}/${maxRestartAttempts}) in ${delay}ms...`);
    
    setTimeout(() => {
        // Close existing sockets
        if (zmqSocket) {
            try {
                zmqSocket.close();
            } catch (e) {
                console.error('Error closing ZMQ socket:', e);
            }
            zmqSocket = null;
        }
        if (zmqMeterSubSocket) {
            try {
                zmqMeterSubSocket.close();
            } catch (e) {
                console.error('Error closing meter socket:', e);
            }
            zmqMeterSubSocket = null;
        }
        
        // Restart Python backend
        startPythonBackend();
    }, delay);
}

// 2. Setup ZMQ Request Socket (To talk to Python)
function setupZMQConnection(port) {
    port = port || 5555;
    try {
        if (zmqSocket) {
            try {
                zmqSocket.close();
            } catch (e) {
                // Ignore errors when closing
            }
        }
        zmqSocket = new zmq.Request();
        zmqSocket._port = port; // Store port for socket reset after timeout

        let connected = false;
        try {
            zmqSocket.connect(`tcp://127.0.0.1:${port}`);
            connected = true;
        } catch (error) {
            safeLog(`❌ Failed to connect ZMQ to port ${port}: ${error.message}`, true);
        }
        
        if (connected) {
            safeLog(`🔌 ZMQ socket connected to Python backend on port ${port}`);
            // Reset restart counter on successful connection
            pythonRestartAttempts = 0;
        } else {
            // Retry connection
            setTimeout(() => setupZMQConnection(port), 2000);
        }
    } catch (error) {
        safeLog(`❌ Failed to setup ZMQ connection: ${error.message}`, true);
        // Retry connection
        setTimeout(() => setupZMQConnection(port), 2000);
    }
}

// 2b. Setup ZMQ Subscriber Socket (To receive meter updates)
async function setupMeterSubscription() {
    try {
        if (zmqMeterSubSocket) {
            zmqMeterSubSocket.close();
        }
        zmqMeterSubSocket = new zmq.Subscriber();
        zmqMeterSubSocket.connect("tcp://127.0.0.1:5556");
        zmqMeterSubSocket.subscribe(''); // Subscribe to all messages
        
        // Listen for meter updates using async iterator
        (async () => {
            try {
                for await (const [message] of zmqMeterSubSocket) {
                    try {
                        // ZMQ PUB/SUB sends messages as buffers
                        const messageStr = message.toString();
                        const data = JSON.parse(messageStr);
                        
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            if (data.type === 'DEVICE_STATUS') {
                                // Forward device status update (connection state changes)
                                mainWindow.webContents.send('device-status-update', data.data);
                            } else if (data.type === 'OPERATOR_JOINED') {
                                mainWindow.webContents.send('operator-joined', data.data);
                            } else if (data.type === 'OPERATOR_LEFT') {
                                mainWindow.webContents.send('operator-left', data.data);
                            } else if (data.type === 'OPERATOR_LIST_SYNC') {
                                mainWindow.webContents.send('operator-list-sync', data.data);
                            } else if (data.type === 'CONFIG_PUSHED') {
                                mainWindow.webContents.send('config-pushed', data.data);
                            } else if (data.type === 'MIXER_STATE' || data.type === 'MIXER_FADER_CHANGE' || data.type === 'MIXER_MUTE_CHANGE') {
                                mainWindow.webContents.send('mixer-state-update', data);
                            } else if (data.type === 'PROJECT_CONNECTED') {
                                mainWindow.webContents.send('project-connected', data.data);
                            } else if (data.type === 'PROJECT_DISCONNECTED') {
                                mainWindow.webContents.send('project-disconnected', data.data);
                            } else if (data.type === 'RELAY_BRIDGE_STATUS') {
                                mainWindow.webContents.send('relay-bridge-status', data.data);
                            } else if (data.type === 'ATEM_STATUS') {
                                mainWindow.webContents.send('atem-status', data.data);
                            } else if (data.type === 'AI_PRODUCTION_STATE'
                                    || data.type === 'AI_PRODUCTION_CONFIG'
                                    || data.type === 'SPEAKER_CHANGE'
                                    || data.type === 'AI_PRODUCTION_SWITCH') {
                                mainWindow.webContents.send('ai-production-event', data);
                            } else if (data.type === 'METER_UPDATE') {
                                mainWindow.webContents.send('meter-update', data.data);
                            }
                        }
                    } catch (error) {
                        console.error('Error parsing update:', error);
                    }
                }
            } catch (error) {
                console.error('Meter subscription error:', error);
                // Retry connection
                setTimeout(() => setupMeterSubscription(), 2000);
            }
        })();
        
        safeLog('📊 ZMQ meter subscriber connected');
    } catch (error) {
        safeLog(`❌ Failed to setup meter subscription: ${error.message}`, true);
        // Retry connection
        setTimeout(() => setupMeterSubscription(), 2000);
    }
}

// ────────────────────── Remote Bridge Transport ──────────────────────

function connectRemoteBridge(url, authToken) {
    return new Promise((resolve, reject) => {
        remoteBridgeMode = true;

        // Stop local Python if running
        if (pythonProcess) {
            try { pythonProcess.kill('SIGTERM'); } catch (e) {}
            pythonProcess = null;
        }
        if (zmqSocket) {
            try { zmqSocket.close(); } catch (e) {}
            zmqSocket = null;
        }
        if (zmqMeterSubSocket) {
            try { zmqMeterSubSocket.close(); } catch (e) {}
            zmqMeterSubSocket = null;
        }

        safeLog(`🌐 Connecting to remote bridge: ${url}`);
        remoteBridgeSocket = new WebSocket(url);

        remoteBridgeSocket.on('open', () => {
            safeLog('🌐 WebSocket connected to remote bridge');

            // Send auth token if provided
            if (authToken) {
                remoteBridgeSocket.send(JSON.stringify({ token: authToken }));
            }
        });

        let authenticated = !authToken; // If no token needed, already "authenticated"
        let connected = false;

        remoteBridgeSocket.on('message', (rawData) => {
            try {
                const msg = JSON.parse(rawData.toString());

                // Auth response
                if (msg.type === 'auth_ok') {
                    authenticated = true;
                    return;
                }
                if (msg.type === 'error' && !authenticated) {
                    reject(new Error(msg.message || 'Bridge authentication failed'));
                    return;
                }

                // Connection confirmed
                if (msg.type === 'connected') {
                    connected = true;
                    safeLog(`🌐 Bridge: ${msg.message} (${msg.clients} clients)`);
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.webContents.send('backend-status', { status: 'connected', remote: true });
                    }
                    resolve({ status: 'ok', remote: true });
                    return;
                }

                // Command response
                if (msg.type === 'response' && msg.id) {
                    const pending = remotePendingRequests.get(msg.id);
                    if (pending) {
                        clearTimeout(pending.timeout);
                        remotePendingRequests.delete(msg.id);
                        pending.resolve(msg);
                    }
                    return;
                }

                // Real-time event from bridge
                if (msg.type === 'event' && msg.event && mainWindow && !mainWindow.isDestroyed()) {
                    const eventType = msg.event;
                    const eventData = msg.data;

                    if (eventType === 'DEVICE_STATUS') {
                        mainWindow.webContents.send('device-status-update', eventData);
                    } else if (eventType === 'PROJECT_CONNECTED') {
                        mainWindow.webContents.send('project-connected', eventData);
                    } else if (eventType === 'PROJECT_DISCONNECTED') {
                        mainWindow.webContents.send('project-disconnected', eventData);
                    } else if (eventType === 'MIXER_STATE' || eventType === 'MIXER_FADER_CHANGE' || eventType === 'MIXER_MUTE_CHANGE') {
                        mainWindow.webContents.send('mixer-state-update', { type: eventType, ...eventData });
                    }
                    return;
                }
            } catch (e) {
                safeLog(`🌐 Bridge message parse error: ${e.message}`, true);
            }
        });

        remoteBridgeSocket.on('close', () => {
            safeLog('🌐 Remote bridge disconnected — resetting to local mode');
            remoteBridgeSocket = null;
            remoteBridgeMode = false;
            // Clear pending requests
            for (const [id, pending] of remotePendingRequests) {
                clearTimeout(pending.timeout);
                pending.reject({ status: 'error', message: 'Bridge disconnected' });
            }
            remotePendingRequests.clear();
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('backend-status', { status: 'disconnected', remote: true });
            }
            // Restart local Python backend if not already running (avoid double-start
            // when disconnectRemoteBridge() already called startPythonBackend)
            if (!pythonProcess) {
                startPythonBackend();
            }
        });

        remoteBridgeSocket.on('error', (err) => {
            safeLog(`🌐 Bridge error: ${err.message}`, true);
            if (!connected) {
                reject(err);
            }
        });

        // Timeout for initial connection
        setTimeout(() => {
            if (!connected) {
                reject(new Error('Bridge connection timed out (10s)'));
                if (remoteBridgeSocket) {
                    remoteBridgeSocket.close();
                    remoteBridgeSocket = null;
                }
            }
        }, 10000);
    });
}

function disconnectRemoteBridge() {
    remoteBridgeMode = false;
    if (relayPingInterval) { clearInterval(relayPingInterval); relayPingInterval = null; }
    relayPingPending = null;
    if (remoteBridgeSocket) {
        remoteBridgeSocket.close();
        remoteBridgeSocket = null;
    }
    // Clear pending requests
    for (const [id, pending] of remotePendingRequests) {
        clearTimeout(pending.timeout);
        pending.reject({ status: 'error', message: 'Bridge disconnected' });
    }
    remotePendingRequests.clear();
}

function sendToRemoteBridge(type, data) {
    return new Promise((resolve, reject) => {
        if (!remoteBridgeSocket || remoteBridgeSocket.readyState !== WebSocket.OPEN) {
            reject({ status: 'error', message: 'Not connected to remote bridge' });
            return;
        }

        const id = ++remoteRequestId;
        const timeout = setTimeout(() => {
            remotePendingRequests.delete(id);
            reject({ status: 'error', message: 'Bridge request timed out (15s)' });
        }, 15000);

        remotePendingRequests.set(id, { resolve, reject, timeout });

        remoteBridgeSocket.send(JSON.stringify({ type, data, id }));
    });
}

// ────────────────────── Relay Operator Connection ──────────────────────

function scheduleRelayReconnect() {
    if (relayIntentionalDisconnect || !relayOperatorParams) return;
    if (relayReconnectAttempt >= RELAY_RECONNECT_MAX) {
        safeLog('🔗 Relay: max reconnect attempts reached, resetting to local mode');
        relayReconnectAttempt = 0;
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('backend-status', { status: 'disconnected', remote: true, relay: true });
        }
        startPythonBackend();
        return;
    }
    relayReconnectAttempt++;
    const delay = Math.min(2000 * Math.pow(2, relayReconnectAttempt - 1), RELAY_RECONNECT_CAP_MS);
    safeLog(`🔗 Relay: reconnecting in ${Math.round(delay / 1000)}s (attempt ${relayReconnectAttempt}/${RELAY_RECONNECT_MAX})`);
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('relay-reconnecting', {
            attempt: relayReconnectAttempt,
            maxAttempts: RELAY_RECONNECT_MAX,
            delayMs: delay,
        });
    }
    relayReconnectTimer = setTimeout(() => {
        if (relayIntentionalDisconnect) return;
        doRelayJoin();
    }, delay);
}

function doRelayJoin() {
    const params = relayOperatorParams;
    if (!params || relayIntentionalDisconnect) return;

    if (remoteBridgeSocket) {
        try { remoteBridgeSocket.close(); } catch (e) {}
        remoteBridgeSocket = null;
    }

    const wsUrl = params.relayUrl.replace(/\/$/, '') + '/operate';
    remoteBridgeSocket = new WebSocket(wsUrl);
    remoteBridgeMode = true;

    remoteBridgeSocket.on('open', () => {
        const joinMsg = { type: 'join', name: params.operatorName || 'Remote Operator' };
        if (params.joinCode) joinMsg.joinCode = params.joinCode;
        else if (params.persistentId) joinMsg.persistentId = params.persistentId;
        else { joinMsg.token = params.token; if (params.bridgeId) joinMsg.bridgeId = params.bridgeId; }
        remoteBridgeSocket.send(JSON.stringify(joinMsg));
    });

    remoteBridgeSocket.on('message', (rawData) => {
        try {
            const msg = JSON.parse(rawData.toString());
            if (msg.type === 'joined') {
                relayReconnectAttempt = 0;
                safeLog(`🔗 Relay: reconnected to bridge "${msg.bridgeName}"`);
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('relay-reconnected', {
                        bridgeName: msg.bridgeName,
                        bridgeId: msg.bridgeId,
                    });
                    // Also send a fresh backend-status so renderer knows we're live again
                    mainWindow.webContents.send('backend-status', {
                        status: 'connected', remote: true, relay: true,
                        bridgeName: msg.bridgeName, bridgeId: msg.bridgeId,
                        metadata: msg.metadata || {},
                        persistentId: msg.persistentId || null,
                    });
                }
                if (relayPingInterval) clearInterval(relayPingInterval);
                relayPingInterval = setInterval(() => {
                    if (remoteBridgeSocket && remoteBridgeSocket.readyState === WebSocket.OPEN) {
                        const pingId = `p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
                        relayPingPending = { pingId, ts: Date.now() };
                        remoteBridgeSocket.send(JSON.stringify({ type: 'relay_ping', pingId, ts: Date.now() }));
                    }
                }, 5000);
                return;
            }
            if (msg.type === 'bridge_disconnected') {
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('backend-status', { status: 'bridge_disconnected', remote: true, relay: true });
                }
                return;
            }
            if (msg.type === 'relay_pong' && relayPingPending && msg.pingId === relayPingPending.pingId) {
                const rtt = Date.now() - relayPingPending.ts;
                relayPingPending = null;
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('relay-latency', { latency_ms: rtt });
                }
                return;
            }
            if (msg.type === 'response' && msg.id) {
                const pending = remotePendingRequests.get(msg.id);
                if (pending) {
                    clearTimeout(pending.timeout);
                    remotePendingRequests.delete(msg.id);
                    pending.resolve(msg);
                }
                return;
            }
            if (msg.type === 'event' && msg.event && mainWindow && !mainWindow.isDestroyed()) {
                const eventType = msg.event;
                const eventData = msg.data;
                if (eventType === 'DEVICE_STATUS') {
                    mainWindow.webContents.send('device-status-update', eventData);
                } else if (eventType === 'PROJECT_CONNECTED') {
                    mainWindow.webContents.send('project-connected', eventData);
                } else if (eventType === 'PROJECT_DISCONNECTED') {
                    mainWindow.webContents.send('project-disconnected', eventData);
                } else if (eventType === 'MIXER_STATE' || eventType === 'MIXER_FADER_CHANGE' || eventType === 'MIXER_MUTE_CHANGE') {
                    mainWindow.webContents.send('mixer-state-update', { type: eventType, ...eventData });
                }
            }
        } catch (e) {
            safeLog(`🔗 Relay reconnect message error: ${e.message}`, true);
        }
    });

    remoteBridgeSocket.on('close', () => {
        if (relayPingInterval) { clearInterval(relayPingInterval); relayPingInterval = null; }
        relayPingPending = null;
        for (const [id, pending] of remotePendingRequests) {
            clearTimeout(pending.timeout);
            pending.reject({ status: 'error', message: 'Relay disconnected' });
        }
        remotePendingRequests.clear();
        if (!relayIntentionalDisconnect) {
            scheduleRelayReconnect();
        }
    });

    remoteBridgeSocket.on('error', (err) => {
        safeLog(`🔗 Relay reconnect error: ${err.message}`, true);
    });
}

function connectRelayOperator(relayUrl, token, bridgeId, operatorName, joinCode, persistentId) {
    return new Promise((resolve, reject) => {
        remoteBridgeMode = true;
        relayIntentionalDisconnect = false;
        relayReconnectAttempt = 0;
        if (relayReconnectTimer) { clearTimeout(relayReconnectTimer); relayReconnectTimer = null; }
        relayOperatorParams = { relayUrl, token, bridgeId, operatorName, joinCode, persistentId };

        // Stop local Python if running
        if (pythonProcess) {
            try { pythonProcess.kill('SIGTERM'); } catch (e) {}
            pythonProcess = null;
        }
        if (zmqSocket) {
            try { zmqSocket.close(); } catch (e) {}
            zmqSocket = null;
        }
        if (zmqMeterSubSocket) {
            try { zmqMeterSubSocket.close(); } catch (e) {}
            zmqMeterSubSocket = null;
        }

        // Ensure the URL ends with /operate
        const wsUrl = relayUrl.replace(/\/$/, '') + '/operate';
        safeLog(`🔗 Connecting to relay as operator: ${wsUrl}`);
        remoteBridgeSocket = new WebSocket(wsUrl);

        let joined = false;

        remoteBridgeSocket.on('open', () => {
            safeLog('🔗 WebSocket connected to relay, sending join...');
            const joinMsg = {
                type: 'join',
                name: operatorName || 'Remote Operator',
            };
            // Join by code, persistent ID, or token+bridgeId (legacy)
            if (joinCode) {
                joinMsg.joinCode = joinCode;
            } else if (persistentId) {
                joinMsg.persistentId = persistentId;
            } else {
                joinMsg.token = token;
                joinMsg.bridgeId = bridgeId || null;
            }
            remoteBridgeSocket.send(JSON.stringify(joinMsg));
        });

        remoteBridgeSocket.on('message', (rawData) => {
            try {
                const msg = JSON.parse(rawData.toString());

                // Join response
                if (msg.type === 'joined') {
                    joined = true;
                    safeLog(`🔗 Relay: joined bridge "${msg.bridgeName}" (${msg.bridgeId})`);
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.webContents.send('backend-status', {
                            status: 'connected', remote: true, relay: true,
                            bridgeName: msg.bridgeName, bridgeId: msg.bridgeId,
                            metadata: msg.metadata || {},
                            persistentId: msg.persistentId || null,
                        });
                    }
                    resolve({
                        status: 'ok', remote: true, relay: true,
                        bridgeId: msg.bridgeId, bridgeName: msg.bridgeName,
                        metadata: msg.metadata || {},
                        persistentId: msg.persistentId || null,
                        hasProject: msg.hasProject !== undefined ? msg.hasProject : true,
                        projectName: msg.projectName || '',
                    });

                    // Start relay latency pings
                    if (relayPingInterval) clearInterval(relayPingInterval);
                    relayPingInterval = setInterval(() => {
                        if (remoteBridgeSocket && remoteBridgeSocket.readyState === WebSocket.OPEN) {
                            const pingId = `p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
                            relayPingPending = { pingId, ts: Date.now() };
                            remoteBridgeSocket.send(JSON.stringify({
                                type: 'relay_ping', pingId, ts: Date.now(),
                            }));
                        }
                    }, 5000);
                    return;
                }

                // Error during join
                if (msg.type === 'error' && !joined) {
                    reject(new Error(msg.message || 'Relay join failed'));
                    return;
                }

                // Bridge disconnected while we're connected
                if (msg.type === 'bridge_disconnected') {
                    safeLog('🔗 Relay: bridge disconnected');
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.webContents.send('backend-status', {
                            status: 'bridge_disconnected', remote: true, relay: true,
                        });
                    }
                    return;
                }

                // Relay latency pong
                if (msg.type === 'relay_pong' && relayPingPending && msg.pingId === relayPingPending.pingId) {
                    const rtt = Date.now() - relayPingPending.ts;
                    relayPingPending = null;
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.webContents.send('relay-latency', { latency_ms: rtt });
                    }
                    return;
                }

                // Command response (same as direct bridge)
                if (msg.type === 'response' && msg.id) {
                    const pending = remotePendingRequests.get(msg.id);
                    if (pending) {
                        clearTimeout(pending.timeout);
                        remotePendingRequests.delete(msg.id);
                        pending.resolve(msg);
                    }
                    return;
                }

                // Real-time event (same as direct bridge)
                if (msg.type === 'event' && msg.event && mainWindow && !mainWindow.isDestroyed()) {
                    const eventType = msg.event;
                    const eventData = msg.data;

                    if (eventType === 'DEVICE_STATUS') {
                        mainWindow.webContents.send('device-status-update', eventData);
                    } else if (eventType === 'PROJECT_CONNECTED') {
                        mainWindow.webContents.send('project-connected', eventData);
                    } else if (eventType === 'PROJECT_DISCONNECTED') {
                        mainWindow.webContents.send('project-disconnected', eventData);
                    } else if (eventType === 'MIXER_STATE' || eventType === 'MIXER_FADER_CHANGE' || eventType === 'MIXER_MUTE_CHANGE') {
                        mainWindow.webContents.send('mixer-state-update', { type: eventType, ...eventData });
                    }
                    return;
                }
            } catch (e) {
                safeLog(`🔗 Relay message parse error: ${e.message}`, true);
            }
        });

        remoteBridgeSocket.on('close', () => {
            if (relayPingInterval) { clearInterval(relayPingInterval); relayPingInterval = null; }
            relayPingPending = null;
            for (const [id, pending] of remotePendingRequests) {
                clearTimeout(pending.timeout);
                pending.reject({ status: 'error', message: 'Relay disconnected' });
            }
            remotePendingRequests.clear();

            if (joined && !relayIntentionalDisconnect) {
                // Connection dropped after a successful join — try to reconnect
                safeLog('🔗 Relay operator connection dropped — scheduling reconnect');
                scheduleRelayReconnect();
            } else {
                // Either never joined (initial failure) or user-initiated disconnect
                safeLog('🔗 Relay operator disconnected — resetting to local mode');
                remoteBridgeSocket = null;
                remoteBridgeMode = false;
                if (!relayIntentionalDisconnect && mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('backend-status', { status: 'disconnected', remote: true, relay: true });
                }
                if (!pythonProcess && !relayIntentionalDisconnect) {
                    startPythonBackend();
                }
            }
        });

        remoteBridgeSocket.on('error', (err) => {
            safeLog(`🔗 Relay error: ${err.message}`, true);
            if (!joined) {
                reject(err);
            }
        });

        setTimeout(() => {
            if (!joined) {
                reject(new Error('Relay connection timed out (15s)'));
                if (remoteBridgeSocket) {
                    remoteBridgeSocket.close();
                    remoteBridgeSocket = null;
                }
            }
        }, 15000);
    });
}

// ────────────────────── Unified Command Transport ──────────────────────

async function sendToPython(type, data) {
    // Route through remote bridge if in bridge mode
    if (remoteBridgeMode) {
        return sendToRemoteBridge(type, data);
    }

    if (!zmqSocket) {
        console.error('ZMQ socket not initialized');
        return { status: 'error', message: 'Backend not ready' };
    }

    return new Promise((resolve, reject) => {
        // Timeout: reject if Python doesn't respond within 15 seconds
        const timeout = setTimeout(() => {
            // Remove from queue if still pending
            const idx = requestQueue.findIndex(r => r._id === id);
            if (idx !== -1) {
                requestQueue.splice(idx, 1);
            }
            reject({ status: 'error', message: 'Backend request timed out (15s). Is the Python backend running?' });
        }, 15000);

        const id = Date.now() + Math.random();
        requestQueue.push({
            type, data, _id: id,
            resolve: (val) => { clearTimeout(timeout); resolve(val); },
            reject:  (val) => { clearTimeout(timeout); reject(val); }
        });
        processQueue();
    });
}

async function processQueue() {
    if (isProcessing || requestQueue.length === 0) {
        return;
    }

    isProcessing = true;
    const request = requestQueue.shift();

    try {
        if (!zmqSocket) {
            throw new Error('ZMQ socket not initialized');
        }

        await zmqSocket.send(JSON.stringify({ type: request.type, data: request.data }));

        // Race the ZMQ receive against a timeout so we don't hang forever
        // if the Python backend stops responding.
        // NOTE: With ZMQ REQ sockets, after a send() the socket MUST recv()
        // before it can send() again. If this timeout fires, the socket is in
        // a broken state. We must close + recreate it before any further use.
        const [result] = await Promise.race([
            zmqSocket.receive(),
            new Promise((_, rej) => setTimeout(() => rej(new Error('ZMQ receive timed out (10s)')), 10000))
        ]);
        const response = JSON.parse(result.toString());
        request.resolve(response);
    } catch (error) {
        console.error(`Error communicating with Python backend:`, error.message || error);
        request.reject({ status: 'error', message: error.message || 'Backend communication failed' });

        // After a timeout, the REQ socket is stuck in "awaiting recv" state.
        // The only safe recovery is to close and recreate the socket.
        if (error.message && error.message.includes('timed out')) {
            console.log('  Resetting ZMQ socket after timeout...');
            try {
                const port = zmqSocket._port || 5555;
                zmqSocket.close();
                zmqSocket = new zmq.Request();
                zmqSocket.connect(`tcp://127.0.0.1:${port}`);
                zmqSocket._port = port;
                console.log('  ZMQ socket reset successfully');
            } catch (resetErr) {
                console.error('  Failed to reset ZMQ socket:', resetErr.message);
                zmqSocket = null;
            }
        }
    }

    isProcessing = false;
    // Process next item in queue
    if (requestQueue.length > 0) {
        processQueue();
    }
}

// Connection health check — routes through the request queue to avoid
// conflicting with in-flight requests on the shared REQ socket.
let healthCheckConsecutiveFailures = 0;
const HEALTH_CHECK_MAX_FAILURES = 3; // Only reconnect after 3 consecutive failures

function startConnectionHealthCheck() {
    if (connectionHealthCheckInterval) {
        clearInterval(connectionHealthCheckInterval);
    }

    connectionHealthCheckInterval = setInterval(async () => {
        if (!zmqSocket) {
            return;
        }

        // Skip health check if the queue is busy — no point piling on
        if (isProcessing || requestQueue.length > 0) {
            return;
        }

        try {
            // Route PING through the normal queue so it waits its turn
            const response = await sendToPython('PING', {});

            if (response && response.status === 'ok') {
                healthCheckConsecutiveFailures = 0;
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('backend-status', { status: 'connected' });
                }

                // Also poll device statuses (non-blocking, best effort)
                try {
                    const statusResp = await sendToPython('QUERY_DEVICE_STATUS', {});
                    if (statusResp && statusResp.devices && mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.webContents.send('device-status-update-all', statusResp.devices);
                    }
                } catch (e) {
                    // Non-critical — device status is also pushed via ZMQ PUB
                }
            }
        } catch (error) {
            healthCheckConsecutiveFailures++;
            console.warn(`⚠️  Backend health check failed (${healthCheckConsecutiveFailures}/${HEALTH_CHECK_MAX_FAILURES}):`, error.message);

            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('backend-status', { status: 'disconnected', error: error.message });
            }

            // Only attempt reconnect after multiple consecutive failures
            // to avoid destroying the socket on transient issues
            if (healthCheckConsecutiveFailures >= HEALTH_CHECK_MAX_FAILURES) {
                console.warn('⚠️  Multiple health checks failed, reconnecting ZMQ socket...');
                healthCheckConsecutiveFailures = 0;
                setupZMQConnection();
            }
        }
    }, 10000); // Check every 10 seconds
}

// 3. Create Window
function createWindow() {
    mainWindow = new BrowserWindow({
        title: 'ProductionAIO',
        width: 1400,
        height: 900,
        minWidth: 1200,
        minHeight: 700,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false // Simplifies IPC for MVP
        }
    });
    
    // Load the React app (will be served by react-scripts in dev mode)
    if (process.env.NODE_ENV === 'development') {
        mainWindow.loadURL('http://localhost:3000');
        mainWindow.webContents.openDevTools();
    } else {
        mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
    }
}

// 4. Handle UI Events via IPC
ipcMain.handle('send-command', async (event, args) => {
    // args example: { type: 'AUDIO_FADER', data: {...} }
    console.log('📨 Received command from UI:', args);
    try {
        const response = await sendToPython(args.type, args.data);
        return response;
    } catch (error) {
        // sendToPython rejects with { status, message } on timeout.
        // We must return it as a normal value — if we let it throw,
        // Electron serializes it as "[object Object]" across IPC.
        if (error && error.status === 'error') {
            return error;
        }
        return { status: 'error', message: error?.message || String(error) };
    }
});

// Remote bridge connection
ipcMain.handle('connect-remote-bridge', async (event, { url, authToken }) => {
    try {
        const result = await connectRemoteBridge(url, authToken);
        return result;
    } catch (error) {
        return { status: 'error', message: error.message || String(error) };
    }
});

ipcMain.handle('disconnect-remote-bridge', async () => {
    disconnectRemoteBridge();
    // Restart local backend — notify renderer that we're reconnecting locally
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('backend-status', { status: 'reconnecting', remote: false });
    }
    startPythonBackend();
    return { status: 'ok', message: 'Disconnected from remote bridge, local backend restarting' };
});

// Relay operator connection
ipcMain.handle('connect-relay', async (event, { relayUrl, token, bridgeId, operatorName, joinCode, persistentId }) => {
    try {
        const result = await connectRelayOperator(relayUrl, token, bridgeId, operatorName, joinCode, persistentId);
        return result;
    } catch (error) {
        return { status: 'error', message: error.message || String(error) };
    }
});

// Push config from operator to bridge via relay
ipcMain.handle('push-config', async (event, { config }) => {
    if (!remoteBridgeSocket || remoteBridgeSocket.readyState !== WebSocket.OPEN) {
        return { status: 'error', message: 'Not connected to relay' };
    }
    return new Promise((resolve, reject) => {
        const id = `pushcfg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const timeout = setTimeout(() => {
            remotePendingRequests.delete(id);
            resolve({ status: 'error', message: 'Push config timed out' });
        }, 15000);
        remotePendingRequests.set(id, { resolve, reject: resolve, timeout });
        remoteBridgeSocket.send(JSON.stringify({
            type: 'push_config',
            id,
            config,
        }));
    });
});

ipcMain.handle('disconnect-relay', async () => {
    relayIntentionalDisconnect = true;
    relayOperatorParams = null;
    if (relayReconnectTimer) { clearTimeout(relayReconnectTimer); relayReconnectTimer = null; }
    relayReconnectAttempt = 0;
    disconnectRemoteBridge(); // Same cleanup — shared socket state
    // Notify renderer that we're reconnecting locally
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('backend-status', { status: 'reconnecting', remote: false });
    }
    startPythonBackend();
    return { status: 'ok', message: 'Disconnected from relay, local backend restarting' };
});

// Connection mode query — tells renderer if we're local, remote bridge, or relay
ipcMain.handle('get-connection-mode', async () => {
    if (remoteBridgeMode && remoteBridgeSocket) {
        return { mode: 'remote', connected: remoteBridgeSocket.readyState === WebSocket.OPEN };
    }
    return { mode: 'local', connected: !!zmqSocket };
});

// License / trial state
ipcMain.handle('license:get-status', async () => {
    if (!licenseState) evaluateLicense();
    return licenseState;
});

ipcMain.handle('license:activate', async (event, key) => {
    const result = activateLicenseKey(key);
    if (result.ok) {
        // Close whichever gate window is open (auth-gate replaces license-gate
        // but we keep `licenseGateWindow` as an alias for back-compat).
        const gate = authGateWindow || licenseGateWindow;
        if (gate && !gate.isDestroyed()) {
            authGateWindow = null;
            licenseGateWindow = null;
            try { gate.close(); } catch (e) {}
            startPythonBackend();
            createWindow();
        }
    }
    return result;
});

ipcMain.handle('license:contact-sales', async () => {
    try {
        await shell.openExternal(`mailto:${LICENSE_CONTACT_EMAIL}?subject=Production%20AIO%20License%20Inquiry`);
        return { ok: true };
    } catch (e) {
        return { ok: false, error: e.message };
    }
});

// Clerk-backed auth handlers
ipcMain.handle('auth:get-status', async () => {
    return evaluateAuth();
});

ipcMain.handle('auth:sign-out', async () => {
    clearAuthCache();
    authState = null;
    // Relaunch so we land back on the gate cleanly (avoids dealing with
    // partially-torn-down workspace state).
    app.relaunch();
    app.exit(0);
    return { ok: true };
});

ipcMain.handle('auth:open-sign-in', async () => {
    try { await shell.openExternal(AUTH_SIGN_IN_URL); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('auth:open-subscribe-annual', async () => {
    try { await shell.openExternal(AUTH_SUBSCRIBE_ANNUAL_URL); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('auth:open-subscribe-monthly', async () => {
    try { await shell.openExternal(AUTH_SUBSCRIBE_MONTHLY_URL); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('auth:open-pricing', async () => {
    try { await shell.openExternal(AUTH_PRICING_URL); return { ok: true }; }
    catch (e) { return { ok: false, error: e.message }; }
});

// First-launch setup flag
ipcMain.handle('check-first-launch', async () => {
    const setupFlagPath = path.join(app.getPath('userData'), 'setup-complete.json');
    return { isFirstLaunch: !fs.existsSync(setupFlagPath) };
});

ipcMain.handle('complete-setup', async () => {
    const setupFlagPath = path.join(app.getPath('userData'), 'setup-complete.json');
    fs.writeFileSync(setupFlagPath, JSON.stringify({ completedAt: new Date().toISOString() }));
    return { status: 'ok' };
});

// Export project — show save dialog then tell backend to write file
ipcMain.handle('export-project', async (event, { profileName }) => {
    const result = await dialog.showSaveDialog(mainWindow, {
        title: 'Export Project',
        defaultPath: `${profileName || 'project'}.paio`,
        filters: [
            { name: 'ProductionAIO Project', extensions: ['paio'] },
            { name: 'JSON', extensions: ['json'] },
        ],
    });
    if (result.canceled || !result.filePath) {
        return { status: 'canceled' };
    }
    return sendToPython('EXPORT_PROJECT', { name: profileName, path: result.filePath });
});

// Import project — show open dialog then tell backend to read file
ipcMain.handle('import-project', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Import Project',
        filters: [
            { name: 'ProductionAIO Project', extensions: ['paio', 'json'] },
        ],
        properties: ['openFile'],
    });
    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return { status: 'canceled' };
    }
    return sendToPython('IMPORT_PROJECT', { path: result.filePaths[0] });
});

// Get network interfaces
ipcMain.handle('restart-backend', async () => {
    safeLog('🔄 Manual backend restart requested');
    pythonRestartAttempts = 0;
    if (pythonProcess) {
        try { pythonProcess.kill(); } catch (e) {}
    }
    setTimeout(() => startPythonBackend(), 500);
    return { status: 'ok' };
});

ipcMain.handle('get-network-interfaces', async () => {
    const os = require('os');
    const networkInterfaces = os.networkInterfaces();
    const interfaces = [];

    for (const [name, addresses] of Object.entries(networkInterfaces)) {
        if (!addresses) continue;
        
        // Filter out internal/loopback interfaces unless they have external addresses
        const externalAddresses = addresses.filter(addr => 
            addr.family === 'IPv4' && !addr.internal
        );
        const internalAddresses = addresses.filter(addr => 
            addr.family === 'IPv4' && addr.internal
        );
        
        // Get MAC address (usually from first address)
        const mac = addresses.find(addr => addr.mac && addr.mac !== '00:00:00:00:00:00')?.mac;
        
        // Use external addresses if available, otherwise internal
        const allAddresses = externalAddresses.length > 0 ? externalAddresses : internalAddresses;
        
        if (allAddresses.length > 0) {
            interfaces.push({
                name: name,
                internal: addresses[0]?.internal || false,
                addresses: allAddresses.map(addr => ({
                    address: addr.address,
                    netmask: addr.netmask,
                    family: addr.family
                })),
                mac: mac || '00:00:00:00:00:00'
            });
        }
    }

    // Sort: external interfaces first, then by name
    interfaces.sort((a, b) => {
        if (a.internal !== b.internal) {
            return a.internal ? 1 : -1;
        }
        return a.name.localeCompare(b.name);
    });

    return interfaces;
});

// App lifecycle
app.whenReady().then(() => {
    console.log('🚀 Electron app starting...');

    // Set the app name (shows in macOS menu bar instead of "Electron")
    app.setName('ProductionAIO');

    // Prevent the system from sleeping the display while the app is open.
    // Uses Electron's powerSaveBlocker, which wraps caffeinate-style APIs on
    // macOS and SetThreadExecutionState on Windows. Released on will-quit.
    try {
        if (powerSaveBlockerId === null) {
            powerSaveBlockerId = powerSaveBlocker.start('prevent-display-sleep');
            console.log(`🔆 Power-save blocker started (id=${powerSaveBlockerId})`);
        }
    } catch (err) {
        console.warn('⚠️  Failed to start power-save blocker:', err?.message || err);
    }

    // Build custom application menu
    const isMac = process.platform === 'darwin';
    const menuTemplate = [
        // App menu (macOS only)
        ...(isMac ? [{
            label: 'ProductionAIO',
            submenu: [
                { role: 'about', label: 'About ProductionAIO' },
                {
                    label: 'Check for Updates...',
                    click: () => {
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.webContents.send('menu-action', 'check-updates');
                        }
                    }
                },
                { type: 'separator' },
                {
                    label: 'Reset All Data...',
                    click: () => {
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.webContents.send('menu-action', 'reset-all');
                        }
                    }
                },
                { type: 'separator' },
                { role: 'services' },
                { type: 'separator' },
                { role: 'hide', label: 'Hide ProductionAIO' },
                { role: 'hideOthers' },
                { role: 'unhide' },
                { type: 'separator' },
                { role: 'quit', label: 'Quit ProductionAIO' },
            ]
        }] : []),
        // File
        {
            label: 'File',
            submenu: [
                {
                    label: 'New Project...',
                    accelerator: 'CmdOrCtrl+Shift+N',
                    click: () => {
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.webContents.send('menu-action', 'new-project');
                        }
                    }
                },
                { type: 'separator' },
                {
                    label: 'Settings',
                    accelerator: 'CmdOrCtrl+,',
                    click: () => {
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.webContents.send('menu-action', 'settings');
                        }
                    }
                },
                { type: 'separator' },
                {
                    label: 'Disconnect',
                    accelerator: 'CmdOrCtrl+D',
                    click: () => {
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.webContents.send('menu-action', 'disconnect');
                        }
                    }
                },
                {
                    label: 'Back to Dashboard',
                    accelerator: 'CmdOrCtrl+Shift+D',
                    click: () => {
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.webContents.send('menu-action', 'dashboard');
                        }
                    }
                },
                { type: 'separator' },
                ...(!isMac ? [{
                    label: 'Check for Updates...',
                    click: () => {
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.webContents.send('menu-action', 'check-updates');
                        }
                    }
                }, {
                    label: 'Reset All Data...',
                    click: () => {
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.webContents.send('menu-action', 'reset-all');
                        }
                    }
                }, { type: 'separator' }] : []),
                isMac ? { role: 'close' } : { role: 'quit' },
            ]
        },
        // Edit
        {
            label: 'Edit',
            submenu: [
                { role: 'undo' },
                { role: 'redo' },
                { type: 'separator' },
                { role: 'cut' },
                { role: 'copy' },
                { role: 'paste' },
                { role: 'selectAll' },
            ]
        },
        // View
        {
            label: 'View',
            submenu: [
                { role: 'togglefullscreen' },
                { type: 'separator' },
                { role: 'resetZoom' },
                { role: 'zoomIn' },
                { role: 'zoomOut' },
                { type: 'separator' },
                { role: 'reload' },
                { role: 'forceReload' },
                { role: 'toggleDevTools' },
            ]
        },
        // Window
        {
            label: 'Window',
            submenu: [
                { role: 'minimize' },
                { role: 'zoom' },
                ...(isMac ? [
                    { type: 'separator' },
                    { role: 'front' },
                ] : [
                    { role: 'close' },
                ]),
            ]
        },
    ];

    const menu = Menu.buildFromTemplate(menuTemplate);
    Menu.setApplicationMenu(menu);

    // Evaluate auth before any heavy startup. Three paths in priority order:
    //   1. Legacy HMAC license key — existing customers, never expires
    //   2. Clerk device token (active or trialing) — new account-based flow
    //   3. Trial countdown — fresh installs, 30 days
    // Anything else (cancelled subscription, expired trial without sign-in)
    // shows the auth gate; main window + backend stay dormant until resolved.
    const auth = evaluateAuth();
    safeLog(`🔐 Auth state: source=${auth.source} state=${auth.state}`
        + (auth.daysRemaining != null ? ` (${auth.daysRemaining} trial days left)` : '')
        + (auth.email ? ` (${auth.email})` : '')
        + (auth.offline ? ' [offline grace]' : ''));
    if (authAllowsApp(auth)) {
        startPythonBackend();
        createWindow();
    } else {
        createAuthGateWindow();
    }

    // Auto-updater — check for updates on launch (packaged builds only)
    let appAutoUpdater = null;
    if (app.isPackaged) {
        try {
            const { autoUpdater } = require('electron-updater');
            appAutoUpdater = autoUpdater;
            autoUpdater.autoDownload = false;
            autoUpdater.autoInstallOnAppQuit = false;

            autoUpdater.on('update-available', (info) => {
                safeLog(`📦 Update available: v${info.version}`);
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('update-available', {
                        version: info.version,
                        releaseNotes: info.releaseNotes || '',
                    });
                }
            });

            autoUpdater.on('update-not-available', () => {
                safeLog('📦 App is up to date');
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('update-not-available');
                }
            });

            autoUpdater.on('update-downloaded', () => {
                safeLog('📦 Update downloaded — prompting restart');
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('update-downloaded');
                }
            });

            autoUpdater.on('download-progress', (progress) => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('update-download-progress', {
                        percent: Math.round(progress.percent),
                        bytesPerSecond: progress.bytesPerSecond,
                        transferred: progress.transferred,
                        total: progress.total,
                    });
                }
            });

            autoUpdater.on('error', (err) => {
                safeLog(`⚠️ Auto-updater error: ${err.message}`);
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('update-error', { message: err.message });
                }
            });

            // Check after a brief delay so the UI has time to load
            setTimeout(() => {
                autoUpdater.checkForUpdates().catch(() => {});
            }, 5000);
        } catch (e) {
            safeLog(`⚠️ Auto-updater not available: ${e.message}`);
        }
    }

    // Simple semver comparison: returns true if a > b (e.g. "0.6.3" > "0.6.2")
    const isNewerVersion = (a, b) => {
        const pa = (a || '').split('.').map(Number);
        const pb = (b || '').split('.').map(Number);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
            const na = pa[i] || 0;
            const nb = pb[i] || 0;
            if (na > nb) return true;
            if (na < nb) return false;
        }
        return false;
    };

    // IPC: manual check for updates (from menu or renderer)
    ipcMain.handle('check-for-updates', async () => {
        const currentVersion = app.getVersion();

        // Packaged: use electron-updater if available
        if (appAutoUpdater) {
            try {
                const result = await appAutoUpdater.checkForUpdates();
                const latestVersion = result?.updateInfo?.version;
                if (latestVersion && isNewerVersion(latestVersion, currentVersion)) {
                    return { status: 'update-available', version: latestVersion, currentVersion };
                }
                return { status: 'up-to-date', currentVersion };
            } catch (e) {
                // electron-updater failed (private repo, no token, etc.) — fall through to fallback
                safeLog(`⚠️ electron-updater check failed: ${e.message}, trying update server...`);
            }
        }

        // Fallback: check the update server for latest.yml / latest-mac.yml
        try {
            const https = require('https');
            const ymlFile = process.platform === 'darwin' ? 'latest-mac.yml' : 'latest.yml';
            const latestVersion = await new Promise((resolve, reject) => {
                const req = https.get(`https://updates.productionaio.com/${ymlFile}`, (res) => {
                    let data = '';
                    res.on('data', chunk => data += chunk);
                    res.on('end', () => {
                        try {
                            if (res.statusCode !== 200) {
                                resolve(null);
                                return;
                            }
                            // Parse version from YAML (simple regex — avoids yaml dependency)
                            const match = data.match(/^version:\s*(.+)$/m);
                            resolve(match ? match[1].trim() : null);
                        } catch (e) {
                            reject(e);
                        }
                    });
                });
                req.on('error', reject);
                req.setTimeout(10000, () => { req.destroy(); reject(new Error('Timeout')); });
            });

            if (latestVersion && isNewerVersion(latestVersion, currentVersion)) {
                return { status: 'update-available', version: latestVersion, currentVersion };
            }
            return { status: 'up-to-date', currentVersion };
        } catch (e) {
            safeLog(`⚠️ Update server check failed: ${e.message}`);
            return { status: 'up-to-date', currentVersion, note: 'Could not reach update server' };
        }
    });

    // IPC: download and install update
    ipcMain.handle('download-update', async () => {
        if (appAutoUpdater) {
            try {
                await appAutoUpdater.downloadUpdate();
                return { status: 'downloading' };
            } catch (e) {
                safeLog(`⚠️ Update download failed: ${e.message}`);
                return { status: 'error', message: e.message };
            }
        }
        return { status: 'no-updater' };
    });

    // IPC: install update and restart
    ipcMain.handle('install-update', async () => {
        if (appAutoUpdater) {
            try {
                // isSilent=false (show installer), isForceRunAfter=true (restart app after install)
                appAutoUpdater.quitAndInstall(false, true);
                return { status: 'installing' };
            } catch (e) {
                safeLog(`⚠️ quitAndInstall failed: ${e.message}`);
                return { status: 'error', message: e.message };
            }
        }
        return { status: 'no-updater' };
    });

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            const a = authState || evaluateAuth();
            if (authAllowsApp(a)) {
                createWindow();
            } else {
                createAuthGateWindow();
            }
        }
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

// ── Graceful Python shutdown ──────────────────────────────────────────────────
// Send a SHUTDOWN IPC command to Python *before* the app actually quits so
// that Python can close its ZMQ sockets cleanly and exit with code 0.  This
// prevents the 'close' handler from seeing a non-zero exit code and launching
// a crash-restart cycle right as Electron is tearing down.
//
// We use before-quit (which can be cancelled) rather than will-quit (which
// cannot) so we can await the async ZMQ send.  The _quitting flag prevents
// re-entry when we call app.quit() at the end of this handler.
app.on('before-quit', async (event) => {
    if (_quitting) return; // second invocation after our own app.quit() — proceed
    _quitting = true;
    event.preventDefault(); // hold the quit while we do async cleanup

    safeLog('🛑 before-quit: requesting clean shutdown from Python backend...');

    // Only send SHUTDOWN if we have a live local backend (not relay mode).
    if (zmqSocket && pythonProcess && !remoteBridgeMode) {
        try {
            await Promise.race([
                sendToPython('SHUTDOWN', {}),
                new Promise(resolve => setTimeout(resolve, 2000)) // 2-second timeout
            ]);
            safeLog('🛑 before-quit: Python acknowledged SHUTDOWN (or timed out)');
        } catch (e) {
            safeLog(`🛑 before-quit: SHUTDOWN send failed: ${e.message || e}`);
        }
    }

    app.quit(); // now let Electron proceed with the real quit
});

app.on('will-quit', () => {
    console.log('🛑 Shutting down...');

    // Release the power-save blocker so the OS can sleep again after we exit
    if (powerSaveBlockerId !== null) {
        try {
            if (powerSaveBlocker.isStarted(powerSaveBlockerId)) {
                powerSaveBlocker.stop(powerSaveBlockerId);
            }
        } catch (e) { /* best-effort */ }
        powerSaveBlockerId = null;
    }

    // Stop health check
    if (connectionHealthCheckInterval) {
        clearInterval(connectionHealthCheckInterval);
    }

    if (zmqSocket) {
        try { zmqSocket.close(); } catch (e) {}
    }
    if (zmqMeterSubSocket) {
        try { zmqMeterSubSocket.close(); } catch (e) {}
    }
    if (pythonProcess) {
        try {
            if (process.platform === 'win32') {
                // Windows: SIGTERM doesn't work reliably, use taskkill
                const { execSync } = require('child_process');
                try { execSync(`taskkill /PID ${pythonProcess.pid} /T /F`, { timeout: 5000 }); } catch (e) {}
            } else {
                // macOS/Linux: SIGTERM first, then SIGKILL after 1s
                pythonProcess.kill('SIGTERM');
                setTimeout(() => {
                    try { pythonProcess.kill('SIGKILL'); } catch (e) {}
                }, 1000);
            }
        } catch (e) {}
    }
});
