//! OS-level helpers: process cleanup by port, the macOS Local Network
//! permission trigger, network interface listing and a display keep-awake.

use std::collections::BTreeMap;
use std::net::{Ipv4Addr, SocketAddrV4, UdpSocket};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde_json::{json, Value};

use crate::logging::log;

/// Ports a previous run may still hold: ZMQ (5555, fallback 5557) and go2rtc.
const BACKEND_PORTS: [u16; 3] = [5555, 5557, 1984];

/// PIDs listening on `port`, excluding our own process.
#[cfg(unix)]
fn pids_on_port(port: u16) -> Vec<u32> {
    let out = Command::new("lsof")
        .arg(format!("-ti:{port}"))
        .stderr(Stdio::null())
        .output();
    let me = std::process::id();
    out.map(|o| {
        String::from_utf8_lossy(&o.stdout)
            .lines()
            .filter_map(|l| l.trim().parse().ok())
            .filter(|p| *p != me)
            .collect()
    })
    .unwrap_or_default()
}

#[cfg(windows)]
fn pids_on_port(port: u16) -> Vec<u32> {
    use std::os::windows::process::CommandExt;
    let out = Command::new("netstat")
        .args(["-ano"])
        .creation_flags(0x0800_0000)
        .output();
    let needle = format!(":{port}");
    let mut pids: Vec<u32> = out
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .filter(|l| l.contains("LISTENING"))
                .filter_map(|l| {
                    let cols: Vec<&str> = l.split_whitespace().collect();
                    let local = cols.get(1)?;
                    if !local.ends_with(&needle) {
                        return None;
                    }
                    cols.last()?.parse().ok()
                })
                .filter(|p| *p != 0)
                .collect()
        })
        .unwrap_or_default();
    pids.sort_unstable();
    pids.dedup();
    pids
}

/// Ask a process to exit (SIGTERM; taskkill /T on Windows).
pub fn terminate(pid: u32) {
    #[cfg(unix)]
    unsafe {
        libc::kill(pid as libc::pid_t, libc::SIGTERM);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // SIGTERM doesn't exist on Windows; take the whole tree down.
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(0x0800_0000)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// Whether `pid` still exists. Windows `terminate` is already synchronous
/// (`taskkill /F`), so there is nothing to wait for there.
pub fn is_alive(pid: u32) -> bool {
    #[cfg(unix)]
    unsafe {
        libc::kill(pid as libc::pid_t, 0) == 0
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

/// Hard kill after the grace period (no-op if it already exited).
pub fn force_kill(pid: u32) {
    #[cfg(unix)]
    unsafe {
        libc::kill(pid as libc::pid_t, libc::SIGKILL);
    }
    #[cfg(windows)]
    terminate(pid);
}

pub fn kill_port_listeners(port: u16) -> bool {
    let pids = pids_on_port(port);
    for pid in &pids {
        log(&format!("🧹 Killing zombie process {pid} on port {port}"));
        terminate(*pid);
    }
    !pids.is_empty()
}

/// Clear a backend (and its go2rtc) left behind by a crashed previous run.
pub fn kill_zombie_backend() {
    let mut any = false;
    for port in BACKEND_PORTS {
        any |= kill_port_listeners(port);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/IM", "paio-backend.exe", "/F"])
            .creation_flags(0x0800_0000)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    if any {
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// macOS 27 only prompts for (and lists the app under) Local Network access
/// once the app itself performs a recognised LAN operation. Info.plist keys are
/// necessary but not sufficient, so fire a Bonjour browse and an mDNS multicast
/// join at launch. Best effort: nothing here may fail startup.
pub fn trigger_local_network_permission() {
    if !cfg!(target_os = "macos") {
        return;
    }
    std::thread::spawn(|| {
        if let Ok(mut child) = Command::new("/usr/bin/dns-sd")
            .args(["-B", "_services._dns-sd._udp", "local"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            std::thread::sleep(Duration::from_secs(3));
            let _ = child.kill();
            let _ = child.wait();
        }
    });
    std::thread::spawn(|| {
        if let Ok(sock) = UdpSocket::bind(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0)) {
            let _ = sock.join_multicast_v4(&Ipv4Addr::new(224, 0, 0, 251), &Ipv4Addr::UNSPECIFIED);
            // A query on the wire is the unambiguous trigger; the join alone may not be.
            let query = mdns_ptr_query("_services._dns-sd._udp.local");
            let _ = sock.send_to(
                &query,
                SocketAddrV4::new(Ipv4Addr::new(224, 0, 0, 251), 5353),
            );
            std::thread::sleep(Duration::from_secs(2));
        }
    });
    log("[lan-permission] Bonjour + mDNS multicast browse initiated");
}

/// One-question mDNS PTR query (RFC 6762) for `name`.
fn mdns_ptr_query(name: &str) -> Vec<u8> {
    let mut q = vec![0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]; // id 0, flags 0, QDCOUNT 1
    for label in name.split('.') {
        q.push(label.len() as u8);
        q.extend_from_slice(label.as_bytes());
    }
    q.push(0);
    q.extend_from_slice(&[0, 12, 0, 1]); // QTYPE PTR, QCLASS IN
    q
}

/// Same shape `os.networkInterfaces()` produced for `get-network-interfaces`.
pub fn network_interfaces() -> Value {
    use network_interface::{Addr, NetworkInterface, NetworkInterfaceConfig};
    let Ok(list) = NetworkInterface::show() else {
        return json!([]);
    };

    // The crate lists one entry per address; Node grouped them per name.
    struct Group {
        external: Vec<(String, String)>,
        internal: Vec<(String, String)>,
        mac: Option<String>,
        first_internal: Option<bool>,
    }
    let mut groups: BTreeMap<String, Group> = BTreeMap::new();
    for iface in list {
        let g = groups.entry(iface.name.clone()).or_insert(Group {
            external: vec![],
            internal: vec![],
            mac: None,
            first_internal: None,
        });
        if g.mac.is_none() {
            g.mac = iface
                .mac_addr
                .clone()
                .filter(|m| m != "00:00:00:00:00:00" && !m.is_empty());
        }
        for addr in &iface.addr {
            if let Addr::V4(v4) = addr {
                let loopback = v4.ip.is_loopback();
                g.first_internal.get_or_insert(loopback);
                let mask = v4
                    .netmask
                    .map(|m| m.to_string())
                    .unwrap_or_else(|| "255.255.255.255".into());
                let entry = (v4.ip.to_string(), mask);
                if loopback {
                    g.internal.push(entry)
                } else {
                    g.external.push(entry)
                }
            } else {
                g.first_internal.get_or_insert(iface.internal);
            }
        }
    }

    let mut out: Vec<Value> = groups
        .into_iter()
        .filter_map(|(name, g)| {
            let addrs = if g.external.is_empty() { g.internal } else { g.external };
            if addrs.is_empty() {
                return None;
            }
            Some(json!({
                "name": name,
                "internal": g.first_internal.unwrap_or(false),
                "addresses": addrs.into_iter().map(|(a, m)| json!({"address": a, "netmask": m, "family": "IPv4"})).collect::<Vec<_>>(),
                "mac": g.mac.unwrap_or_else(|| "00:00:00:00:00:00".into()),
            }))
        })
        .collect();
    // External interfaces first, then by name.
    out.sort_by(|a, b| {
        let ai = a["internal"].as_bool().unwrap_or(false);
        let bi = b["internal"].as_bool().unwrap_or(false);
        ai.cmp(&bi)
            .then_with(|| a["name"].as_str().cmp(&b["name"].as_str()))
    });
    Value::Array(out)
}

/// Keep the display awake while the app is open: a long service may go many
/// minutes without input, and camera / switcher control must stay live.
pub fn keep_display_awake() -> Option<keepawake::KeepAwake> {
    match keepawake::Builder::default()
        .display(true)
        .reason("Production control is running")
        .app_name("ProductionAIO")
        .app_reverse_domain("com.productionaio.app")
        .create()
    {
        Ok(k) => {
            log("🔆 Display sleep blocker started");
            Some(k)
        }
        Err(e) => {
            log(&format!("⚠️  Failed to start display sleep blocker: {e}"));
            None
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn mdns_query_encodes_labels() {
        let q = super::mdns_ptr_query("_http._tcp.local");
        assert_eq!(&q[..12], &[0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
        assert_eq!(&q[12..], b"\x05_http\x04_tcp\x05local\x00\x00\x0c\x00\x01");
    }

    #[test]
    fn interfaces_have_the_node_shape() {
        let v = super::network_interfaces();
        let list = v.as_array().expect("array");
        for iface in list {
            assert!(iface["name"].is_string());
            assert!(iface["internal"].is_boolean());
            assert!(iface["mac"].is_string());
            for a in iface["addresses"].as_array().unwrap() {
                assert_eq!(a["family"], "IPv4");
                assert!(a["address"]
                    .as_str()
                    .unwrap()
                    .parse::<std::net::Ipv4Addr>()
                    .is_ok());
            }
        }
        // Externals sort ahead of internals.
        let internals: Vec<bool> = list
            .iter()
            .map(|i| i["internal"].as_bool().unwrap())
            .collect();
        let mut sorted = internals.clone();
        sorted.sort();
        assert_eq!(internals, sorted);
    }
}
