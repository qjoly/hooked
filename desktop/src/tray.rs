use crate::app::{HANDLE, Hooked};

/// The last notifications this app posted, newest last, so "I got nothing" can be told apart
/// from "nothing was posted": macOS keeps its own delivery log out of reach.
fn journal(title: &str, body: &str, posted: bool) {
    use std::io::Write;
    let Some(dirs) = rune::dirs::AppDirs::new(crate::theme::PREFS_ID) else {
        return;
    };
    let path = dirs.data().join("notifications.log");
    // Kept small: once past 64 KB it starts over.
    let fresh = std::fs::metadata(&path).is_ok_and(|m| m.len() > 64 * 1024);
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(!fresh)
        .write(true)
        .truncate(fresh)
        .open(&path);
    if let Ok(mut f) = file {
        let state = if posted { "posted" } else { "unavailable" };
        let _ = writeln!(f, "{} {state} {title} — {body}", crate::fmt::now_ms());
    }
}

/// What the tray did, for the cases where there is no icon and nothing says why: `tray.log` next to
/// the notification journal. Kept small like it.
#[cfg(any(target_os = "macos", windows))]
pub(crate) fn trace(line: &str) {
    use std::io::Write;
    let Some(dirs) = rune::dirs::AppDirs::new(crate::theme::PREFS_ID) else {
        return;
    };
    let _ = std::fs::create_dir_all(dirs.data());
    let path = dirs.data().join("tray.log");
    let fresh = std::fs::metadata(&path).is_ok_and(|m| m.len() > 16 * 1024);
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(!fresh)
        .write(true)
        .truncate(fresh)
        .open(&path);
    if let Ok(mut f) = file {
        let _ = writeln!(f, "{} {line}", crate::fmt::now_ms());
    }
}

/// Posts a sample notification that opens the GitHub page when clicked: it checks that macOS
/// lets this app show notifications at all.
pub fn test_notification() {
    notify_link(
        "test",
        "hooked test notification",
        "Notifications from hooked show up here",
        "gh",
        "https://github.com/qjoly/hooked",
    );
}

pub fn notify(id: &str, title: &str, body: &str) {
    journal(title, body, rune_notify::available());
    if !rune_notify::available() {
        return;
    }
    rune_notify::post(
        &rune_notify::Notification::new(format!("wait-{id}"), title)
            .body(body)
            .info("session", id),
    );
}

/// A notification that is not about a session: `kind` (`gh` or `incident`) and `target` say what
/// a click opens.
pub fn notify_link(id: &str, title: &str, body: &str, kind: &str, target: &str) {
    journal(title, body, rune_notify::available());
    if !rune_notify::available() {
        return;
    }
    rune_notify::post(
        &rune_notify::Notification::new(id.to_string(), title)
            .body(body)
            .info(kind, target),
    );
}

pub fn init_notifications() {
    rune_notify::on_click(|click| {
        let Some(h) = HANDLE.get() else {
            return;
        };
        if let Some(id) = click.get("session").map(str::to_string) {
            h.open();
            h.update(move |s, _| s.open_session(&id));
        } else if let Some(url) = click.get("gh").map(str::to_string) {
            h.open();
            h.update(move |s, _| {
                s.go(crate::app::Page::GitHub);
                if s.gh_page_view.as_ref().is_none_or(|v| v.url != url) {
                    s.peek_gh(url);
                }
            });
        } else if let Some(id) = click.get("incident").map(str::to_string) {
            h.open();
            h.update(move |s, _| {
                s.go(crate::app::Page::Incidents);
                if s.inc.open.as_deref() != Some(id.as_str()) {
                    s.peek_incident(id);
                }
            });
        }
    });
}

#[cfg(any(target_os = "macos", windows))]
pub mod native {
    pub use tray_icon::TrayIcon;
    use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
    use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    use crate::app::{HANDLE, Hooked};

    /// What the icon says about the service. macOS says it in the menu bar title (a count next to the
    /// icon); Windows has no such title, so the icon itself carries it.
    #[derive(Clone, Copy, PartialEq)]
    enum Badge {
        None,
        /// Sessions are waiting on the user: a dot in the corner.
        Waiting,
        /// The service is unreachable: the glyph is faded.
        Offline,
    }

    fn badge(s: &Hooked) -> Badge {
        if cfg!(not(windows)) {
            return Badge::None;
        }
        match (s.connected, s.waiting().len()) {
            (false, _) => Badge::Offline,
            (true, 0) => Badge::None,
            (true, _) => Badge::Waiting,
        }
    }

    /// Distance from `p` to the segment `a`-`b`.
    fn seg(p: (f32, f32), a: (f32, f32), b: (f32, f32)) -> f32 {
        let (dx, dy) = (b.0 - a.0, b.1 - a.1);
        let t = (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
        ((p.0 - a.0 - t * dx).powi(2) + (p.1 - a.1 - t * dy).powi(2)).sqrt()
    }

    /// Whether the point (in the icon's 64-unit grid) is inside the monochrome app icon: the cream
    /// disc with the hook cut out of it, ringed by the six state arcs (`icons/icon.svg` and
    /// `ui/src/logo.rs`, with the colours dropped).
    fn inside(p: (f32, f32)) -> bool {
        use std::f32::consts::{FRAC_PI_2, PI, TAU};
        let d = ((p.0 - 32.0).powi(2) + (p.1 - 32.0).powi(2)).sqrt();
        if d <= 22.0 {
            // The hook: a stem, a bar on top, and a 270° bowl (from its top round to its left).
            let r = 2.55;
            let stem = seg(p, (32.0, 15.0), (32.0, 33.0)) <= r;
            let bar = seg(p, (26.5, 15.0), (37.5, 15.0)) <= r;
            let (cx, cy) = (32.0, 41.5);
            let ang = (p.1 - cy).atan2(p.0 - cx);
            // Screen angles grow clockwise: the bowl runs from -90° (top) to 180° (left); the
            // missing quarter is the top left one, between -180° and -90°.
            let in_gap = ang < -FRAC_PI_2 && ang > -PI;
            let rr = ((p.0 - cx).powi(2) + (p.1 - cy).powi(2)).sqrt();
            let bowl = if in_gap {
                seg(p, (32.0, 33.0), (32.0, 33.0)) <= r || seg(p, (23.5, 41.5), (23.5, 41.5)) <= r
            } else {
                (rr - 8.5).abs() <= r
            };
            return !(stem || bar || bowl);
        }
        if (d - 26.94).abs() <= 2.75 {
            let ang = (p.1 - 32.0).atan2(p.0 - 32.0) + FRAC_PI_2;
            let period = TAU / 6.0;
            let t = (ang - 2.05 / 26.94).rem_euclid(period);
            return t <= 24.11 / 26.94;
        }
        false
    }

    /// The tray glyph: the app icon in one colour (`rgb`), which macOS then tints as a template and
    /// Windows shows as is, black or white to follow the taskbar. Windows also gets its state in the
    /// icon: a red dot when sessions wait, a faded glyph when the service is out of reach.
    fn glyph(badge: Badge, rgb: [u8; 3]) -> Icon {
        const N: u32 = if cfg!(windows) { 32 } else { 44 };
        const SS: u32 = 4;
        let fade = if badge == Badge::Offline { 0.4 } else { 1.0 };
        let mut rgba = vec![0u8; (N * N * 4) as usize];
        for y in 0..N {
            for x in 0..N {
                let (mut glyph, mut gap, mut dot) = (0u32, 0u32, 0u32);
                for sy in 0..SS {
                    for sx in 0..SS {
                        let p = (
                            (x * SS + sx) as f32 / (N * SS) as f32 * 64.0 + 0.5 * 64.0 / (N * SS) as f32,
                            (y * SS + sy) as f32 / (N * SS) as f32 * 64.0 + 0.5 * 64.0 / (N * SS) as f32,
                        );
                        glyph += inside(p) as u32;
                        if badge == Badge::Waiting {
                            let b = ((p.0 - 49.0).powi(2) + (p.1 - 14.0).powi(2)).sqrt();
                            gap += (b <= 14.0) as u32;
                            dot += (b <= 10.4) as u32;
                        }
                    }
                }
                let n = (SS * SS) as f32;
                let i = ((y * N + x) * 4) as usize;
                let a = glyph as f32 / n * (1.0 - gap as f32 / n) * fade;
                rgba[i..i + 4].copy_from_slice(&[rgb[0], rgb[1], rgb[2], (a * 255.0) as u8]);
                if dot > 0 {
                    let f = dot as f32 / n;
                    rgba[i..i + 4].copy_from_slice(&[230, 57, 70, (f * 255.0) as u8]);
                }
            }
        }
        Icon::from_rgba(rgba, N, N).expect("tray glyph")
    }

    /// Whether the Windows taskbar is light (`SystemUsesLightTheme`), which decides the glyph's
    /// colour. Read at every sync: it is one registry value.
    #[cfg(windows)]
    fn light_taskbar() -> bool {
        use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RegGetValueW};
        let key: Vec<u16> = "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\0".encode_utf16().collect();
        let name: Vec<u16> = "SystemUsesLightTheme\0".encode_utf16().collect();
        let (mut v, mut n) = (0u32, 4u32);
        let rc = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                name.as_ptr(),
                RRF_RT_REG_DWORD,
                std::ptr::null_mut(),
                &mut v as *mut u32 as *mut _,
                &mut n,
            )
        };
        rc == 0 && v != 0
    }

    /// The glyph's colour and the key that says when it must be redrawn: macOS tints a template
    /// itself (white is just its alpha); Windows picks black or white for the taskbar.
    fn tint() -> ([u8; 3], &'static str) {
        #[cfg(windows)]
        {
            return if light_taskbar() { ([0; 3], "light") } else { ([255; 3], "dark") };
        }
        #[cfg(not(windows))]
        ([255; 3], "")
    }

    /// Where Windows put the icon, or nothing when it did not (`Shell_NotifyIconGetRect`).
    fn placed(tray: &TrayIcon) -> Option<(f64, f64, u32, u32)> {
        let r = tray.rect()?;
        (r.size.width > 0 && r.size.height > 0).then_some((
            r.position.x,
            r.position.y,
            r.size.width,
            r.size.height,
        ))
    }

    /// Whether the shell shows the tray icon: the app lives on in the tray only if it can be reached
    /// from there. False when it was not created or the shell never gave it a place.
    pub fn visible(s: &Hooked) -> bool {
        s.tray.as_ref().is_some_and(|(t, _)| placed(t).is_some())
    }

    /// Once, a few seconds after the icon was created, writes where Windows put it to `tray.log`.
    pub fn log_placement(s: &Hooked, now: i64) {
        use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
        static SINCE: AtomicI64 = AtomicI64::new(0);
        static DONE: AtomicBool = AtomicBool::new(false);
        let Some((tray, _)) = s.tray.as_ref() else {
            return;
        };
        if DONE.load(Ordering::Relaxed) {
            return;
        }
        let since = SINCE
            .compare_exchange(0, now, Ordering::Relaxed, Ordering::Relaxed)
            .unwrap_or_else(|v| v);
        if since != 0 && now - since < 3000 {
            return;
        }
        DONE.store(true, Ordering::Relaxed);
        super::trace(&match placed(tray) {
            Some((x, y, w, h)) => format!("tray icon placed at ({x:.0}, {y:.0}) size {w}x{h}"),
            None => {
                "tray icon has no place in the notification area (the shell did not show it)".into()
            }
        });
    }

    fn menu(s: &Hooked) -> (Menu, String) {
        let m = Menu::new();
        let waiting = s.waiting();
        let mut sig = format!("{}|", s.connected);
        if waiting.is_empty() {
            let _ = m.append(&MenuItem::with_id(
                "none",
                "Nothing waiting on you",
                false,
                None,
            ));
        }
        for w in waiting.iter().take(8) {
            let label = format!(
                "{} — {}",
                w.display_title(),
                w.project_name.clone().unwrap_or_default()
            );
            sig.push_str(&w.id);
            let _ = m.append(&MenuItem::with_id(format!("s:{}", w.id), label, true, None));
        }
        let _ = m.append(&PredefinedMenuItem::separator());
        let _ = m.append(&MenuItem::with_id("open", "Open hooked", true, None));
        let _ = m.append(&MenuItem::with_id(
            "quick",
            &crate::fmt::keys("Quick reply (⌘⇧H)"),
            true,
            None,
        ));
        let _ = m.append(&MenuItem::with_id("new", "New session…", true, None));
        let _ = m.append(&PredefinedMenuItem::separator());
        let _ = m.append(&MenuItem::with_id("quit", "Quit", true, None));
        (m, sig)
    }

    fn title(s: &Hooked) -> (Option<String>, String) {
        let n = s.waiting().len();
        match (s.connected, n) {
            (false, _) => (Some("·".into()), "hooked — service unreachable".into()),
            (true, 0) => (None, "hooked — nothing waiting".into()),
            (true, n) => (Some(n.to_string()), format!("hooked — {n} waiting for you")),
        }
    }

    /// Builds the tray on first call and repaints it after; must run on the main thread with
    /// the event loop running, which `poll` guarantees. The icon lives in the app state, where a
    /// live-editing patch still finds it.
    pub fn sync(s: &mut Hooked) {
        let mut slot = s.tray.take();
        {
            let (t, tip) = title(s);
            let (m, sig) = menu(s);
            let (rgb, theme) = tint();
            // The theme is part of what the icon is drawn from, so a switch repaints it.
            let sig = format!("{sig}|{theme}");
            match &mut slot {
                Some((tray, last)) => {
                    // Not supported on Windows, where the badge is in the icon.
                    tray.set_title(t.as_deref());
                    let _ = tray.set_tooltip(Some(&tip));
                    if *last != sig {
                        // `sig` holds the connection and the waiting sessions: the badge moves with it.
                        if cfg!(windows) {
                            let _ = tray.set_icon(Some(glyph(badge(s), rgb)));
                        }
                        tray.set_menu(Some(Box::new(m)));
                        *last = sig;
                    }
                }
                None => {
                    let builder = TrayIconBuilder::new().with_id("hooked");
                    // Only macOS has template icons, which it tints for the menu bar.
                    #[cfg(target_os = "macos")]
                    let builder = builder.with_icon_templated(glyph(badge(s), rgb));
                    #[cfg(not(target_os = "macos"))]
                    let builder = builder.with_icon(glyph(badge(s), rgb));
                    let built = builder
                        // On Windows a left click opens the app and only the right click the menu;
                        // on macOS the menu bar item is its menu.
                        .with_menu_on_left_click(cfg!(not(windows)))
                        .with_tooltip(&tip)
                        .with_menu(Box::new(m))
                        .build();
                    match built {
                        Ok(tray) => {
                            super::trace("tray icon created");
                            tray.set_title(t.as_deref());
                            slot = Some((tray, sig));
                            MenuEvent::set_event_handler(Some(std::sync::Arc::new(on_menu)));
                            if cfg!(windows) {
                                TrayIconEvent::set_event_handler(Some(on_click));
                            }
                        }
                        Err(e) => {
                            // Tried again at the next poll: the shell may not have been ready yet.
                            use std::sync::atomic::{AtomicBool, Ordering};
                            static TOLD: AtomicBool = AtomicBool::new(false);
                            if !TOLD.swap(true, Ordering::Relaxed) {
                                super::trace(&format!("tray icon not created: {e}"));
                            }
                            s.tray_dirty = true;
                        }
                    }
                }
            }
        }
        s.tray = slot;
    }

    /// A left click on the icon brings the app up (on release, so that the press alone does not).
    fn on_click(e: TrayIconEvent) {
        if let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } = e
            && let Some(h) = HANDLE.get()
        {
            h.open();
        }
    }

    fn on_menu(e: MenuEvent) {
        let Some(h) = HANDLE.get() else { return };
        let id = e.id.0.clone();
        match id.as_str() {
            "quit" => h.quit(),
            "open" => h.open(),
            "quick" => {
                if let Some(q) = crate::quick::QUICK.get() {
                    q.update(|s, _| crate::quick::show(s));
                }
            }
            "new" => {
                h.open();
                h.update(|s, _| s.go_new(None));
            }
            _ => {
                if let Some(sid) = id.strip_prefix("s:").map(str::to_string) {
                    h.open();
                    h.update(move |s, _| s.open_session(&sid));
                }
            }
        }
    }
}

pub fn sync(s: &mut Hooked) {
    #[cfg(windows)]
    native::log_placement(s, crate::fmt::now_ms());
    if !s.tray_dirty {
        return;
    }
    s.tray_dirty = false;
    #[cfg(any(target_os = "macos", windows))]
    native::sync(s);
}

/// Whether the app can be reached from the tray: false when the icon was never created or the shell
/// never showed it.
#[cfg(windows)]
pub fn reachable(s: &Hooked) -> bool {
    native::visible(s)
}
