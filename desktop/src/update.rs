//! Updating the app from the latest pre-release build. The app asks its own service
//! (`GET /api/updates`, see docs/updates.md), which relays what the rolling GitHub pre-release says,
//! a few seconds after it starts and every few hours. It offers a newer build, and only on a click
//! downloads it from GitHub, checks it against the checksum the pre-release lists, puts it in place
//! of the running app (Windows: the exe, macOS: the `.app`, Linux: the binary) and restarts.

use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::app::Hooked;
use crate::{api, fmt};

/// What the pre-release calls the build this app is. `None` where none is published (macOS on
/// Intel, say).
pub const PLATFORM: Option<&str> = if cfg!(all(windows, target_arch = "x86_64")) {
    Some("windows-x64")
} else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
    Some("macos-arm64")
} else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
    Some("linux-x64")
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
    /// Where GitHub serves the asset: always a release download (`is_github_download`).
    pub url: String,
    /// The commit the service runs, when it says it is behind this build.
    pub service_behind: Option<String>,
}

impl Offer {
    /// What to tell next to the offer when the service lags behind the build on offer.
    pub fn warning(&self) -> Option<String> {
        self.service_behind
            .as_deref()
            .map(|server| behind_warning(server, &self.commit))
    }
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
    /// Whether the service has answered: "up to date" is only true after that.
    pub checked: bool,
    /// The latest build for this platform, newer than this one or not.
    pub latest: Option<Offer>,
    pub error: Option<String>,
}

impl State {
    /// The build to offer: the latest one, when it is newer than this app.
    pub fn pending(&self) -> Option<&Offer> {
        self.latest.as_ref().filter(|o| is_newer(o))
    }
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A release asset on GitHub: the only place an update is ever fetched from, whatever the service's
/// answer says. The query and fragment do not count towards the path.
pub fn is_github_download(url: &str) -> bool {
    let path = url.split(['?', '#']).next().unwrap_or_default();
    path.starts_with("https://github.com/") && path.contains("/releases/download/")
}

/// The message next to an offer the service is too old for.
pub fn behind_warning(server_commit: &str, build_commit: &str) -> String {
    format!(
        "Your hooked service is behind this build (it runs {server_commit}, this build is {build_commit}). The app may rely on features the service does not have yet: update the service first."
    )
}

/// The offer for `platform` in the service's `/api/updates` answer. `Ok(None)`: nothing for this
/// platform, or an entry that makes no sense; `Err`: the service has no information to give.
pub fn parse_updates(v: &Value, platform: &str) -> Result<Option<Offer>, String> {
    let latest = &v["latest"];
    if latest.is_null() {
        return Err(match v["error"].as_str().filter(|e| !e.is_empty()) {
            Some(e) => format!("the service has no pre-release information ({e})"),
            None => "the service has no pre-release information yet".into(),
        });
    }
    let asset = &latest["assets"][platform];
    let Some(url) = asset["url"].as_str().filter(|u| is_github_download(u)) else {
        return Ok(None);
    };
    let (Some(commit), Some(built_at)) = (
        latest["commit"].as_str().filter(|c| !c.is_empty()),
        latest["builtAt"].as_u64(),
    ) else {
        return Ok(None);
    };
    // `null` (it cannot tell) and `false` both mean nothing to warn about.
    let service_behind = if v["serverBehind"].as_bool() == Some(true) {
        v["server"]["commit"].as_str().filter(|c| !c.is_empty()).map(str::to_string)
    } else {
        None
    };
    Ok(Some(Offer {
        commit: commit.to_string(),
        built_at,
        date: latest["date"].as_str().unwrap_or_default().to_string(),
        sha256: asset["sha256"]
            .as_str()
            .filter(|h| is_hex64(h))
            .map(str::to_ascii_lowercase),
        url: url.to_string(),
        service_behind,
    }))
}

/// A service from before this feature answers 404 to the question. `api::read` words that
/// "HTTP 404", or the `error` of the body when there is one, which hooked's own 404 has ("not
/// found"): both mean the route is missing.
pub fn explain_error(e: String) -> String {
    if e == "HTTP 404" || e.eq_ignore_ascii_case("not found") {
        "this service is too old to report updates: update it first".into()
    } else {
        e
    }
}

/// Newer than the running app: a different commit made later. A build from an older commit never
/// offers a downgrade.
pub fn newer(own_commit: &str, own_time: u64, offer: &Offer) -> bool {
    offer.commit != own_commit.trim_end_matches('+') && offer.built_at > own_time
}

fn is_newer(offer: &Offer) -> bool {
    let time = env!("HOOKED_BUILD_TIME").parse().unwrap_or(0);
    newer(fmt::BUILD_COMMIT, time, offer)
}

/// The download is the asset the pre-release lists: its digest is the one in the manifest.
pub fn verify(got: &str, want: &str) -> Result<(), String> {
    if got.eq_ignore_ascii_case(want) {
        Ok(())
    } else {
        Err("the download does not match the checksum the pre-release lists".into())
    }
}

fn checksum(offer: &Offer) -> Result<&str, String> {
    offer
        .sha256
        .as_deref()
        .ok_or_else(|| "the pre-release lists no checksum for this build, so it cannot be checked".into())
}

/// Downloads the offer to `dest` and checks it; nothing is left at `dest` when that fails.
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn fetch(offer: &Offer, dest: &Path) -> Result<(), String> {
    let want = checksum(offer)?;
    if !is_github_download(&offer.url) {
        return Err("the build is not a GitHub release download, so it is refused".into());
    }
    let _ = std::fs::remove_file(dest);
    let got = api::download(&offer.url, dest).inspect_err(|_| {
        let _ = std::fs::remove_file(dest);
    })?;
    verify(&got, want).inspect_err(|_| {
        let _ = std::fs::remove_file(dest);
    })
}

#[cfg(windows)]
fn sibling(exe: &Path, suffix: &str) -> PathBuf {
    let mut name = exe.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

/// Downloads the offer next to the running exe, checks it, and puts it in the exe's place: Windows
/// lets a running exe be renamed but not overwritten, so the old one is kept aside until the next
/// start. Returns what to start again.
#[cfg(windows)]
pub fn install(offer: &Offer) -> Result<PathBuf, String> {
    checksum(offer)?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let (new, old) = (sibling(&exe, ".new"), sibling(&exe, ".old"));
    fetch(offer, &new)?;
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

/// Whether a path is a macOS application bundle.
#[cfg(any(target_os = "macos", test))]
fn is_app(p: &Path) -> bool {
    p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("app"))
}

/// The bundle the running binary lives in (`hooked.app/Contents/MacOS/hooked-rune`): the innermost
/// `.app` among its ancestors. `None` for a binary run on its own, a `cargo run` say.
#[cfg(any(target_os = "macos", test))]
fn bundle_of(exe: &Path) -> Option<PathBuf> {
    exe.ancestors().skip(1).find(|p| is_app(p)).map(Path::to_path_buf)
}

/// Where an update is staged beside the bundle: the swap is two renames, which only work on one
/// volume. Hidden and with no `.app` suffix, so Launch Services never sees them as apps; for
/// `hooked.app` these are the names `scripts/install-app` stages under too.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, PartialEq)]
struct MacStage {
    zip: PathBuf,
    extract: PathBuf,
    next: PathBuf,
    prev: PathBuf,
}

#[cfg(any(target_os = "macos", test))]
fn mac_stage(bundle: &Path) -> Option<MacStage> {
    let dir = bundle.parent()?;
    let stem = bundle.file_stem()?.to_string_lossy();
    let hidden = |kind: &str| dir.join(format!(".{stem}.{kind}"));
    Some(MacStage {
        zip: hidden("update.zip"),
        extract: hidden("update"),
        next: hidden("next"),
        prev: hidden("prev"),
    })
}

/// Puts `next` in the place of `bundle`, keeping the old one at `prev`. A failed rename puts the old
/// app back.
#[cfg(any(target_os = "macos", test))]
fn swap(bundle: &Path, next: &Path, prev: &Path) -> Result<(), String> {
    use std::fs::{remove_dir_all, rename};
    if let Err(e) = rename(bundle, prev) {
        let _ = remove_dir_all(next);
        return Err(format!("could not replace {}: {e}", bundle.display()));
    }
    if let Err(e) = rename(next, bundle) {
        let _ = rename(prev, bundle);
        let _ = remove_dir_all(next);
        return Err(format!("could not put the new app in place: {e}"));
    }
    Ok(())
}

/// What a macOS update stages beside the bundle, minus the old app that `cleanup` takes away later.
#[cfg(target_os = "macos")]
fn clear_staging(stage: &MacStage) {
    let _ = std::fs::remove_file(&stage.zip);
    let _ = std::fs::remove_dir_all(&stage.extract);
    let _ = std::fs::remove_dir_all(&stage.next);
}

/// Downloads the zip next to the running bundle, unpacks it and swaps the new `hooked.app` for the
/// running one. The zip is signed ad hoc already, and a download by this app carries no quarantine
/// attribute, so nothing more is done to the bundle. Returns the bundle to open again.
#[cfg(target_os = "macos")]
pub fn install(offer: &Offer) -> Result<PathBuf, String> {
    checksum(offer)?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let bundle = bundle_of(&exe)
        .ok_or("this app does not run from an .app bundle (a cargo run, say), so it cannot replace itself")?;
    let stage = mac_stage(&bundle).ok_or("could not tell where to stage the update")?;
    clear_staging(&stage);
    let _ = std::fs::remove_dir_all(&stage.prev);
    let staged = (|| -> Result<(), String> {
        let beside = |e: std::io::Error| {
            format!("could not write beside {} (is the folder writable, or does macOS App Management refuse?): {e}", bundle.display())
        };
        fetch(offer, &stage.zip)?;
        let out = std::process::Command::new("/usr/bin/ditto")
            .arg("-xk")
            .arg(&stage.zip)
            .arg(&stage.extract)
            .output()
            .map_err(beside)?;
        if !out.status.success() {
            return Err(format!("could not unpack the update: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
        let app = std::fs::read_dir(&stage.extract)
            .map_err(beside)?
            .flatten()
            .map(|e| e.path())
            .find(|p| is_app(p) && p.is_dir())
            .ok_or("the download holds no app")?;
        // The binary this app runs as: a bundle without it is not a build of this app.
        let name = exe.file_name().ok_or("could not tell the running binary")?;
        if !app.join("Contents/MacOS").join(name).is_file() {
            return Err("the download is not a build of this app".into());
        }
        std::fs::rename(&app, &stage.next).map_err(beside)
    })();
    let _ = std::fs::remove_file(&stage.zip);
    let _ = std::fs::remove_dir_all(&stage.extract);
    if let Err(e) = staged {
        clear_staging(&stage);
        return Err(e);
    }
    swap(&bundle, &stage.next, &stage.prev)?;
    Ok(bundle)
}

/// The binary the pre-release's tarball holds.
#[cfg(target_os = "linux")]
const LINUX_BINARY: &str = "hooked-rune";

/// Downloads the tarball beside the running binary, unpacks it and renames the new binary over the
/// running one (a running file can be replaced by name on Linux, not written to). Returns the path to
/// start again.
#[cfg(target_os = "linux")]
pub fn install(offer: &Offer) -> Result<PathBuf, String> {
    use std::os::unix::fs::PermissionsExt;
    checksum(offer)?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("could not tell where the running binary lives")?;
    // Beside the binary, not in /tmp: the rename over it has to stay on one volume.
    let stage = dir.join(".hooked-rune.update");
    let _ = std::fs::remove_dir_all(&stage);
    std::fs::create_dir(&stage)
        .map_err(|e| format!("could not write beside {} (is the folder writable?): {e}", exe.display()))?;
    let placed = (|| -> Result<(), String> {
        let archive = stage.join("build.tar.gz");
        fetch(offer, &archive)?;
        let out = std::process::Command::new("tar")
            .arg("-xzf")
            .arg(&archive)
            .arg("-C")
            .arg(&stage)
            .output()
            .map_err(|e| format!("could not run tar: {e}"))?;
        if !out.status.success() {
            return Err(format!("could not unpack the update: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
        let new = stage.join(LINUX_BINARY);
        if !std::fs::symlink_metadata(&new).is_ok_and(|m| m.is_file()) {
            return Err(format!("the download holds no {LINUX_BINARY}"));
        }
        std::fs::set_permissions(&new, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
        std::fs::rename(&new, &exe).map_err(|e| format!("could not replace {}: {e}", exe.display()))
    })();
    let _ = std::fs::remove_dir_all(&stage);
    placed.map(|()| exe)
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
pub fn install(_offer: &Offer) -> Result<PathBuf, String> {
    Err("this platform has no build to update to".into())
}

/// Starts the app again, from what `install` returned. It waits for this process to be gone before
/// it takes the single-instance name (`HOOKED_UPDATE_FROM`).
#[cfg(not(target_os = "macos"))]
pub fn relaunch(exe: &Path) -> Result<(), String> {
    std::process::Command::new(exe)
        .env("HOOKED_UPDATE_FROM", std::process::id().to_string())
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Opens the bundle again once this process is gone: `open` on an app that is still quitting brings
/// the old process back (see `scripts/install-app`), and `-n` makes sure a new one starts. The wait
/// is capped, so an old app that does not quit still gets replaced.
#[cfg(target_os = "macos")]
pub fn relaunch(bundle: &Path) -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;
    std::process::Command::new("/bin/sh")
        .args([
            "-c",
            r#"i=0; while kill -0 "$1" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.2; i=$((i+1)); done; exec /usr/bin/open -n "$2""#,
            "sh",
        ])
        .arg(std::process::id().to_string())
        .arg(bundle)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        // Its own group, so that nothing aimed at this app's takes it down with it.
        .process_group(0)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// What an earlier update left beside the app, once nothing runs from it any more.
pub fn cleanup() {
    #[cfg(windows)]
    if let Ok(exe) = std::env::current_exe() {
        for suffix in [".old", ".new"] {
            let _ = std::fs::remove_file(sibling(&exe, suffix));
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(stage) = std::env::current_exe()
        .ok()
        .and_then(|exe| bundle_of(&exe))
        .and_then(|bundle| mac_stage(&bundle))
    {
        clear_staging(&stage);
        let _ = std::fs::remove_dir_all(&stage.prev);
    }
}

impl Hooked {
    /// The answer of another service says nothing about this one: forget it and ask again soon.
    pub fn reset_update(&mut self) {
        self.upd.latest = None;
        self.upd.checked = false;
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

    /// Asks the service what the latest build is. `manual`: say the outcome, even when there is
    /// nothing, and make the service look at GitHub again rather than answer from its hourly copy.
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
            move || api::updates(manual),
            move |s, r, _| {
                s.upd.busy = Busy::Idle;
                match r.and_then(|v| parse_updates(&v, platform)) {
                    Ok(offer) => {
                        s.upd.error = None;
                        s.upd.checked = true;
                        let before = s.upd.pending().map(|o| o.commit.clone());
                        s.upd.latest = offer;
                        let now = s.upd.pending().map(|o| o.commit.clone());
                        // The top bar gives its room to the tabs first: the toast stays short.
                        if let Some(commit) = now.as_deref()
                            && (now != before || manual)
                        {
                            s.flash(format!("Update available: {commit}"), false);
                        } else if manual {
                            s.flash("✓ Up to date", false);
                        }
                    }
                    Err(e) => {
                        let e = explain_error(e);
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
            |s, r, tx| match r.and_then(|target| relaunch(&target)) {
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
    const BASE: &str = "https://github.com/qjoly/hooked/releases/download/edge";

    fn answer() -> Value {
        json!({
            "latest": {
                "commit": "abc1234", "build": 1234, "builtAt": 1795000000u64, "date": "2026-11-28",
                "releaseUrl": "https://github.com/qjoly/hooked/releases/tag/edge",
                "assets": {
                    "linux-x64": { "name": "hooked-desktop-linux-x64.tar.gz", "url": format!("{BASE}/hooked-desktop-linux-x64.tar.gz"), "sha256": HEX, "size": 9 },
                    "macos-arm64": { "name": "hooked-desktop-macos-arm64.zip", "url": format!("{BASE}/hooked-desktop-macos-arm64.zip"), "sha256": HEX, "size": 9 },
                    "android": { "name": "hooked-android.apk", "url": format!("{BASE}/hooked-android.apk"), "sha256": HEX, "size": 9 }
                }
            },
            "server": { "commit": "70aa759", "builtAt": 1794000000u64, "build": 1200 },
            "serverBehind": false,
            "checkedAt": 1795000100u64,
            "error": null
        })
    }

    fn offer(a: &Value, platform: &str) -> Offer {
        parse_updates(a, platform).expect("an answer").expect("an offer")
    }

    #[test]
    fn the_offer_is_the_one_for_this_platform() {
        let o = offer(&answer(), "linux-x64");
        assert_eq!((o.commit.as_str(), o.built_at, o.date.as_str()), ("abc1234", 1795000000, "2026-11-28"));
        assert_eq!(o.sha256.as_deref(), Some(HEX));
        assert_eq!(o.url, format!("{BASE}/hooked-desktop-linux-x64.tar.gz"));
        assert!(offer(&answer(), "macos-arm64").url.ends_with("macos-arm64.zip"));
    }

    #[test]
    fn nothing_is_offered_for_a_platform_with_no_asset() {
        assert_eq!(parse_updates(&answer(), "windows-x64"), Ok(None));
        let mut a = answer();
        a["latest"]["assets"] = Value::Null;
        assert_eq!(parse_updates(&a, "linux-x64"), Ok(None));
        a["latest"].as_object_mut().unwrap().remove("assets");
        assert_eq!(parse_updates(&a, "linux-x64"), Ok(None));
    }

    #[test]
    fn only_a_github_release_download_is_ever_fetched() {
        for url in [
            "/api/desktop/download?platform=linux-x64",
            "http://github.com/qjoly/hooked/releases/download/edge/x.tar.gz",
            "https://github.com.example.com/qjoly/hooked/releases/download/edge/x.tar.gz",
            "https://example.com/qjoly/hooked/releases/download/edge/x.tar.gz",
            "https://github.com/qjoly/hooked/archive/refs/heads/main.tar.gz",
            "https://github.com/qjoly/hooked/releases/latest",
            "https://github.com/qjoly/hooked?next=/releases/download/",
            "https://github.com/qjoly/hooked#/releases/download/",
            "",
        ] {
            let mut a = answer();
            a["latest"]["assets"]["linux-x64"]["url"] = json!(url);
            assert_eq!(parse_updates(&a, "linux-x64"), Ok(None), "{url}");
        }
        let mut a = answer();
        a["latest"]["assets"]["linux-x64"].as_object_mut().unwrap().remove("url");
        assert_eq!(parse_updates(&a, "linux-x64"), Ok(None), "no url at all");
        assert!(is_github_download(&format!("{BASE}/x.zip?download=1")));
    }

    #[test]
    fn a_build_without_a_usable_commit_or_time_is_not_offered() {
        let mut a = answer();
        a["latest"]["commit"] = json!("");
        assert_eq!(parse_updates(&a, "linux-x64"), Ok(None));
        let mut a = answer();
        a["latest"].as_object_mut().unwrap().remove("builtAt");
        assert_eq!(parse_updates(&a, "linux-x64"), Ok(None));
    }

    #[test]
    fn a_missing_or_malformed_checksum_is_no_checksum() {
        let mut a = answer();
        a["latest"]["assets"]["linux-x64"]["sha256"] = json!("nope");
        let o = offer(&a, "linux-x64");
        assert_eq!(o.sha256, None);
        assert!(checksum(&o).is_err(), "such a build is refused");
        a["latest"]["assets"]["linux-x64"]["sha256"] = json!(HEX.repeat(2));
        assert_eq!(offer(&a, "linux-x64").sha256, None, "too long");
        a["latest"]["assets"]["linux-x64"].as_object_mut().unwrap().remove("sha256");
        assert_eq!(offer(&a, "linux-x64").sha256, None);
        a["latest"]["assets"]["linux-x64"]["sha256"] = json!(HEX.to_uppercase());
        assert_eq!(offer(&a, "linux-x64").sha256.as_deref(), Some(HEX), "kept in lower case");
    }

    #[test]
    fn a_service_with_no_release_information_is_an_error() {
        let a = json!({ "latest": null, "server": null, "serverBehind": null, "error": "HTTP 503" });
        let e = parse_updates(&a, "linux-x64").unwrap_err();
        assert!(e.contains("HTTP 503"), "{e}");
        let a = json!({ "latest": null, "error": null });
        assert!(parse_updates(&a, "linux-x64").is_err());
        assert!(parse_updates(&json!({}), "linux-x64").is_err());
    }

    #[test]
    fn a_stale_answer_with_an_error_still_offers_the_last_good_build() {
        let mut a = answer();
        a["error"] = json!("HTTP 503");
        assert!(parse_updates(&a, "linux-x64").unwrap().is_some());
    }

    #[test]
    fn the_service_is_behind_only_when_it_says_so() {
        let mut a = answer();
        assert_eq!(offer(&a, "linux-x64").service_behind, None, "false");
        a["serverBehind"] = Value::Null;
        assert_eq!(offer(&a, "linux-x64").service_behind, None, "null: it cannot tell");
        a.as_object_mut().unwrap().remove("serverBehind");
        assert_eq!(offer(&a, "linux-x64").service_behind, None, "absent");
        a["serverBehind"] = json!(true);
        assert_eq!(offer(&a, "linux-x64").service_behind.as_deref(), Some("70aa759"));
        a["server"] = Value::Null;
        assert_eq!(offer(&a, "linux-x64").service_behind, None, "behind, but nothing to name");
    }

    #[test]
    fn the_warning_names_both_builds() {
        assert_eq!(
            behind_warning("70aa759", "abc1234"),
            "Your hooked service is behind this build (it runs 70aa759, this build is abc1234). The app may rely on features the service does not have yet: update the service first."
        );
        let mut a = answer();
        assert_eq!(offer(&a, "linux-x64").warning(), None);
        a["serverBehind"] = json!(true);
        assert_eq!(
            offer(&a, "linux-x64").warning(),
            Some(behind_warning("70aa759", "abc1234"))
        );
    }

    #[test]
    fn a_missing_route_means_the_service_is_too_old() {
        for e in ["HTTP 404", "not found", "Not Found"] {
            assert!(explain_error(e.to_string()).contains("too old"), "{e}");
        }
        assert_eq!(explain_error("HTTP 500".into()), "HTTP 500");
        assert_eq!(explain_error("connection refused".into()), "connection refused");
    }

    #[test]
    fn only_a_later_commit_is_newer() {
        let o = offer(&answer(), "linux-x64");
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

    #[test]
    fn the_bundle_is_the_app_the_binary_runs_in() {
        assert_eq!(
            bundle_of(Path::new("/Applications/hooked.app/Contents/MacOS/hooked-rune")),
            Some(PathBuf::from("/Applications/hooked.app"))
        );
        assert_eq!(
            bundle_of(Path::new("/Users/me/Apps/hooked (Rune).APP/Contents/MacOS/hooked-rune")),
            Some(PathBuf::from("/Users/me/Apps/hooked (Rune).APP"))
        );
        assert_eq!(bundle_of(Path::new("/Users/me/dev/hooked/desktop/target/release/hooked-rune")), None);
        assert_eq!(bundle_of(Path::new("hooked-rune")), None);
    }

    #[test]
    fn the_update_is_staged_beside_the_bundle() {
        let s = mac_stage(Path::new("/Applications/hooked.app")).expect("stage");
        // The names scripts/install-app swaps through too.
        assert_eq!(s.next, Path::new("/Applications/.hooked.next"));
        assert_eq!(s.prev, Path::new("/Applications/.hooked.prev"));
        assert_eq!(s.zip, Path::new("/Applications/.hooked.update.zip"));
        assert_eq!(s.extract, Path::new("/Applications/.hooked.update"));
        let s = mac_stage(Path::new("/Users/me/Apps/hooked (Rune).app")).expect("stage");
        assert_eq!(s.next, Path::new("/Users/me/Apps/.hooked (Rune).next"));
        for p in [&s.zip, &s.extract, &s.next, &s.prev] {
            assert!(!is_app(p), "{} must not look like an app", p.display());
            assert_eq!(p.parent(), Some(Path::new("/Users/me/Apps")), "one volume with the bundle");
        }
        assert_eq!(mac_stage(Path::new("/")), None);
    }

    /// A scratch folder that goes away with the test.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Scratch {
            let dir = std::env::temp_dir().join(format!("hooked-update-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Scratch(dir)
        }

        /// A folder holding one file saying which build it is.
        fn app(&self, name: &str, build: &str) -> PathBuf {
            let dir = self.0.join(name);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("build"), build).unwrap();
            dir
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn the_swap_puts_the_new_app_in_place_and_keeps_the_old_one_aside() {
        let t = Scratch::new("swap");
        let (bundle, next, prev) = (t.app("hooked.app", "old"), t.app(".hooked.next", "new"), t.0.join(".hooked.prev"));
        swap(&bundle, &next, &prev).expect("swap");
        assert_eq!(std::fs::read_to_string(bundle.join("build")).unwrap(), "new");
        assert_eq!(std::fs::read_to_string(prev.join("build")).unwrap(), "old");
        assert!(!next.exists());
    }

    #[test]
    fn a_failed_swap_puts_the_old_app_back() {
        let t = Scratch::new("undo");
        let (bundle, prev) = (t.app("hooked.app", "old"), t.0.join(".hooked.prev"));
        // The new app is not there, so the second rename fails.
        let err = swap(&bundle, &t.0.join(".hooked.next"), &prev).unwrap_err();
        assert!(err.contains("could not put the new app in place"), "{err}");
        assert_eq!(std::fs::read_to_string(bundle.join("build")).unwrap(), "old");
        assert!(!prev.exists());
        // Nothing to replace: refused before anything moves.
        let next = t.app(".hooked.next", "new");
        let err = swap(&t.0.join("missing.app"), &next, &prev).unwrap_err();
        assert!(err.contains("could not replace"), "{err}");
        assert!(!next.exists(), "the staged copy is not left behind");
    }
}
