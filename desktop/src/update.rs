//! Updating the app from the build the hooked service holds for it (`/api/desktop/latest`, see
//! `server/desktopUpdates.js`). The app checks a few seconds after it starts and every few hours,
//! offers the newer build, and only on a click downloads it, checks it against the checksum the
//! service published, puts it in place of the running exe and restarts. Windows only for now: that
//! is the one platform a service publishes a build for.

use std::path::PathBuf;

use serde_json::Value;

use crate::app::Hooked;
use crate::{api, fmt};

/// What the service calls the build this app is. `None` where no build is published.
pub const PLATFORM: Option<&str> = if cfg!(all(windows, target_arch = "x86_64")) {
    Some("windows-x64")
} else {
    None
};

const FIRST_CHECK_MS: i64 = 8_000;
const CHECK_EVERY_MS: i64 = 6 * 3_600 * 1_000;

#[derive(Clone, Debug, PartialEq)]
pub struct Offer {
    pub commit: String,
    /// When the commit was made, in seconds: what says which of two builds is newer.
    pub built_at: u64,
    pub date: String,
    pub sha256: Option<String>,
    /// Where the service serves the binary, on the service itself.
    pub url: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Busy {
    #[default]
    Idle,
    Checking,
    Installing,
}

#[derive(Default)]
pub struct State {
    pub busy: Busy,
    due_at: i64,
    /// The build the service holds, newer than this one or not.
    pub latest: Option<Offer>,
    pub error: Option<String>,
}

impl State {
    /// The build to offer: the one the service holds, when it is newer than this app.
    pub fn pending(&self) -> Option<&Offer> {
        self.latest.as_ref().filter(|o| is_newer(o))
    }
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The offer in the service's answer, or None when it holds no build (or one that makes no sense).
pub fn parse_offer(v: &Value) -> Option<Offer> {
    if v["available"].as_bool() != Some(true) {
        return None;
    }
    let url = v["url"].as_str()?;
    // Only the service's own download path is ever fetched, whatever the answer says.
    if !url.starts_with("/api/desktop/download?") {
        return None;
    }
    Some(Offer {
        commit: v["commit"].as_str().filter(|c| !c.is_empty())?.to_string(),
        built_at: v["builtAt"].as_u64()?,
        date: v["date"].as_str().unwrap_or_default().to_string(),
        sha256: v["sha256"]
            .as_str()
            .filter(|h| is_hex64(h))
            .map(str::to_ascii_lowercase),
        url: url.to_string(),
    })
}

/// Newer than the running app: a different commit made later. A build the service holds from an
/// older commit never offers a downgrade.
pub fn newer(own_commit: &str, own_time: u64, offer: &Offer) -> bool {
    offer.commit != own_commit.trim_end_matches('+') && offer.built_at > own_time
}

fn is_newer(offer: &Offer) -> bool {
    let time = env!("HOOKED_BUILD_TIME").parse().unwrap_or(0);
    newer(fmt::BUILD_COMMIT, time, offer)
}

/// The download is the build the service published: its digest is the one in the answer.
pub fn verify(got: &str, want: &str) -> Result<(), String> {
    if got.eq_ignore_ascii_case(want) {
        Ok(())
    } else {
        Err("the download does not match the checksum the service published".into())
    }
}

#[cfg(windows)]
fn sibling(exe: &std::path::Path, suffix: &str) -> PathBuf {
    let mut name = exe.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

/// Downloads the offer next to the running exe, checks it, and puts it in the exe's place: Windows
/// lets a running exe be renamed but not overwritten, so the old one is kept aside until the next
/// start. Returns the path to start again.
#[cfg(windows)]
pub fn install(offer: &Offer) -> Result<PathBuf, String> {
    let want = offer
        .sha256
        .as_deref()
        .ok_or("the service holds no checksum for this build, so it cannot be checked")?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let (new, old) = (sibling(&exe, ".new"), sibling(&exe, ".old"));
    let _ = std::fs::remove_file(&new);
    let got = api::download(&offer.url, &new).inspect_err(|_| {
        let _ = std::fs::remove_file(&new);
    })?;
    if let Err(e) = verify(&got, want) {
        let _ = std::fs::remove_file(&new);
        return Err(e);
    }
    let _ = std::fs::remove_file(&old);
    if let Err(e) = std::fs::rename(&exe, &old) {
        let _ = std::fs::remove_file(&new);
        return Err(format!("could not replace {}: {e}", exe.display()));
    }
    if let Err(e) = std::fs::rename(&new, &exe) {
        let _ = std::fs::rename(&old, &exe);
        return Err(format!("could not put the new build in place: {e}"));
    }
    Ok(exe)
}

#[cfg(not(windows))]
pub fn install(_offer: &Offer) -> Result<PathBuf, String> {
    Err("this platform has no build to update to".into())
}

/// Starts the app again at `exe`. It waits for this process to be gone before it takes the
/// single-instance name (`HOOKED_UPDATE_FROM`).
pub fn relaunch(exe: &std::path::Path) -> Result<(), String> {
    std::process::Command::new(exe)
        .env("HOOKED_UPDATE_FROM", std::process::id().to_string())
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// What an earlier update left beside the exe, once nothing runs from it any more.
pub fn cleanup() {
    #[cfg(windows)]
    if let Ok(exe) = std::env::current_exe() {
        for suffix in [".old", ".new"] {
            let _ = std::fs::remove_file(sibling(&exe, suffix));
        }
    }
}

impl Hooked {
    /// The answer of another service says nothing about this one: forget it and ask again soon.
    pub fn reset_update(&mut self) {
        self.upd.latest = None;
        self.upd.error = None;
        self.upd.due_at = 0;
    }

    pub fn poll_update(&mut self, now: i64) {
        if PLATFORM.is_none() || self.upd.busy != Busy::Idle {
            return;
        }
        if self.upd.due_at == 0 {
            self.upd.due_at = now + FIRST_CHECK_MS;
        }
        if now >= self.upd.due_at {
            self.check_update(false);
        }
    }

    /// Asks the service what build it holds. `manual`: say the outcome, even when there is nothing.
    pub fn check_update(&mut self, manual: bool) {
        let Some(platform) = PLATFORM else {
            return;
        };
        if self.upd.busy != Busy::Idle {
            return;
        }
        self.upd.busy = Busy::Checking;
        self.upd.due_at = fmt::now_ms() + CHECK_EVERY_MS;
        self.spawn(
            move || api::desktop_latest(platform),
            move |s, r, _| {
                s.upd.busy = Busy::Idle;
                match r {
                    Ok(v) => {
                        s.upd.error = None;
                        let before = s.upd.pending().map(|o| o.commit.clone());
                        s.upd.latest = parse_offer(&v);
                        let now = s.upd.pending().map(|o| o.commit.clone());
                        if now.is_some() && now != before {
                            s.flash(
                                format!(
                                    "Update available: {} (Settings → This app)",
                                    now.unwrap_or_default()
                                ),
                                false,
                            );
                        } else if manual {
                            s.flash(
                                if now.is_some() {
                                    "Update available (Settings → This app)"
                                } else {
                                    "✓ This app is up to date"
                                },
                                false,
                            );
                        }
                    }
                    Err(e) => {
                        // A service from before this feature answers 404 to the question.
                        let e = if e == "HTTP 404" {
                            "this service does not offer updates".to_string()
                        } else {
                            e
                        };
                        s.upd.error = Some(e.clone());
                        if manual {
                            s.flash(format!("✗ Update check: {e}"), true);
                        }
                    }
                }
            },
        );
    }

    /// Downloads and installs the offered build, then restarts the app on it.
    pub fn install_update(&mut self) {
        let Some(offer) = self.upd.pending().cloned() else {
            return;
        };
        if self.upd.busy != Busy::Idle {
            return;
        }
        self.upd.busy = Busy::Installing;
        self.upd.error = None;
        self.flash("Downloading the update…", false);
        self.spawn(
            move || install(&offer),
            |s, r, tx| match r.and_then(|exe| relaunch(&exe)) {
                Ok(()) => tx.quit(),
                Err(e) => {
                    s.upd.busy = Busy::Idle;
                    s.upd.error = Some(e.clone());
                    s.flash(format!("✗ Update: {e}"), true);
                }
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const HEX: &str = "ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12ab12";

    fn answer() -> Value {
        json!({
            "available": true, "platform": "windows-x64", "commit": "abc1234", "builtAt": 1795000000u64,
            "date": "2026-11-28", "size": 9, "file": "hooked-rune.exe", "sha256": HEX,
            "url": "/api/desktop/download?platform=windows-x64"
        })
    }

    #[test]
    fn the_offer_is_read_from_the_services_answer() {
        let o = parse_offer(&answer()).expect("offer");
        assert_eq!((o.commit.as_str(), o.built_at, o.date.as_str()), ("abc1234", 1795000000, "2026-11-28"));
        assert_eq!(o.sha256.as_deref(), Some(HEX));
    }

    #[test]
    fn nothing_is_offered_without_a_build_or_for_a_foreign_url() {
        assert_eq!(parse_offer(&json!({ "available": false })), None);
        let mut a = answer();
        a["url"] = json!("http://elsewhere.example/hooked-rune.exe");
        assert_eq!(parse_offer(&a), None);
        let mut a = answer();
        a["commit"] = json!("");
        assert_eq!(parse_offer(&a), None);
    }

    #[test]
    fn a_missing_or_malformed_checksum_is_no_checksum() {
        let mut a = answer();
        a["sha256"] = json!("nope");
        assert_eq!(parse_offer(&a).expect("offer").sha256, None);
        a.as_object_mut().unwrap().remove("sha256");
        assert_eq!(parse_offer(&a).expect("offer").sha256, None);
    }

    #[test]
    fn only_a_later_commit_is_newer() {
        let o = parse_offer(&answer()).expect("offer");
        assert!(newer("1111111", 1794000000, &o));
        assert!(newer("1111111+", 1794000000, &o));
        assert!(!newer("abc1234", 1794000000, &o), "same commit");
        assert!(!newer("abc1234+", 1794000000, &o), "same commit, with edits");
        assert!(!newer("1111111", 1796000000, &o), "an older build is no update");
        assert!(!newer("1111111", 1795000000, &o), "made at the same time");
    }

    #[test]
    fn the_checksum_must_match() {
        assert!(verify(HEX, HEX).is_ok());
        assert!(verify(&HEX.to_uppercase(), HEX).is_ok());
        assert!(verify(&"00".repeat(32), HEX).is_err());
    }
}
