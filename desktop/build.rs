//! Stamps the build with the commit it comes from (`HOOKED_BUILD_COMMIT`, `HOOKED_BUILD_DATE`,
//! `HOOKED_BUILD_TIME`), so
//! that Settings can say which binary is running. `HOOKED_BUILD_COMMIT` set in the environment
//! wins, for a build made outside a git checkout.

use std::path::PathBuf;
use std::process::Command;

fn git(args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && !text.is_empty()).then_some(text)
}

/// The executable's own icon (what Explorer shows on the file, and the taskbar pins), for a Windows
/// target: icons/icon.ico (built by scripts/icons) as resource 1, compiled by `zig rc` (the build
/// is cross-compiled with Zig, so there is no windres) and handed to the linker. Without the .ico or
/// Zig the build goes on with the generic icon.
fn windows_icon() {
    println!("cargo:rerun-if-changed=icons/icon.ico");
    let (Ok(dir), Ok(out)) = (std::env::var("CARGO_MANIFEST_DIR"), std::env::var("OUT_DIR")) else {
        return;
    };
    let ico = PathBuf::from(dir).join("icons/icon.ico");
    if !ico.exists() {
        println!("cargo:warning=icons/icon.ico is missing (run scripts/icons): the executable has no icon");
        return;
    }
    let out = PathBuf::from(out);
    let (rc, res) = (out.join("icon.rc"), out.join("icon.res"));
    let ico = ico.display().to_string().replace('\\', "/");
    if std::fs::write(&rc, format!("1 ICON \"{ico}\"\n")).is_err() {
        return;
    }
    match Command::new("zig").args(["rc", "/fo"]).arg(&res).arg(&rc).status() {
        Ok(s) if s.success() => println!("cargo:rustc-link-arg-bins={}", res.display()),
        _ => println!("cargo:warning=`zig rc` failed: the executable has no icon"),
    }
}

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        windows_icon();
    }
    let commit = std::env::var("HOOKED_BUILD_COMMIT")
        .ok()
        .filter(|c| !c.is_empty())
        .or_else(|| git(&["rev-parse", "--short=7", "HEAD"]))
        .unwrap_or_else(|| "unknown".into());
    // Edits to what this crate is built from, not the rest of the repository.
    let dirty = git(&["status", "--porcelain", "--untracked-files=no", "--", "."]).is_some();
    let date = git(&["log", "-1", "--format=%cs"]).unwrap_or_default();
    // When the commit was made, in seconds: what tells which of two builds is the newer. The
    // published builds carry the same number in their manifest.
    let time = std::env::var("HOOKED_BUILD_TIME")
        .ok()
        .filter(|t| t.parse::<u64>().is_ok())
        .or_else(|| git(&["log", "-1", "--format=%ct"]))
        .unwrap_or_else(|| "0".into());
    println!(
        "cargo:rustc-env=HOOKED_BUILD_COMMIT={commit}{}",
        if dirty { "+" } else { "" }
    );
    println!("cargo:rustc-env=HOOKED_BUILD_DATE={date}");
    println!("cargo:rustc-env=HOOKED_BUILD_TIME={time}");
    println!("cargo:rerun-if-env-changed=HOOKED_BUILD_COMMIT");
    println!("cargo:rerun-if-env-changed=HOOKED_BUILD_TIME");
    // A new commit moves the branch's ref, not HEAD itself: both are watched.
    for path in [
        git(&["rev-parse", "--git-path", "HEAD"]),
        git(&["symbolic-ref", "-q", "HEAD"]).and_then(|r| git(&["rev-parse", "--git-path", &r])),
    ]
    .into_iter()
    .flatten()
    {
        println!("cargo:rerun-if-changed={path}");
    }
    println!("cargo:rerun-if-changed=src");
    println!("cargo:rerun-if-changed=ui/src");
}
