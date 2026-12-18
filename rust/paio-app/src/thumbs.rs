//! PTZ preset thumbnails on disk (port of the `preset-thumb-*` handlers).
//!
//! Stored under `<userData>/preset-thumbs/<slug(profile)>/<slug(camera)>/`.
//! Paths handed to the renderer are RELATIVE to that root; the renderer turns
//! them into URLs on the `paio-thumb` scheme, which [`resolve`] serves.

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use serde_json::{json, Value};

pub const SCHEME: &str = "paio-thumb";

pub fn root(user_data: &Path) -> PathBuf {
    user_data.join("preset-thumbs")
}

/// URL prefix the renderer prepends to relative thumb paths.
pub fn base_url() -> String {
    // WebView2 only serves custom schemes as http://<scheme>.localhost/.
    if cfg!(windows) {
        format!("http://{SCHEME}.localhost/")
    } else {
        format!("{SCHEME}://localhost/")
    }
}

fn slug(s: Option<&str>) -> String {
    let s = s.filter(|s| !s.is_empty()).unwrap_or("default");
    let mut out = String::new();
    let mut in_run = false;
    for c in s.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
            in_run = false;
        } else if !in_run {
            out.push('_');
            in_run = true;
        }
    }
    out.chars().take(80).collect()
}

/// Resolve a renderer-supplied relative path against the thumbs root and
/// guarantee it cannot escape it. A compromised renderer could otherwise pass
/// `../../etc/passwd` (read) or `../../../some-dir` (recursive delete).
pub fn sanitize(root: &Path, rel: &str) -> Result<PathBuf, String> {
    if rel.is_empty() {
        return Err("path required".into());
    }
    let norm = rel.replace('\\', "/");
    if norm.starts_with('/') || Path::new(rel).is_absolute() || norm.chars().nth(1) == Some(':') {
        return Err("absolute path rejected".into());
    }
    if norm.split('/').any(|seg| seg == "..") {
        return Err("parent traversal rejected".into());
    }
    let mut abs = root.to_path_buf();
    for comp in Path::new(&norm).components() {
        match comp {
            Component::Normal(c) => abs.push(c),
            Component::CurDir => {}
            _ => return Err("path escapes thumbs root".into()),
        }
    }
    if !abs.starts_with(root) {
        return Err("path escapes thumbs root".into());
    }
    Ok(abs)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn decode_data_url(u: Option<&str>) -> Option<Vec<u8>> {
    let u = u?;
    let rest = u.strip_prefix("data:image/")?;
    let (subtype, b64) = rest.split_once(";base64,")?;
    if subtype.is_empty() || !subtype.chars().all(|c| c.is_ascii_alphabetic()) {
        return None;
    }
    base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .ok()
}

fn err(message: impl Into<String>) -> Value {
    json!({"status": "error", "message": message.into()})
}

pub fn save(root: &Path, args: &Value) -> Value {
    let s = |k: &str| args.get(k).and_then(Value::as_str);
    let camera_id = s("cameraId").filter(|c| !c.is_empty());
    let slot = args.get("slot").filter(|v| !v.is_null());
    let (Some(camera_id), Some(slot)) = (camera_id, slot) else {
        return err("cameraId+slot required");
    };
    let slot = match slot {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    let base_rel = format!("{}/{}", slug(s("profileName")), slug(Some(camera_id)));
    let dir = match sanitize(root, &base_rel) {
        Ok(d) => d,
        Err(e) => return err(e),
    };
    if let Err(e) = fs::create_dir_all(&dir) {
        return err(e.to_string());
    }
    match s("kind") {
        Some("still") => {
            let Some(buf) = decode_data_url(s("dataUrl")) else {
                return err("invalid dataUrl");
            };
            let name = format!("still_{slot}.jpeg");
            if let Err(e) = fs::write(dir.join(&name), buf) {
                return err(e.to_string());
            }
            json!({"status": "ok", "path": format!("{base_rel}/{name}"), "mtime": now_ms()})
        }
        Some("anim-frames") => {
            let frames: Vec<&str> = args
                .get("frames")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            if frames.is_empty() {
                return err("frames required");
            }
            // Each anim slot lives in its own subdir, wiped on save so
            // re-recording cleanly replaces the prior frame set.
            let anim_name = format!("anim_{slot}");
            let anim_dir = dir.join(&anim_name);
            let _ = fs::remove_dir_all(&anim_dir);
            if let Err(e) = fs::create_dir_all(&anim_dir) {
                return err(e.to_string());
            }
            let mut written = Vec::new();
            for (i, frame) in frames.iter().enumerate() {
                let Some(buf) = decode_data_url(Some(frame)) else {
                    continue;
                };
                let name = format!("frame_{i:03}.jpeg");
                if let Err(e) = fs::write(anim_dir.join(&name), buf) {
                    return err(e.to_string());
                }
                written.push(name);
            }
            let fps = args
                .get("fps")
                .filter(|v| v.as_f64().is_some_and(|f| f != 0.0))
                .cloned()
                .unwrap_or(json!(8));
            let manifest =
                json!({"fps": fps, "frames": written, "captured": crate::logging::iso_now()});
            if let Err(e) = fs::write(anim_dir.join("manifest.json"), manifest.to_string()) {
                return err(e.to_string());
            }
            json!({"status": "ok", "path": format!("{base_rel}/{anim_name}"), "mtime": now_ms(), "frames": written.len()})
        }
        other => err(format!("unknown kind {}", other.unwrap_or("undefined"))),
    }
}

pub fn load_anim(root: &Path, rel: Option<&str>) -> Value {
    let Some(rel) = rel.filter(|r| !r.is_empty()) else {
        return err("path required");
    };
    let dir = match sanitize(root, rel) {
        Ok(d) => d,
        Err(e) => return err(e),
    };
    let file = dir.join("manifest.json");
    let Ok(text) = fs::read_to_string(&file) else {
        return err("manifest missing");
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(m) => {
            let fps = m
                .get("fps")
                .filter(|v| v.as_f64().is_some_and(|f| f != 0.0))
                .cloned()
                .unwrap_or(json!(8));
            let frames = m.get("frames").cloned().unwrap_or(json!([]));
            json!({"status": "ok", "fps": fps, "frames": frames})
        }
        Err(e) => err(e.to_string()),
    }
}

pub fn delete(root: &Path, rel: Option<&str>) -> Value {
    let Some(rel) = rel.filter(|r| !r.is_empty()) else {
        return json!({"status": "ok"});
    };
    match sanitize(root, rel) {
        Ok(abs) => {
            // Stills are files, anims are directories.
            if abs.is_dir() {
                let _ = fs::remove_dir_all(&abs);
            } else {
                let _ = fs::remove_file(&abs);
            }
            json!({"status": "ok"})
        }
        Err(e) => err(e),
    }
}

/// Serve a `paio-thumb` request path. Returns (bytes, mime) or None for 404.
pub fn resolve(root: &Path, url_path: &str) -> Option<(Vec<u8>, &'static str)> {
    let decoded = percent_encoding::percent_decode_str(url_path.trim_start_matches('/'))
        .decode_utf8()
        .ok()?;
    let abs = sanitize(root, &decoded).ok()?;
    let bytes = fs::read(&abs).ok()?;
    let mime = match abs.extension().and_then(|e| e.to_str()) {
        Some("jpeg" | "jpg") => "image/jpeg",
        Some("png") => "image/png",
        Some("json") => "application/json",
        _ => "application/octet-stream",
    };
    Some((bytes, mime))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("paio-thumbs-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn sanitize_rejects_escapes_and_accepts_relative_paths() {
        let root = Path::new("/tmp/thumbs");
        for bad in [
            "../../etc/passwd",
            "/etc/passwd",
            "..\\..\\secret",
            "foo/../../bar",
            "",
            "C:\\Windows",
            "C:/x",
        ] {
            assert!(sanitize(root, bad).is_err(), "{bad} must be rejected");
        }
        assert_eq!(
            sanitize(root, "profile/cam/still_0.jpeg").unwrap(),
            root.join("profile/cam/still_0.jpeg")
        );
        assert_eq!(
            sanitize(root, "profile/cam/anim_0").unwrap(),
            root.join("profile/cam/anim_0")
        );
    }

    #[test]
    fn slug_matches_the_js_regex() {
        assert_eq!(slug(Some("Sunday Service!!")), "Sunday_Service_");
        assert_eq!(slug(None), "default");
        assert_eq!(slug(Some("")), "default");
        assert_eq!(slug(Some(&"a".repeat(100))).len(), 80);
    }

    #[test]
    fn still_and_anim_round_trip_through_the_scheme() {
        let root = tmp("rt");
        let jpeg = base64::engine::general_purpose::STANDARD.encode([0xff, 0xd8, 0xff]);
        let url = format!("data:image/jpeg;base64,{jpeg}");
        let r = save(
            &root,
            &json!({"profileName": "Main", "cameraId": "cam 1", "slot": 3, "kind": "still", "dataUrl": url}),
        );
        assert_eq!(r["status"], "ok");
        assert_eq!(r["path"], "Main/cam_1/still_3.jpeg");
        let (bytes, mime) = resolve(&root, "/Main/cam_1/still_3.jpeg").unwrap();
        assert_eq!(
            (bytes.as_slice(), mime),
            (&[0xff, 0xd8, 0xff][..], "image/jpeg")
        );
        assert!(resolve(&root, "/../../etc/passwd").is_none());

        let r = save(
            &root,
            &json!({"cameraId": "c", "slot": "1", "kind": "anim-frames", "frames": [url, "junk", url], "fps": 12}),
        );
        assert_eq!(r["frames"], 2);
        let m = load_anim(&root, r["path"].as_str());
        assert_eq!(
            m,
            json!({"status": "ok", "fps": 12, "frames": ["frame_000.jpeg", "frame_002.jpeg"]})
        );

        assert_eq!(delete(&root, r["path"].as_str())["status"], "ok");
        assert_eq!(
            load_anim(&root, r["path"].as_str())["message"],
            "manifest missing"
        );
        assert_eq!(delete(&root, Some("../x"))["status"], "error");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn save_validates_input() {
        let root = tmp("val");
        assert_eq!(
            save(&root, &json!({"slot": 1}))["message"],
            "cameraId+slot required"
        );
        assert_eq!(
            save(
                &root,
                &json!({"cameraId": "c", "slot": 1, "kind": "still", "dataUrl": "nope"})
            )["message"],
            "invalid dataUrl"
        );
        assert_eq!(
            save(&root, &json!({"cameraId": "c", "slot": 1, "kind": "gif"}))["message"],
            "unknown kind gif"
        );
        let _ = fs::remove_dir_all(&root);
    }
}
