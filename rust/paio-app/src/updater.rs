//! In-app updates from GitHub Releases (`productionaio/productionaio`).
//!
//! Every release carries a signed `latest.json` written by the Tauri bundler.
//! Stable reads the one on `/releases/latest` (GitHub excludes prereleases
//! there); beta reads the newest release that has one, prereleases included.
//! The download is verified against the public key in `tauri.conf.json`
//! before it is installed.
//!
//! The renderer contract is unchanged from electron-updater: `check-for-updates`
//! returns `{status:'update-available'|'up-to-date'|'error', ...}`, and the
//! `update-*` events drive the banner.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Error as UpdError, Update, UpdaterExt};

use crate::logging::{error as log_err, log};
use crate::AppState;

pub const REPO: &str = "productionaio/productionaio";
const STABLE_FEED: &str =
    "https://github.com/productionaio/productionaio/releases/latest/download/latest.json";
const RELEASES_API: &str =
    "https://api.github.com/repos/productionaio/productionaio/releases?per_page=30";
const FEED_ASSET: &str = "latest.json";
const TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Default)]
pub struct Updates {
    /// The release found by the last check, waiting for `download-update`.
    pending: Mutex<Option<Update>>,
    /// Verified bytes waiting for `install-update`.
    downloaded: Mutex<Option<(Update, Vec<u8>)>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Channel {
    Stable,
    Beta,
}

/// The renderer's `paio:update-channel` wins; with none saved, a beta build
/// stays on beta (what electron-updater did by reading the app's own version).
pub fn channel(saved: Option<&str>, current: &str) -> Channel {
    match saved {
        Some("beta") => Channel::Beta,
        Some("stable") => Channel::Stable,
        _ if current.contains('-') => Channel::Beta,
        _ => Channel::Stable,
    }
}

/// Error codes understood by `src/update-status.js`. Raw diagnostics stay in
/// the log; the renderer only ever sees one of these.
pub fn classify(err: &UpdError) -> &'static str {
    match err {
        UpdError::Minisign(_) | UpdError::SignatureUtf8(_) | UpdError::Base64(_) => {
            "UPDATE_SIGNATURE"
        }
        _ => "UPDATE_UNAVAILABLE",
    }
}

fn failure(code: &str, current: &str) -> Value {
    json!({"status": "error", "code": code, "currentVersion": current})
}

/// Pick the newest non-draft release that ships the update feed.
pub fn newest_feed(releases: &Value) -> Option<(semver::Version, String)> {
    releases
        .as_array()?
        .iter()
        .filter(|r| r["draft"] != Value::Bool(true))
        .filter_map(|r| {
            let tag = r["tag_name"].as_str()?;
            let version = semver::Version::parse(tag.trim_start_matches('v')).ok()?;
            let url = r["assets"]
                .as_array()?
                .iter()
                .find(|a| a["name"] == FEED_ASSET)?["browser_download_url"]
                .as_str()?;
            Some((version, url.to_string()))
        })
        .max_by(|a, b| a.0.cmp(&b.0))
}

async fn feed_url(channel: Channel) -> Result<String, &'static str> {
    if channel == Channel::Stable {
        return Ok(STABLE_FEED.to_string());
    }
    let client = reqwest::Client::builder()
        .timeout(TIMEOUT)
        .user_agent(concat!("ProductionAIO/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| "UPDATE_UNAVAILABLE")?;
    let resp = client
        .get(RELEASES_API)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| {
            log_err(&format!("⚠️ release list failed: {e}"));
            "UPDATE_UNAVAILABLE"
        })?;
    if !resp.status().is_success() {
        log_err(&format!("⚠️ release list: HTTP {}", resp.status().as_u16()));
        return Err("UPDATE_UNAVAILABLE");
    }
    let releases: Value = resp.json().await.map_err(|_| "UPDATE_UNAVAILABLE")?;
    // No release carries a feed yet: quiet on startup, explained on a manual check.
    newest_feed(&releases)
        .map(|(_, url)| url)
        .ok_or("BETA_FEED_UNAVAILABLE")
}

fn state(app: &AppHandle) -> tauri::State<'_, AppState> {
    app.state::<AppState>()
}

fn current_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

/// `check-for-updates`. With `notify`, also emits the startup events.
pub async fn check(app: &AppHandle, saved_channel: Option<&str>, notify: bool) -> Value {
    let current = current_version(app);
    if notify && cfg!(debug_assertions) {
        return json!({"status": "up-to-date", "currentVersion": current});
    }
    let channel = channel(saved_channel, &current);
    let result = check_inner(app, channel, &current).await;
    match &result {
        Ok(Some(update)) => {
            log(&format!("📦 Update available: v{}", update.version));
            let version = update.version.clone();
            let notes = update.body.clone().unwrap_or_default();
            *state(app).updates.pending.lock().unwrap() = Some(update.clone());
            if notify {
                let _ = app.emit(
                    "update-available",
                    json!({"version": version, "releaseNotes": notes}),
                );
            }
            json!({"status": "update-available", "version": version, "currentVersion": current})
        }
        Ok(None) => {
            log("📦 App is up to date");
            if notify {
                let _ = app.emit("update-not-available", Value::Null);
            }
            json!({"status": "up-to-date", "currentVersion": current})
        }
        Err(code) => {
            let f = failure(code, &current);
            if notify {
                let _ = app.emit("update-error", f.clone());
            }
            f
        }
    }
}

async fn check_inner(
    app: &AppHandle,
    channel: Channel,
    current: &str,
) -> Result<Option<Update>, &'static str> {
    let url = feed_url(channel).await?;
    let endpoint = url.parse().map_err(|_| "UPDATE_UNAVAILABLE")?;
    let updater = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .and_then(|b| b.timeout(TIMEOUT).build())
        .map_err(|e| {
            log_err(&format!("⚠️ updater setup failed: {e}"));
            "UPDATE_UNAVAILABLE"
        })?;
    match updater.check().await {
        Ok(found) => Ok(found.filter(|u| is_newer(&u.version, current))),
        Err(e) => {
            log_err(&format!("⚠️ update check failed: {e}"));
            Err(classify(&e))
        }
    }
}

fn is_newer(remote: &str, current: &str) -> bool {
    match (
        semver::Version::parse(remote),
        semver::Version::parse(current),
    ) {
        (Ok(r), Ok(c)) => r > c,
        _ => false,
    }
}

/// `download-update`: starts the download and returns at once; progress and
/// completion arrive as events, like electron-updater's.
pub async fn download(app: &AppHandle) -> Value {
    if cfg!(debug_assertions) {
        return json!({"status": "no-updater"});
    }
    let update = state(app).updates.pending.lock().unwrap().clone();
    let Some(update) = update else {
        return json!({"status": "error", "message": "No update has been found yet. Check for updates first."});
    };
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let started = Instant::now();
        let mut transferred: u64 = 0;
        let mut last_percent: i64 = -1;
        let progress_app = app2.clone();
        let result = update
            .download(
                |chunk, total| {
                    transferred += chunk as u64;
                    let percent = total.filter(|t| *t > 0).map(|t| (transferred * 100 / t) as i64).unwrap_or(0);
                    if percent != last_percent {
                        last_percent = percent;
                        let secs = started.elapsed().as_secs_f64().max(0.001);
                        let _ = progress_app.emit(
                            "update-download-progress",
                            json!({"percent": percent, "bytesPerSecond": (transferred as f64 / secs) as u64,
                                   "transferred": transferred, "total": total}),
                        );
                    }
                },
                || {},
            )
            .await;
        match result {
            Ok(bytes) => {
                log("📦 Update downloaded — prompting restart");
                *state(&app2).updates.downloaded.lock().unwrap() = Some((update, bytes));
                let _ = app2.emit("update-downloaded", Value::Null);
            }
            Err(e) => {
                log_err(&format!("⚠️ Update download failed: {e}"));
                let _ = app2.emit(
                    "update-error",
                    failure(classify(&e), &current_version(&app2)),
                );
            }
        }
    });
    json!({"status": "downloading"})
}

/// `install-update`: install the verified download, then restart into it.
pub async fn install(app: &AppHandle) -> Value {
    if cfg!(debug_assertions) {
        return json!({"status": "no-updater"});
    }
    let ready = state(app).updates.downloaded.lock().unwrap().take();
    let Some((update, bytes)) = ready else {
        return json!({"status": "error", "message": "The update has not finished downloading."});
    };
    // Stop the backend first: on Windows the installer replaces files it holds.
    crate::begin_quit(app);
    crate::backend::shutdown(app).await;
    match update.install(bytes) {
        Ok(()) => {
            log("📦 Update installed — restarting");
            app.restart();
        }
        Err(e) => {
            log_err(&format!("⚠️ Update install failed: {e}"));
            // Keep the booth usable: bring the backend back.
            crate::cancel_quit(app);
            crate::backend::start(app);
            json!({"status": "error", "message": "The update could not be installed."})
        }
    }
}

/// Manual-download page for a version (the banner's fallback).
pub fn release_page(version: Option<&str>) -> String {
    match version.filter(|v| semver::Version::parse(v.trim_start_matches('v')).is_ok()) {
        Some(v) => format!(
            "https://github.com/{REPO}/releases/tag/v{}",
            v.trim_start_matches('v')
        ),
        None => format!("https://github.com/{REPO}/releases/latest"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_prefers_the_saved_setting() {
        assert_eq!(channel(None, "2.0.0"), Channel::Stable);
        assert_eq!(channel(None, "2.0.1-beta.1"), Channel::Beta);
        assert_eq!(channel(Some("stable"), "2.0.1-beta.1"), Channel::Stable);
        assert_eq!(channel(Some("beta"), "2.0.0"), Channel::Beta);
        assert_eq!(channel(Some("junk"), "2.0.0"), Channel::Stable);
    }

    #[test]
    fn beta_feed_is_the_newest_release_that_ships_one() {
        let asset = |tag: &str| json!({"name": "latest.json", "browser_download_url": format!("https://x/{tag}/latest.json")});
        let releases = json!([
            {"tag_name": "v2.1.0-beta.10", "draft": false, "assets": [asset("b10")]},
            {"tag_name": "v2.1.0-beta.2", "draft": false, "assets": [asset("b2")]},
            {"tag_name": "v2.2.0", "draft": true, "assets": [asset("draft")]},
            {"tag_name": "v3.0.0", "draft": false, "assets": [{"name": "Production-AIO.dmg"}]},
            {"tag_name": "nightly", "draft": false, "assets": [asset("n")]},
            {"tag_name": "v2.0.0", "draft": false, "assets": [asset("s")]},
        ]);
        let (v, url) = newest_feed(&releases).unwrap();
        assert_eq!(v.to_string(), "2.1.0-beta.10");
        assert_eq!(url, "https://x/b10/latest.json");
        assert!(newest_feed(
            &json!([{"tag_name": "v1.4.20", "assets": [{"name": "latest-mac.yml"}]}])
        )
        .is_none());
        assert!(newest_feed(&json!({"message": "rate limited"})).is_none());
    }

    #[test]
    fn version_order_matches_update_status_js() {
        for (a, b) in [
            ("1.4.21-beta.2", "1.4.21-beta.1"),
            ("1.4.21-beta.10", "1.4.21-beta.2"),
            ("1.4.21", "1.4.21-beta.2"),
            ("2.0.0", "1.4.21-beta.3"),
        ] {
            assert!(is_newer(a, b), "{a} > {b}");
        }
        assert!(!is_newer("1.4.21-beta.1", "1.4.21"));
        assert!(!is_newer("2.0.0", "2.0.0"));
        assert!(!is_newer("garbage", "2.0.0"));
    }

    #[test]
    fn signature_failures_are_told_apart_and_nothing_raw_leaks() {
        assert_eq!(
            classify(&UpdError::SignatureUtf8("x".into())),
            "UPDATE_SIGNATURE"
        );
        assert_eq!(classify(&UpdError::ReleaseNotFound), "UPDATE_UNAVAILABLE");
        assert_eq!(
            classify(&UpdError::Network("private path".into())),
            "UPDATE_UNAVAILABLE"
        );
        let f = failure("UPDATE_UNAVAILABLE", "2.0.0");
        assert_eq!(
            f,
            json!({"status": "error", "code": "UPDATE_UNAVAILABLE", "currentVersion": "2.0.0"})
        );
    }

    #[test]
    fn release_page_only_trusts_a_version() {
        assert_eq!(
            release_page(Some("2.0.1")),
            "https://github.com/productionaio/productionaio/releases/tag/v2.0.1"
        );
        assert_eq!(
            release_page(Some("v2.0.1-beta.1")),
            "https://github.com/productionaio/productionaio/releases/tag/v2.0.1-beta.1"
        );
        assert_eq!(
            release_page(Some("../../evil")),
            "https://github.com/productionaio/productionaio/releases/latest"
        );
        assert_eq!(
            release_page(None),
            "https://github.com/productionaio/productionaio/releases/latest"
        );
    }
}
