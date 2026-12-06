const { app, BrowserWindow, ipcMain, Menu, dialog, powerSaveBlocker, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const http = require('http');
const zmq = require('zeromq');

const WebSocket = require('ws');
const { makeRelayCredential } = require('./src/relay-credential');
const PaioUpdates = require('./src/update-status');
const PaioCommandQueue = require('./src/command-queue');
const DirectBridgeSettings = require('./src/direct-bridge-settings');

// Inject relay token from bundled secrets.js into process.env so preload.js
// can expose it via contextBridge without needing nodeIntegration.
// secrets.js is CI-generated (gitignored); falls back to empty string in dev.
try {
    const { RELAY_TOKEN } = require('./src/secrets');
    if (RELAY_TOKEN) process.env.PAIO_RELAY_TOKEN = RELAY_TOKEN;
} catch (e) {
    // secrets.js not present — dev mode without secrets, or env var already set
}

// Augment PATH on macOS packaged builds. The .app bundle does not inherit the
// user's shell PATH, so Homebrew binaries are invisible to shutil.which() and
// any exec() calls in child processes. Prepending here covers every spawn()
// in this process and all children.
if (process.platform === 'darwin') {
  const extraPaths = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin'];
  const existing = process.env.PATH || '';
  process.env.PATH = [...extraPaths, existing].join(':');
}

// Single-instance lock — a second launch just focuses the running window.
const _gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!_gotSingleInstanceLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
        }
    });
}

let pythonProcess = null;
let mainWindow = null;
let zmqSocket = null;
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
// On Windows and macOS, also writes to a log file in userData so crashes are diagnosable without DevTools.
let _logStream = null;
if (process.platform === 'win32' || process.platform === 'darwin') {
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

// ── Relay credentials ────────────────────────────────────────────────────────
// Accounts are gone, so there is no device token to mint relay JWTs from. The
// relay authenticates with the shared secret (PAIO_RELAY_TOKEN). The hosted
// relay is being retired in favour of a self-hosted local relay node.
const relayCredential = makeRelayCredential({
    mode: 'secret',
    getDeviceToken: () => null,
    getLegacySecret: () => process.env.PAIO_RELAY_TOKEN || '',
    log: (msg, isError) => safeLog(msg, isError),
});

// Every refreshed token is pushed down whatever sockets are live, in-band, so
// nothing reconnects: the operator socket carries an active join and the bridge
// socket carries the church's registration.
relayCredential.onRefresh((token) => {
    if (remoteBridgeSocket && remoteBridgeSocket.readyState === WebSocket.OPEN) {
        try {
            remoteBridgeSocket.send(JSON.stringify({ type: 'refresh', token }));
            if (relayOperatorParams) relayOperatorParams.token = token;
        } catch (e) {
            safeLog(`⚠️  could not push refreshed relay token to the operator socket: ${e.message}`, true);
        }
    }
    // The bridge half lives in the Python backend, which owns its own relay
    // socket. Fire-and-forget: a failed push is not fatal, the current token is
    // valid for another two minutes and the next refresh will try again.
    if (pythonProcess && zmqSocket) {
        sendToPython('REFRESH_RELAY_TOKEN', { relay_token: token })
            .catch((e) => safeLog(`⚠️  could not push refreshed relay token to the bridge: ${e.message}`, true));
    }
});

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
            // macOS/Linux: kill zombie Python on 5555/5557 and orphaned go2rtc on 1984
            const portsToClean = [5555, 5557, 1984];
            let anyKilled = false;
            portsToClean.forEach(port => {
                try {
                    const pids = execSync(`lsof -ti:${port} 2>/dev/null || true`).toString().trim();
                    if (pids) {
                        pids.split('\n').forEach(pid => {
                            try {
                                safeLog(`🧹 Killing zombie process ${pid} on port ${port}`);
                                process.kill(parseInt(pid), 'SIGTERM');
                                anyKilled = true;
                            } catch (e) { /* already dead */ }
                        });
                    }
                } catch (e) {}
            });
            if (anyKilled) execSync('sleep 0.5');
        }
    } catch (e) {
        // Best effort — not fatal
    }
}

// 1. Spawn Python Backend
// ────────────────────── Direct bridge (remote access, option A) ──────────────────────
// When the operator turns it on, the backend serves its WebSocket bridge on
// :8765 to tailnet peers only (see py_backend/modules/ws_bridge.py), gated by a
// token kept in userData/direct-bridge.json. Changes take effect on the next
// backend start; the IPC handlers below restart it for the operator.

let _directBridgeSettings = null;
function directBridgeSettings() {
    if (!_directBridgeSettings) _directBridgeSettings = DirectBridgeSettings.create(app.getPath('userData'));
    return _directBridgeSettings;
}

function directBridgeLaunch() {
    try {
        const launch = directBridgeSettings().backendLaunch();
        if (launch.args.length) safeLog(`🌐 Direct bridge enabled on :${DirectBridgeSettings.PORT} (tailnet peers only)`);
        return launch;
    } catch (e) {
        safeLog(`⚠️  Direct bridge settings unreadable, starting without it: ${e.message}`, true);
        return { args: [], env: {} };
    }
}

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
        const bridge = directBridgeLaunch();
        safeLog(`🐍 Launching packaged backend: ${binaryPath} (config: ${configDir})`);
        try {
            pythonProcess = spawn(binaryPath, ['--config-dir', configDir, ...bridge.args], {
                cwd: pyDistDir,
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,   // prevent console window flash on Windows
                env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1', PAIO_RESOURCES_PATH: process.resourcesPath, ...bridge.env }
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
        // ── Development mode: resolve a Python interpreter ──
        // Priority: explicit PYTHON env override → repo-root venvs (.venv-dev,
        // .venv) → legacy py_backend/venv → system python3. The repo-root venvs
        // matter because a plain spawn('python3') does NOT inherit the shell's
        // activated venv — Electron launches with its own environment, so the
        // venv's site-packages (cv2, ultralytics, supervision) are invisible
        // unless we point at the venv's interpreter explicitly.
        const pyBackendDir = path.join(__dirname, 'py_backend');
        const venvBin = process.platform === 'win32' ? 'Scripts' : 'bin';
        const venvExe = process.platform === 'win32' ? 'python.exe' : 'python3';
        const systemPython = process.platform === 'win32' ? 'python' : 'python3';

        const candidates = [
            process.env.PYTHON,                                                  // explicit override (absolute path)
            path.join(__dirname, '.venv-dev', venvBin, venvExe),                 // dev integration venv
            path.join(__dirname, '.venv', venvBin, venvExe),                     // generic repo-root venv
            path.join(pyBackendDir, 'venv', venvBin, venvExe),                   // legacy backend venv
        ];
        const pythonPath = candidates.find(p => p && fs.existsSync(p)) || systemPython;
        const scriptPath = path.join(pyBackendDir, 'main.py');

        safeLog(`🐍 Using Python: ${pythonPath}`);
        safeLog(`🐍 Launching dev backend: ${pythonPath} ${scriptPath}`);
        const bridge = directBridgeLaunch();
        pythonProcess = spawn(pythonPath, ['-u', scriptPath, ...bridge.args], {
            cwd: pyBackendDir,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, ...bridge.env }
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
        // Restart Python backend
        startPythonBackend();
    }, delay);
}

// ────────────────────── Backend event stream (local mode) ──────────────────────
// The Python backend pushes events (AUTOTRACK_STARTED/STOPPED, device status,
// scene recalls, …) via publish_event → SSE on 127.0.0.1:8080/api/events and
// the WS bridge. Remote operators already receive them over WS; the LOCAL
// renderer previously had no subscription at all, so optimistic UI state (the
// AI Track button, most visibly) could silently drift from backend reality.
// Here the main process subscribes to the local SSE stream and forwards every
// event to the renderer over IPC as 'backend-event' { type, data, timestamp }.

let backendEventReq = null;
let backendEventRetryTimer = null;
const BACKEND_EVENT_PORT = 8080;

function forwardBackendEvent(eventType, eventData, timestamp) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('backend-event', {
        type: eventType,
        data: eventData,
        timestamp: timestamp || Date.now() / 1000,
    });
}

function startBackendEventStream() {
    stopBackendEventStream();
    const req = http.get({
        host: '127.0.0.1',
        port: BACKEND_EVENT_PORT,
        path: '/api/events',
        headers: { Accept: 'text/event-stream' },
    }, (res) => {
        if (res.statusCode !== 200) {
            safeLog(`📡 Backend event stream HTTP ${res.statusCode} — will retry`, true);
            res.resume();
            scheduleBackendEventRetry();
            return;
        }
        safeLog('📡 Subscribed to backend event stream (SSE 127.0.0.1:8080/api/events)');
        res.setEncoding('utf8');
        let buffer = '';
        res.on('data', (chunk) => {
            buffer += chunk;
            // SSE frames are separated by a blank line; ignore ': keepalive'
            // comments and 'event:' labels — the JSON payload is in 'data:'.
            let idx;
            while ((idx = buffer.indexOf('\n\n')) !== -1) {
                const block = buffer.slice(0, idx);
                buffer = buffer.slice(idx + 2);
                for (const line of block.split('\n')) {
                    if (!line.startsWith('data:')) continue;
                    try {
                        const evt = JSON.parse(line.slice(5).trim());
                        if (evt && evt.type) forwardBackendEvent(evt.type, evt.data, evt.timestamp);
                    } catch (e) {
                        // Non-JSON data line — skip rather than kill the stream.
                    }
                }
            }
        });
        res.on('end', () => scheduleBackendEventRetry());
        res.on('error', () => scheduleBackendEventRetry());
    });
    req.on('error', () => scheduleBackendEventRetry());
    backendEventReq = req;
}

function scheduleBackendEventRetry() {
    if (_quitting || remoteBridgeMode) return; // no local backend to listen to
    if (backendEventRetryTimer) return;
    backendEventRetryTimer = setTimeout(() => {
        backendEventRetryTimer = null;
        if (_quitting || remoteBridgeMode || !pythonProcess) return;
        startBackendEventStream();
    }, 3000);
}

function stopBackendEventStream() {
    if (backendEventRetryTimer) {
        clearTimeout(backendEventRetryTimer);
        backendEventRetryTimer = null;
    }
    if (backendEventReq) {
        try { backendEventReq.destroy(); } catch (e) {}
        backendEventReq = null;
    }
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
            // Local backend is up — subscribe to its push events for the renderer.
            startBackendEventStream();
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

// ────────────────────── Remote Bridge Transport ──────────────────────

function connectRemoteBridge(url, authToken) {
    return new Promise((resolve, reject) => {
        // The bridge runs every backend command for whoever authenticates, so
        // there is no "no token" mode. Check before tearing down the local
        // backend — a typo here should not cost the booth its own control.
        if (typeof authToken !== 'string' || !authToken.trim()) {
            reject(new Error('Bridge token required'));
            return;
        }
        if (typeof url !== 'string' || !/^wss?:\/\/[^\s/]+/i.test(url.trim())) {
            reject(new Error('Bridge address must start with ws:// or wss://'));
            return;
        }
        url = url.trim();
        authToken = authToken.trim();

        remoteBridgeMode = true;
        stopBackendEventStream(); // events now arrive over the WS bridge

        // Stop local Python if running
        if (pythonProcess) {
            try { pythonProcess.kill('SIGTERM'); } catch (e) {}
            pythonProcess = null;
        }
        if (zmqSocket) {
            try { zmqSocket.close(); } catch (e) {}
            zmqSocket = null;
        }

        safeLog(`🌐 Connecting to remote bridge: ${url}`);
        const sock = new WebSocket(url);
        remoteBridgeSocket = sock;

        remoteBridgeSocket.on('open', () => {
            safeLog('🌐 WebSocket connected to remote bridge');

            remoteBridgeSocket.send(JSON.stringify({ token: authToken }));
        });

        // Fail closed: only an explicit auth_ok from the bridge authenticates.
        let authenticated = false;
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

                // Nothing but auth_ok/error is trusted before authentication.
                // A bridge that skips the handshake is not one we will drive.
                if (!authenticated) {
                    reject(new Error('Bridge did not authenticate'));
                    try { remoteBridgeSocket.close(); } catch (e) {}
                    return;
                }

                // Connection confirmed
                if (msg.type === 'connected') {
                    connected = true;
                    safeLog(`🌐 Bridge: ${msg.message} (${msg.clients} clients)`);
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.webContents.send('backend-status', { status: 'connected', remote: true });
                    }
                    // Booth identity and project state, same fields as a relay
                    // `joined` so the renderer opens both sessions the same way.
                    resolve({
                        status: 'ok',
                        remote: true,
                        bridgeName: typeof msg.bridgeName === 'string' ? msg.bridgeName : null,
                        hasProject: typeof msg.hasProject === 'boolean' ? msg.hasProject : undefined,
                        projectName: typeof msg.projectName === 'string' ? msg.projectName : null,
                        metadata: msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : {},
                    });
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

                    // Generic channel — same shape as the local SSE forwarder,
                    // so components subscribe once regardless of transport.
                    forwardBackendEvent(eventType, eventData, msg.timestamp);
                    if (eventType === 'DEVICE_STATUS') {
                        mainWindow.webContents.send('device-status-update', eventData);
                    } else if (eventType === 'PROJECT_CONNECTED') {
                        mainWindow.webContents.send('project-connected', eventData);
                    } else if (eventType === 'PROJECT_DISCONNECTED') {
                        mainWindow.webContents.send('project-disconnected', eventData);
                    }
                    return;
                }
            } catch (e) {
                safeLog(`🌐 Bridge message parse error: ${e.message}`, true);
            }
        });

        remoteBridgeSocket.on('close', () => {
            // disconnectRemoteBridge() clears the socket as it closes it (and
            // its IPC caller restarts the backend), and a newer connect
            // replaces it: either way this close is stale.
            if (remoteBridgeSocket !== sock) return;
            safeLog('🌐 Remote bridge disconnected — resetting to local mode');
            remoteBridgeSocket = null;
            remoteBridgeMode = false;
            // Clear pending requests
            for (const [id, pending] of remotePendingRequests) {
                clearTimeout(pending.timeout);
                pending.reject({ status: 'error', message: 'Bridge disconnected' });
            }
            remotePendingRequests.clear();
            // Only a session that was up has anything to tear down in the UI;
            // a failed connect is reported by the rejected promise instead.
            if (connected && mainWindow && !mainWindow.isDestroyed()) {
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
                // The close handler restores local mode and the backend.
                try { sock.close(); } catch (e) {}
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
        // Reconnect path — same rule as the initial join: the token goes on
        // every shape, not just the bridgeId one.
        const joinMsg = {
            type: 'join',
            name: params.operatorName || 'Remote Operator',
            token: params.token || '',
        };
        if (params.joinCode) joinMsg.joinCode = params.joinCode;
        else if (params.persistentId) joinMsg.persistentId = params.persistentId;
        else if (params.bridgeId) joinMsg.bridgeId = params.bridgeId;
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
                forwardBackendEvent(eventType, eventData, msg.timestamp);
                if (eventType === 'DEVICE_STATUS') {
                    mainWindow.webContents.send('device-status-update', eventData);
                } else if (eventType === 'PROJECT_CONNECTED') {
                    mainWindow.webContents.send('project-connected', eventData);
                } else if (eventType === 'PROJECT_DISCONNECTED') {
                    mainWindow.webContents.send('project-disconnected', eventData);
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
        stopBackendEventStream(); // events now arrive over the relay WS

        // Stop local Python if running
        if (pythonProcess) {
            try { pythonProcess.kill('SIGTERM'); } catch (e) {}
            pythonProcess = null;
        }
        if (zmqSocket) {
            try { zmqSocket.close(); } catch (e) {}
            zmqSocket = null;
        }

        // Ensure the URL ends with /operate
        const wsUrl = relayUrl.replace(/\/$/, '') + '/operate';
        safeLog(`🔗 Connecting to relay as operator: ${wsUrl}`);
        remoteBridgeSocket = new WebSocket(wsUrl);

        let joined = false;

        remoteBridgeSocket.on('open', () => {
            safeLog('🔗 WebSocket connected to relay, sending join...');
            // The relay secret is REQUIRED on every join shape — join code,
            // persistent ID and bridge ID alike. It used to be sent only on the
            // bridgeId path, which is exactly why an anonymous client could
            // join a church's rig with nothing but a persistent ID.
            const joinMsg = {
                type: 'join',
                name: operatorName || 'Remote Operator',
                token: token || '',
            };
            // Then say WHICH bridge: by code, persistent ID, or bridge ID.
            if (joinCode) {
                joinMsg.joinCode = joinCode;
            } else if (persistentId) {
                joinMsg.persistentId = persistentId;
            } else {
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

                    forwardBackendEvent(eventType, eventData, msg.timestamp);
                    if (eventType === 'DEVICE_STATUS') {
                        mainWindow.webContents.send('device-status-update', eventData);
                    } else if (eventType === 'PROJECT_CONNECTED') {
                        mainWindow.webContents.send('project-connected', eventData);
                    } else if (eventType === 'PROJECT_DISCONNECTED') {
                        mainWindow.webContents.send('project-disconnected', eventData);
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
        const superseded = PaioCommandQueue.enqueue(requestQueue, {
            type, data, _id: id,
            resolve: (val) => { clearTimeout(timeout); resolve(val); },
            reject:  (val) => { clearTimeout(timeout); reject(val); }
        });
        // Overridden before reaching the camera, e.g. a stop jumped ahead of these moves
        superseded.forEach(r => r.resolve({ status: 'ok', superseded: true }));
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
                        // Forward GoStream status as gostream-status events so the
                        // renderer's gsState and status indicator stay in sync.
                        const gsDevices = statusResp.devices.gostream || {};
                        for (const [gsId, gsStatus] of Object.entries(gsDevices)) {
                            mainWindow.webContents.send('gostream-status', {
                                gs_id: gsId,
                                status: gsStatus.status,
                            });
                        }
                        const tcDevices = statusResp.devices.tricaster || {};
                        for (const [tcId, tcStatus] of Object.entries(tcDevices)) {
                            mainWindow.webContents.send('tricaster-status', {
                                tc_id: tcId,
                                status: tcStatus.status,
                            });
                        }
                    }
                } catch (e) {
                    // Non-critical — device status is also pushed via ZMQ PUB
                }

                // Poll relay status so the host UI stays current on
                // operator presence and join code without needing async
                // push events from the Python backend.
                try {
                    const relayResp = await sendToPython('QUERY_RELAY_STATUS', {});
                    if (relayResp && relayResp.status === 'ok' && mainWindow && !mainWindow.isDestroyed()) {
                        // Sync operator list into renderer
                        if (Array.isArray(relayResp.operators)) {
                            mainWindow.webContents.send('operator-list-sync', {
                                operators: relayResp.operators,
                            });
                        }
                        // Keep join code / connection indicator fresh
                        mainWindow.webContents.send('relay-bridge-status', {
                            connected: relayResp.connected !== false,
                            join_code: relayResp.join_code || null,
                        });
                    }
                } catch (e) {
                    // QUERY_RELAY_STATUS is best-effort; older backend versions
                    // may not support it and will return an error — that is fine.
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
        // The renderer is now responsive down to phone-ish widths (breakpoint
        // contract at the top of src/styles/workspace.css). The old
        // minWidth: 1200 was the only thing standing between the fixed grid
        // and a crushed layout — with the grid stacking at ≤720px / portrait,
        // the floor drops so the app can dock side-by-side or live on a
        // narrow secondary monitor. 420×560 keeps every control reachable.
        minWidth: 420,
        minHeight: 560,
        // Start hidden so the window isn't shown until the renderer is fully
        // painted. This prevents the GPU compositor initialisation race from
        // being visible — the user never sees the dark-before-bright frame.
        show: false,
        // Match the app's dark background so there's no white flash if the
        // window does become visible before the CSS is applied.
        backgroundColor: '#0a0c0f',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: false,
            preload: path.join(__dirname, 'src', 'preload.js'),
            devTools: !app.isPackaged,
        }
    });

    // Show the window only once the renderer has finished its first paint.
    // Without this, the window appears during GPU process init and the user
    // sees the dark-then-bright compositing artifact.
    mainWindow.once('ready-to-show', () => {
        mainWindow.show();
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

// Resolve an RTSP/RTMP camera URL to an HLS playlist served by the bundled
// go2rtc subprocess. The renderer hands us {stream_name, rtsp_url} and
// optional rtsp_user / rtsp_password; we forward to the Python backend,
// which lazy-spawns go2rtc and injects the credentials into the upstream URL.
ipcMain.handle('get-ptz-hls-url', async (event, { stream_name, rtsp_url, rtsp_user, rtsp_password }) => {
    try {
        const response = await sendToPython('GET_PTZ_HLS_URL', {
            stream_name,
            rtsp_url,
            rtsp_user: rtsp_user || '',
            rtsp_password: rtsp_password || '',
        });
        // In relay/operator mode the bridge returns an HLS URL that points to
        // its own localhost — unusable from a remote machine. Surface a clear
        // error so the PTZ card shows a legible message instead of failing silently.
        if (remoteBridgeMode && response?.hls_url &&
            (response.hls_url.includes('127.0.0.1') || response.hls_url.includes('localhost'))) {
            return { status: 'error', relay_viewport_unavailable: true,
                     message: 'PTZ preview is not available in remote mode — the video stream runs locally on the host machine.' };
        }
        return response;
    } catch (error) {
        if (error && error.status === 'error') return error;
        return { status: 'error', message: error?.message || String(error) };
    }
});

// ── GoStream IPC handlers ──────────────────────────────────────────────────

ipcMain.handle('gostream:connect', async (event, { ip, port, gsId }) => {
    try {
        return await sendToPython('GOSTREAM_CONNECT', { ip, port: port || 19010, gs_id: gsId || 'gostream1' });
    } catch (e) {
        return { status: 'error', message: e?.message || String(e) };
    }
});

ipcMain.handle('gostream:disconnect', async (event, { gsId } = {}) => {
    try {
        return await sendToPython('GOSTREAM_DISCONNECT', { gs_id: gsId || null });
    } catch (e) {
        return { status: 'error', message: e?.message || String(e) };
    }
});

ipcMain.handle('gostream:cut', async (event, { gsId } = {}) => {
    try {
        return await sendToPython('GOSTREAM_COMMAND', { gs_id: gsId || 'gostream1', command: 'cut' });
    } catch (e) {
        return { status: 'error', message: e?.message || String(e) };
    }
});

ipcMain.handle('gostream:auto', async (event, { gsId } = {}) => {
    try {
        return await sendToPython('GOSTREAM_COMMAND', { gs_id: gsId || 'gostream1', command: 'auto' });
    } catch (e) {
        return { status: 'error', message: e?.message || String(e) };
    }
});

ipcMain.handle('gostream:set-program', async (event, { gsId, input }) => {
    try {
        return await sendToPython('GOSTREAM_COMMAND', { gs_id: gsId || 'gostream1', command: 'program', input });
    } catch (e) {
        return { status: 'error', message: e?.message || String(e) };
    }
});

ipcMain.handle('gostream:set-preview', async (event, { gsId, input }) => {
    try {
        return await sendToPython('GOSTREAM_COMMAND', { gs_id: gsId || 'gostream1', command: 'preview', input });
    } catch (e) {
        return { status: 'error', message: e?.message || String(e) };
    }
});

// ── TriCaster IPC handlers ─────────────────────────────────────────────────

ipcMain.handle('tricaster:connect', async (event, { ip, port, tcId }) => {
    try {
        return await sendToPython('TRICASTER_CONNECT', { ip, port: port || 5952, tc_id: tcId || 'tricaster1' });
    } catch (e) {
        return { status: 'error', message: e?.message || String(e) };
    }
});

ipcMain.handle('tricaster:disconnect', async (event, { tcId } = {}) => {
    try {
        return await sendToPython('TRICASTER_DISCONNECT', { tc_id: tcId || null });
    } catch (e) {
        return { status: 'error', message: e?.message || String(e) };
    }
});

ipcMain.handle('tricaster:cut', async (event, { tcId } = {}) => {
    try {
        return await sendToPython('TRICASTER_COMMAND', { tc_id: tcId || 'tricaster1', command: 'cut' });
    } catch (e) {
        return { status: 'error', message: e?.message || String(e) };
    }
});

ipcMain.handle('tricaster:auto', async (event, { tcId } = {}) => {
    try {
        return await sendToPython('TRICASTER_COMMAND', { tc_id: tcId || 'tricaster1', command: 'auto' });
    } catch (e) {
        return { status: 'error', message: e?.message || String(e) };
    }
});

ipcMain.handle('tricaster:set-program', async (event, { tcId, input }) => {
    try {
        return await sendToPython('TRICASTER_COMMAND', { tc_id: tcId || 'tricaster1', command: 'program', input });
    } catch (e) {
        return { status: 'error', message: e?.message || String(e) };
    }
});

ipcMain.handle('tricaster:set-preview', async (event, { tcId, input }) => {
    try {
        return await sendToPython('TRICASTER_COMMAND', { tc_id: tcId || 'tricaster1', command: 'preview', input });
    } catch (e) {
        return { status: 'error', message: e?.message || String(e) };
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
        // The renderer no longer chooses the credential. It used to pass
        // RELAY.TOKEN — the shared secret read out of the preload — which is
        // exactly the thing Phase 1 is retiring. Ask for a session JWT here
        // instead; `auto` mode falls back to that same shared secret if the
        // mint fails, so a caller still passing one loses nothing.
        const credential = await relayCredential.getToken();
        const effective = credential.token || '';
        if (!effective) return { status: 'error', message: credential.reason || 'Relay authorization required' };
        safeLog(`🔗 relay operator auth: ${credential.mode}` +
            (credential.reason ? ` (${credential.reason})` : ''));
        const result = await connectRelayOperator(relayUrl, effective, bridgeId, operatorName, joinCode, persistentId);
        return result;
    } catch (error) {
        return { status: 'error', message: error.message || String(error) };
    }
});

// The credential the renderer should hand to START_RELAY_BRIDGE. Kept as an
// explicit round trip rather than a value injected at preload time (the way
// window.electronAPI.relayToken works for the shared secret) because a session
// token expires — a value captured once at window creation would be stale
// within fifteen minutes.
ipcMain.handle('relay:get-token', async () => {
    try {
        const credential = await relayCredential.getToken();
        return { status: 'ok', token: credential.token, mode: credential.mode, reason: credential.reason || null };
    } catch (error) {
        safeLog(`Relay token acquisition failed: ${error.message}`, true);
        return { status: 'error', token: '', mode: 'jwt', reason: 'Relay authorization unavailable' };
    }
});

// Diagnostics for the settings drawer and for support calls — "which auth path
// is this install actually on?" is the first question during the migration.
ipcMain.handle('relay:auth-status', async () => relayCredential.status());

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
        remotePendingRequests.set(id, { resolve, reject, timeout });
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

// ── PTZ preset thumbnails (on-disk storage) ────────────────────────────
// Stored under userData/preset-thumbs/<slug(profile)>/<cameraId>/. Paths
// returned to the renderer are RELATIVE to the thumbs root; renderer turns
// them into file:// URLs via get-thumb-base-url.
const _thumbsRoot = () => path.join(app.getPath('userData'), 'preset-thumbs');
const _slug = (s) => String(s || 'default').replace(/[^a-z0-9_-]+/gi, '_').slice(0, 80);

// Resolve a renderer-supplied relative thumb path against the thumbs root and
// guarantee it cannot escape that root. A compromised renderer could otherwise
// pass `../../etc/passwd` (read) or `../../../some-dir` (recursive delete).
// Returns the safe absolute path, or throws. Used by every thumb handler so the
// write/load/delete paths can't drift apart.
const sanitizeRelPath = (relPath) => {
    if (typeof relPath !== 'string' || !relPath) {
        throw new Error('path required');
    }
    // Normalize Windows separators so `..` / absolute checks catch `\\..\\` too.
    const norm = relPath.replace(/\\/g, '/');
    if (path.posix.isAbsolute(norm) || path.win32.isAbsolute(relPath)) {
        throw new Error('absolute path rejected');
    }
    if (norm.split('/').some((seg) => seg === '..')) {
        throw new Error('parent traversal rejected');
    }
    const root = _thumbsRoot();
    const abs = path.resolve(root, norm);
    // Re-verify post-resolution: defends against any encoded/normalized
    // traversal that slipped past the textual checks above.
    const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
    if (abs !== root && !abs.startsWith(rootWithSep)) {
        throw new Error('path escapes thumbs root');
    }
    return abs;
};

// Smoke checks (run with PAIO_THUMB_PATH_SELFTEST=1):
//   sanitizeRelPath('../../etc/passwd')          -> throws (parent traversal)
//   sanitizeRelPath('/etc/passwd')               -> throws (absolute)
//   sanitizeRelPath('..\\..\\secret')            -> throws (backslash traversal)
//   sanitizeRelPath('foo/../../bar')             -> throws (embedded ..)
//   sanitizeRelPath('profile/cam/still_0.jpeg')  -> <thumbsRoot>/profile/cam/still_0.jpeg
if (process.env.PAIO_THUMB_PATH_SELFTEST === '1') {
    const mustThrow = (p) => { try { sanitizeRelPath(p); return false; } catch (_) { return true; } };
    const ok = [
        mustThrow('../../etc/passwd'),
        mustThrow('/etc/passwd'),
        mustThrow('..\\..\\secret'),
        mustThrow('foo/../../bar'),
        mustThrow(''),
        !mustThrow('profile/cam/still_0.jpeg'),
        !mustThrow('profile/cam/anim_0'),
    ].every(Boolean);
    safeLog(`[thumb-path] self-test ${ok ? 'passed' : 'FAILED'}`);
}

ipcMain.handle('preset-thumb-base-url', async () => {
    // file:// URL that the renderer prepends to relative thumb paths.
    return 'file://' + _thumbsRoot().replace(/\\/g, '/') + '/';
});

ipcMain.handle('preset-thumb-save', async (event, args) => {
    try {
        const { profileName, cameraId, slot, kind, dataUrl, frames, fps } = args || {};
        if (!cameraId || slot == null) return { status: 'error', message: 'cameraId+slot required' };
        // Components are slugged (no dots/slashes), but route through the shared
        // sanitizer so write/load/delete all resolve paths the same way.
        const dir = sanitizeRelPath(path.posix.join(_slug(profileName), _slug(cameraId)));
        fs.mkdirSync(dir, { recursive: true });
        const decode = (u) => {
            const m = /^data:image\/[a-z]+;base64,(.+)$/i.exec(u || '');
            return m ? Buffer.from(m[1], 'base64') : null;
        };
        if (kind === 'still') {
            const buf = decode(dataUrl);
            if (!buf) return { status: 'error', message: 'invalid dataUrl' };
            const file = path.join(dir, `still_${slot}.jpeg`);
            fs.writeFileSync(file, buf);
            const rel = path.posix.join(_slug(profileName), _slug(cameraId), `still_${slot}.jpeg`);
            return { status: 'ok', path: rel, mtime: Date.now() };
        }
        if (kind === 'anim-frames') {
            if (!Array.isArray(frames) || !frames.length) return { status: 'error', message: 'frames required' };
            // Each anim slot lives in its own subdir; we wipe and rewrite on save
            // so re-recording cleanly replaces the prior frame set.
            const animDir = path.join(dir, `anim_${slot}`);
            try { fs.rmSync(animDir, { recursive: true, force: true }); } catch (_) {}
            fs.mkdirSync(animDir, { recursive: true });
            const written = [];
            for (let i = 0; i < frames.length; i++) {
                const buf = decode(frames[i]);
                if (!buf) continue;
                const name = `frame_${String(i).padStart(3, '0')}.jpeg`;
                fs.writeFileSync(path.join(animDir, name), buf);
                written.push(name);
            }
            const manifest = { fps: fps || 8, frames: written, captured: new Date().toISOString() };
            fs.writeFileSync(path.join(animDir, 'manifest.json'), JSON.stringify(manifest));
            const rel = path.posix.join(_slug(profileName), _slug(cameraId), `anim_${slot}`);
            return { status: 'ok', path: rel, mtime: Date.now(), frames: written.length };
        }
        return { status: 'error', message: `unknown kind ${kind}` };
    } catch (err) {
        return { status: 'error', message: err.message };
    }
});

ipcMain.handle('preset-thumb-load-anim', async (event, { path: relPath }) => {
    // Resolves an anim path to its manifest so the renderer can build the
    // frame URL list. Stills are loaded directly via <img src=file://...>.
    try {
        if (!relPath) return { status: 'error', message: 'path required' };
        const animDir = sanitizeRelPath(relPath);
        const manifestFile = path.join(animDir, 'manifest.json');
        if (!fs.existsSync(manifestFile)) return { status: 'error', message: 'manifest missing' };
        const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
        return { status: 'ok', fps: manifest.fps || 8, frames: manifest.frames || [] };
    } catch (err) {
        return { status: 'error', message: err.message };
    }
});

ipcMain.handle('preset-thumb-delete', async (event, { path: relPath }) => {
    try {
        if (!relPath) return { status: 'ok' };
        const abs = sanitizeRelPath(relPath);
        // rmSync handles both files (stills) and directories (anim).
        try { fs.rmSync(abs, { recursive: true, force: true }); } catch (_) {}
        return { status: 'ok' };
    } catch (err) {
        return { status: 'error', message: err.message };
    }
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

// Direct bridge settings. The token goes to the renderer only for display in
// Settings, where the operator copies it to the remote machine.
function directBridgeStatus() {
    const { enabled, token } = directBridgeSettings().get();
    return {
        status: 'ok',
        enabled,
        token,
        port: DirectBridgeSettings.PORT,
        tailnetAddresses: DirectBridgeSettings.tailnetAddresses(require('os').networkInterfaces()),
    };
}

function restartLocalBackendForBridge() {
    if (remoteBridgeMode) return; // this machine is a remote operator; no local backend to restart
    pythonRestartAttempts = 0;
    if (pythonProcess) {
        try { pythonProcess.kill(); } catch (e) {}
    }
    setTimeout(() => startPythonBackend(), 500);
}

ipcMain.handle('direct-bridge:get', async () => {
    try { return directBridgeStatus(); }
    catch (e) { return { status: 'error', message: e.message }; }
});

ipcMain.handle('direct-bridge:set-enabled', async (_event, enabled) => {
    try {
        const before = directBridgeSettings().get().enabled;
        directBridgeSettings().setEnabled(enabled === true);
        if (before !== (enabled === true)) restartLocalBackendForBridge();
        return directBridgeStatus();
    } catch (e) { return { status: 'error', message: e.message }; }
});

ipcMain.handle('direct-bridge:regenerate-token', async () => {
    try {
        const { enabled } = directBridgeSettings().regenerateToken();
        if (enabled) restartLocalBackendForBridge();
        return directBridgeStatus();
    } catch (e) { return { status: 'error', message: e.message }; }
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

// Force sRGB color profile so Chromium doesn't spend the first few seconds
// negotiating the display's ICC / P3 / EDR profile and producing the
// dark-then-snap-to-bright jump that looks like an SDR→HDR transition.
// Must be called before app.whenReady().
app.commandLine.appendSwitch('force-color-profile', 'srgb');
// Prevent macOS from activating EDR (Extended Dynamic Range) for the Metal
// compositor layer. On Apple Silicon, Chromium 120+ uses a CAMetalLayer for
// GPU compositing; when it initialises, macOS EDR can boost the window's peak
// brightness, making all content jump brighter once the GPU process is ready.
// Disabling the CoreAnimation renderer falls back to an IOSurface path that
// does not trigger EDR. Must be called before app.whenReady().
app.commandLine.appendSwitch('disable-features', 'CoreAnimationRenderer');

// ─── macOS 27 Local Network permission trigger ─────────────────────────────
// macOS 27 (Golden Gate) hard-enforces Local Network access and only surfaces
// the permission prompt — and adds the app to Settings > Privacy & Security >
// Local Network — once the app *actively* performs a recognized LAN operation.
// Declaring NSLocalNetworkUsageDescription / NSBonjourServices in Info.plist
// (shipped in v1.4.20-beta.1) is necessary but NOT sufficient: nothing in the
// app's own code path initiated an mDNS/Bonjour browse, so macOS never had a
// trigger to detect and never prompted. This kicks off a Bonjour browse via
// the always-present `dns-sd` system binary plus a raw mDNS multicast join,
// both of which macOS 27 recognizes as canonical LAN access. Everything is
// best-effort and fully wrapped so a failure can never crash startup.
function triggerLocalNetworkPermission() {
    if (process.platform !== 'darwin') return;
    try {
        // Bonjour service browse via the system `dns-sd` binary (no new dep).
        // Enumerating _services._dns-sd._udp asks the OS to browse every
        // advertised service type on the local link — a textbook LAN op.
        const dnssd = spawn('dns-sd', ['-B', '_services._dns-sd._udp', 'local'], {
            detached: false,
            stdio: 'ignore',
        });
        dnssd.on('error', () => {}); // dns-sd missing/blocked — ignore
        setTimeout(() => { try { dnssd.kill(); } catch {} }, 3000);
    } catch {}

    try {
        // Raw mDNS multicast join (224.0.0.251) — a second well-recognized
        // LAN trigger, independent of dns-sd.
        const dgram = require('dgram');
        const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        sock.on('error', () => { try { sock.close(); } catch {} });
        sock.bind(0, () => {
            try { sock.addMembership('224.0.0.251'); } catch {} // mDNS group
            setTimeout(() => { try { sock.close(); } catch {} }, 2000);
        });
    } catch {}

    console.log('[lan-permission] Bonjour + mDNS multicast browse initiated (v1.4.20-beta.2)');
}

// App lifecycle
app.whenReady().then(() => {
    console.log('🚀 Electron app starting...');

    // Fire the macOS 27 Local Network permission trigger FIRST — before any
    // window creation and before the Python backend spawn — so the user is
    // prompted immediately on launch. See triggerLocalNetworkPermission().
    triggerLocalNetworkPermission();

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
                ...(!app.isPackaged ? [{ role: 'toggleDevTools' }] : []),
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

    startPythonBackend();
    createWindow();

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
                    mainWindow.webContents.send('update-error', PaioUpdates.failure(err, app.getVersion()));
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

    const { isNewerVersion } = PaioUpdates;

    // IPC: manual check for updates (from menu or renderer)
    ipcMain.handle('check-for-updates', async () => {
        const currentVersion = app.getVersion();

        // Packaged: use electron-updater if available
        if (appAutoUpdater) {
            try {
                const result = await appAutoUpdater.checkForUpdates();
                const latestVersion = result?.updateInfo?.version;
                if (!PaioUpdates.parseVersion(latestVersion)) throw new Error('Missing update version');
                if (latestVersion && isNewerVersion(latestVersion, currentVersion)) {
                    return { status: 'update-available', version: latestVersion, currentVersion };
                }
                return { status: 'up-to-date', currentVersion };
            } catch (e) {
                safeLog(`⚠️ electron-updater check failed: ${e.message}`);
                return { ...PaioUpdates.failure(e, currentVersion), currentVersion };
            }
        }

        // Fallback: check the update server for latest.yml / latest-mac.yml
        try {
            const https = require('https');
            const ymlFile = PaioUpdates.feedName(currentVersion, process.platform);
            const latestVersion = await new Promise((resolve, reject) => {
                const req = https.get(`https://updates.productionaio.com/${ymlFile}`, (res) => {
                    let data = '';
                    res.on('data', chunk => data += chunk);
                    res.on('end', () => {
                        try {
                            if (res.statusCode !== 200) {
                                reject(Object.assign(new Error(`${ymlFile}: HTTP ${res.statusCode}`), { statusCode: res.statusCode }));
                                return;
                            }
                            // Parse version from YAML (simple regex — avoids yaml dependency)
                            const match = data.match(/^version:\s*(.+)$/m);
                            const version = match?.[1].trim().replace(/^['"]|['"]$/g, '');
                            if (!PaioUpdates.parseVersion(version)) throw new Error('Invalid update feed version');
                            resolve(version);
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
            return { ...PaioUpdates.failure(e, currentVersion), currentVersion };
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
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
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

    stopBackendEventStream();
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

    // Kill any orphaned go2rtc on port 1984 (may survive a crash)
    if (process.platform !== 'win32') {
        try {
            const { execSync } = require('child_process');
            const pids = execSync('lsof -ti:1984 2>/dev/null || true').toString().trim();
            if (pids) pids.split('\n').forEach(pid => { try { process.kill(parseInt(pid), 'SIGTERM'); } catch (e) {} });
        } catch (e) {}
    }
});

