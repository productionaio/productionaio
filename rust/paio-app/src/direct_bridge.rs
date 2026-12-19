//! Booth-side switch for the direct (tailnet) bridge. Port of
//! `src/direct-bridge-settings.js`: same file (`<userData>/direct-bridge.json`),
//! same shape, same launch flags, so a 1.x booth keeps its token.
//!
//! Remote operation in 2.0.0 is peer-to-peer over Tailscale/Headscale: the
//! operator connects straight to the booth's bridge on :8765. The backend
//! accepts only tailnet and loopback peers and requires this token.

use std::path::{Path, PathBuf};

use base64::Engine;
use serde_json::{json, Value};

pub const FILE_NAME: &str = "direct-bridge.json";
pub const PORT: u16 = 8765;
const MIN_TOKEN_LEN: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct State {
    pub enabled: bool,
    pub token: Option<String>,
}

pub struct Settings {
    dir: PathBuf,
}

/// Tailscale's CGNAT range, 100.64.0.0/10.
pub fn is_tailnet_ipv4(addr: &str) -> bool {
    match addr.parse::<std::net::Ipv4Addr>() {
        Ok(ip) => {
            let o = ip.octets();
            o[0] == 100 && (64..=127).contains(&o[1])
        }
        Err(_) => false,
    }
}

/// Tailscale's ULA prefix, fd7a:115c:a1e0::/48.
pub fn is_tailnet_ipv6(addr: &str) -> bool {
    addr.to_ascii_lowercase().starts_with("fd7a:115c:a1e0:")
}

fn new_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("No secure random source: {e}"))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

impl Settings {
    pub fn new(dir: &Path) -> Self {
        Self {
            dir: dir.to_path_buf(),
        }
    }

    fn file(&self) -> PathBuf {
        self.dir.join(FILE_NAME)
    }

    /// Unreadable or malformed settings read as "off, no token" (fail closed).
    pub fn get(&self) -> State {
        let Ok(text) = std::fs::read_to_string(self.file()) else {
            return State::default();
        };
        let Ok(data) = serde_json::from_str::<Value>(&text) else {
            return State::default();
        };
        State {
            enabled: data["enabled"] == Value::Bool(true),
            token: data["token"]
                .as_str()
                .filter(|t| t.len() >= MIN_TOKEN_LEN)
                .map(str::to_owned),
        }
    }

    fn write(&self, state: &State) -> Result<(), String> {
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let file = self.file();
        let tmp = file.with_extension("json.tmp");
        let body = serde_json::to_string_pretty(&json!({
            "enabled": state.enabled,
            "token": state.token,
        }))
        .map_err(|e| e.to_string())?;
        write_private(&tmp, body.as_bytes())?;
        std::fs::rename(&tmp, &file).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn set_enabled(&self, enabled: bool) -> Result<State, String> {
        let mut state = self.get();
        state.enabled = enabled;
        if state.enabled && state.token.is_none() {
            state.token = Some(new_token()?);
        }
        self.write(&state)?;
        Ok(state)
    }

    pub fn regenerate_token(&self) -> Result<State, String> {
        let mut state = self.get();
        state.token = Some(new_token()?);
        self.write(&state)?;
        Ok(state)
    }

    /// Extra backend arguments and environment. Off (or no token) adds nothing,
    /// so the backend never opens :8765 unauthenticated.
    pub fn backend_launch(&self) -> (Vec<String>, Vec<(String, String)>) {
        match self.get() {
            State {
                enabled: true,
                token: Some(token),
            } => (
                vec!["--bridge".into(), "--bridge-port".into(), PORT.to_string()],
                vec![("PAIO_BRIDGE_TOKEN".into(), token)],
            ),
            _ => (vec![], vec![]),
        }
    }

    /// Reply for the `direct-bridge:*` channels (same shape as main.js).
    pub fn status(&self) -> Value {
        let State { enabled, token } = self.get();
        json!({
            "status": "ok",
            "enabled": enabled,
            "token": token,
            "port": PORT,
            "tailnetAddresses": tailnet_addresses(),
        })
    }
}

#[cfg(unix)]
fn write_private(path: &Path, body: &[u8]) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)
        .map_err(|e| e.to_string())?;
    f.write_all(body).map_err(|e| e.to_string())
}

#[cfg(not(unix))]
fn write_private(path: &Path, body: &[u8]) -> Result<(), String> {
    std::fs::write(path, body).map_err(|e| e.to_string())
}

/// This machine's tailnet addresses, for the "share this address" field.
pub fn tailnet_addresses() -> Vec<String> {
    use network_interface::{NetworkInterface, NetworkInterfaceConfig};
    let Ok(list) = NetworkInterface::show() else {
        return vec![];
    };
    let mut out = vec![];
    for iface in list {
        for addr in iface.addr {
            let ip = addr.ip();
            if ip.is_loopback() {
                continue;
            }
            let s = ip.to_string();
            if (is_tailnet_ipv4(&s) || is_tailnet_ipv6(&s)) && !out.contains(&s) {
                out.push(s);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "paio-direct-bridge-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn tailnet_ranges() {
        assert!(is_tailnet_ipv4("100.64.0.1"));
        assert!(is_tailnet_ipv4("100.127.255.254"));
        assert!(!is_tailnet_ipv4("100.63.0.1"));
        assert!(!is_tailnet_ipv4("100.128.0.1"));
        assert!(!is_tailnet_ipv4("192.168.1.10"));
        assert!(is_tailnet_ipv6("fd7a:115c:a1e0::1"));
        assert!(!is_tailnet_ipv6("fe80::1"));
    }

    #[test]
    fn off_by_default_and_launch_adds_nothing() {
        let s = Settings::new(&tmp());
        assert_eq!(s.get(), State::default());
        assert_eq!(s.backend_launch(), (vec![], vec![]));
    }

    #[test]
    fn enabling_creates_a_token_and_launch_flags() {
        let dir = tmp();
        let s = Settings::new(&dir);
        let st = s.set_enabled(true).unwrap();
        let token = st.token.clone().unwrap();
        assert!(token.len() >= MIN_TOKEN_LEN);
        let (args, env) = s.backend_launch();
        assert_eq!(args, ["--bridge", "--bridge-port", "8765"]);
        assert_eq!(env, [("PAIO_BRIDGE_TOKEN".to_string(), token.clone())]);
        // Disabling keeps the token but stops launching the bridge.
        s.set_enabled(false).unwrap();
        assert_eq!(s.get().token.as_deref(), Some(token.as_str()));
        assert_eq!(s.backend_launch(), (vec![], vec![]));
        // Regenerating replaces it.
        assert_ne!(s.regenerate_token().unwrap().token.unwrap(), token);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.join(FILE_NAME))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_1x_settings_file_keeps_its_token() {
        // Exactly what 1.x's direct-bridge-settings.js wrote
        // (JSON.stringify(state, null, 2), 32 random bytes as base64url).
        let dir = tmp();
        std::fs::create_dir_all(&dir).unwrap();
        let token = "Vq3n0bJ8rX2kLw9sT4yZpA7cE1uH6mD5fG0iK8oQ2rS";
        std::fs::write(
            dir.join(FILE_NAME),
            format!("{{\n  \"enabled\": true,\n  \"token\": \"{token}\"\n}}"),
        )
        .unwrap();
        let s = Settings::new(&dir);
        assert_eq!(s.get().token.as_deref(), Some(token));
        assert!(!s.backend_launch().0.iter().any(|a| a.contains(token)));
        // Survives disable/re-enable from a fresh instance.
        s.set_enabled(false).unwrap();
        let again = Settings::new(&dir).set_enabled(true).unwrap();
        assert_eq!(again.token.as_deref(), Some(token));
        // A non-boolean "enabled" reads as off.
        std::fs::write(
            dir.join(FILE_NAME),
            format!("{{\"enabled\":\"yes\",\"token\":\"{token}\"}}"),
        )
        .unwrap();
        assert!(!s.get().enabled);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn short_or_malformed_tokens_fail_closed() {
        let dir = tmp();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(FILE_NAME), r#"{"enabled":true,"token":"short"}"#).unwrap();
        let s = Settings::new(&dir);
        assert_eq!(s.get().token, None);
        assert_eq!(s.backend_launch(), (vec![], vec![]));
        std::fs::write(dir.join(FILE_NAME), "not json").unwrap();
        assert_eq!(s.get(), State::default());
        let _ = std::fs::remove_dir_all(dir);
    }
}
