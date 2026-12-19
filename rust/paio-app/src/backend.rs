//! Python backend sidecar: spawn, crash-restart with backoff, the serial ZMQ
//! REQ queue, health polling and the local SSE event stream. Port of the
//! matching parts of the old Electron `main.js`; the wire protocol to
//! `py_backend/main.py` is unchanged.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::process::{ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};
use tauri::async_runtime::{self, JoinHandle};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{oneshot, Notify};
use zeromq::{ReqSocket, Socket, SocketOptions, SocketRecv, SocketSend, ZmqMessage};

use crate::command_queue::{self, Command};
use crate::logging::{error as log_err, log};
use crate::{platform, AppState};

const DEFAULT_PORT: u16 = 5555;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const RECV_TIMEOUT: Duration = Duration::from_secs(10);
const PORT_SIGNAL_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_RESTARTS: u32 = 5;
const RESTART_BASE_MS: u64 = 3000;
const HEALTH_INTERVAL: Duration = Duration::from_secs(10);
const HEALTH_MAX_FAILURES: u32 = 3;
const EVENT_URL: &str = "http://127.0.0.1:8080/api/events";

struct Pending {
    kind: String,
    data: Value,
    id: u64,
    tx: oneshot::Sender<Result<Value, String>>,
}

impl Command for Pending {
    fn kind(&self) -> &str {
        &self.kind
    }
    fn data(&self) -> &Value {
        &self.data
    }
}

#[derive(Default)]
struct Inner {
    /// Bumped on every start and stop, so handlers of an old process go quiet.
    generation: u64,
    pid: Option<u32>,
    /// Set once the port is known; the "ZMQ socket exists" of the JS original.
    port: Option<u16>,
    /// Bumped to make the worker drop and redial its socket.
    sock_gen: u64,
    restart_attempts: u32,
    health_failures: u32,
    tasks: Vec<JoinHandle<()>>,
}

#[derive(Default)]
pub struct Backend {
    inner: Mutex<Inner>,
    queue: Mutex<VecDeque<Pending>>,
    wake: Notify,
    busy: AtomicBool,
    next_id: AtomicU64,
}

impl Backend {
    pub fn is_running(&self) -> bool {
        self.inner.lock().unwrap().pid.is_some()
    }
    pub fn is_connected(&self) -> bool {
        self.inner.lock().unwrap().port.is_some()
    }
}

fn state(app: &AppHandle) -> tauri::State<'_, AppState> {
    app.state::<AppState>()
}

fn emit(app: &AppHandle, channel: &str, payload: Value) {
    let _ = app.emit(channel, payload);
}

// ─────────────────────────────── request path ───────────────────────────────

/// Send a command and wait for the reply. `Err` is a transport failure
/// (timeout, socket trouble); a backend-level error comes back as `Ok`.
pub async fn send_raw(app: &AppHandle, kind: &str, data: Value) -> Result<Value, String> {
    let st = state(app);
    if st.remote.is_active() {
        return crate::remote::send(app, kind, data).await;
    }
    let be = &st.backend;
    if !be.is_connected() {
        return Ok(json!({"status": "error", "message": "Backend not ready"}));
    }
    let id = be.next_id.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    let superseded = {
        let mut q = be.queue.lock().unwrap();
        command_queue::enqueue(
            &mut q,
            Pending {
                kind: kind.to_string(),
                data,
                id,
                tx,
            },
        )
    };
    // Overridden before reaching the camera, e.g. a stop jumped ahead of these moves.
    for s in superseded {
        let _ = s.tx.send(Ok(json!({"status": "ok", "superseded": true})));
    }
    be.wake.notify_one();
    match tokio::time::timeout(REQUEST_TIMEOUT, rx).await {
        Ok(Ok(r)) => r,
        Ok(Err(_)) => Err("Backend communication failed".into()),
        Err(_) => {
            be.queue.lock().unwrap().retain(|p| p.id != id);
            Err("Backend request timed out (15s). Is the Python backend running?".into())
        }
    }
}

/// `send_raw` with transport failures folded into `{status:'error'}`, which is
/// what every IPC handler hands back to the renderer (never a rejection).
pub async fn send(app: &AppHandle, kind: &str, data: Value) -> Value {
    match send_raw(app, kind, data).await {
        Ok(v) => v,
        Err(message) => json!({"status": "error", "message": message}),
    }
}

/// The one task that owns the REQ socket. Python answers one request at a
/// time, so requests go out strictly one after another.
pub fn spawn_worker(app: AppHandle) {
    async_runtime::spawn(async move {
        let mut sock: Option<(ReqSocket, u64, u16)> = None;
        loop {
            let req = next_request(&app).await;
            let st = state(&app);
            let be = &st.backend;
            be.busy.store(true, Ordering::SeqCst);
            let target = {
                let i = be.inner.lock().unwrap();
                i.port.map(|p| (p, i.sock_gen))
            };
            let result = match target {
                None => Err("ZMQ socket not initialized".to_string()),
                Some((port, g)) => {
                    let current = matches!(&sock, Some((_, sg, sp)) if *sg == g && *sp == port);
                    if !current {
                        sock = None;
                        match connect(port).await {
                            Ok(s) => sock = Some((s, g, port)),
                            Err(e) => {
                                log_err(&format!("❌ Failed to connect ZMQ to port {port}: {e}"))
                            }
                        }
                    }
                    match sock.as_mut() {
                        None => Err("Backend communication failed".to_string()),
                        Some((s, _, _)) => {
                            let r = exchange(s, &req).await;
                            if let Err(e) = &r {
                                // A REQ socket stuck mid-exchange can't send again;
                                // the only safe recovery is a fresh socket.
                                log_err(&format!("Error communicating with Python backend: {e}"));
                                sock = None;
                            }
                            r
                        }
                    }
                }
            };
            let _ = req.tx.send(result);
            be.busy.store(false, Ordering::SeqCst);
        }
    });
}

async fn next_request(app: &AppHandle) -> Pending {
    let st = state(app);
    let be = &st.backend;
    loop {
        let woken = be.wake.notified();
        if let Some(r) = be.queue.lock().unwrap().pop_front() {
            return r;
        }
        woken.await;
    }
}

async fn connect(port: u16) -> Result<ReqSocket, String> {
    let mut opts = SocketOptions::default();
    opts.connect_timeout(Duration::from_secs(3));
    let mut s = ReqSocket::with_options(opts);
    s.connect(&format!("tcp://127.0.0.1:{port}"))
        .await
        .map_err(|e| e.to_string())?;
    Ok(s)
}

async fn exchange(s: &mut ReqSocket, req: &Pending) -> Result<Value, String> {
    // JSON.stringify drops an undefined `data`, so a missing one is omitted.
    let mut body = Map::new();
    body.insert("type".into(), Value::String(req.kind.clone()));
    if !req.data.is_null() {
        body.insert("data".into(), req.data.clone());
    }
    s.send(ZmqMessage::from(Value::Object(body).to_string()))
        .await
        .map_err(|e| e.to_string())?;
    let reply = tokio::time::timeout(RECV_TIMEOUT, s.recv())
        .await
        .map_err(|_| "ZMQ receive timed out (10s)".to_string())?
        .map_err(|e| e.to_string())?;
    let frame = reply.get(0).ok_or("empty reply from backend")?;
    serde_json::from_slice(frame).map_err(|e| e.to_string())
}

// ─────────────────────────────── process lifecycle ───────────────────────────────

struct Launch {
    program: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    packaged: bool,
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn resolve_launch(app: &AppHandle) -> Result<Launch, String> {
    if cfg!(debug_assertions) {
        // Dev: explicit PYTHON override → repo-root venvs → legacy backend venv
        // → system python. A spawned interpreter does not inherit the shell's
        // activated venv, so point at the venv's interpreter explicitly.
        let root = repo_root();
        let (bin, exe, system) = if cfg!(windows) {
            ("Scripts", "python.exe", "python")
        } else {
            ("bin", "python3", "python3")
        };
        let py_dir = root.join("py_backend");
        let candidates = [
            std::env::var_os("PYTHON").map(PathBuf::from),
            Some(root.join(".venv-dev").join(bin).join(exe)),
            Some(root.join(".venv").join(bin).join(exe)),
            Some(py_dir.join("venv").join(bin).join(exe)),
        ];
        let program = candidates
            .into_iter()
            .flatten()
            .find(|p| p.exists())
            .unwrap_or_else(|| PathBuf::from(system));
        log(&format!("🐍 Using Python: {}", program.display()));
        return Ok(Launch {
            program,
            args: vec![
                "-u".into(),
                py_dir.join("main.py").to_string_lossy().into_owned(),
            ],
            cwd: py_dir,
            packaged: false,
        });
    }

    let resources = app.path().resource_dir().map_err(|e| e.to_string())?;
    let dist = resources.join("py_backend_dist").join("paio-backend");
    let binary = dist.join(if cfg!(windows) {
        "paio-backend.exe"
    } else {
        "paio-backend"
    });
    log(&format!("🐍 Looking for backend at: {}", binary.display()));
    let meta = std::fs::metadata(&binary)
        .map_err(|_| format!("Backend binary missing: {}", binary.display()))?;
    log(&format!(
        "🐍 Backend binary size: {:.1} MB",
        meta.len() as f64 / 1024.0 / 1024.0
    ));
    if meta.len() < 1000 {
        return Err("Backend may have been quarantined by antivirus. Add an exclusion for the app folder in Windows Security.".into());
    }
    #[cfg(unix)]
    {
        // DMG extraction can strip the execute bit.
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755));
    }
    let config_dir = state(app).user_data.to_string_lossy().into_owned();
    Ok(Launch {
        program: binary,
        args: vec!["--config-dir".into(), config_dir],
        cwd: dist,
        packaged: true,
    })
}

/// Start (or restart) the local backend. Returns immediately.
pub fn start(app: &AppHandle) {
    let app = app.clone();
    async_runtime::spawn(async move { start_inner(app).await });
}

async fn start_inner(app: AppHandle) {
    if state(&app).quitting.load(Ordering::SeqCst) {
        return;
    }
    async_runtime::spawn_blocking(platform::kill_zombie_backend)
        .await
        .ok();
    log(&format!(
        "🐍 Backend startup — platform: {}, packaged: {}",
        std::env::consts::OS,
        !cfg!(debug_assertions)
    ));

    let launch = match resolve_launch(&app) {
        Ok(l) => l,
        Err(message) => {
            log_err(&format!("❌ FATAL: {message}"));
            emit(
                &app,
                "backend-error",
                json!({"message": message, "fatal": true}),
            );
            return;
        }
    };
    log(&format!(
        "🐍 Launching backend: {} {}",
        launch.program.display(),
        launch.args.join(" ")
    ));

    let mut cmd = tokio::process::Command::new(&launch.program);
    cmd.args(&launch.args)
        .current_dir(&launch.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if launch.packaged {
        cmd.env("PYTHONUNBUFFERED", "1")
            .env("PYTHONDONTWRITEBYTECODE", "1")
            .env("PYTHONUTF8", "1");
        if let Ok(res) = app.path().resource_dir() {
            cmd.env("PAIO_RESOURCES_PATH", res);
        }
    }
    // Booth hosting (off by default): `--bridge` plus PAIO_BRIDGE_TOKEN.
    let (bridge_args, bridge_env) =
        crate::direct_bridge::Settings::new(&state(&app).user_data).backend_launch();
    cmd.args(&bridge_args).envs(bridge_env);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flash

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let hint = match e.kind() {
                std::io::ErrorKind::PermissionDenied => " — try running as Administrator",
                std::io::ErrorKind::NotFound => " — binary not found",
                _ => "",
            };
            log_err(&format!("❌ Python process error: {e}"));
            emit(
                &app,
                "backend-error",
                json!({"message": format!("Backend failed: {e}{hint}"), "fatal": true}),
            );
            return;
        }
    };
    let Some(pid) = child.id() else {
        log_err("❌ Python process failed to start (no PID)");
        emit(
            &app,
            "backend-error",
            json!({"message": "Python backend failed to start. Check antivirus settings.", "fatal": true}),
        );
        return;
    };
    log(&format!("🐍 Python process started with PID: {pid}"));

    let gen = {
        let st = state(&app);
        let mut i = st.backend.inner.lock().unwrap();
        for t in i.tasks.drain(..) {
            t.abort();
        }
        i.generation += 1;
        i.pid = Some(pid);
        i.port = None;
        i.sock_gen += 1;
        i.generation
    };

    if let Some(out) = child.stdout.take() {
        let app = app.clone();
        async_runtime::spawn(async move {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                log(&format!("Python Output: {line}"));
                if let Some(port) = parse_port_signal(&line) {
                    on_port(&app, gen, port, false);
                }
            }
        });
    }
    if let Some(err) = child.stderr.take() {
        async_runtime::spawn(async move {
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                log_err(&format!("Python Error: {line}"));
            }
        });
    }
    {
        // No port signal after 5s: assume the default.
        let app = app.clone();
        async_runtime::spawn(async move {
            tokio::time::sleep(PORT_SIGNAL_TIMEOUT).await;
            on_port(&app, gen, DEFAULT_PORT, true);
        });
    }
    async_runtime::spawn(async move {
        let status = child.wait().await;
        on_exit(&app, gen, status.ok());
    });
}

/// `__ZMQ_PORT__:5555` (or 5557 when Python fell back).
pub fn parse_port_signal(line: &str) -> Option<u16> {
    let rest = &line[line.find("__ZMQ_PORT__:")? + "__ZMQ_PORT__:".len()..];
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

fn on_port(app: &AppHandle, gen: u64, port: u16, fallback: bool) {
    let st = state(app);
    let mut i = st.backend.inner.lock().unwrap();
    if i.generation != gen || i.port.is_some() || i.pid.is_none() {
        return;
    }
    if fallback {
        log("⚠️  No port signal from Python after 5s, defaulting to 5555");
    } else {
        log(&format!("🔌 Python backend is on ZMQ port {port}"));
    }
    i.port = Some(port);
    i.sock_gen += 1;
    i.restart_attempts = 0;
    i.health_failures = 0;
    let health = async_runtime::spawn(health_loop(app.clone()));
    let events = async_runtime::spawn(event_stream(app.clone()));
    i.tasks.push(health);
    i.tasks.push(events);
}

fn on_exit(app: &AppHandle, gen: u64, status: Option<ExitStatus>) {
    let st = state(app);
    let quitting = st.quitting.load(Ordering::SeqCst);
    let mut i = st.backend.inner.lock().unwrap();
    let desc = status
        .map(|s| s.to_string())
        .unwrap_or_else(|| "unknown status".into());
    log(&format!("Python process exited ({desc})"));
    if i.generation != gen {
        return; // we stopped it on purpose, or a newer process replaced it
    }
    i.pid = None;
    let clean = quitting || status.is_some_and(|s| s.success() || is_sigterm(&s));
    if clean {
        i.restart_attempts = 0;
        return;
    }
    log_err("Python backend crashed. Attempting to restart...");
    if i.restart_attempts >= MAX_RESTARTS {
        log_err(&format!("❌ Python backend failed to start after {MAX_RESTARTS} attempts. Please check the logs."));
        drop(i);
        emit(
            app,
            "backend-error",
            json!({"message": "Python backend failed to start. Please check the logs.", "fatal": true}),
        );
        return;
    }
    i.restart_attempts += 1;
    let attempt = i.restart_attempts;
    let delay = RESTART_BASE_MS * 2u64.pow(attempt - 1);
    log(&format!(
        "🔄 Restarting Python backend (attempt {attempt}/{MAX_RESTARTS}) in {delay}ms..."
    ));
    let app = app.clone();
    async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(delay)).await;
        let st = state(&app);
        if st.remote.is_active() || st.quitting.load(Ordering::SeqCst) || st.backend.is_running() {
            return;
        }
        {
            let mut i = st.backend.inner.lock().unwrap();
            i.port = None;
            i.sock_gen += 1;
        }
        start(&app);
    });
}

#[cfg(unix)]
fn is_sigterm(s: &ExitStatus) -> bool {
    use std::os::unix::process::ExitStatusExt;
    s.signal() == Some(libc::SIGTERM) || s.code() == Some(143)
}

#[cfg(not(unix))]
fn is_sigterm(_: &ExitStatus) -> bool {
    false
}

/// Stop the local backend on purpose (remote mode, manual restart, quit).
/// Returns the pid that was signalled.
pub fn stop(app: &AppHandle) -> Option<u32> {
    let st = state(app);
    let pid = {
        let mut i = st.backend.inner.lock().unwrap();
        for t in i.tasks.drain(..) {
            t.abort();
        }
        i.generation += 1;
        i.port = None;
        i.sock_gen += 1;
        i.pid.take()
    };
    if let Some(pid) = pid {
        platform::terminate(pid);
    }
    pid
}

/// Manual restart from the UI.
pub async fn restart(app: &AppHandle) {
    log("🔄 Manual backend restart requested");
    state(app).backend.inner.lock().unwrap().restart_attempts = 0;
    stop(app);
    tokio::time::sleep(Duration::from_millis(500)).await;
    start(app);
}

/// Quit path: ask Python to shut down cleanly, then make sure it is gone.
pub async fn shutdown(app: &AppHandle) {
    let st = state(app);
    if st.backend.is_connected() && !st.remote.is_active() {
        log("🛑 requesting clean shutdown from Python backend...");
        let _ = tokio::time::timeout(Duration::from_secs(2), send_raw(app, "SHUTDOWN", json!({})))
            .await;
    }
    if let Some(pid) = stop(app) {
        tokio::time::sleep(Duration::from_secs(1)).await;
        platform::force_kill(pid);
    }
    // go2rtc is Python's child but survives a Python crash.
    platform::kill_port_listeners(1984);
}

/// Last-chance cleanup from `RunEvent::Exit`, which runs on the main thread
/// with the process about to end, so nothing here may await. macOS delivers
/// Quit (menu, Cmd+Q, Dock, AppleScript, logout) as `applicationWillTerminate`,
/// which skips `ExitRequested` and therefore `shutdown()`. SIGTERM makes Python
/// leave its loop within a second and stop go2rtc from its atexit hook.
pub fn shutdown_blocking(app: &AppHandle) {
    let Some(pid) = stop(app) else {
        return;
    };
    log("🛑 app exiting — stopping Python backend");
    let deadline = std::time::Instant::now() + Duration::from_millis(1500);
    while platform::is_alive(pid) && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    if platform::is_alive(pid) {
        platform::force_kill(pid);
    }
    platform::kill_port_listeners(1984);
}

// ─────────────────────────────── health + events ───────────────────────────────

async fn health_loop(app: AppHandle) {
    loop {
        tokio::time::sleep(HEALTH_INTERVAL).await;
        {
            let st = state(&app);
            let be = &st.backend;
            if !be.is_connected()
                || be.busy.load(Ordering::SeqCst)
                || !be.queue.lock().unwrap().is_empty()
            {
                continue; // no point piling onto a busy queue
            }
        }
        match send_raw(&app, "PING", json!({})).await {
            Ok(r) if r["status"] == "ok" => {
                state(&app).backend.inner.lock().unwrap().health_failures = 0;
                emit(&app, "backend-status", json!({"status": "connected"}));
                poll_device_status(&app).await;
                poll_relay_status(&app).await;
            }
            Ok(_) => {}
            Err(message) => {
                let failures = {
                    let st = state(&app);
                    let mut i = st.backend.inner.lock().unwrap();
                    i.health_failures += 1;
                    let n = i.health_failures;
                    if n >= HEALTH_MAX_FAILURES {
                        // Only redial after several misses; transient hiccups shouldn't.
                        i.health_failures = 0;
                        i.sock_gen += 1;
                    }
                    n
                };
                log_err(&format!(
                    "⚠️  Backend health check failed ({failures}/{HEALTH_MAX_FAILURES}): {message}"
                ));
                emit(
                    &app,
                    "backend-status",
                    json!({"status": "disconnected", "error": message}),
                );
            }
        }
    }
}

async fn poll_device_status(app: &AppHandle) {
    let Ok(resp) = send_raw(app, "QUERY_DEVICE_STATUS", json!({})).await else {
        return;
    };
    let devices = &resp["devices"];
    if devices.is_null() || devices == &Value::Bool(false) {
        return;
    }
    emit(app, "device-status-update-all", devices.clone());
    // Keep the renderer's GoStream / TriCaster indicators in sync too.
    if let Some(gs) = devices["gostream"].as_object() {
        for (id, s) in gs {
            emit(
                app,
                "gostream-status",
                json!({"gs_id": id, "status": s["status"]}),
            );
        }
    }
    if let Some(tc) = devices["tricaster"].as_object() {
        for (id, s) in tc {
            emit(
                app,
                "tricaster-status",
                json!({"tc_id": id, "status": s["status"]}),
            );
        }
    }
}

async fn poll_relay_status(app: &AppHandle) {
    // Best effort: older backends answer QUERY_RELAY_STATUS with an error.
    let Ok(r) = send_raw(app, "QUERY_RELAY_STATUS", json!({})).await else {
        return;
    };
    if r["status"] != "ok" {
        return;
    }
    if r["operators"].is_array() {
        emit(
            app,
            "operator-list-sync",
            json!({"operators": r["operators"]}),
        );
    }
    let join_code = if truthy(&r["join_code"]) {
        r["join_code"].clone()
    } else {
        Value::Null
    };
    emit(
        app,
        "relay-bridge-status",
        json!({"connected": r["connected"] != Value::Bool(false), "join_code": join_code}),
    );
}

pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// Same `{type, data, timestamp}` shape for local SSE and relay events, so a
/// component subscribes once regardless of transport.
pub fn forward_backend_event(app: &AppHandle, kind: &str, data: Value, timestamp: Option<f64>) {
    emit(
        app,
        "backend-event",
        json!({"type": kind, "data": data, "timestamp": timestamp.unwrap_or_else(now_secs)}),
    );
}

/// Subscribe to Python's SSE stream (127.0.0.1:8080/api/events) and forward
/// each event to the renderer as `backend-event`.
async fn event_stream(app: AppHandle) {
    let client = match reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(3))
        .build()
    {
        Ok(c) => c,
        Err(_) => return,
    };
    loop {
        {
            let st = state(&app);
            if st.quitting.load(Ordering::SeqCst) || st.remote.is_active() {
                return;
            }
        }
        match client
            .get(EVENT_URL)
            .header("Accept", "text/event-stream")
            .send()
            .await
        {
            Ok(mut resp) if resp.status().is_success() => {
                log("📡 Subscribed to backend event stream (SSE 127.0.0.1:8080/api/events)");
                let mut buf: Vec<u8> = Vec::new();
                while let Ok(Some(chunk)) = resp.chunk().await {
                    buf.extend_from_slice(&chunk);
                    for (kind, data, ts) in drain_sse(&mut buf) {
                        forward_backend_event(&app, &kind, data, ts);
                    }
                }
            }
            Ok(resp) => log_err(&format!(
                "📡 Backend event stream HTTP {} — will retry",
                resp.status().as_u16()
            )),
            Err(_) => {}
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
}

/// Pull complete SSE frames out of `buf`. Comments and `event:` labels are
/// ignored; the JSON payload is in `data:` lines.
pub fn drain_sse(buf: &mut Vec<u8>) -> Vec<(String, Value, Option<f64>)> {
    let mut out = Vec::new();
    while let Some(idx) = buf.windows(2).position(|w| w == b"\n\n") {
        let block: Vec<u8> = buf.drain(..idx + 2).collect();
        let text = String::from_utf8_lossy(&block[..idx]);
        for line in text.split('\n') {
            let Some(rest) = line.strip_prefix("data:") else {
                continue;
            };
            let Ok(evt) = serde_json::from_str::<Value>(rest.trim()) else {
                continue;
            };
            if truthy(&evt["type"]) {
                let kind = evt["type"]
                    .as_str()
                    .map(String::from)
                    .unwrap_or_else(|| evt["type"].to_string());
                out.push((kind, evt["data"].clone(), evt["timestamp"].as_f64()));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn port_signal_is_found_anywhere_in_the_line() {
        assert_eq!(parse_port_signal("__ZMQ_PORT__:5555"), Some(5555));
        assert_eq!(
            parse_port_signal("  ✅ ready __ZMQ_PORT__:5557 (fallback)"),
            Some(5557)
        );
        assert_eq!(parse_port_signal("ZMQ on 5555"), None);
        assert_eq!(parse_port_signal("__ZMQ_PORT__:"), None);
    }

    #[test]
    fn sse_frames_split_across_chunks_and_skip_noise() {
        let mut buf = b": keepalive\n\nevent: x\ndata: {\"type\":\"AUTOTRACK_STARTED\",\"data\":{\"cam\":1},\"timestamp\":12.5}\n\ndata: {\"ty".to_vec();
        let got = drain_sse(&mut buf);
        assert_eq!(
            got,
            vec![(
                "AUTOTRACK_STARTED".to_string(),
                json!({"cam": 1}),
                Some(12.5)
            )]
        );
        buf.extend_from_slice(
            b"pe\":\"DEVICE_STATUS\"}\n\ndata: not json\n\ndata: {\"data\":1}\n\n",
        );
        let got = drain_sse(&mut buf);
        assert_eq!(got, vec![("DEVICE_STATUS".to_string(), Value::Null, None)]);
        assert!(buf.is_empty());
    }

    #[test]
    fn truthiness_follows_javascript() {
        for v in [
            json!(null),
            json!(false),
            json!(0),
            json!(""),
            json!(f64::NAN),
        ] {
            assert!(!truthy(&v), "{v}");
        }
        for v in [json!(true), json!(1), json!("x"), json!({}), json!([])] {
            assert!(truthy(&v), "{v}");
        }
    }
}
