//! Remote transports: the direct booth bridge (`connect-remote-bridge`) and
//! the relay operator link (`connect-relay`). While either is up, every
//! backend command goes over its WebSocket instead of the local ZMQ socket.
//! Port of the matching parts of the old Electron `main.js`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Map, Value};
use tauri::async_runtime::{self, JoinHandle};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

use crate::backend::{self, forward_backend_event, truthy};
use crate::logging::{error as log_err, log};
use crate::AppState;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const BRIDGE_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const RELAY_JOIN_TIMEOUT: Duration = Duration::from_secs(15);
const RELAY_PING_EVERY: Duration = Duration::from_secs(5);
const RELAY_RECONNECT_CAP_MS: u64 = 30_000;
const RELAY_RECONNECT_MAX: u32 = 10;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Bridge,
    Relay,
}

#[derive(Clone, Debug)]
pub struct RelayParams {
    pub relay_url: String,
    pub token: String,
    pub bridge_id: Value,
    pub operator_name: Value,
    pub join_code: Value,
    pub persistent_id: Value,
}

struct Link {
    id: u64,
    kind: Kind,
    tx: mpsc::UnboundedSender<Message>,
    task: JoinHandle<()>,
}

#[derive(Default)]
struct Inner {
    /// `remoteBridgeMode`: commands route over the socket, not ZMQ.
    active: bool,
    link: Option<Link>,
    pending: HashMap<String, oneshot::Sender<Result<Value, String>>>,
    relay: Option<RelayParams>,
    intentional: bool,
    reconnect_attempt: u32,
    reconnect_task: Option<JoinHandle<()>>,
    ping: Option<(String, Instant)>,
}

#[derive(Default)]
pub struct Remote {
    inner: Mutex<Inner>,
    next_req: AtomicU64,
    next_link: AtomicU64,
}

impl Remote {
    pub fn is_active(&self) -> bool {
        self.inner.lock().unwrap().active
    }
    fn live(&self, kind: Option<Kind>) -> Option<mpsc::UnboundedSender<Message>> {
        let i = self.inner.lock().unwrap();
        i.link
            .as_ref()
            .filter(|l| kind.is_none_or(|k| l.kind == k))
            .map(|l| l.tx.clone())
    }
    fn fail_pending(&self, message: &str) {
        let pending: Vec<_> = self.inner.lock().unwrap().pending.drain().collect();
        for (_, tx) in pending {
            let _ = tx.send(Err(message.to_string()));
        }
    }
}

fn state(app: &AppHandle) -> tauri::State<'_, AppState> {
    app.state::<AppState>()
}

fn emit(app: &AppHandle, channel: &str, payload: Value) {
    let _ = app.emit(channel, payload);
}

fn str_or_null(v: &Value) -> Value {
    if v.is_string() {
        v.clone()
    } else {
        Value::Null
    }
}

fn or_null(v: &Value) -> Value {
    if truthy(v) {
        v.clone()
    } else {
        Value::Null
    }
}

fn metadata(v: &Value) -> Value {
    if v.is_object() {
        v.clone()
    } else {
        json!({})
    }
}

// ─────────────────────────────── commands over the socket ───────────────────────────────

/// Send a backend command over the active remote link.
pub async fn send(app: &AppHandle, kind: &str, data: Value) -> Result<Value, String> {
    let st = state(app);
    let remote = &st.remote;
    let Some(tx) = remote.live(None) else {
        return Err("Not connected to remote bridge".into());
    };
    let id = remote.next_req.fetch_add(1, Ordering::Relaxed) + 1;
    let (rtx, rrx) = oneshot::channel();
    remote
        .inner
        .lock()
        .unwrap()
        .pending
        .insert(id.to_string(), rtx);
    let mut msg = Map::new();
    msg.insert("type".into(), json!(kind));
    if !data.is_null() {
        msg.insert("data".into(), data);
    }
    msg.insert("id".into(), json!(id));
    if tx
        .send(Message::Text(Value::Object(msg).to_string().into()))
        .is_err()
    {
        remote.inner.lock().unwrap().pending.remove(&id.to_string());
        return Err("Not connected to remote bridge".into());
    }
    match tokio::time::timeout(REQUEST_TIMEOUT, rrx).await {
        Ok(Ok(r)) => r,
        Ok(Err(_)) => Err("Bridge disconnected".into()),
        Err(_) => {
            remote.inner.lock().unwrap().pending.remove(&id.to_string());
            Err("Bridge request timed out (15s)".into())
        }
    }
}

/// `push-config`: operator → booth config over the relay.
pub async fn push_config(app: &AppHandle, config: Value) -> Value {
    let st = state(app);
    let remote = &st.remote;
    let Some(tx) = remote.live(None) else {
        return json!({"status": "error", "message": "Not connected to relay"});
    };
    let n = remote.next_req.fetch_add(1, Ordering::Relaxed);
    let id = format!("pushcfg_{}_{n:x}", now_ms());
    let (rtx, rrx) = oneshot::channel();
    remote.inner.lock().unwrap().pending.insert(id.clone(), rtx);
    let msg = json!({"type": "push_config", "id": id, "config": config});
    let _ = tx.send(Message::Text(msg.to_string().into()));
    match tokio::time::timeout(REQUEST_TIMEOUT, rrx).await {
        Ok(Ok(Ok(v))) => v,
        Ok(Ok(Err(e))) => json!({"status": "error", "message": e}),
        _ => {
            remote.inner.lock().unwrap().pending.remove(&id);
            json!({"status": "error", "message": "Push config timed out"})
        }
    }
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// Messages every link handles the same way. Returns true when consumed.
fn handle_common(app: &AppHandle, msg: &Value) -> bool {
    let t = msg["type"].as_str().unwrap_or("");
    if t == "response" && truthy(&msg["id"]) {
        let key = match &msg["id"] {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        if let Some(tx) = state(app).remote.inner.lock().unwrap().pending.remove(&key) {
            let _ = tx.send(Ok(msg.clone()));
        }
        return true;
    }
    if t == "event" && truthy(&msg["event"]) {
        let ev = msg["event"]
            .as_str()
            .map(String::from)
            .unwrap_or_else(|| msg["event"].to_string());
        let data = msg["data"].clone();
        forward_backend_event(app, &ev, data.clone(), msg["timestamp"].as_f64());
        match ev.as_str() {
            "DEVICE_STATUS" => emit(app, "device-status-update", data),
            "PROJECT_CONNECTED" => emit(app, "project-connected", data),
            "PROJECT_DISCONNECTED" => emit(app, "project-disconnected", data),
            _ => {}
        }
        return true;
    }
    false
}

/// Tear down whatever link is up (both transports share the socket state).
pub fn disconnect(app: &AppHandle) {
    let st = state(app);
    let link = {
        let mut i = st.remote.inner.lock().unwrap();
        i.active = false;
        i.ping = None;
        i.link.take()
    };
    if let Some(l) = link {
        let _ = l.tx.send(Message::Close(None));
        l.task.abort();
    }
    st.remote.fail_pending("Bridge disconnected");
}

/// User-initiated relay disconnect: no reconnects after this.
pub fn disconnect_relay(app: &AppHandle) {
    {
        let st = state(app);
        let mut i = st.remote.inner.lock().unwrap();
        i.intentional = true;
        i.relay = None;
        i.reconnect_attempt = 0;
        if let Some(t) = i.reconnect_task.take() {
            t.abort();
        }
    }
    disconnect(app);
}

fn install_link(
    app: &AppHandle,
    kind: Kind,
    tx: mpsc::UnboundedSender<Message>,
    task: JoinHandle<()>,
    id: u64,
) {
    let old = {
        let st = state(app);
        let mut i = st.remote.inner.lock().unwrap();
        i.active = true;
        i.link.replace(Link { id, kind, tx, task })
    };
    if let Some(old) = old {
        old.task.abort();
    }
}

/// Clears the link only if it is still `id` (a newer one may have replaced it).
fn clear_link(app: &AppHandle, id: u64) -> bool {
    let st = state(app);
    let mut i = st.remote.inner.lock().unwrap();
    if i.link.as_ref().is_some_and(|l| l.id == id) {
        i.link = None;
        i.ping = None;
        true
    } else {
        false
    }
}

/// Leave local mode: stop the Python backend and its event stream.
fn take_over_from_local(app: &AppHandle) {
    state(app).remote.inner.lock().unwrap().active = true;
    backend::stop(app);
}

fn back_to_local(app: &AppHandle) {
    let st = state(app);
    st.remote.inner.lock().unwrap().active = false;
    if !st.backend.is_running() {
        backend::start(app);
    }
}

// ─────────────────────────────── direct booth bridge ───────────────────────────────

/// Validate before any destructive side effect: a typo in a settings field
/// must not cost the booth its own control.
pub fn validate_bridge(url: &Value, token: &Value) -> Result<(String, String), String> {
    let token = token
        .as_str()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .ok_or("Bridge token required")?;
    let url = url.as_str().map(str::trim).unwrap_or("");
    let lower = url.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("ws://")
        .or_else(|| lower.strip_prefix("wss://"));
    let host_ok = rest.is_some_and(|r| {
        r.chars()
            .next()
            .is_some_and(|c| !c.is_whitespace() && c != '/')
    });
    if !host_ok {
        return Err("Bridge address must start with ws:// or wss://".into());
    }
    Ok((url.to_string(), token.to_string()))
}

/// How the client treats a bridge message before `auth_ok`. Fail closed: only
/// an explicit `auth_ok` authenticates, an `error` rejects the connect, and
/// anything else means the bridge skipped auth, so the socket is dropped.
#[derive(Debug, PartialEq)]
enum PreAuth {
    Authenticated,
    Rejected(String),
    Refused,
}

fn pre_auth(msg: &Value) -> PreAuth {
    match msg["type"].as_str().unwrap_or("") {
        "auth_ok" => PreAuth::Authenticated,
        "error" => PreAuth::Rejected(
            msg["message"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("Bridge authentication failed")
                .to_string(),
        ),
        _ => PreAuth::Refused,
    }
}

/// The connect reply built from the booth's `connected` welcome: booth
/// identity and project state, the same fields a relay `joined` carried, so the
/// renderer opens both kinds of session the same way. Wrongly typed fields drop.
fn bridge_welcome(msg: &Value) -> Value {
    let mut r = json!({
        "status": "ok", "remote": true,
        "bridgeName": str_or_null(&msg["bridgeName"]),
        "projectName": str_or_null(&msg["projectName"]),
        "metadata": metadata(&msg["metadata"]),
    });
    if msg["hasProject"].is_boolean() {
        r["hasProject"] = msg["hasProject"].clone();
    }
    r
}

pub async fn connect_bridge(app: &AppHandle, url: Value, token: Value) -> Result<Value, String> {
    let (url, token) = validate_bridge(&url, &token)?;
    disconnect_relay_state(app);
    take_over_from_local(app);
    log(&format!("🌐 Connecting to remote bridge: {url}"));

    let (ws, _) = match tokio::time::timeout(
        BRIDGE_CONNECT_TIMEOUT,
        tokio_tungstenite::connect_async(url.as_str()),
    )
    .await
    {
        Ok(Ok(ws)) => ws,
        Ok(Err(e)) => {
            log_err(&format!("🌐 Bridge error: {e}"));
            on_bridge_closed(app);
            return Err(e.to_string());
        }
        Err(_) => {
            on_bridge_closed(app);
            return Err("Bridge connection timed out (10s)".into());
        }
    };
    log("🌐 WebSocket connected to remote bridge");
    let (mut sink, mut stream) = ws.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
    let (done_tx, done_rx) = oneshot::channel::<Result<Value, String>>();
    let id = state(app).remote.next_link.fetch_add(1, Ordering::Relaxed);
    let _ = tx.send(Message::Text(json!({"token": token}).to_string().into()));

    let app2 = app.clone();
    let task = async_runtime::spawn(async move {
        let mut done = Some(done_tx);
        // Fail closed: only an explicit auth_ok authenticates.
        let mut authenticated = false;
        loop {
            tokio::select! {
                out = rx.recv() => match out {
                    Some(m) => {
                        let close = matches!(m, Message::Close(_));
                        if sink.send(m).await.is_err() || close { break; }
                    }
                    None => break,
                },
                incoming = stream.next() => {
                    let text = match incoming {
                        Some(Ok(Message::Text(t))) => t.to_string(),
                        Some(Ok(Message::Binary(b))) => String::from_utf8_lossy(&b).into_owned(),
                        Some(Ok(Message::Close(_))) | None => break,
                        Some(Ok(_)) => continue,
                        Some(Err(e)) => {
                            log_err(&format!("🌐 Bridge error: {e}"));
                            if let Some(d) = done.take() { let _ = d.send(Err(e.to_string())); }
                            break;
                        }
                    };
                    let msg: Value = match serde_json::from_str(&text) {
                        Ok(v) => v,
                        Err(e) => { log_err(&format!("🌐 Bridge message parse error: {e}")); continue; }
                    };
                    let t = msg["type"].as_str().unwrap_or("");
                    if !authenticated {
                        match pre_auth(&msg) {
                            PreAuth::Authenticated => authenticated = true,
                            PreAuth::Rejected(m) => {
                                if let Some(d) = done.take() { let _ = d.send(Err(m)); }
                            }
                            PreAuth::Refused => {
                                if let Some(d) = done.take() { let _ = d.send(Err("Bridge did not authenticate".into())); }
                                break;
                            }
                        }
                        continue;
                    }
                    if t == "auth_ok" { continue; }
                    if t == "connected" {
                        log(&format!("🌐 Bridge: {} ({} clients)", msg["message"].as_str().unwrap_or(""), msg["clients"]));
                        emit(&app2, "backend-status", json!({"status": "connected", "remote": true}));
                        if let Some(d) = done.take() { let _ = d.send(Ok(bridge_welcome(&msg))); }
                        continue;
                    }
                    handle_common(&app2, &msg);
                }
            }
        }
        if let Some(d) = done.take() {
            let _ = d.send(Err("Bridge closed before it connected".into()));
        }
        if clear_link(&app2, id) {
            log("🌐 Remote bridge disconnected — resetting to local mode");
            state(&app2).remote.fail_pending("Bridge disconnected");
            emit(
                &app2,
                "backend-status",
                json!({"status": "disconnected", "remote": true}),
            );
            back_to_local(&app2);
        }
    });
    install_link(app, Kind::Bridge, tx, task, id);

    match tokio::time::timeout(BRIDGE_CONNECT_TIMEOUT, done_rx).await {
        Ok(Ok(Ok(v))) => Ok(v),
        Ok(Ok(Err(e))) => {
            disconnect(app);
            back_to_local(app);
            Err(e)
        }
        _ => {
            disconnect(app);
            back_to_local(app);
            Err("Bridge connection timed out (10s)".into())
        }
    }
}

fn on_bridge_closed(app: &AppHandle) {
    emit(
        app,
        "backend-status",
        json!({"status": "disconnected", "remote": true}),
    );
    back_to_local(app);
}

/// A new direct-bridge session supersedes any relay reconnect loop.
fn disconnect_relay_state(app: &AppHandle) {
    let st = state(app);
    let mut i = st.remote.inner.lock().unwrap();
    i.relay = None;
    i.intentional = true;
    if let Some(t) = i.reconnect_task.take() {
        t.abort();
    }
}

// ─────────────────────────────── relay operator ───────────────────────────────

fn join_message(p: &RelayParams, initial: bool) -> Value {
    // The relay secret goes on every join shape — join code, persistent ID and
    // bridge ID alike. Then say WHICH bridge.
    let name = p
        .operator_name
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("Remote Operator");
    let mut m = json!({"type": "join", "name": name, "token": p.token});
    if truthy(&p.join_code) {
        m["joinCode"] = p.join_code.clone();
    } else if truthy(&p.persistent_id) {
        m["persistentId"] = p.persistent_id.clone();
    } else if initial {
        m["bridgeId"] = or_null(&p.bridge_id);
    } else if truthy(&p.bridge_id) {
        m["bridgeId"] = p.bridge_id.clone();
    }
    m
}

fn operate_url(relay_url: &str) -> String {
    format!(
        "{}/operate",
        relay_url.strip_suffix('/').unwrap_or(relay_url)
    )
}

pub async fn connect_relay(app: &AppHandle, params: RelayParams) -> Result<Value, String> {
    {
        let st = state(app);
        let mut i = st.remote.inner.lock().unwrap();
        i.intentional = false;
        i.reconnect_attempt = 0;
        if let Some(t) = i.reconnect_task.take() {
            t.abort();
        }
        i.relay = Some(params.clone());
    }
    take_over_from_local(app);
    let url = operate_url(&params.relay_url);
    log(&format!("🔗 Connecting to relay as operator: {url}"));
    let (done_tx, done_rx) = oneshot::channel();
    if let Err(e) = open_relay(app, &params, true, Some(done_tx)).await {
        relay_never_joined(app);
        return Err(e);
    }
    match tokio::time::timeout(RELAY_JOIN_TIMEOUT, done_rx).await {
        Ok(Ok(Ok(v))) => Ok(v),
        Ok(Ok(Err(e))) => Err(e),
        _ => {
            disconnect(app);
            relay_never_joined(app);
            Err("Relay connection timed out (15s)".into())
        }
    }
}

fn relay_never_joined(app: &AppHandle) {
    let intentional = state(app).remote.inner.lock().unwrap().intentional;
    log("🔗 Relay operator disconnected — resetting to local mode");
    state(app).remote.inner.lock().unwrap().active = false;
    if !intentional {
        emit(
            app,
            "backend-status",
            json!({"status": "disconnected", "remote": true, "relay": true}),
        );
        back_to_local(app);
    }
}

/// Open the operator socket and run it. `done` is resolved on the first
/// `joined` (initial connect only).
async fn open_relay(
    app: &AppHandle,
    params: &RelayParams,
    initial: bool,
    done: Option<oneshot::Sender<Result<Value, String>>>,
) -> Result<(), String> {
    let url = operate_url(&params.relay_url);
    let connect = tokio::time::timeout(
        RELAY_JOIN_TIMEOUT,
        tokio_tungstenite::connect_async(url.as_str()),
    )
    .await;
    let (ws, _) = match connect {
        Ok(Ok(ws)) => ws,
        Ok(Err(e)) => {
            log_err(&format!("🔗 Relay error: {e}"));
            return Err(e.to_string());
        }
        Err(_) => return Err("Relay connection timed out (15s)".into()),
    };
    if initial {
        log("🔗 WebSocket connected to relay, sending join...");
    }
    let (mut sink, mut stream) = ws.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
    let _ = tx.send(Message::Text(
        join_message(params, initial).to_string().into(),
    ));
    let id = state(app).remote.next_link.fetch_add(1, Ordering::Relaxed);

    let app2 = app.clone();
    let ping_tx = tx.clone();
    let task = async_runtime::spawn(async move {
        let mut done = done;
        let mut joined = false;
        let mut ping = tokio::time::interval(RELAY_PING_EVERY);
        ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = ping.tick(), if joined => {
                    let n = state(&app2).remote.next_req.fetch_add(1, Ordering::Relaxed);
                    let ping_id = format!("p_{}_{n:x}", now_ms());
                    state(&app2).remote.inner.lock().unwrap().ping = Some((ping_id.clone(), Instant::now()));
                    let _ = ping_tx.send(Message::Text(json!({"type": "relay_ping", "pingId": ping_id, "ts": now_ms() as u64}).to_string().into()));
                }
                out = rx.recv() => match out {
                    Some(m) => {
                        let close = matches!(m, Message::Close(_));
                        if sink.send(m).await.is_err() || close { break; }
                    }
                    None => break,
                },
                incoming = stream.next() => {
                    let text = match incoming {
                        Some(Ok(Message::Text(t))) => t.to_string(),
                        Some(Ok(Message::Binary(b))) => String::from_utf8_lossy(&b).into_owned(),
                        Some(Ok(Message::Close(_))) | None => break,
                        Some(Ok(_)) => continue,
                        Some(Err(e)) => {
                            log_err(&format!("🔗 Relay error: {e}"));
                            if !joined { if let Some(d) = done.take() { let _ = d.send(Err(e.to_string())); } }
                            break;
                        }
                    };
                    let msg: Value = match serde_json::from_str(&text) {
                        Ok(v) => v,
                        Err(e) => { log_err(&format!("🔗 Relay message parse error: {e}")); continue; }
                    };
                    match msg["type"].as_str().unwrap_or("") {
                        "joined" => {
                            joined = true;
                            ping.reset();
                            state(&app2).remote.inner.lock().unwrap().reconnect_attempt = 0;
                            let status = json!({
                                "status": "connected", "remote": true, "relay": true,
                                "bridgeName": msg["bridgeName"], "bridgeId": msg["bridgeId"],
                                "metadata": metadata(&msg["metadata"]),
                                "persistentId": or_null(&msg["persistentId"]),
                            });
                            if let Some(d) = done.take() {
                                log(&format!("🔗 Relay: joined bridge \"{}\" ({})", msg["bridgeName"].as_str().unwrap_or(""), msg["bridgeId"]));
                                emit(&app2, "backend-status", status);
                                let has_project = if msg["hasProject"].is_null() { json!(true) } else { msg["hasProject"].clone() };
                                let project_name = if truthy(&msg["projectName"]) { msg["projectName"].clone() } else { json!("") };
                                let _ = d.send(Ok(json!({
                                    "status": "ok", "remote": true, "relay": true,
                                    "bridgeId": msg["bridgeId"], "bridgeName": msg["bridgeName"],
                                    "metadata": metadata(&msg["metadata"]),
                                    "persistentId": or_null(&msg["persistentId"]),
                                    "hasProject": has_project, "projectName": project_name,
                                })));
                            } else {
                                log(&format!("🔗 Relay: reconnected to bridge \"{}\"", msg["bridgeName"].as_str().unwrap_or("")));
                                emit(&app2, "relay-reconnected", json!({"bridgeName": msg["bridgeName"], "bridgeId": msg["bridgeId"]}));
                                emit(&app2, "backend-status", status);
                            }
                        }
                        "error" if !joined => {
                            let m = msg["message"].as_str().filter(|s| !s.is_empty()).unwrap_or("Relay join failed");
                            if let Some(d) = done.take() { let _ = d.send(Err(m.to_string())); }
                        }
                        "bridge_disconnected" => {
                            log("🔗 Relay: bridge disconnected");
                            emit(&app2, "backend-status", json!({"status": "bridge_disconnected", "remote": true, "relay": true}));
                        }
                        "relay_pong" => {
                            let rtt = {
                                let st = state(&app2);
                                let mut i = st.remote.inner.lock().unwrap();
                                match &i.ping {
                                    Some((pid, at)) if msg["pingId"].as_str() == Some(pid.as_str()) => {
                                        let rtt = at.elapsed().as_millis() as u64;
                                        i.ping = None;
                                        Some(rtt)
                                    }
                                    _ => None,
                                }
                            };
                            if let Some(rtt) = rtt {
                                emit(&app2, "relay-latency", json!({"latency_ms": rtt}));
                            }
                        }
                        _ => { handle_common(&app2, &msg); }
                    }
                }
            }
        }
        if let Some(d) = done.take() {
            let _ = d.send(Err("Relay closed before joining".into()));
        }
        if !clear_link(&app2, id) {
            return; // replaced or torn down on purpose
        }
        state(&app2).remote.fail_pending("Relay disconnected");
        let intentional = state(&app2).remote.inner.lock().unwrap().intentional;
        if joined && !intentional {
            log("🔗 Relay operator connection dropped — scheduling reconnect");
            schedule_reconnect(&app2);
        } else if !joined && initial {
            relay_never_joined(&app2);
        } else if !intentional {
            schedule_reconnect(&app2);
        }
    });
    install_link(app, Kind::Relay, tx, task, id);
    Ok(())
}

pub fn reconnect_delay_ms(attempt: u32) -> u64 {
    (2000u64 * 2u64.pow(attempt.saturating_sub(1).min(20))).min(RELAY_RECONNECT_CAP_MS)
}

fn schedule_reconnect(app: &AppHandle) {
    let st = state(app);
    let mut i = st.remote.inner.lock().unwrap();
    if i.intentional || i.relay.is_none() {
        return;
    }
    if i.reconnect_attempt >= RELAY_RECONNECT_MAX {
        log("🔗 Relay: max reconnect attempts reached, resetting to local mode");
        i.reconnect_attempt = 0;
        i.active = false;
        drop(i);
        emit(
            app,
            "backend-status",
            json!({"status": "disconnected", "remote": true, "relay": true}),
        );
        backend::start(app);
        return;
    }
    i.reconnect_attempt += 1;
    let attempt = i.reconnect_attempt;
    let delay = reconnect_delay_ms(attempt);
    log(&format!(
        "🔗 Relay: reconnecting in {}s (attempt {attempt}/{RELAY_RECONNECT_MAX})",
        (delay as f64 / 1000.0).round()
    ));
    emit(
        app,
        "relay-reconnecting",
        json!({"attempt": attempt, "maxAttempts": RELAY_RECONNECT_MAX, "delayMs": delay}),
    );
    let app2 = app.clone();
    let task = async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(delay)).await;
        let params = {
            let st = state(&app2);
            let i = st.remote.inner.lock().unwrap();
            if i.intentional {
                return;
            }
            i.relay.clone()
        };
        let Some(params) = params else { return };
        if open_relay(&app2, &params, false, None).await.is_err() {
            schedule_reconnect(&app2);
        }
    });
    i.reconnect_task = Some(task);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_auth_ok_authenticates_a_bridge() {
        assert_eq!(
            pre_auth(&json!({"type": "auth_ok"})),
            PreAuth::Authenticated
        );
        assert_eq!(
            pre_auth(&json!({"type": "error", "message": "Authentication failed"})),
            PreAuth::Rejected("Authentication failed".into())
        );
        assert_eq!(
            pre_auth(&json!({"type": "error", "message": ""})),
            PreAuth::Rejected("Bridge authentication failed".into())
        );
        // A bridge that skips auth_ok and says "connected" is refused.
        for skipped in [
            json!({"type": "connected", "clients": 1}),
            json!({"type": "state"}),
            json!({}),
        ] {
            assert_eq!(pre_auth(&skipped), PreAuth::Refused, "{skipped}");
        }
    }

    #[test]
    fn welcome_passes_booth_fields_and_drops_wrong_types() {
        let ok = bridge_welcome(&json!({
            "type": "connected", "clients": 1, "bridgeName": "Booth-Mac", "hasProject": true,
            "projectName": "Sunday", "metadata": {"atem_ip": "10.0.0.5", "cameras": []},
        }));
        assert_eq!(
            ok,
            json!({
                "status": "ok", "remote": true, "bridgeName": "Booth-Mac", "hasProject": true,
                "projectName": "Sunday", "metadata": {"atem_ip": "10.0.0.5", "cameras": []},
            })
        );
        let bad = bridge_welcome(&json!({
            "type": "connected", "bridgeName": 7, "hasProject": "yes", "projectName": {}, "metadata": "x",
        }));
        assert_eq!(
            bad,
            json!({"status": "ok", "remote": true, "bridgeName": null, "projectName": null, "metadata": {}})
        );
    }

    #[test]
    fn addresses_from_the_connect_form_pass_validation() {
        // What src/direct-bridge-address.js bridgeUrl() returns for typed input.
        for url in [
            "ws://100.64.0.1:8765",
            "ws://booth:8765",
            "ws://[fd7a:115c:a1e0::5]:8765",
            "wss://booth.ts.net:443",
        ] {
            assert!(validate_bridge(&json!(url), &json!("t")).is_ok(), "{url}");
        }
    }

    #[test]
    fn bridge_input_is_validated_before_anything_is_torn_down() {
        assert_eq!(
            validate_bridge(&json!("ws://x"), &json!("")).unwrap_err(),
            "Bridge token required"
        );
        assert_eq!(
            validate_bridge(&json!("ws://x"), &Value::Null).unwrap_err(),
            "Bridge token required"
        );
        for bad in [
            json!("http://host"),
            json!("ws:///path"),
            json!("ws:// host"),
            json!(null),
            json!(""),
        ] {
            assert!(validate_bridge(&bad, &json!("t")).is_err(), "{bad}");
        }
        assert_eq!(
            validate_bridge(&json!("  WSS://booth.tail:8765 "), &json!(" tok ")).unwrap(),
            ("WSS://booth.tail:8765".to_string(), "tok".to_string())
        );
    }

    #[test]
    fn join_message_always_carries_the_token() {
        let p = |jc: Value, pid: Value, bid: Value| RelayParams {
            relay_url: "wss://r".into(),
            token: "secret".into(),
            bridge_id: bid,
            operator_name: Value::Null,
            join_code: jc,
            persistent_id: pid,
        };
        let m = join_message(&p(json!("ABC123"), json!("pid"), json!("b")), true);
        assert_eq!(
            m,
            json!({"type": "join", "name": "Remote Operator", "token": "secret", "joinCode": "ABC123"})
        );
        let m = join_message(&p(Value::Null, json!("pid"), json!("b")), true);
        assert_eq!(m["persistentId"], "pid");
        assert!(m.get("bridgeId").is_none());
        assert_eq!(
            join_message(&p(Value::Null, Value::Null, Value::Null), true)["bridgeId"],
            Value::Null
        );
        assert!(
            join_message(&p(Value::Null, Value::Null, Value::Null), false)
                .get("bridgeId")
                .is_none()
        );
    }

    #[test]
    fn reconnect_backoff_doubles_and_caps() {
        let got: Vec<u64> = (1..=6).map(reconnect_delay_ms).collect();
        assert_eq!(got, [2000, 4000, 8000, 16000, 30000, 30000]);
        assert_eq!(
            operate_url("wss://bridge.productionaio.com/"),
            "wss://bridge.productionaio.com/operate"
        );
    }
}
