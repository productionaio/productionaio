//! ProductionAIO desktop shell (Tauri 2).
//!
//! Replaces the Electron `main.js`: one `ipc(channel, args)` command stands in
//! for every `ipcMain.handle` channel, so the renderer keeps its
//! `window.electronAPI` shape (see `src/desktop-bridge.js`). Channel names and
//! reply shapes are kept verbatim; errors come back as `{status:'error'}`
//! values, and only an unknown channel is rejected.

mod backend;
mod command_queue;
mod direct_bridge;
mod logging;
mod platform;
mod remote;
mod thumbs;
mod updater;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::menu::{Menu, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, Wry};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

const MAIN_WINDOW: &str = "main";

/// Shared state. Modules reach it through `app.state::<AppState>()`.
pub struct AppState {
    pub backend: backend::Backend,
    pub remote: remote::Remote,
    pub updates: updater::Updates,
    /// Set once the clean-shutdown pass has finished, so the second
    /// `ExitRequested` is allowed through.
    pub quitting: AtomicBool,
    /// Electron's userData folder (`<config_dir>/productionaio`), kept so
    /// projects, thumbnails and the setup flag carry over from 1.x.
    pub user_data: PathBuf,
    /// Display-sleep blocker, held for the app's lifetime and dropped on quit.
    pub keep_awake: Mutex<Option<keepawake::KeepAwake>>,
}

fn user_data_dir() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("productionaio")
}

/// Marks the app as quitting and releases the sleep blocker. Called by
/// `updater::install` before it shuts the backend down.
pub fn begin_quit(app: &AppHandle) {
    let st = app.state::<AppState>();
    st.quitting.store(true, Ordering::SeqCst);
    let released = st.keep_awake.lock().map(|mut g| g.take());
    drop(released);
}

/// Undoes `begin_quit` when an update install fails and the app keeps running.
pub fn cancel_quit(app: &AppHandle) {
    let st = app.state::<AppState>();
    st.quitting.store(false, Ordering::SeqCst);
    let mut guard = match st.keep_awake.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    if guard.is_none() {
        *guard = platform::keep_display_awake();
    }
}

fn err(message: impl std::fmt::Display) -> Value {
    json!({ "status": "error", "message": message.to_string() })
}

fn s(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
}

fn s_or(args: &Value, key: &str, default: &str) -> String {
    s(args, key).unwrap_or_else(|| default.to_owned())
}

fn port_or(args: &Value, key: &str, default: u64) -> u64 {
    args.get(key)
        .and_then(Value::as_u64)
        .filter(|p| *p > 0)
        .unwrap_or(default)
}

async fn forward(app: &AppHandle, kind: &str, data: Value) -> Value {
    backend::send(app, kind, data).await
}

/// Switcher channels (`gostream:*`, `tricaster:*`) share one shape.
async fn switcher(app: &AppHandle, family: &str, op: &str, args: &Value) -> Value {
    let (prefix, id_key, default_id, default_port) = match family {
        "gostream" => ("GOSTREAM", "gs_id", "gostream1", 19010),
        _ => ("TRICASTER", "tc_id", "tricaster1", 5952),
    };
    match op {
        "connect" => {
            let data = json!({
                "ip": args.get("ip").cloned().unwrap_or(Value::Null),
                "port": port_or(args, "port", default_port),
                id_key: s_or(args, id_key, default_id),
            });
            forward(app, &format!("{prefix}_CONNECT"), data).await
        }
        "disconnect" => {
            let data = json!({ id_key: s(args, id_key) });
            forward(app, &format!("{prefix}_DISCONNECT"), data).await
        }
        _ => {
            let command = match op {
                "set-program" => "program",
                "set-preview" => "preview",
                other => other,
            };
            let data = json!({
                id_key: s_or(args, id_key, default_id),
                "command": command,
                "input": args.get("input").cloned().unwrap_or(Value::Null),
            });
            forward(app, &format!("{prefix}_COMMAND"), data).await
        }
    }
}

fn is_localhost_url(url: &str) -> bool {
    let rest = url.split("://").nth(1).unwrap_or(url);
    let host = rest.split(['/', ':']).next().unwrap_or("");
    matches!(host, "localhost" | "127.0.0.1" | "0.0.0.0" | "[::1]")
}

fn thumb_root(app: &AppHandle) -> PathBuf {
    thumbs::root(&app.state::<AppState>().user_data)
}

fn direct_bridge_settings(app: &AppHandle) -> direct_bridge::Settings {
    direct_bridge::Settings::new(&app.state::<AppState>().user_data)
}

/// The bridge flags are read at launch, so a toggle restarts the local
/// backend. A remote-operator session has no local backend to restart.
fn restart_local_backend_for_bridge(app: &AppHandle) {
    if app.state::<AppState>().remote.is_active() {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move { backend::restart(&handle).await });
}

fn setup_flag(app: &AppHandle) -> PathBuf {
    app.state::<AppState>()
        .user_data
        .join("setup-complete.json")
}

/// The relay credential for 2.0.0. The open-source build never embeds a shared
/// secret, so the token comes from the operator's own environment or config.
fn relay_token(app: &AppHandle) -> Value {
    let from_env = std::env::var("PAIO_RELAY_TOKEN")
        .ok()
        .filter(|t| !t.is_empty());
    let from_file = || {
        let path = app.state::<AppState>().user_data.join("relay.json");
        let text = std::fs::read_to_string(path).ok()?;
        let v: Value = serde_json::from_str(&text).ok()?;
        s(&v, "token")
    };
    match from_env.or_else(from_file) {
        Some(token) => json!({ "token": token, "mode": "secret" }),
        None => json!({ "token": "", "mode": "secret", "reason": "Relay not configured" }),
    }
}

fn relay_auth_status(app: &AppHandle) -> Value {
    let has_token = relay_token(app)["token"]
        .as_str()
        .is_some_and(|t| !t.is_empty());
    json!({
        "mode": "secret",
        "hasToken": has_token,
        "authorizationDenied": false,
        "expiresAt": Value::Null,
        "tenant": Value::Null,
        "role": Value::Null,
        "consecutiveFailures": 0,
        "inFallback": false,
        "mints": 0,
        "refreshes": 0,
        "failures": 0,
        "fallbacks": 0,
    })
}

async fn pick_save_path(app: &AppHandle, default_name: String) -> Option<PathBuf> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Export Project")
        .set_file_name(default_name)
        .add_filter("ProductionAIO Project", &["paio", "json"])
        .save_file(move |path| {
            let _ = tx.send(path);
        });
    rx.await.ok().flatten().and_then(|p| p.into_path().ok())
}

async fn pick_open_path(app: &AppHandle) -> Option<PathBuf> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Import Project")
        .add_filter("ProductionAIO Project", &["paio", "json"])
        .pick_file(move |path| {
            let _ = tx.send(path);
        });
    rx.await.ok().flatten().and_then(|p| p.into_path().ok())
}

/// The single command behind `window.electronAPI.invoke(channel, args)`.
#[tauri::command]
async fn ipc(app: AppHandle, channel: String, args: Option<Value>) -> Result<Value, String> {
    let args = args.unwrap_or(Value::Null);
    let reply = match channel.as_str() {
        "send-command" => {
            let kind = s(&args, "type").unwrap_or_default();
            let data = args.get("data").cloned().unwrap_or_else(|| json!({}));
            forward(&app, &kind, data).await
        }
        "get-ptz-hls-url" => {
            let data = json!({
                "stream_name": args.get("stream_name").cloned().unwrap_or(Value::Null),
                "rtsp_url": args.get("rtsp_url").cloned().unwrap_or(Value::Null),
                "rtsp_user": s_or(&args, "rtsp_user", ""),
                "rtsp_password": s_or(&args, "rtsp_password", ""),
            });
            let reply = forward(&app, "GET_PTZ_HLS_URL", data).await;
            let remote = app.state::<AppState>().remote.is_active();
            let local_url = reply
                .get("url")
                .or_else(|| reply.get("hls_url"))
                .and_then(Value::as_str)
                .is_some_and(is_localhost_url);
            if remote && local_url {
                json!({
                    "status": "error",
                    "relay_viewport_unavailable": true,
                    "message": "Live camera preview is only available on the host computer",
                })
            } else {
                reply
            }
        }
        c if c.starts_with("gostream:") || c.starts_with("tricaster:") => {
            let (family, op) = c.split_once(':').unwrap_or((c, ""));
            switcher(&app, family, op, &args).await
        }
        "connect-remote-bridge" => {
            let url = args.get("url").cloned().unwrap_or(Value::Null);
            let token = args.get("authToken").cloned().unwrap_or(Value::Null);
            match remote::connect_bridge(&app, url, token).await {
                Ok(v) => v,
                Err(e) => err(e),
            }
        }
        "disconnect-remote-bridge" => {
            remote::disconnect(&app);
            backend::restart(&app).await;
            json!({ "status": "ok" })
        }
        "connect-relay" => {
            // As in main.js, the shell picks the credential, not the renderer.
            let credential = relay_token(&app);
            let token = s_or(&credential, "token", "");
            if token.is_empty() {
                let reason = s_or(&credential, "reason", "Relay authorization required");
                return Ok(err(reason));
            }
            let field = |k: &str| args.get(k).cloned().unwrap_or(Value::Null);
            let params = remote::RelayParams {
                relay_url: s_or(&args, "relayUrl", ""),
                token,
                bridge_id: field("bridgeId"),
                operator_name: field("operatorName"),
                join_code: field("joinCode"),
                persistent_id: field("persistentId"),
            };
            match remote::connect_relay(&app, params).await {
                Ok(v) => v,
                Err(e) => err(e),
            }
        }
        "relay:get-token" => relay_token(&app),
        "relay:auth-status" => relay_auth_status(&app),
        "push-config" => {
            let config = args.get("config").cloned().unwrap_or(Value::Null);
            remote::push_config(&app, config).await
        }
        "disconnect-relay" => {
            remote::disconnect_relay(&app);
            json!({ "status": "ok" })
        }
        "get-connection-mode" => {
            let st = app.state::<AppState>();
            let remote = st.remote.is_active();
            let connected = if remote {
                true
            } else {
                st.backend.is_connected()
            };
            json!({ "mode": if remote { "remote" } else { "local" }, "connected": connected })
        }
        "check-first-launch" => json!({ "isFirstLaunch": !setup_flag(&app).exists() }),
        "complete-setup" => {
            let flag = setup_flag(&app);
            let body = json!({ "completedAt": iso_now() }).to_string();
            let written = flag
                .parent()
                .map(std::fs::create_dir_all)
                .transpose()
                .and_then(|_| std::fs::write(&flag, body));
            match written {
                Ok(()) => json!({ "status": "ok" }),
                Err(e) => err(e),
            }
        }
        "export-project" => {
            let name = s_or(&args, "profileName", "project");
            match pick_save_path(&app, format!("{name}.paio")).await {
                None => json!({ "status": "canceled" }),
                Some(path) => {
                    let data = json!({ "name": name, "path": path.to_string_lossy() });
                    forward(&app, "EXPORT_PROJECT", data).await
                }
            }
        }
        "import-project" => match pick_open_path(&app).await {
            None => json!({ "status": "canceled" }),
            Some(path) => {
                forward(
                    &app,
                    "IMPORT_PROJECT",
                    json!({ "path": path.to_string_lossy() }),
                )
                .await
            }
        },
        // The renderer prepends this string to relative thumb paths (App.jsx).
        "preset-thumb-base-url" => json!(thumbs::base_url()),
        "preset-thumb-save" => thumbs::save(&thumb_root(&app), &args),
        "preset-thumb-load-anim" => {
            thumbs::load_anim(&thumb_root(&app), args.get("path").and_then(Value::as_str))
        }
        "preset-thumb-delete" => {
            thumbs::delete(&thumb_root(&app), args.get("path").and_then(Value::as_str))
        }
        "restart-backend" => {
            // backend::restart also resets the crash-restart counter, as main.js did.
            let handle = app.clone();
            tauri::async_runtime::spawn(async move { backend::restart(&handle).await });
            json!({ "status": "ok" })
        }
        "direct-bridge:get" => direct_bridge_settings(&app).status(),
        "direct-bridge:set-enabled" => {
            let enabled = args == Value::Bool(true);
            let settings = direct_bridge_settings(&app);
            let before = settings.get().enabled;
            match settings.set_enabled(enabled) {
                Ok(_) => {
                    if before != enabled {
                        restart_local_backend_for_bridge(&app);
                    }
                    settings.status()
                }
                Err(e) => err(e),
            }
        }
        "direct-bridge:regenerate-token" => {
            let settings = direct_bridge_settings(&app);
            match settings.regenerate_token() {
                Ok(state) => {
                    if state.enabled {
                        restart_local_backend_for_bridge(&app);
                    }
                    settings.status()
                }
                Err(e) => err(e),
            }
        }
        "get-network-interfaces" => json!(platform::network_interfaces()),
        "check-for-updates" => {
            let saved = s(&args, "channel");
            updater::check(&app, saved.as_deref(), false).await
        }
        "download-update" => updater::download(&app).await,
        "install-update" => updater::install(&app).await,
        "open-external" => {
            let url = s_or(&args, "url", "");
            let allowed = url.starts_with("https://")
                || url.starts_with("http://")
                || url.starts_with("mailto:");
            if !allowed {
                err("Only http(s) and mailto links can be opened")
            } else {
                match app.opener().open_url(url, None::<&str>) {
                    Ok(()) => json!({ "status": "ok" }),
                    Err(e) => err(e),
                }
            }
        }
        other => return Err(format!("Unknown IPC channel: {other}")),
    };
    Ok(reply)
}

fn iso_now() -> String {
    // Seconds precision is enough for the setup flag; avoids a chrono dependency.
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let (y, m, d) = civil_from_days(days as i64);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// Howard Hinnant's days-to-civil conversion (proleptic Gregorian, UTC).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + i64::from(m <= 2);
    (y, m, d)
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let check_updates =
        MenuItemBuilder::with_id("check-updates", "Check for Updates...").build(app)?;
    let reset_all = MenuItemBuilder::with_id("reset-all", "Reset All Data...").build(app)?;
    // Not PredefinedMenuItem::quit: that calls NSApp terminate: directly, which
    // bypasses ExitRequested and the clean backend shutdown.
    let quit_label = if cfg!(target_os = "macos") {
        "Quit ProductionAIO"
    } else {
        "Exit"
    };
    let quit = MenuItemBuilder::with_id("quit", quit_label)
        .accelerator("CmdOrCtrl+Q")
        .build(app)?;
    let new_project = MenuItemBuilder::with_id("new-project", "New Project")
        .accelerator("CmdOrCtrl+Shift+N")
        .build(app)?;
    let settings = MenuItemBuilder::with_id("settings", "Settings")
        .accelerator("CmdOrCtrl+,")
        .build(app)?;
    let disconnect = MenuItemBuilder::with_id("disconnect", "Disconnect")
        .accelerator("CmdOrCtrl+D")
        .build(app)?;
    let dashboard = MenuItemBuilder::with_id("dashboard", "Dashboard")
        .accelerator("CmdOrCtrl+Shift+D")
        .build(app)?;
    let reload = MenuItemBuilder::with_id("reload", "Reload")
        .accelerator("CmdOrCtrl+R")
        .build(app)?;
    let force_reload = MenuItemBuilder::with_id("force-reload", "Force Reload")
        .accelerator("CmdOrCtrl+Shift+R")
        .build(app)?;
    let reset_zoom = MenuItemBuilder::with_id("reset-zoom", "Actual Size")
        .accelerator("CmdOrCtrl+0")
        .build(app)?;
    let zoom_in = MenuItemBuilder::with_id("zoom-in", "Zoom In")
        .accelerator("CmdOrCtrl+=")
        .build(app)?;
    let zoom_out = MenuItemBuilder::with_id("zoom-out", "Zoom Out")
        .accelerator("CmdOrCtrl+-")
        .build(app)?;

    let mut file = SubmenuBuilder::new(app, "File")
        .item(&new_project)
        .item(&settings)
        .separator()
        .item(&dashboard)
        .item(&disconnect);
    if !cfg!(target_os = "macos") {
        file = file
            .separator()
            .item(&check_updates)
            .item(&reset_all)
            .separator()
            .item(&quit);
    } else {
        file = file.separator().close_window();
    }
    let file = file.build()?;

    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    let mut view = SubmenuBuilder::new(app, "View")
        .item(&reload)
        .item(&force_reload);
    if cfg!(debug_assertions) {
        let devtools = MenuItemBuilder::with_id("toggle-devtools", "Toggle Developer Tools")
            .accelerator("Alt+CmdOrCtrl+I")
            .build(app)?;
        view = view.item(&devtools);
    }
    let fullscreen = PredefinedMenuItem::fullscreen(app, None)?;
    let view = view
        .separator()
        .item(&reset_zoom)
        .item(&zoom_in)
        .item(&zoom_out)
        .separator()
        .item(&fullscreen)
        .build()?;

    let window = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .build()?;

    let menu = Menu::new(app)?;
    if cfg!(target_os = "macos") {
        let app_menu = SubmenuBuilder::new(app, "ProductionAIO")
            .about(None)
            .separator()
            .item(&check_updates)
            .item(&reset_all)
            .separator()
            .services()
            .separator()
            .hide()
            .hide_others()
            .show_all()
            .separator()
            .item(&quit)
            .build()?;
        menu.append(&app_menu)?;
    }
    menu.append_items(&[&file, &edit, &view, &window])?;
    Ok(menu)
}

/// Zoom steps match Chromium's (Electron's `zoomIn`/`zoomOut`).
const ZOOM_STEPS: [f64; 13] = [
    0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0,
];

fn handle_menu(app: &AppHandle, id: &str) {
    if id == "quit" {
        // Same path as any other requested exit: SHUTDOWN, then exit.
        if !app.state::<AppState>().quitting.load(Ordering::SeqCst) {
            shutdown_then_exit(app.clone(), 0);
        }
        return;
    }
    let Some(win) = app.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    match id {
        "check-updates" | "reset-all" | "new-project" | "settings" | "disconnect" | "dashboard" => {
            let _ = win.emit("menu-action", id);
        }
        "reload" | "force-reload" => {
            let _ = win.eval("window.location.reload()");
        }
        "reset-zoom" | "zoom-in" | "zoom-out" => {
            static ZOOM: Mutex<usize> = Mutex::new(7);
            let Ok(mut idx) = ZOOM.lock() else { return };
            *idx = match id {
                "zoom-in" => (*idx + 1).min(ZOOM_STEPS.len() - 1),
                "zoom-out" => idx.saturating_sub(1),
                _ => 7,
            };
            let _ = win.set_zoom(ZOOM_STEPS[*idx]);
        }
        #[cfg(debug_assertions)]
        "toggle-devtools" => {
            if win.is_devtools_open() {
                win.close_devtools();
            } else {
                win.open_devtools();
            }
        }
        _ => {}
    }
}

/// Values the renderer reads synchronously at load (`constants.js`), plus the
/// `window.electronAPI` shim itself, which lives in `src/desktop-bridge.js`.
fn init_script(app: &AppHandle) -> String {
    let info = app.package_info();
    let props = json!({
        "platform": std::env::consts::OS.replace("macos", "darwin").replace("windows", "win32"),
        "arch": match std::env::consts::ARCH { "x86_64" => "x64", "aarch64" => "arm64", a => a },
        "appVersion": info.version.to_string(),
        "buildDate": option_env!("PAIO_BUILD_DATE").unwrap_or(""),
    });
    format!("window.__PAIO_DESKTOP__ = {props};")
}

fn create_window(app: &AppHandle) -> tauri::Result<()> {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW) {
        let _ = win.show();
        let _ = win.set_focus();
        return Ok(());
    }
    WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::App("index.html".into()))
        .title("ProductionAIO")
        .inner_size(1400.0, 900.0)
        .min_inner_size(420.0, 560.0)
        .background_color(tauri::window::Color(0x0a, 0x0c, 0x0f, 0xff))
        .visible(false)
        .initialization_script(init_script(app))
        .on_page_load(|win, payload| {
            if payload.event() == PageLoadEvent::Finished {
                let _ = win.show();
            }
        })
        .build()?;
    Ok(())
}

fn focus_main(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

/// Clean shutdown: stop the event stream, `SHUTDOWN` the local backend, kill
/// leftovers (orphaned go2rtc on :1984), release the sleep blocker, then exit.
fn shutdown_then_exit(app: AppHandle, code: i32) {
    tauri::async_runtime::spawn(async move {
        begin_quit(&app);
        // shutdown() also clears the orphaned go2rtc on :1984.
        backend::shutdown(&app).await;
        app.exit(code);
    });
}

pub fn run() {
    let user_data = user_data_dir();
    logging::init(&user_data);

    let app = tauri::Builder::default()
        // single-instance must be the first plugin registered.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            focus_main(app)
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppState {
            backend: Default::default(),
            remote: Default::default(),
            updates: Default::default(),
            quitting: AtomicBool::new(false),
            user_data,
            keep_awake: Mutex::new(None),
        })
        .register_asynchronous_uri_scheme_protocol(thumbs::SCHEME, |ctx, request, responder| {
            let root = thumb_root(ctx.app_handle());
            let path = request.uri().path().to_owned();
            std::thread::spawn(move || {
                let response = match thumbs::resolve(&root, &path) {
                    Some((body, mime)) => tauri::http::Response::builder()
                        .status(200)
                        .header("Content-Type", mime)
                        .header("Cache-Control", "no-cache")
                        .body(body),
                    None => tauri::http::Response::builder()
                        .status(404)
                        .body(Vec::new()),
                };
                if let Ok(response) = response {
                    responder.respond(response);
                }
            });
        })
        .invoke_handler(tauri::generate_handler![ipc])
        .setup(|app| {
            let handle = app.handle().clone();
            platform::trigger_local_network_permission();
            *handle.state::<AppState>().keep_awake.lock().unwrap() = platform::keep_display_awake();
            handle.set_menu(build_menu(&handle)?)?;
            handle.on_menu_event(|app, event| handle_menu(app, event.id().as_ref()));
            let backend_handle = handle.clone();
            // The single REQ-socket owner; without it every command times out.
            backend::spawn_worker(handle.clone());
            backend::start(&backend_handle);
            create_window(&handle)?;
            if !cfg!(debug_assertions) {
                let update_handle = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    updater::check(&update_handle, None, true).await;
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build the ProductionAIO shell");

    app.run(|app, event| match event {
        RunEvent::ExitRequested { api, code, .. } => {
            let st = app.state::<AppState>();
            if st.quitting.load(Ordering::SeqCst) {
                return;
            }
            // Last window closed: macOS keeps running (dock reopen), others quit.
            if code.is_none() && cfg!(target_os = "macos") {
                api.prevent_exit();
                return;
            }
            api.prevent_exit();
            shutdown_then_exit(app.clone(), code.unwrap_or(0));
        }
        // Backstop for exits that never raised ExitRequested (macOS terminate:
        // from the Dock, AppleScript or logout). A no-op after a clean shutdown.
        RunEvent::Exit => {
            begin_quit(app);
            backend::shutdown_blocking(app);
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            let _ = create_window(app);
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20_805), (2026, 12, 18));
        assert_eq!(civil_from_days(11_016), (2000, 2, 29));
    }

    #[test]
    fn localhost_detection() {
        assert!(is_localhost_url("http://127.0.0.1:1984/api/stream.m3u8"));
        assert!(is_localhost_url("http://localhost/x"));
        assert!(!is_localhost_url("https://bridge.example.com/hls"));
    }

    #[test]
    fn arg_helpers() {
        let v = json!({ "a": "x", "b": "", "p": 0 });
        assert_eq!(s(&v, "a").as_deref(), Some("x"));
        assert_eq!(s(&v, "b"), None);
        assert_eq!(s_or(&v, "b", "d"), "d");
        assert_eq!(port_or(&v, "p", 19010), 19010);
    }
}
