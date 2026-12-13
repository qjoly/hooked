//! Installing the app from itself, on Windows. The release is a bare exe, so it runs from wherever
//! it was downloaded. "Install" copies it to `%LOCALAPPDATA%\Programs\hooked`, adds a Start menu
//! shortcut and an entry in Windows' installed apps (which runs `hooked.exe --uninstall`), then
//! starts the installed copy. Per user: no administrator rights. Updates keep working from there,
//! since `update::install` replaces the exe it runs from.

#![cfg_attr(not(windows), allow(dead_code))]

use std::path::{Path, PathBuf};

pub const EXE: &str = "hooked.exe";
const UNINSTALL_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\hooked";

/// Whether two paths name the same file, the way Windows reads them: case does not matter, nor
/// which slash is used.
pub fn same_path(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| p.to_string_lossy().replace('/', "\\").to_lowercase();
    norm(a) == norm(b)
}

/// Where the app installs: `<base>\Programs\hooked`, with `base` the per-user local app data.
pub fn install_dir(local_app_data: &Path) -> PathBuf {
    local_app_data.join("Programs").join("hooked")
}

/// Whether the app is offered an install: on Windows, when it does not run from its install folder.
pub fn can_install() -> bool {
    imp::can_install()
}

const BUILD_FILE: &str = "build.json";

/// What the installed copy is, which cannot be read from its exe without starting it: `install` and
/// every update of the installed exe write it next to the exe.
pub fn record_build(dir: &Path, commit: &str, built_at: u64) {
    let body = serde_json::json!({ "commit": commit, "builtAt": built_at });
    let _ = std::fs::write(dir.join(BUILD_FILE), body.to_string());
}

/// After an update replaced `exe`: keeps the record of the installed copy true, when `exe` is it.
pub fn note_update(exe: &Path, commit: &str, built_at: u64) {
    let Some(dir) = exe.parent() else {
        return;
    };
    let Some(base) = std::env::var_os("LOCALAPPDATA") else {
        return;
    };
    if same_path(dir, &install_dir(Path::new(&base))) {
        record_build(dir, commit, built_at);
    }
}

/// The installed copy's commit and build time, when this PC has one that says (an install from
/// before the record has none).
pub fn installed_build() -> Option<(String, u64)> {
    let base = std::env::var_os("LOCALAPPDATA")?;
    let body = std::fs::read_to_string(install_dir(Path::new(&base)).join(BUILD_FILE)).ok()?;
    let v: serde_json::Value = serde_json::from_str(&body).ok()?;
    Some((v["commit"].as_str()?.to_string(), v["builtAt"].as_u64()?))
}

/// Whether an installed copy exists on this PC, whatever it says of itself.
pub fn is_installed() -> bool {
    std::env::var_os("LOCALAPPDATA")
        .is_some_and(|b| install_dir(Path::new(&b)).join(EXE).exists())
}

/// Copies the running exe to the install folder and registers it. Returns the installed exe, to
/// start in place of this one.
pub fn install() -> Result<PathBuf, String> {
    imp::install()
}

/// `hooked.exe --uninstall`: what the installed apps list runs. True when it was asked, so that
/// `main` leaves without opening a window.
pub fn handle_args() -> bool {
    if !std::env::args().any(|a| a == "--uninstall") {
        return false;
    }
    // Nobody is there to read an error: the exit is the same either way.
    let _ = imp::uninstall();
    true
}

#[cfg(windows)]
mod imp {
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use super::{EXE, UNINSTALL_KEY, install_dir, same_path};

    const NO_WINDOW: u32 = 0x0800_0000;

    fn local_app_data() -> Result<PathBuf, String> {
        std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .ok_or_else(|| "LOCALAPPDATA is not set".to_string())
    }

    fn start_menu_link() -> Result<PathBuf, String> {
        let appdata = std::env::var_os("APPDATA").ok_or("APPDATA is not set")?;
        Ok(PathBuf::from(appdata)
            .join(r"Microsoft\Windows\Start Menu\Programs")
            .join("hooked.lnk"))
    }

    pub fn can_install() -> bool {
        let (Ok(exe), Ok(base)) = (std::env::current_exe(), local_app_data()) else {
            return false;
        };
        !same_path(&exe, &install_dir(&base).join(EXE))
    }

    fn run(cmd: &mut Command) -> Result<(), String> {
        let out = cmd
            .creation_flags(NO_WINDOW)
            .output()
            .map_err(|e| e.to_string())?;
        if out.status.success() {
            return Ok(());
        }
        let err = String::from_utf8_lossy(&out.stderr);
        Err(err.trim().to_string())
    }

    fn reg_add(name: &str, kind: &str, value: &str) -> Result<(), String> {
        run(Command::new("reg").args([
            "add", UNINSTALL_KEY, "/v", name, "/t", kind, "/d", value, "/f",
        ]))
    }

    pub fn install() -> Result<PathBuf, String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let dir = install_dir(&local_app_data()?);
        let target = dir.join(EXE);
        if same_path(&exe, &target) {
            return Ok(target);
        }
        std::fs::create_dir_all(&dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
        // A copy aside first, then a rename: an older install that still runs can be renamed over,
        // where a plain copy onto it would fail.
        let staged = dir.join("hooked.exe.new");
        std::fs::copy(&exe, &staged).map_err(|e| format!("could not copy the app: {e}"))?;
        let old = dir.join("hooked.exe.old");
        let _ = std::fs::remove_file(&old);
        if target.exists() {
            std::fs::rename(&target, &old)
                .map_err(|e| format!("{} is in use, quit it first: {e}", target.display()))?;
        }
        std::fs::rename(&staged, &target).map_err(|e| {
            let _ = std::fs::rename(&old, &target);
            format!("could not put the app in place: {e}")
        })?;
        shortcut(&target)?;
        register(&target, &dir)?;
        super::record_build(
            &dir,
            crate::fmt::BUILD_COMMIT,
            env!("HOOKED_BUILD_TIME").parse().unwrap_or(0),
        );
        Ok(target)
    }

    fn shortcut(target: &Path) -> Result<(), String> {
        let link = start_menu_link()?;
        run(Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:HOOKED_LNK);\
                 $s.TargetPath=$env:HOOKED_EXE;$s.WorkingDirectory=Split-Path $env:HOOKED_EXE;\
                 $s.IconLocation=$env:HOOKED_EXE;$s.Save()",
            ])
            .env("HOOKED_LNK", &link)
            .env("HOOKED_EXE", target))
        .map_err(|e| format!("could not create the Start menu shortcut: {e}"))
    }

    fn register(target: &Path, dir: &Path) -> Result<(), String> {
        let exe = target.to_string_lossy();
        let steps = [
            ("DisplayName", "REG_SZ", "hooked".to_string()),
            ("DisplayVersion", "REG_SZ", crate::fmt::BUILD_COMMIT.to_string()),
            ("Publisher", "REG_SZ", "hooked".to_string()),
            ("InstallLocation", "REG_SZ", dir.to_string_lossy().into_owned()),
            ("DisplayIcon", "REG_SZ", exe.to_string()),
            ("UninstallString", "REG_SZ", format!("\"{exe}\" --uninstall")),
            ("NoModify", "REG_DWORD", "1".to_string()),
            ("NoRepair", "REG_DWORD", "1".to_string()),
        ];
        for (name, kind, value) in steps {
            reg_add(name, kind, &value)
                .map_err(|e| format!("could not register the app with Windows: {e}"))?;
        }
        Ok(())
    }

    /// Removes the shortcut and the registration, then the folder once this process is gone (an
    /// exe cannot delete itself while it runs). The app's data lives elsewhere and is kept.
    pub fn uninstall() -> Result<(), String> {
        if let Ok(link) = start_menu_link() {
            let _ = std::fs::remove_file(link);
        }
        let _ = run(Command::new("reg").args(["delete", UNINSTALL_KEY, "/f"]));
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let dir = exe.parent().ok_or("no install folder")?.to_path_buf();
        // Only ever the folder this app installs to, never wherever a stray copy was started from.
        if !same_path(&dir, &install_dir(&local_app_data()?)) {
            return Ok(());
        }
        Command::new("cmd")
            .args(["/C", "ping -n 4 127.0.0.1 >nul & rmdir /S /Q"])
            .arg(&dir)
            .creation_flags(NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

#[cfg(not(windows))]
mod imp {
    use std::path::PathBuf;

    pub fn can_install() -> bool {
        false
    }

    pub fn install() -> Result<PathBuf, String> {
        Err("installing the app is only available on Windows".into())
    }

    pub fn uninstall() -> Result<(), String> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_compare_the_way_windows_reads_them() {
        assert!(same_path(
            Path::new(r"C:\Users\Me\AppData\Local\Programs\hooked\hooked.exe"),
            Path::new("c:/users/me/appdata/local/programs/hooked/HOOKED.EXE"),
        ));
        assert!(!same_path(
            Path::new(r"C:\Users\Me\Downloads\hooked.exe"),
            Path::new(r"C:\Users\Me\AppData\Local\Programs\hooked\hooked.exe"),
        ));
    }

    #[test]
    fn the_install_folder_is_per_user() {
        assert_eq!(
            install_dir(Path::new(r"C:\Users\Me\AppData\Local")),
            Path::new(r"C:\Users\Me\AppData\Local").join("Programs").join("hooked")
        );
    }

    #[test]
    fn nothing_is_installed_off_windows() {
        #[cfg(not(windows))]
        assert!(!can_install());
    }
}
