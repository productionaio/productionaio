//! Process-wide log: stdout/stderr plus `<userData>/paio-backend.log`, the
//! same file the Electron shell wrote, so support instructions don't change.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

static LOG_FILE: OnceLock<Mutex<File>> = OnceLock::new();

pub fn init(user_data: &Path) {
    let _ = std::fs::create_dir_all(user_data);
    if let Ok(mut f) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(user_data.join("paio-backend.log"))
    {
        let _ = writeln!(f, "\n--- Session started {} ---", iso_now());
        let _ = LOG_FILE.set(Mutex::new(f));
    }
}

pub fn log(message: &str) {
    write(message, false)
}

pub fn error(message: &str) {
    write(message, true)
}

fn write(message: &str, is_error: bool) {
    // A closed stdout (EPIPE) must never take the shell down.
    if is_error {
        let _ = writeln!(std::io::stderr(), "{message}");
    } else {
        let _ = writeln!(std::io::stdout(), "{message}");
    }
    if let Some(f) = LOG_FILE.get() {
        if let Ok(mut f) = f.lock() {
            let _ = writeln!(f, "[{}] {message}", iso_now());
        }
    }
}

/// `new Date().toISOString()` without pulling in a date crate.
pub fn iso_now() -> String {
    let d = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    iso_from_millis(d.as_millis() as i64)
}

fn iso_from_millis(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        sod / 3600,
        (sod % 3600) / 60,
        sod % 60
    )
}

#[cfg(test)]
mod tests {
    #[test]
    fn iso_matches_javascript() {
        assert_eq!(super::iso_from_millis(0), "1970-01-01T00:00:00.000Z");
        // new Date(1797552000123).toISOString()
        assert_eq!(
            super::iso_from_millis(1_797_552_000_123),
            "2026-12-18T00:00:00.123Z"
        );
        assert_eq!(
            super::iso_from_millis(951_782_400_000),
            "2000-02-29T00:00:00.000Z"
        );
    }
}
