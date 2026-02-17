const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const zmq = require('zeromq');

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

// Safe logging function that handles EPIPE errors (module-level so all functions can use it)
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
};

// Kill zombie Python processes holding our ports (best-effort, macOS/Linux)
function killZombiePython() {
    try {
        const { execSync } = require('child_process');
        if (process.platform === 'darwin' || process.platform === 'linux') {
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
    // In production builds, py_backend is in resources, otherwise it's in the project root
    const isPackaged = app.isPackaged;
    const pyBackendDir = isPackaged
        ? path.join(process.resourcesPath, 'py_backend')
        : path.join(__dirname, 'py_backend');

    // Use virtual environment Python if it exists, otherwise fall back to system Python
    const venvPython = process.platform === 'win32'
        ? path.join(pyBackendDir, 'venv', 'Scripts', 'python.exe')
        : path.join(pyBackendDir, 'venv', 'bin', 'python3');

    const systemPython = process.platform === 'win32' ? 'python' : 'python3';
    const pythonPath = fs.existsSync(venvPython) ? venvPython : systemPython;

    const scriptPath = path.join(pyBackendDir, 'main.py');

    // Kill any zombie Python backend from a previous run
    killZombiePython();

    pythonProcess = spawn(pythonPath, ['-u', scriptPath], {
        cwd: pyBackendDir,
        stdio: ['ignore', 'pipe', 'pipe']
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

    pythonProcess.on('close', (code) => {
        safeLog(`Python process exited with code ${code}`);
        zmqConnected = false;
        if (code !== 0 && code !== null) {
            safeLog('Python backend crashed. Attempting to restart...', true);
            restartPythonBackend();
        } else {
            // Normal exit, reset restart counter
            pythonRestartAttempts = 0;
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
                            if (data.type === 'AUDIO_METER') {
                                // Forward meter update to renderer process
                                mainWindow.webContents.send('audio-meter-update', data.data);
                            } else if (data.type === 'FADER_POSITION') {
                                // Forward fader position update
                                mainWindow.webContents.send('fader-position-update', data.data);
                            } else if (data.type === 'CHANNEL_NAME') {
                                // Forward channel name update
                                mainWindow.webContents.send('channel-name-update', data.data);
                            } else if (data.type === 'DEVICE_STATUS') {
                                // Forward device status update (connection state changes)
                                mainWindow.webContents.send('device-status-update', data.data);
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

async function sendToPython(type, data) {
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
    const maxRetries = 3;
    let retries = 0;

    while (retries < maxRetries) {
        try {
            if (!zmqSocket) {
                throw new Error('ZMQ socket not initialized');
            }

            await zmqSocket.send(JSON.stringify({ type: request.type, data: request.data }));
            const [result] = await zmqSocket.receive();
            const response = JSON.parse(result.toString());
            request.resolve(response);
            break; // Success, exit retry loop
        } catch (error) {
            retries++;
            console.error(`Error communicating with Python backend (attempt ${retries}/${maxRetries}):`, error);
            
            if (retries >= maxRetries) {
                // All retries failed
                request.reject({ status: 'error', message: error.message || 'Backend communication failed' });
            } else {
                // Wait before retry (exponential backoff)
                await new Promise(resolve => setTimeout(resolve, 100 * Math.pow(2, retries - 1)));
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

// Get network interfaces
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

// 5. Keyboard Shortcuts
app.on('ready', () => {
    // Register global shortcuts
    const { globalShortcut } = require('electron');
    
    // Register shortcuts (will be handled by renderer process)
    // Global shortcuts can be registered here if needed
});

// App lifecycle
app.whenReady().then(() => {
    console.log('🚀 Electron app starting...');
    startPythonBackend();
    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

app.on('will-quit', () => {
    console.log('🛑 Shutting down...');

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
        // Send SIGTERM first, then SIGKILL after 1s if still alive
        try {
            pythonProcess.kill('SIGTERM');
            setTimeout(() => {
                try { pythonProcess.kill('SIGKILL'); } catch (e) {}
            }, 1000);
        } catch (e) {}
    }
});
