//! Updating the app from the latest pre-release build. The app asks its own service
//! (`GET /api/updates`, see docs/updates.md), which relays what the rolling GitHub pre-release says,
//! a few seconds after it starts and every few hours. It offers a newer build, and only on a click
//! downloads it from GitHub, checks it against the checksum the pre-release lists, puts it in place
//! of the running app (Windows: the exe, macOS: the `.app`, Linux: the binary) and restarts. The same
//! path installs a build picked from the kept ones (`releases`), which may be older: that is a choice,
//! so the "newer only" rule of the offer does not apply to it.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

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
    /// The kept builds, newest first (docs/updates.md, "Choosing a build"): what the picker lists.
    pub releases: Vec<Release>,
    /// The build the service itself runs, when it says.
    pub server: Option<ServerBuild>,
    /// The tag of the build picked in the list. The automatic offer above knows nothing of it.
    pub pick: Option<String>,
    /// The picked build is older than this app, and installing it waits for a second click.
    pub confirming: bool,
    /// Why installing the picked build failed: apart from `error`, which belongs to the offer.
    pub pick_error: Option<String>,
    /// Where the builds of the list come from.
    pub source: Source,
    /// The builds the service made from its own checkout, for this platform, newest first.
    pub local: Vec<Release>,
    /// Whether the service can build this platform from its checkout.
    pub local_can_build: bool,
    /// Whether the service knows `/api/client-builds` at all: an older one does not.
    pub local_known: bool,
    /// The service's build of this platform: running, done or failed.
    pub local_job: Option<LocalJob>,
    /// When to ask how that build stands (`i64::MAX` while a question is in flight).
    local_poll_at: i64,
    /// Every download the service knows of, for any platform (the Downloads block).
    pub downloads: Vec<Download>,
    /// The platform, source and build picked in the Downloads block.
    pub dl_platform: &'static str,
    pub dl_source: Source,
    pub dl_pick: Option<String>,
    dl_at: i64,
}

/// The platforms a build exists for, in the order the Downloads block lists them.
pub const DOWNLOAD_PLATFORMS: [(&str, &str); 5] = [
    ("windows-x64", "Windows"),
    ("macos-arm64", "macOS"),
    ("linux-x64", "Linux"),
    ("android", "Android"),
    ("ios", "iOS"),
];

/// A file to download, for any platform: what the Downloads block offers.
#[derive(Clone, Debug, PartialEq)]
pub struct Download {
    pub platform: &'static str,
    pub source: Source,
    /// Unique among the platform's downloads: `gh:latest`, `gh:build-N`, `svc:<id>`.
    pub key: String,
    pub label: String,
    /// A GitHub release download (absolute) or a path of the service's own build route.
    pub url: String,
    pub sha256: String,
}

fn asset_of(a: &Value) -> Option<(String, String)> {
    let url = a["url"].as_str()?;
    let sha = a["sha256"].as_str().filter(|h| is_hex64(h))?;
    Some((url.to_string(), sha.to_ascii_lowercase()))
}

/// The downloads of every platform in the answers of `/api/updates` (GitHub: the latest build and
/// the kept ones) and `/api/client-builds` (the service's own). Only what an app would accept to
/// fetch is kept: a GitHub release download, or one of the service's build files. Newest first
/// inside a platform and source.
pub fn parse_downloads(updates: &Value, clients: Option<&Value>) -> Vec<Download> {
    let mut out = Vec::new();
    for (platform, _) in DOWNLOAD_PLATFORMS {
        if let Some((url, sha)) = asset_of(&updates["latest"]["assets"][platform])
            && is_github_download(&url)
        {
            let l = &updates["latest"];
            out.push(Download {
                platform,
                source: Source::Github,
                key: "gh:latest".into(),
                label: format!(
                    "latest · {} · {}",
                    l["date"].as_str().unwrap_or_default(),
                    l["commit"].as_str().unwrap_or_default()
                ),
                url,
                sha256: sha,
            });
        }
        for r in updates["releases"].as_array().into_iter().flatten() {
            let (Some(tag), Some((url, sha))) =
                (r["tag"].as_str(), asset_of(&r["assets"][platform]))
            else {
                continue;
            };
            if !is_github_download(&url) {
                continue;
            }
            out.push(Download {
                platform,
                source: Source::Github,
                key: format!("gh:{tag}"),
                label: format!(
                    "build {} · {} · {}",
                    r["build"].as_u64().unwrap_or(0),
                    r["date"].as_str().unwrap_or_default(),
                    r["commit"].as_str().unwrap_or_default()
                ),
                url,
                sha256: sha,
            });
        }
        let mut local: Vec<(u64, Download)> = Vec::new();
        for b in clients
            .and_then(|c| c["builds"].as_array())
            .into_iter()
            .flatten()
            .filter(|b| b["platform"] == platform)
        {
            let (Some(id), Some((url, sha))) = (b["id"].as_str(), asset_of(b)) else {
                continue;
            };
            if !is_service_build(&url) {
                continue;
            }
            local.push((
                b["builtAt"].as_u64().unwrap_or(0),
                Download {
                    platform,
                    source: Source::Service,
                    key: format!("svc:{id}"),
                    label: format!("{id} · {}", b["date"].as_str().unwrap_or_default()),
                    url,
                    sha256: sha,
                },
            ));
        }
        local.sort_by(|a, b| b.0.cmp(&a.0));
        out.extend(local.into_iter().map(|(_, d)| d));
    }
    out
}

impl Download {
    /// Where a browser fetches it from: the service's own builds are paths of the service.
    pub fn href(&self) -> String {
        if self.url.starts_with('/') {
            format!("{}{}", api::base(), self.url)
        } else {
            self.url.clone()
        }
    }
}

/// Where the list of builds comes from.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Source {
    /// The pre-release builds on GitHub, relayed by the service.
    #[default]
    Github,
    /// The builds the service makes from its own checkout.
    Service,
}

/// The service's build of this platform, as `/api/client-builds` says.
#[derive(Clone, Debug, PartialEq)]
pub struct LocalJob {
    pub building: bool,
    pub error: Option<String>,
    /// The end of its log.
    pub log: String,
}

/// What `/api/client-builds` says for `platform`: the builds, whether the service can build it, and
/// the state of its build.
pub fn parse_local(v: &Value, platform: &str) -> (Vec<Release>, bool, Option<LocalJob>) {
    let can_build = v["targets"]
        .as_array()
        .is_some_and(|t| t.iter().any(|t| t["platform"] == platform));
    let job = v["jobs"]
        .as_array()
        .and_then(|j| j.iter().find(|j| j["platform"] == platform))
        .map(|j| LocalJob {
            building: j["status"] == "building",
            error: j["error"].as_str().map(str::to_string),
            log: j["log"].as_str().unwrap_or_default().to_string(),
        });
    let mut out: Vec<Release> = Vec::new();
    for b in v["builds"].as_array().into_iter().flatten() {
        if b["platform"] != platform {
            continue;
        }
        let (Some(id), Some(built_at), Some(url), Some(sha)) = (
            b["id"].as_str().filter(|i| !i.is_empty()),
            b["builtAt"].as_u64(),
            b["url"].as_str().filter(|u| is_service_build(u)),
            b["sha256"].as_str().filter(|h| is_hex64(h)),
        ) else {
            continue;
        };
        out.push(Release {
            tag: format!("{LOCAL_TAG}{id}"),
            build: 0,
            commit: id.to_string(),
            built_at,
            date: b["date"].as_str().unwrap_or_default().to_string(),
            asset: Some(Asset {
                url: url.to_string(),
                sha256: sha.to_ascii_lowercase(),
            }),
        });
    }
    out.sort_by(|a, b| b.built_at.cmp(&a.built_at));
    (out, can_build, job)
}

/// The tag of a build the service made: `local:<commit>[-dirty]`.
pub const LOCAL_TAG: &str = "local:";

impl State {
    /// The build to offer: the latest one, when it is newer than this app.
    pub fn pending(&self) -> Option<&Offer> {
        self.latest.as_ref().filter(|o| is_newer(o))
    }

    /// The picked build, while the list still holds it.
    pub fn picked(&self) -> Option<&Release> {
        let tag = self.pick.as_deref()?;
        self.releases
            .iter()
            .chain(&self.local)
            .find(|r| r.tag == tag)
    }

    /// What installing the picked build would do, unless it cannot be installed (no asset for this
    /// platform, or the build this app already is).
    pub fn choice(&self) -> Option<Choice> {
        self.choice_for(fmt::BUILD_COMMIT, own_time())
    }

    fn choice_for(&self, own_commit: &str, own_time: u64) -> Option<Choice> {
        let r = self.picked()?;
        let relation = relation(own_commit, own_time, r);
        if relation == Relation::Current {
            return None;
        }
        Some(Choice {
            build: r.build,
            relation,
            offer: r.offer(self.server.as_ref())?,
        })
    }
}

/// A build kept as a release of its own (`releases` in the answer), for this platform.
#[derive(Clone, Debug, PartialEq)]
pub struct Release {
    pub tag: String,
    pub build: u64,
    pub commit: String,
    /// When the commit was made, in seconds: what says whether it is older than this app.
    pub built_at: u64,
    pub date: String,
    /// The asset for this platform; `None` when the build has none or none that can be trusted.
    pub asset: Option<Asset>,
}

/// An asset that passed the same checks as an update's: a GitHub release download with a checksum.
#[derive(Clone, Debug, PartialEq)]
pub struct Asset {
    pub url: String,
    pub sha256: String,
}

/// How a kept build stands against the running app.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Relation {
    /// The same commit: nothing to install.
    Current,
    Newer,
    /// Made before this app, or at the same moment: going to it is going back.
    Older,
}

/// A picked build that can be installed.
#[derive(Clone, Debug, PartialEq)]
pub struct Choice {
    pub build: u64,
    pub relation: Relation,
    pub offer: Offer,
}

/// The build the service itself runs, as far as it can tell.
#[derive(Clone, Debug, PartialEq)]
pub struct ServerBuild {
    pub commit: String,
    pub built_at: u64,
}

impl Release {
    /// The offer that installs this build, which the automatic "newer only" rule never sees.
    pub fn offer(&self, server: Option<&ServerBuild>) -> Option<Offer> {
        let asset = self.asset.as_ref()?;
        Some(Offer {
            commit: self.commit.clone(),
            built_at: self.built_at,
            date: self.date.clone(),
            sha256: Some(asset.sha256.clone()),
            url: asset.url.clone(),
            service_behind: if self.tag.starts_with(LOCAL_TAG) {
                None
            } else {
                service_behind(server, &self.commit, self.built_at)
            },
        })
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

/// A build the service made itself: only ever a path of its own build route.
pub fn is_service_build(url: &str) -> bool {
    url.starts_with("/api/client-builds/file?") && !url.contains("..")
}

/// Where an update may be fetched from: GitHub's releases, or a build the service holds.
pub fn is_trusted_download(url: &str) -> bool {
    is_github_download(url) || is_service_build(url)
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
        v["server"]["commit"]
            .as_str()
            .filter(|c| !c.is_empty())
            .map(str::to_string)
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

/// When this app's commit was made, in seconds.
fn own_time() -> u64 {
    env!("HOOKED_BUILD_TIME").parse().unwrap_or(0)
}

fn is_newer(offer: &Offer) -> bool {
    newer(fmt::BUILD_COMMIT, own_time(), offer)
}

/// What a kept build is next to the running app, by commit and then by the time it was made (this
/// app has no build counter, only `HOOKED_BUILD_TIME`). The same instant counts as older: going
/// there asks for confirmation, which is the safe side.
pub fn relation(own_commit: &str, own_time: u64, r: &Release) -> Relation {
    if r.commit == own_commit.trim_end_matches('+') {
        Relation::Current
    // A build of the service's checkout with uncommitted changes is newer than its commit says.
    } else if r.built_at > own_time || r.commit.ends_with("-dirty") {
        Relation::Newer
    } else {
        Relation::Older
    }
}

/// How a kept build stands against this app.
pub fn relation_to_app(r: &Release) -> Relation {
    relation(fmt::BUILD_COMMIT, own_time(), r)
}

/// The build the service runs, from the `server` of the answer: `None` when it cannot tell (no
/// commit, or no time to compare it by).
pub fn parse_server(v: &Value) -> Option<ServerBuild> {
    Some(ServerBuild {
        commit: v["server"]["commit"]
            .as_str()
            .filter(|c| !c.is_empty())?
            .to_string(),
        built_at: v["server"]["builtAt"].as_u64()?,
    })
}

/// The commit the service runs, when it is behind the build `commit` made at `built_at`: it was made
/// earlier and is another commit. A service whose build is unknown is never called behind.
pub fn service_behind(server: Option<&ServerBuild>, commit: &str, built_at: u64) -> Option<String> {
    server
        .filter(|s| s.built_at < built_at && s.commit != commit)
        .map(|s| s.commit.clone())
}

/// The kept builds in the answer, newest first. Tolerant: no list, or a list that is not one, is no
/// builds; an entry without a tag, build number, commit or time is skipped, and so is a second entry
/// for a tag. An entry whose asset for `platform` is missing or fails the checks of an update is kept
/// without it, so that the list is the whole history but only builds that can be installed are picked.
pub fn parse_releases(v: &Value, platform: &str) -> Vec<Release> {
    let Some(list) = v["releases"].as_array() else {
        return Vec::new();
    };
    let mut out: Vec<Release> = Vec::new();
    for r in list {
        let (Some(tag), Some(build), Some(commit), Some(built_at)) = (
            r["tag"].as_str().filter(|t| !t.is_empty()),
            r["build"].as_u64(),
            r["commit"].as_str().filter(|c| !c.is_empty()),
            r["builtAt"].as_u64(),
        ) else {
            continue;
        };
        if out.iter().any(|o| o.tag == tag) {
            continue;
        }
        let asset = &r["assets"][platform];
        out.push(Release {
            tag: tag.to_string(),
            build,
            commit: commit.to_string(),
            built_at,
            date: r["date"].as_str().unwrap_or_default().to_string(),
            asset: asset["url"]
                .as_str()
                .filter(|u| is_github_download(u))
                .zip(asset["sha256"].as_str().filter(|h| is_hex64(h)))
                .map(|(url, sha)| Asset {
                    url: url.to_string(),
                    sha256: sha.to_ascii_lowercase(),
                }),
        });
    }
    // The service sends them newest first; the picker does not rely on it.
    out.sort_by(|a, b| (b.built_at, b.build).cmp(&(a.built_at, a.build)));
    out
}

/// How a build reads in the picker: `build 1234 · 2026-11-30 · 76aa759`, then what to know about it.
pub fn build_label(r: &Release, relation: Relation, newest: bool, platform: &str) -> String {
    let mut label = if r.tag.starts_with(LOCAL_TAG) {
        "service".to_string()
    } else {
        format!("build {}", r.build)
    };
    if !r.date.is_empty() {
        label.push_str(&format!(" · {}", r.date));
    }
    label.push_str(&format!(" · {}", r.commit));
    if relation == Relation::Current {
        label.push_str(" · this app");
    }
    if newest {
        label.push_str(" · newest");
    }
    if r.asset.is_none() {
        label.push_str(&format!(" · no {platform} build"));
    }
    label
}

/// Whether a build can be picked: it has an asset for this platform and is not the running app.
pub fn selectable(r: &Release, relation: Relation) -> bool {
    r.asset.is_some() && relation != Relation::Current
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
    offer.sha256.as_deref().ok_or_else(|| {
        "the pre-release lists no checksum for this build, so it cannot be checked".into()
    })
}

/// Downloads the offer to `dest` and checks it; nothing is left at `dest` when that fails.
#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn fetch(offer: &Offer, dest: &Path) -> Result<(), String> {
    let want = checksum(offer)?;
    if !is_trusted_download(&offer.url) {
        return Err("the build is neither a GitHub release download nor one of the service's, so it is refused".into());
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
    crate::setup::note_update(&exe, &offer.commit, offer.built_at);
    Ok(exe)
}

/// Whether a path is a macOS application bundle.
#[cfg(any(target_os = "macos", test))]
fn is_app(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("app"))
}

/// The bundle the running binary lives in (`hooked.app/Contents/MacOS/hooked-rune`): the innermost
/// `.app` among its ancestors. `None` for a binary run on its own, a `cargo run` say.
#[cfg(any(target_os = "macos", test))]
fn bundle_of(exe: &Path) -> Option<PathBuf> {
    exe.ancestors()
        .skip(1)
        .find(|p| is_app(p))
        .map(Path::to_path_buf)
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
    let bundle = bundle_of(&exe).ok_or(
        "this app does not run from an .app bundle (a cargo run, say), so it cannot replace itself",
    )?;
    let stage = mac_stage(&bundle).ok_or("could not tell where to stage the update")?;
    clear_staging(&stage);
    let _ = std::fs::remove_dir_all(&stage.prev);
    let staged = (|| -> Result<(), String> {
        let beside = |e: std::io::Error| {
            format!(
                "could not write beside {} (is the folder writable, or does macOS App Management refuse?): {e}",
                bundle.display()
            )
        };
        fetch(offer, &stage.zip)?;
        let out = std::process::Command::new("/usr/bin/ditto")
            .arg("-xk")
            .arg(&stage.zip)
            .arg(&stage.extract)
            .output()
            .map_err(beside)?;
        if !out.status.success() {
            return Err(format!(
                "could not unpack the update: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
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
    let dir = exe
        .parent()
        .ok_or("could not tell where the running binary lives")?;
    // Beside the binary, not in /tmp: the rename over it has to stay on one volume.
    let stage = dir.join(".hooked-rune.update");
    let _ = std::fs::remove_dir_all(&stage);
    std::fs::create_dir(&stage).map_err(|e| {
        format!(
            "could not write beside {} (is the folder writable?): {e}",
            exe.display()
        )
    })?;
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
            return Err(format!(
                "could not unpack the update: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        let new = stage.join(LINUX_BINARY);
        if !std::fs::symlink_metadata(&new).is_ok_and(|m| m.is_file()) {
            return Err(format!("the download holds no {LINUX_BINARY}"));
        }
        std::fs::set_permissions(&new, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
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
        self.upd.releases.clear();
        self.upd.server = None;
        self.upd.pick = None;
        self.upd.confirming = false;
        self.upd.pick_error = None;
        self.upd.local.clear();
        self.upd.local_can_build = false;
        self.upd.local_known = false;
        self.upd.local_job = None;
        self.upd.local_poll_at = 0;
        self.upd.due_at = 0;
    }

    pub fn poll_update(&mut self, now: i64) {
        if now >= self.upd.dl_at {
            self.refresh_downloads();
        }
        if PLATFORM.is_none() || self.upd.busy != Busy::Idle {
            return;
        }
        if self.upd.due_at == 0 {
            self.upd.due_at = now + FIRST_CHECK_MS;
        }
        if now >= self.upd.due_at {
            self.check_update(false);
        }
        if self.upd.local_job.as_ref().is_some_and(|j| j.building) && now >= self.upd.local_poll_at
        {
            self.refresh_local();
        }
    }

    /// The platform the Downloads block shows: the picked one, else this app's own, else Windows.
    pub fn dl_platform(&self) -> &'static str {
        if !self.upd.dl_platform.is_empty() {
            return self.upd.dl_platform;
        }
        PLATFORM.unwrap_or("windows-x64")
    }

    pub fn dl_set_platform(&mut self, platform: &'static str) {
        self.upd.dl_platform = platform;
        self.upd.dl_pick = None;
    }

    pub fn dl_set_source(&mut self, source: Source) {
        self.upd.dl_source = source;
        self.upd.dl_pick = None;
    }

    pub fn dl_set_pick(&mut self, key: &str) {
        self.upd.dl_pick = Some(key.to_string());
    }

    /// Asks the service for the downloads of every platform (the Downloads block), now and every 6 h.
    /// The service's own builds are asked for only while their extension is on.
    pub fn refresh_downloads(&mut self) {
        self.upd.dl_at = fmt::now_ms() + CHECK_EVERY_MS;
        let local_on = self.extension_on("client-builds");
        self.spawn(
            move || {
                let updates = api::updates(false)?;
                let local = local_on.then(|| api::get("/api/client-builds").ok()).flatten();
                Ok::<_, String>(parse_downloads(&updates, local.as_ref()))
            },
            |s, r, _| {
                if let Ok(d) = r {
                    s.upd.downloads = d;
                }
            },
        );
    }

    /// Asks the service how its builds stand; while one runs, again in a couple of seconds.
    fn refresh_local(&mut self) {
        let Some(platform) = PLATFORM else {
            return;
        };
        self.upd.local_poll_at = i64::MAX;
        self.spawn(
            || api::get("/api/client-builds"),
            move |s, r, _| {
                s.upd.local_poll_at = fmt::now_ms() + 2_000;
                if let Ok(v) = r {
                    s.apply_local(&v, platform);
                }
            },
        );
    }

    fn apply_local(&mut self, v: &Value, platform: &str) {
        let was_building = self.upd.local_job.as_ref().is_some_and(|j| j.building);
        let (local, can_build, job) = parse_local(v, platform);
        self.upd.local = local;
        self.upd.local_can_build = can_build;
        self.upd.local_known = true;
        self.upd.local_job = job;
        if was_building && let Some(j) = &self.upd.local_job && !j.building {
            match &j.error {
                Some(e) => self.flash(format!("✗ Service build: {e}"), true),
                None => self.flash("✓ The service built this app", false),
            }
        }
    }

    /// Asks the service to build this platform from its checkout.
    pub fn build_local(&mut self) {
        let Some(platform) = PLATFORM else {
            return;
        };
        if self.upd.local_job.as_ref().is_some_and(|j| j.building) {
            return;
        }
        self.upd.pick_error = None;
        self.upd.local_job = Some(LocalJob {
            building: true,
            error: None,
            log: String::new(),
        });
        self.upd.local_poll_at = i64::MAX;
        self.spawn(
            move || api::post_any("/api/client-builds/start", json!({ "platform": platform })),
            move |s, r, _| {
                s.upd.local_poll_at = 0;
                match r {
                    Ok(v) if v["error"].is_null() => {}
                    Ok(v) => {
                        let e = v["message"].as_str().unwrap_or("the build did not start");
                        s.upd.local_job = None;
                        s.upd.pick_error = Some(e.to_string());
                    }
                    Err(e) => {
                        s.upd.local_job = None;
                        s.upd.pick_error = Some(e);
                    }
                }
            },
        );
    }

    /// Switches the list between GitHub's builds and the service's.
    pub fn set_source(&mut self, source: Source) {
        if self.upd.busy == Busy::Installing
            || (source == Source::Service && !self.extension_on("client-builds"))
        {
            return;
        }
        self.upd.source = source;
        self.upd.pick = None;
        self.upd.confirming = false;
        self.upd.pick_error = None;
        if source == Source::Service {
            self.refresh_local();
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
        if manual {
            self.upd.confirming = false;
        }
        // The service's own builds belong to an extension, off by default: no question while it is off.
        let local_on = self.extension_on("client-builds");
        self.spawn(
            move || {
                api::updates(manual).map(|v| {
                    let local = local_on.then(|| api::get("/api/client-builds").ok()).flatten();
                    (v, local)
                })
            },
            move |s, r, _| {
                s.upd.busy = Busy::Idle;
                let r = r.map(|(v, local)| {
                    if let Some(l) = &local {
                        s.apply_local(l, platform);
                    }
                    v
                });
                let parsed = r.and_then(|v| {
                    let offer = parse_updates(&v, platform)?;
                    Ok((offer, parse_releases(&v, platform), parse_server(&v)))
                });
                match parsed {
                    Ok((offer, releases, server)) => {
                        s.upd.error = None;
                        s.upd.checked = true;
                        s.upd.releases = releases;
                        s.upd.server = server;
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

    /// Windows: copies the app to its install folder, registers it and starts that copy.
    pub fn install_here(&mut self) {
        if self.upd.busy != Busy::Idle {
            return;
        }
        self.upd.busy = Busy::Installing;
        self.flash("Installing hooked…", false);
        self.spawn(
            crate::setup::install,
            |s, r, tx| match r.and_then(|target| relaunch(&target)) {
                Ok(()) => tx.quit(),
                Err(e) => {
                    s.upd.busy = Busy::Idle;
                    s.flash(format!("✗ Install: {e}"), true);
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
        self.upd.confirming = false;
        self.upd.error = None;
        self.start_install(offer, false);
    }

    /// A press on a build of the list: picks it, or lets go of it when it is the one picked. Any
    /// pick cancels a confirmation that was waiting.
    pub fn pick_build(&mut self, tag: &str) {
        if self.upd.busy == Busy::Installing {
            return;
        }
        self.upd.confirming = false;
        self.upd.pick_error = None;
        self.upd.pick = (self.upd.pick.as_deref() != Some(tag)).then(|| tag.to_string());
    }

    pub fn cancel_build_confirm(&mut self) {
        self.upd.confirming = false;
    }

    /// Installs the picked build, whatever its age: this is a choice, not the automatic offer, which
    /// never goes back. Going back asks first (`confirmed`: the second click).
    pub fn install_build(&mut self, confirmed: bool) {
        let Some(choice) = self.upd.choice() else {
            return;
        };
        if self.upd.busy != Busy::Idle {
            return;
        }
        if choice.relation == Relation::Older && !confirmed {
            self.upd.confirming = true;
            return;
        }
        self.upd.confirming = false;
        self.upd.pick_error = None;
        self.start_install(choice.offer, true);
    }

    /// `explicit`: the build was picked in the list, so a failure is told there and leaves the state
    /// of the automatic offer alone.
    fn start_install(&mut self, offer: Offer, explicit: bool) {
        self.upd.busy = Busy::Installing;
        self.flash("Downloading the update…", false);
        self.spawn(
            move || install(&offer),
            move |s, r, tx| match r.and_then(|target| relaunch(&target)) {
                Ok(()) => tx.quit(),
                Err(e) => {
                    s.upd.busy = Busy::Idle;
                    *(if explicit {
                        &mut s.upd.pick_error
                    } else {
                        &mut s.upd.error
                    }) = Some(e.clone());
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

    #[test]
    fn downloads_are_listed_per_platform_and_source() {
        let updates = json!({
            "latest": { "commit": "aaaaaaa", "date": "2026-12-01", "assets": {
                "android": { "url": "https://github.com/qjoly/hooked/releases/download/build-9/a.apk", "sha256": "ab".repeat(32) },
                "ios": { "url": "https://example.com/a.ipa", "sha256": "ab".repeat(32) } } },
            "releases": [ { "tag": "build-8", "build": 8, "commit": "bbbbbbb", "date": "2026-11-30", "assets": {
                "android": { "url": "https://github.com/qjoly/hooked/releases/download/build-8/a.apk", "sha256": "cd".repeat(32) } } } ]
        });
        let d = parse_downloads(&updates, Some(&local_answer()));
        let keys = |p: &str, src: Source| -> Vec<&str> {
            d.iter().filter(|x| x.platform == p && x.source == src).map(|x| x.key.as_str()).collect()
        };
        assert_eq!(keys("android", Source::Github), ["gh:latest", "gh:build-8"]);
        // A download that is not GitHub's release is dropped.
        assert!(keys("ios", Source::Github).is_empty());
        assert_eq!(keys("windows-x64", Source::Service), ["svc:def5678-dirty", "svc:abc1234"]);
        assert!(d.iter().find(|x| x.key == "svc:abc1234").unwrap().href().ends_with("&id=abc1234"));
    }

    fn local_answer() -> Value {
        json!({
            "targets": [{ "platform": "windows-x64", "name": "x.exe" }],
            "jobs": [{ "platform": "windows-x64", "status": "building", "log": "compiling", "error": null }],
            "builds": [
                { "platform": "windows-x64", "id": "abc1234", "builtAt": 100, "date": "2026-12-01",
                  "sha256": "ab".repeat(32), "url": "/api/client-builds/file?platform=windows-x64&id=abc1234" },
                { "platform": "windows-x64", "id": "def5678-dirty", "builtAt": 200, "date": "2026-12-02",
                  "sha256": "cd".repeat(32), "url": "/api/client-builds/file?platform=windows-x64&id=def5678-dirty" },
                { "platform": "linux-x64", "id": "aaaaaaa", "builtAt": 300, "sha256": "ab".repeat(32),
                  "url": "/api/client-builds/file?platform=linux-x64&id=aaaaaaa" },
                { "platform": "windows-x64", "id": "bbbbbbb", "builtAt": 50, "sha256": "ab".repeat(32),
                  "url": "https://example.com/evil.exe" }
            ]
        })
    }

    #[test]
    fn the_service_builds_of_a_platform_are_listed_newest_first() {
        let (builds, can_build, job) = parse_local(&local_answer(), "windows-x64");
        assert!(can_build);
        assert!(job.unwrap().building);
        let tags: Vec<_> = builds.iter().map(|r| r.tag.as_str()).collect();
        // The other platform's build and the one with a foreign url are left out.
        assert_eq!(tags, ["local:def5678-dirty", "local:abc1234"]);
    }

    #[test]
    fn a_service_build_is_only_ever_one_of_its_own_files() {
        assert!(is_service_build("/api/client-builds/file?platform=windows-x64&id=abc1234"));
        assert!(is_trusted_download("https://github.com/qjoly/hooked/releases/download/edge/x"));
        for url in ["/api/client-builds/file?id=../x&..", "/api/desktop/download", "https://example.com/api/client-builds/file?x", ""] {
            assert!(!is_service_build(url), "{url}");
        }
    }

    #[test]
    fn an_uncommitted_service_build_is_newer_than_its_commit_says() {
        let (builds, ..) = parse_local(&local_answer(), "windows-x64");
        assert_eq!(relation("zzzzzzz", 1_000, &builds[0]), Relation::Newer);
        assert_eq!(relation("zzzzzzz", 1_000, &builds[1]), Relation::Older);
        assert_eq!(relation("abc1234", 1_000, &builds[1]), Relation::Current);
    }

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
        parse_updates(a, platform)
            .expect("an answer")
            .expect("an offer")
    }

    #[test]
    fn the_offer_is_the_one_for_this_platform() {
        let o = offer(&answer(), "linux-x64");
        assert_eq!(
            (o.commit.as_str(), o.built_at, o.date.as_str()),
            ("abc1234", 1795000000, "2026-11-28")
        );
        assert_eq!(o.sha256.as_deref(), Some(HEX));
        assert_eq!(o.url, format!("{BASE}/hooked-desktop-linux-x64.tar.gz"));
        assert!(
            offer(&answer(), "macos-arm64")
                .url
                .ends_with("macos-arm64.zip")
        );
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
        a["latest"]["assets"]["linux-x64"]
            .as_object_mut()
            .unwrap()
            .remove("url");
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
        a["latest"]["assets"]["linux-x64"]
            .as_object_mut()
            .unwrap()
            .remove("sha256");
        assert_eq!(offer(&a, "linux-x64").sha256, None);
        a["latest"]["assets"]["linux-x64"]["sha256"] = json!(HEX.to_uppercase());
        assert_eq!(
            offer(&a, "linux-x64").sha256.as_deref(),
            Some(HEX),
            "kept in lower case"
        );
    }

    #[test]
    fn a_service_with_no_release_information_is_an_error() {
        let a =
            json!({ "latest": null, "server": null, "serverBehind": null, "error": "HTTP 503" });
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
        assert_eq!(
            offer(&a, "linux-x64").service_behind,
            None,
            "null: it cannot tell"
        );
        a.as_object_mut().unwrap().remove("serverBehind");
        assert_eq!(offer(&a, "linux-x64").service_behind, None, "absent");
        a["serverBehind"] = json!(true);
        assert_eq!(
            offer(&a, "linux-x64").service_behind.as_deref(),
            Some("70aa759")
        );
        a["server"] = Value::Null;
        assert_eq!(
            offer(&a, "linux-x64").service_behind,
            None,
            "behind, but nothing to name"
        );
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
        assert_eq!(
            explain_error("connection refused".into()),
            "connection refused"
        );
    }

    #[test]
    fn only_a_later_commit_is_newer() {
        let o = offer(&answer(), "linux-x64");
        assert!(newer("1111111", 1794000000, &o));
        assert!(newer("1111111+", 1794000000, &o));
        assert!(!newer("abc1234", 1794000000, &o), "same commit");
        assert!(
            !newer("abc1234+", 1794000000, &o),
            "same commit, with edits"
        );
        assert!(
            !newer("1111111", 1796000000, &o),
            "an older build is no update"
        );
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
            bundle_of(Path::new(
                "/Applications/hooked.app/Contents/MacOS/hooked-rune"
            )),
            Some(PathBuf::from("/Applications/hooked.app"))
        );
        assert_eq!(
            bundle_of(Path::new(
                "/Users/me/Apps/hooked (Rune).APP/Contents/MacOS/hooked-rune"
            )),
            Some(PathBuf::from("/Users/me/Apps/hooked (Rune).APP"))
        );
        assert_eq!(
            bundle_of(Path::new(
                "/Users/me/dev/hooked/desktop/target/release/hooked-rune"
            )),
            None
        );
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
            assert_eq!(
                p.parent(),
                Some(Path::new("/Users/me/Apps")),
                "one volume with the bundle"
            );
        }
        assert_eq!(mac_stage(Path::new("/")), None);
    }

    /// A scratch folder that goes away with the test.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Scratch {
            let dir =
                std::env::temp_dir().join(format!("hooked-update-{name}-{}", std::process::id()));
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
        let (bundle, next, prev) = (
            t.app("hooked.app", "old"),
            t.app(".hooked.next", "new"),
            t.0.join(".hooked.prev"),
        );
        swap(&bundle, &next, &prev).expect("swap");
        assert_eq!(
            std::fs::read_to_string(bundle.join("build")).unwrap(),
            "new"
        );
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
        assert_eq!(
            std::fs::read_to_string(bundle.join("build")).unwrap(),
            "old"
        );
        assert!(!prev.exists());
        // Nothing to replace: refused before anything moves.
        let next = t.app(".hooked.next", "new");
        let err = swap(&t.0.join("missing.app"), &next, &prev).unwrap_err();
        assert!(err.contains("could not replace"), "{err}");
        assert!(!next.exists(), "the staged copy is not left behind");
    }

    const KEPT: &str = "https://github.com/qjoly/hooked/releases/download";

    fn kept(tag: &str, build: u64, commit: &str, built_at: u64) -> Value {
        json!({
            "tag": tag, "build": build, "commit": commit, "builtAt": built_at, "date": "2026-11-20",
            "releaseUrl": format!("https://github.com/qjoly/hooked/releases/tag/{tag}"),
            "assets": {
                "linux-x64": { "name": "hooked-desktop-linux-x64.tar.gz", "url": format!("{KEPT}/{tag}/hooked-desktop-linux-x64.tar.gz"), "sha256": HEX, "size": 9 },
                "android": { "name": "hooked-android.apk", "url": format!("{KEPT}/{tag}/hooked-android.apk"), "sha256": HEX, "size": 9 }
            }
        })
    }

    fn history() -> Value {
        json!({ "releases": [
            kept("build-1234", 1234, "aaaaaaa", 1795000000u64),
            kept("build-1233", 1233, "bbbbbbb", 1794000000u64),
            kept("build-1232", 1232, "ccccccc", 1793000000u64),
        ] })
    }

    fn releases(v: &Value) -> Vec<Release> {
        parse_releases(v, "linux-x64")
    }

    #[test]
    fn the_kept_builds_are_read_with_the_asset_of_this_platform() {
        let all = releases(&history());
        assert_eq!(
            all.iter().map(|r| r.build).collect::<Vec<_>>(),
            [1234, 1233, 1232]
        );
        let r = &all[0];
        assert_eq!(
            (
                r.tag.as_str(),
                r.commit.as_str(),
                r.built_at,
                r.date.as_str()
            ),
            ("build-1234", "aaaaaaa", 1795000000, "2026-11-20")
        );
        let asset = r.asset.as_ref().expect("asset");
        assert_eq!(
            asset.url,
            format!("{KEPT}/build-1234/hooked-desktop-linux-x64.tar.gz")
        );
        assert_eq!(asset.sha256, HEX);
        assert_eq!(
            parse_releases(&history(), "windows-x64")
                .iter()
                .filter(|r| r.asset.is_some())
                .count(),
            0
        );
    }

    #[test]
    fn a_missing_or_malformed_list_is_no_builds() {
        assert!(releases(&json!({})).is_empty());
        assert!(releases(&json!({ "releases": null })).is_empty());
        assert!(releases(&json!({ "releases": "build-1" })).is_empty());
        assert!(releases(&json!({ "releases": { "tag": "build-1" } })).is_empty());
        assert!(releases(&json!({ "releases": [1, null, "x", []] })).is_empty());
    }

    #[test]
    fn an_entry_without_a_tag_build_commit_or_time_is_skipped() {
        for field in ["tag", "build", "commit", "builtAt"] {
            let mut bad = kept("build-1230", 1230, "ddddddd", 1790000000);
            bad.as_object_mut().unwrap().remove(field);
            let v =
                json!({ "releases": [bad, kept("build-1234", 1234, "aaaaaaa", 1795000000u64)] });
            assert_eq!(releases(&v).len(), 1, "without {field}");
        }
        let mut empty = kept("build-1230", 1230, "ddddddd", 1790000000);
        empty["tag"] = json!("");
        empty["commit"] = json!("");
        assert!(releases(&json!({ "releases": [empty] })).is_empty());
        let mut text = kept("build-1230", 1230, "ddddddd", 1790000000);
        text["build"] = json!("1230");
        assert!(
            releases(&json!({ "releases": [text] })).is_empty(),
            "a build number is a number"
        );
    }

    #[test]
    fn an_asset_that_fails_the_checks_of_an_update_is_dropped_but_the_build_stays() {
        let mut v = history();
        v["releases"][0]["assets"]["linux-x64"]["url"] =
            json!("https://example.com/releases/download/build-1234/x.tar.gz");
        v["releases"][1]["assets"]["linux-x64"]["sha256"] = json!("nope");
        v["releases"][2]["assets"]
            .as_object_mut()
            .unwrap()
            .remove("linux-x64");
        let all = releases(&v);
        assert_eq!(all.len(), 3);
        assert!(all.iter().all(|r| r.asset.is_none()));
        let mut v = history();
        v["releases"][0]["assets"]["linux-x64"]["sha256"] = json!(HEX.to_uppercase());
        assert_eq!(
            releases(&v)[0].asset.as_ref().map(|a| a.sha256.as_str()),
            Some(HEX),
            "kept in lower case"
        );
    }

    #[test]
    fn the_builds_are_listed_newest_first_whatever_the_order_sent() {
        let v = json!({ "releases": [
            kept("build-1232", 1232, "ccccccc", 1793000000u64),
            kept("build-1234", 1234, "aaaaaaa", 1795000000u64),
            kept("build-1233", 1233, "bbbbbbb", 1794000000u64),
            kept("build-1233", 1233, "bbbbbbb", 1794000000u64),
        ] });
        let tags: Vec<_> = releases(&v).into_iter().map(|r| r.tag).collect();
        assert_eq!(
            tags,
            ["build-1234", "build-1233", "build-1232"],
            "a tag is listed once"
        );
        let same_second = json!({ "releases": [
            kept("build-1", 1, "aaaaaaa", 1795000000u64),
            kept("build-2", 2, "bbbbbbb", 1795000000u64),
        ] });
        assert_eq!(
            releases(&same_second)[0].build,
            2,
            "the build number breaks a tie"
        );
    }

    #[test]
    fn a_build_is_older_newer_or_the_app_itself() {
        let all = releases(&history());
        // This app is build 1233, made at 1794000000.
        assert_eq!(relation("bbbbbbb", 1794000000, &all[1]), Relation::Current);
        assert_eq!(
            relation("bbbbbbb+", 1794000000, &all[1]),
            Relation::Current,
            "edits do not make it another build"
        );
        assert_eq!(relation("bbbbbbb", 1794000000, &all[0]), Relation::Newer);
        assert_eq!(relation("bbbbbbb", 1794000000, &all[2]), Relation::Older);
        assert_eq!(
            relation("zzzzzzz", 1795000000, &all[0]),
            Relation::Older,
            "another commit made at the same moment"
        );
        // The commit decides before the time does.
        assert_eq!(relation("aaaaaaa", 1, &all[0]), Relation::Current);
    }

    #[test]
    fn only_a_build_with_an_asset_that_is_not_this_app_can_be_picked() {
        let mut all = releases(&history());
        assert!(selectable(&all[0], Relation::Newer));
        assert!(selectable(&all[2], Relation::Older));
        assert!(!selectable(&all[1], Relation::Current));
        all[0].asset = None;
        assert!(!selectable(&all[0], Relation::Newer));
    }

    #[test]
    fn a_build_reads_with_its_number_date_and_commit() {
        let all = releases(&history());
        assert_eq!(
            build_label(&all[2], Relation::Older, false, "linux-x64"),
            "build 1232 · 2026-11-20 · ccccccc"
        );
        assert_eq!(
            build_label(&all[0], Relation::Newer, true, "linux-x64"),
            "build 1234 · 2026-11-20 · aaaaaaa · newest"
        );
        assert_eq!(
            build_label(&all[1], Relation::Current, false, "linux-x64"),
            "build 1233 · 2026-11-20 · bbbbbbb · this app"
        );
        assert_eq!(
            build_label(&all[0], Relation::Current, true, "linux-x64"),
            "build 1234 · 2026-11-20 · aaaaaaa · this app · newest"
        );
        let mut none = all[2].clone();
        none.asset = None;
        none.date.clear();
        assert_eq!(
            build_label(&none, Relation::Older, false, "windows-x64"),
            "build 1232 · ccccccc · no windows-x64 build"
        );
    }

    #[test]
    fn the_service_build_is_known_only_with_a_commit_and_a_time() {
        let v =
            json!({ "server": { "commit": "70aa759", "builtAt": 1794000000u64, "build": 1200 } });
        assert_eq!(
            parse_server(&v),
            Some(ServerBuild {
                commit: "70aa759".into(),
                built_at: 1794000000
            })
        );
        assert_eq!(parse_server(&json!({ "server": null })), None);
        assert_eq!(parse_server(&json!({})), None);
        assert_eq!(
            parse_server(&json!({ "server": { "commit": "70aa759", "builtAt": null } })),
            None
        );
        assert_eq!(
            parse_server(&json!({ "server": { "commit": "", "builtAt": 1794000000u64 } })),
            None
        );
    }

    #[test]
    fn a_build_made_after_the_service_has_the_warning() {
        let server = ServerBuild {
            commit: "70aa759".into(),
            built_at: 1794000000,
        };
        assert_eq!(
            service_behind(Some(&server), "abc1234", 1795000000).as_deref(),
            Some("70aa759")
        );
        assert_eq!(
            service_behind(Some(&server), "abc1234", 1794000000),
            None,
            "made at the same moment"
        );
        assert_eq!(
            service_behind(Some(&server), "abc1234", 1793000000),
            None,
            "older than the service"
        );
        assert_eq!(
            service_behind(Some(&server), "70aa759", 1795000000),
            None,
            "the very build the service runs"
        );
        assert_eq!(
            service_behind(None, "abc1234", 1795000000),
            None,
            "unknown service build"
        );
    }

    #[test]
    fn a_picked_build_carries_its_asset_and_the_warning_of_an_update() {
        let mut state = State {
            releases: releases(&history()),
            ..State::default()
        };
        assert_eq!(
            state.choice_for("bbbbbbb", 1794000000),
            None,
            "nothing picked"
        );
        state.pick = Some("build-1234".into());
        let c = state.choice_for("bbbbbbb", 1794000000).expect("a choice");
        assert_eq!((c.build, c.relation), (1234, Relation::Newer));
        assert_eq!(c.offer.sha256.as_deref(), Some(HEX));
        assert_eq!(
            c.offer.url,
            format!("{KEPT}/build-1234/hooked-desktop-linux-x64.tar.gz")
        );
        assert_eq!(c.offer.warning(), None, "no service build known");
        state.server = Some(ServerBuild {
            commit: "70aa759".into(),
            built_at: 1793500000,
        });
        assert_eq!(
            state
                .choice_for("bbbbbbb", 1794000000)
                .and_then(|c| c.offer.warning()),
            Some(behind_warning("70aa759", "aaaaaaa"))
        );
        state.pick = Some("build-1232".into());
        let c = state.choice_for("bbbbbbb", 1794000000).expect("a choice");
        assert_eq!(
            c.relation,
            Relation::Older,
            "going back is a choice like another"
        );
        assert_eq!(c.offer.warning(), None, "older than the service");
    }

    #[test]
    fn a_pick_that_cannot_be_installed_is_no_choice() {
        let mut state = State {
            releases: releases(&history()),
            pick: Some("build-1233".into()),
            ..State::default()
        };
        assert_eq!(
            state.choice_for("bbbbbbb", 1794000000),
            None,
            "the build this app is"
        );
        state.pick = Some("build-9999".into());
        assert_eq!(
            state.choice_for("bbbbbbb", 1794000000),
            None,
            "a build the list no longer holds"
        );
        state.pick = Some("build-1232".into());
        state.releases[2].asset = None;
        assert_eq!(
            state.choice_for("bbbbbbb", 1794000000),
            None,
            "no asset for this platform"
        );
    }

    #[test]
    fn a_pick_leaves_the_automatic_offer_alone() {
        let mut state = State {
            releases: releases(&history()),
            ..State::default()
        };
        state.latest = parse_updates(&answer(), "linux-x64").unwrap();
        let before = state.latest.clone();
        state.pick = Some("build-1232".into());
        assert!(state.choice_for("bbbbbbb", 1794000000).is_some());
        assert_eq!(state.latest, before);
        // The offer keeps its own rule: an older build is a choice, never an update.
        let older = state
            .choice_for("bbbbbbb", 1794000000)
            .expect("a choice")
            .offer;
        assert!(!newer("bbbbbbb", 1794000000, &older));
    }
}
