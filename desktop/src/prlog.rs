//! An opt-in trace of the pull request approval window (Settings → This app → PR window log).
//! It records what the window was asked to do and what it did: requests added and removed,
//! open / close / focus calls, clicks on Deny / Draft / Open PR and the server's answers. It
//! exists to explain a window that stays on screen and ignores every click. Off, nothing is
//! written. The file is capped: past `MAX` bytes it moves to `prwin.log.1` and starts again.

use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};

static ON: AtomicBool = AtomicBool::new(false);
static FILE: Mutex<()> = Mutex::new(());
const MAX: u64 = 2 * 1024 * 1024;

pub fn enabled() -> bool {
    ON.load(Relaxed)
}

pub fn set_enabled(on: bool) {
    let was = ON.swap(on, Relaxed);
    if on && !was {
        write(&format!("log on, desktop {}", env!("CARGO_PKG_VERSION")));
    }
}

pub fn path() -> PathBuf {
    rune::dirs::AppDirs::new(crate::theme::PREFS_ID).map_or_else(|| PathBuf::from("prwin.log"), |d| d.data().join("prwin.log"))
}

/// One line, when the log is on. Takes a closure so a log that is off costs no formatting.
pub fn log(msg: impl FnOnce() -> String) {
    if enabled() {
        write(&msg());
    }
}

fn write(msg: &str) {
    let _guard = FILE.lock().unwrap_or_else(|e| e.into_inner());
    let path = path();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > MAX) {
        let _ = std::fs::rename(&path, path.with_extension("log.1"));
    }
    let thread = std::thread::current();
    let line = format!("{} [{}] {msg}\n", stamp(), thread.name().unwrap_or("?"));
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = f.write_all(line.as_bytes());
    }
}

/// Local time with milliseconds: `2026-12-02 10:57:05.123`.
fn stamp() -> String {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let secs = now.as_secs() as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    #[cfg(unix)]
    unsafe {
        libc::localtime_r(&secs, &mut tm);
    }
    #[cfg(windows)]
    unsafe {
        libc::localtime_s(&mut tm, &secs);
    }
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec,
        now.subsec_millis()
    )
}
