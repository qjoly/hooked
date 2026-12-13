use rune::{Color, Cursor, El, Icon, TextEdit, Tx, col, el, row, text};
use rune_kit::shell::{Sidebar, SidebarRow};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Switch, TextInput,
};
use serde_json::{Value, json};

use super::pages::{loading, page, scroll};
use super::section_title;
use crate::app::{Hooked, Theme};
use crate::extensions::{SettingsForm, intern};
use crate::theme::{ColorScheme, Corners};
use crate::{fmt, icons};

/// The core pages; the extensions' pages (Stats, Digest, Memory, Skills, Prompts among them) come
/// from the service (`nav_keys`).
const NAV: [(&str, &str); 1] = [("sessions", "Sessions")];
const EDITORS: [(&str, &str); 6] = [
    ("vscode", "VS Code"),
    ("zed", "Zed"),
    ("cursor", "Cursor"),
    ("windsurf", "Windsurf"),
    ("sublime", "Sublime Text"),
    ("jetbrains", "JetBrains"),
];
const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
static SECTIONS: [(&str, &str, &Icon); 15] = [
    ("set-app", "This app", &icons::MONITOR),
    ("set-clients", "Clients", &icons::REFRESH),
    ("set-sessions", "New sessions", &icons::PLUS),
    ("set-providers", "Providers", &icons::BOT),
    ("set-display", "Sidebar and session", &icons::SIDEBAR),
    ("set-service", "hooked service", &icons::ACTIVITY),
    ("set-access", "Access", &icons::LOCK),
    ("set-worktrees", "Worktrees", &icons::GIT_BRANCH),
    ("set-tags", "Tags", &icons::TAG),
    ("set-rc", "Remote control", &icons::PLUG),
    ("set-term", "Terminal", &icons::TERMINAL),
    ("set-keys", "Keyboard shortcuts", &icons::ZAP),
    ("set-maint", "Maintenance", &icons::TOOL),
    ("set-extensions", "Extensions", &icons::PLUG),
    ("set-flags", "Feature flags", &icons::SPARKLE),
];
const FEATURE_FLAGS: [(&str, &str, &str); 5] = [
    (
        "dockActions",
        "Session actions in the context panel",
        "Group, tags, pin, incognito, snooze and archive as large buttons at the bottom of the context panel, which then shows even when the session has nothing else in it.",
    ),
    (
        "showPanels",
        "Interactive panels",
        "Claude gets the show_panel tool and draws small sandboxed JavaScript panels in a window here. Applies from the next launch or resume.",
    ),
    (
        "multiMachineDrive",
        "Drive remote sessions",
        "Reply to, launch and control the sessions of another machine from the hub. Needs the Machines (hub) and Node extensions, on the hub and on each machine.",
    ),
    (
        "accessControl",
        "Access control",
        "Password login and device tokens for this hooked (Settings → Access). Stays on while authentication is on, even with this off.",
    ),
    (
        "proxyAuth",
        "Sign in through the proxy",
        "An authenticating proxy in front of hooked (oauth2-proxy…) signs the owner in, without the password. Needs HOOKED_PROXY_AUTH_* on the server (docs/kubernetes.md) and the login mode.",
    ),
];
const ACTIVE_BAND: f32 = 64.0;
const PAD: f32 = 24.0;
const GAP: f32 = 18.0;
const MENU: [(&str, &str); 2] = [
    ("modelEffort", "Model and effort"),
    ("permissionMode", "Permission mode"),
];

/// (nav key, label) of the active extensions' pages.
fn nav_keys(s: &Hooked) -> impl Iterator<Item = (&'static str, &'static str)> {
    crate::extensions::nav_entries(&s.ext.list)
        .into_iter()
        .map(|((key, _, label, _, _), _)| (key, label))
}

fn card(k: &Kit, key: &str, title: &str) -> El {
    col()
        .key(key.to_string())
        .w_full()
        .padding(16.0)
        .gap(2.0)
        .radius(k.radius.lg)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_weak)
        .child(row().pb(6.0).child(section_title(k, title)))
}

/// What the Incidents page is doing, or why there is none.
fn incidents_hint(s: &Hooked) -> String {
    use crate::incidents::Avail;
    let what =
        "The Incidents page: preview, pin and merge incidents through the incident.io desktop app.";
    match &s.inc.avail {
        Avail::Off => "The incident.io desktop app is not installed on this machine, so there is no Incidents page.".into(),
        Avail::Checking => format!("{what} Checking the connection…"),
        Avail::Failed(e) => format!("{what} Not available right now ({e}); checked again every five minutes."),
        Avail::Ready => {
            let who = s.inc.org.me_name.as_deref().map(|n| format!(" as {n}")).unwrap_or_default();
            let rights = if s.inc.writable { "" } else { ", read-only" };
            format!("{what} Connected{who}{rights}.")
        }
    }
}

fn line(k: &Kit, title: &str, hint: &str, control: El) -> El {
    row()
        .w_full()
        .py(10.0)
        .gap(16.0)
        .center_y()
        .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_weak)
        .child(
            col()
                .grow(1.0)
                .shrink()
                .gap(2.0)
                .child(
                    text(title.to_string())
                        .font(k.ty.ui_medium)
                        .color(k.c.text_base),
                )
                .children((!hint.is_empty()).then(|| {
                    text(hint.to_string())
                        .font(k.ty.text_small)
                        .color(k.c.text_faint)
                        .wrap()
                })),
        )
        .child(control.shrink())
}

/// A stacked setting: the controls get a full-width row under the title.
fn block(k: &Kit, title: &str, hint: &str, control: El) -> El {
    col()
        .w_full()
        .py(10.0)
        .gap(8.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_weak)
        .child(
            text(title.to_string())
                .font(k.ty.ui_medium)
                .color(k.c.text_base),
        )
        .children((!hint.is_empty()).then(|| {
            text(hint.to_string())
                .font(k.ty.text_small)
                .color(k.c.text_faint)
                .wrap()
        }))
        .child(control.w_full())
}

pub(super) fn chip(
    k: &Kit,
    key: String,
    label: String,
    on: bool,
    f: impl Fn(&mut Hooked) + 'static,
) -> El {
    k.interactive(
        row()
            .key(key)
            .role("checkbox")
            .checked(on)
            .h(26.0)
            .px(10.0)
            .center_y()
            .radius(k.radius.sm)
            .cursor(Cursor::Pointer)
            .fill(if on { k.c.layer_02 } else { Color::TRANSPARENT })
            .border(
                1.0,
                if on {
                    k.c.border_focus
                } else {
                    k.c.border_weak
                },
            )
            .child(text(label).font(k.ty.text_small_medium).color(if on {
                k.c.text_base
            } else {
                k.c.text_muted
            })),
    )
    .on_press(f)
}

fn swatch_chip(
    k: &Kit,
    key: String,
    label: String,
    swatch: Color,
    on: bool,
    f: impl Fn(&mut Hooked) + 'static,
) -> El {
    k.interactive(
        row()
            .key(key)
            .role("checkbox")
            .checked(on)
            .h(26.0)
            .px(10.0)
            .gap(6.0)
            .center_y()
            .radius(k.radius.sm)
            .cursor(Cursor::Pointer)
            .fill(if on { k.c.layer_02 } else { Color::TRANSPARENT })
            .border(
                1.0,
                if on {
                    k.c.border_focus
                } else {
                    k.c.border_weak
                },
            )
            .child(el().size(8.0, 8.0).radius(4.0).fill(swatch))
            .child(text(label).font(k.ty.text_small_medium).color(if on {
                k.c.text_base
            } else {
                k.c.text_muted
            })),
    )
    .on_press(f)
}

pub(super) fn chips(items: Vec<El>) -> El {
    row().gap(6.0).flex_wrap().children(items)
}

fn toggle(k: &Kit, key: &'static str, on: bool, f: impl Fn(&mut Hooked) + 'static) -> El {
    Switch::new(on)
        .hide_label()
        .label(key)
        .on_toggle(f)
        .build(k)
        .key(key)
}

fn stepper(
    k: &Kit,
    key: &'static str,
    value: String,
    minus: impl Fn(&mut Hooked) + 'static,
    plus: impl Fn(&mut Hooked) + 'static,
) -> El {
    let b = |icon: &'static rune::Icon, label: &str, f: Box<dyn Fn(&mut Hooked)>| {
        IconButton::new(icon)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label(label.to_string())
            .on_press(move |s: &mut Hooked| f(s))
            .build(k)
    };
    row()
        .key(key)
        .gap(4.0)
        .center_y()
        .child(b(&icons::MINUS, "Less", Box::new(minus)))
        .child(
            row()
                .w(64.0)
                .justify_center()
                .child(text(value).font(k.ty.ui_medium).color(k.c.text_base)),
        )
        .child(b(&icons::PLUS, "More", Box::new(plus)))
}

/// The providers that can write the digest: those able to run a utility call (server/oneShot.js),
/// not hidden, plus the current choice so it stays on screen.
fn digest_providers(s: &Hooked, current: &str) -> Vec<crate::api::ProviderInfo> {
    s.providers
        .list
        .iter()
        .filter(|p| p.one_shot && (p.mode.as_deref() != Some("off") || p.id == current))
        .cloned()
        .collect()
}

/// The provider that runs the digest: its own choice, else the utility provider, else the first
/// that can (the server's order).
fn digest_provider(s: &Hooked, current: &str, list: &[crate::api::ProviderInfo]) -> Option<String> {
    let utility = s.setting("utilityProvider").as_str().unwrap_or("");
    [current, utility]
        .into_iter()
        .find(|id| !id.is_empty())
        .map(str::to_string)
        .or_else(|| {
            list.iter()
                .find(|p| p.mode.as_deref() != Some("off"))
                .map(|p| p.id.clone())
        })
}

/// The models of `provider` as (id, label): Claude Code's list, or the provider's catalogue.
fn digest_models(s: &Hooked, provider: &str) -> Vec<(String, String)> {
    if s.providers.info(provider).is_claude() {
        return s.visible_models();
    }
    s.visible_provider_models(provider)
        .iter()
        .map(|m| {
            let alias = m["alias"]
                .as_str()
                .or(m["name"].as_str())
                .unwrap_or("")
                .to_string();
            let label = fmt::model_choice_label(m["label"].as_str(), &alias);
            (alias, label)
        })
        .collect()
}

/// Digest → Provider and Model. A new provider clears the model: the old one is another
/// provider's id.
fn digest_model_lines(s: &Hooked, k: &Kit, dg: &Value) -> Vec<El> {
    let current = dg["provider"].as_str().unwrap_or("").to_string();
    let model = dg["model"].as_str().unwrap_or("").to_string();
    let list = digest_providers(s, &current);
    if list.is_empty() {
        return Vec::new();
    }
    let effective = digest_provider(s, &current, &list);
    let pick = |id: String| {
        move |s: &mut Hooked| {
            let mut obj = s.setting("digest").clone();
            if !obj.is_object() {
                obj = json!({});
            }
            obj["provider"] = json!(id);
            obj["model"] = json!("");
            s.save_setting("digest", obj);
        }
    };
    let utility_hint = match (&effective, current.is_empty()) {
        (Some(id), true) => format!(
            "Utility = the one set in Providers, now {}.",
            s.providers.info(id).label
        ),
        _ => "Utility = the one set in Providers.".to_string(),
    };
    let providers = chips(
        std::iter::once(chip(
            k,
            "dg-prov-utility".into(),
            "Utility".into(),
            current.is_empty(),
            pick(String::new()),
        ))
        .chain(list.iter().map(|p| {
            let label = if p.mode.as_deref() == Some("off") {
                format!("{} (hidden)", p.label)
            } else {
                p.label.clone()
            };
            chip(
                k,
                format!("dg-prov-{}", p.id),
                label,
                current == p.id,
                pick(p.id.clone()),
            )
        }))
        .collect(),
    );
    let mut models = effective
        .as_deref()
        .map(|id| digest_models(s, id))
        .unwrap_or_default();
    // The saved model stays shown, even when the list is not loaded or no longer holds it.
    if !model.is_empty() && !models.iter().any(|(id, _)| *id == model) {
        models.insert(0, (model.clone(), model.clone()));
    }
    let model_chips = chips(
        std::iter::once(chip(
            k,
            "dg-model-default".into(),
            "Provider default".into(),
            model.is_empty(),
            |s| s.save_nested("digest", "model", json!("")),
        ))
        .chain(models.into_iter().map(|(id, label)| {
            let on = model == id;
            let label = if label.is_empty() { id.clone() } else { label };
            chip(k, format!("dg-model-{id}"), label, on, move |s| {
                s.save_nested("digest", "model", json!(id))
            })
        }))
        .collect(),
    );
    vec![
        block(
            k,
            "Digest provider",
            &format!(
                "Who writes the digest. {utility_hint} If it cannot run the call, the next one that can takes over."
            ),
            providers,
        ),
        block(
            k,
            "Digest model",
            "A cheaper model keeps the daily cost low on busy days.",
            model_chips,
        ),
    ]
}

fn flag(v: &Value, key: &str) -> bool {
    v[key].as_bool().unwrap_or(false)
}

/// Settings → Extensions: one row per extension the service lists, with its declarative settings
/// underneath, then what it could not load.
fn extensions_card(s: &Hooked, k: &Kit) -> El {
    let note = |msg: String, color: Color| {
        text(msg)
            .font(k.ty.text_xsmall)
            .color(color)
            .wrap()
            .w_full()
    };
    let mut c = card(k, "set-extensions", "EXTENSIONS").child(note(
        "Installs and updates go through the launcher.".into(),
        k.c.text_faint,
    ));
    for e in &s.ext.list {
        let (id, on) = (intern(&e.id), e.enabled);
        let hint = [e.description.clone(), e.provenance()]
            .into_iter()
            .filter(|x| !x.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        c = c
            .child(line(
                k,
                &e.label,
                &hint,
                toggle(k, intern(&format!("ext-{id}")), on, move |s| {
                    s.set_extension_enabled(id, !on)
                }),
            ))
            .children((on && !e.active).then(|| {
                note(
                    "On, but not available on this machine: no page, no background work.".into(),
                    k.c.warning.fg,
                )
            }))
            .children(e.errors.iter().map(|x| {
                note(
                    x.as_str().map_or_else(|| x.to_string(), str::to_string),
                    k.c.danger.fg,
                )
            }));
        if let Some(form) = s.ext.settings.get(id) {
            c = c.child(
                col().w_full().pl(20.0).children(
                    form.schema
                        .iter()
                        .map(|f| extension_setting(k, id, form, f)),
                ),
            );
        }
    }
    let named = |v: &Value, what: &str| {
        format!(
            "{} · {}",
            v["id"].as_str().unwrap_or("?"),
            v[what].as_str().unwrap_or("")
        )
    };
    c.children(
        s.ext
            .rejected
            .iter()
            .map(|r| note(format!("Not loaded: {}", named(r, "error")), k.c.danger.fg)),
    )
    .children(
        s.ext
            .pending
            .iter()
            .map(|p| note(named(p, "state"), k.c.text_muted)),
    )
}

/// One declarative setting, rendered by its type. Switches and choices save at once, text fields
/// on Enter.
fn extension_setting(k: &Kit, id: &'static str, form: &SettingsForm, f: &Value) -> El {
    let (kind, key) = (
        f["type"].as_str().unwrap_or(""),
        intern(f["key"].as_str().unwrap_or("")),
    );
    let label = f["label"].as_str().unwrap_or(key);
    let mut hint = f["hint"].as_str().unwrap_or("").to_string();
    if let (Some(min), Some(max)) = (f["min"].as_f64(), f["max"].as_f64()) {
        hint = format!("{hint} From {min} to {max}.").trim().to_string();
    }
    let el_key = intern(&format!("ext-{id}-{key}"));
    let value = &form.values[key];
    let control = match (kind, form.drafts.get(key)) {
        ("bool", _) => {
            let on = value.as_bool().unwrap_or(false);
            line(
                k,
                label,
                &hint,
                toggle(k, el_key, on, move |s| {
                    s.save_extension_setting(id, key, json!(!on))
                }),
            )
        }
        ("select", _) => {
            let options = f["options"].as_array().into_iter().flatten().map(|o| {
                let v = o["value"].clone();
                let name = o["label"].as_str().or(v.as_str()).unwrap_or("").to_string();
                chip(k, format!("{el_key}-{name}"), name, *value == v, move |s| {
                    s.save_extension_setting(id, key, v.clone())
                })
            });
            block(k, label, &hint, chips(options.collect()))
        }
        (_, Some(draft)) => {
            let input = TextInput::new(draft)
                .width(Some(280.0))
                .placeholder(
                    f["placeholder"]
                        .as_str()
                        .unwrap_or(if kind == "list" { "a, b, c" } else { "" })
                        .to_string(),
                )
                .on_edit(move |s: &mut Hooked| {
                    s.ext
                        .settings
                        .entry(id.into())
                        .or_default()
                        .drafts
                        .entry(key.into())
                        .or_insert_with(|| TextEdit::new(String::new()))
                })
                .on_submit(move |s: &mut Hooked, _| s.submit_extension_setting(id, key))
                .build(k)
                .key(el_key);
            line(k, label, format!("{hint} Enter saves.").trim_start(), input)
        }
        _ => line(
            k,
            label,
            "This setting needs a newer hooked desktop app.",
            el(),
        ),
    };
    let error = form.errors.get(key).map(|e| {
        text(e.clone())
            .font(k.ty.text_xsmall)
            .color(k.c.danger.fg)
            .wrap()
    });
    col().w_full().child(control).children(error)
}

/// Which build this is, so that a test or a bug report can say which binary it was about.
fn build_line(k: &Kit) -> El {
    let stamp = if fmt::BUILD_DATE.is_empty() {
        fmt::BUILD_COMMIT.to_string()
    } else {
        format!("{} · {}", fmt::BUILD_COMMIT, fmt::BUILD_DATE)
    };
    line(
        k,
        "Build",
        "The commit this app was built from, and its date. A + means uncommitted edits.",
        text(stamp)
            .key("set-build")
            .font(k.ty.ui_medium)
            .color(k.c.text_muted)
            .selectable(true),
    )
}

/// Windows, when the app runs from somewhere other than its install folder: installs it there.
fn install_line(s: &Hooked, k: &Kit) -> Option<El> {
    if !crate::setup::can_install() {
        return None;
    }
    let idle = s.upd.busy == crate::update::Busy::Idle;
    // Started from somewhere else (a download): say what is installed, so the button is an install
    // or an update of that copy, and never a surprise.
    let (hint, label) = match (crate::setup::is_installed(), crate::setup::installed_build()) {
        (false, _) => (
            "Copies this app to your user folder, adds it to the Start menu and to Windows' installed apps, then restarts it from there. No administrator rights needed; uninstall from Windows settings.".to_string(),
            "Install on this PC",
        ),
        (true, Some((commit, built_at))) => {
            let own = fmt::BUILD_COMMIT.trim_end_matches('+');
            let own_time: u64 = env!("HOOKED_BUILD_TIME").parse().unwrap_or(0);
            if commit == own {
                ("This PC already has this build installed. Starting this copy instead of the installed one does nothing to it.".to_string(), "Reinstall on this PC")
            } else if built_at > own_time {
                (format!("This PC has a newer build installed ({commit}). This app is {own}: installing it puts the older build in place of the installed one."), "Replace the installed app with this older one")
            } else {
                (format!("This PC has an older build installed ({commit}). This app is {own}: installing it updates the installed app and restarts from there."), "Update the installed app")
            }
        }
        (true, None) => (
            "This PC already has hooked installed, of a build it cannot tell. Installing replaces it with this app and restarts from there.".to_string(),
            "Update the installed app",
        ),
    };
    Some(line(
        k,
        "Install",
        &hint,
        Button::new(label)
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Regular)
            .disabled(!idle)
            .on_press(|s: &mut Hooked| s.install_here())
            .build(k)
            .key("set-install-here"),
    ))
}

/// The latest pre-release build of this app, when it is newer: the way to update from it.
fn update_line(s: &Hooked, k: &Kit) -> El {
    use crate::update::{Busy, PLATFORM};
    if PLATFORM.is_none() {
        return el();
    }
    let u = &s.upd;
    let pending = u.pending();
    let status = match (u.busy, pending, &u.error, u.checked) {
        (Busy::Installing, ..) => {
            "Downloading and checking the update; the app restarts when it is done.".to_string()
        }
        (_, Some(o), ..) if o.sha256.is_none() => format!(
            "Update available: {} · {}. The pre-release lists no checksum for it, so it cannot be installed.",
            o.commit, o.date
        ),
        (_, Some(o), ..) => format!("Update available: {} · {}", o.commit, o.date),
        (_, None, Some(e), _) => format!("Could not check: {e}"),
        (Busy::Checking, ..) => "Checking…".to_string(),
        (_, None, None, true) => "Up to date.".to_string(),
        _ => "Not checked yet.".to_string(),
    };
    let idle = u.busy == Busy::Idle;
    let install = pending.is_some_and(|o| o.sha256.is_some()) && idle;
    // The update is still allowed: the app may well work against an older service.
    let warning = pending.and_then(|o| o.warning()).map(|w| {
        col().w_full().pb(10.0).child(
            text(w)
                .key("set-update-warning")
                .font(k.ty.text_xsmall)
                .color(k.c.warning.fg)
                .wrap(),
        )
    });
    let control = line(
        k,
        "Updates",
        "The latest pre-release build of this app, as the hooked service reports it. The download comes from GitHub and is checked against the checksum the pre-release lists before it replaces this app, which then restarts.",
        row()
            .gap(8.0)
            .center_y()
            .child(
                text(status)
                    .key("set-update-status")
                    .font(k.ty.ui_medium)
                    .color(k.c.text_muted),
            )
            .children(install.then(|| {
                Button::new("Update and restart")
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Regular)
                    .on_press(|s: &mut Hooked| s.install_update())
                    .build(k)
                    .key("set-update-install")
            }))
            .child(
                Button::new("Check now")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Regular)
                    .disabled(!idle)
                    .on_press(|s: &mut Hooked| s.check_update(true))
                    .build(k)
                    .key("set-update-check"),
            ),
    );
    col()
        .w_full()
        .child(control)
        .children(warning)
        .children(builds_block(s, k))
}

/// The last `n` non-empty lines of a build log.
fn last_lines(log: &str, n: usize) -> String {
    let lines: Vec<&str> = log.lines().filter(|l| !l.trim().is_empty()).collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}

/// A build of the list that cannot be picked: the app itself, or one with no build for this platform.
fn inert_chip(k: &Kit, key: String, label: String) -> El {
    row()
        .key(key)
        .h(26.0)
        .px(10.0)
        .center_y()
        .radius(k.radius.sm)
        .border(1.0, k.c.border_weak)
        .child(
            text(label)
                .font(k.ty.text_small_medium)
                .color(k.c.text_faint),
        )
}

/// The builds kept as releases of their own, to put one in place of this app. Unlike the automatic
/// update it can go back, which asks for a second click first.
fn builds_block(s: &Hooked, k: &Kit) -> Option<El> {
    use crate::update::{
        Busy, PLATFORM, Relation, Source, build_label, relation_to_app, selectable,
    };
    let platform = PLATFORM?;
    let u = &s.upd;
    // The service's own builds come from the Client builds extension, off by default.
    let ext = s.extension_on("client-builds");
    if u.releases.is_empty() && u.local.is_empty() && !u.local_can_build && !ext {
        return None;
    }
    let idle = u.busy == Busy::Idle;
    let service = ext && u.source == Source::Service;
    let mut sources = vec![chip(k, "set-source-github".into(), "GitHub".into(), !service, |s| {
        s.set_source(Source::Github)
    })];
    if ext {
        sources.push(chip(k, "set-source-service".into(), "This service".into(), service, |s| {
            s.set_source(Source::Service)
        }));
    }
    let source = chips(sources);
    let shown = if service { &u.local } else { &u.releases };
    let list = chips(
        shown
            .iter()
            .enumerate()
            .map(|(i, r)| {
                let relation = relation_to_app(r);
                let label = build_label(r, relation, i == 0, platform);
                let key = format!("set-build-{}", r.tag);
                if !selectable(r, relation) {
                    return inert_chip(k, key, label);
                }
                let tag = r.tag.clone();
                chip(
                    k,
                    key,
                    label,
                    u.pick.as_deref() == Some(r.tag.as_str()),
                    move |s| s.pick_build(&tag),
                )
            })
            .collect(),
    );
    let mut actions = col().w_full().gap(8.0);
    if service {
        let building = u.local_job.as_ref().is_some_and(|j| j.building);
        if u.local_can_build {
            actions = actions.child(
                row().gap(8.0).center_y().child(
                    Button::new(if building {
                        "Building…"
                    } else {
                        "Build from the service's checkout"
                    })
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Regular)
                    .disabled(building || !idle)
                    .on_press(|s: &mut Hooked| s.build_local())
                    .build(k)
                    .key("set-build-local"),
                ),
            );
        } else {
            actions = actions.child(
                text(if u.local_known {
                    format!("The service cannot build {platform} from its checkout.")
                } else {
                    "This service does not build apps: it is too old, or its Client builds extension is off.".to_string()
                })
                    .font(k.ty.text_xsmall)
                    .color(k.c.text_muted)
                    .wrap(),
            );
        }
        if let Some(j) = &u.local_job {
            let (msg, danger) = match (&j.error, j.building) {
                (Some(e), _) => (format!("Build failed: {e}\n{}", j.log), true),
                (None, true) => (last_lines(&j.log, 3), false),
                (None, false) => (String::new(), false),
            };
            if !msg.is_empty() {
                actions = actions.child(
                    text(msg)
                        .key("set-build-log")
                        .font(k.ty.text_xsmall)
                        .color(if danger { k.c.danger.fg } else { k.c.text_muted })
                        .wrap(),
                );
            }
        }
    }
    if let Some(c) = u.choice() {
        if let Some(w) = c.offer.warning() {
            actions = actions.child(
                text(w)
                    .key("set-build-warning")
                    .font(k.ty.text_xsmall)
                    .color(k.c.warning.fg)
                    .wrap(),
            );
        }
        if c.relation == Relation::Older && u.confirming && idle {
            actions = actions
                .child(
                    text(format!(
                        "Build {} is older than this app. This replaces the app with it, and the app restarts on it.",
                        c.build
                    ))
                    .font(k.ty.text_small)
                    .color(k.c.text_base)
                    .wrap(),
                )
                .child(
                    row()
                        .gap(8.0)
                        .child(
                            Button::new(format!("Confirm: go back to build {}", c.build))
                                .variant(ButtonVariant::Danger)
                                .control_size(ControlSize::Regular)
                                .on_press(|s: &mut Hooked| s.install_build(true))
                                .build(k)
                                .key("set-build-confirm"),
                        )
                        .child(
                            Button::new("Cancel")
                                .variant(ButtonVariant::GhostMuted)
                                .control_size(ControlSize::Regular)
                                .on_press(|s: &mut Hooked| s.cancel_build_confirm())
                                .build(k)
                                .key("set-build-cancel"),
                        ),
                );
        } else {
            actions = actions.child(
                row().child(
                    Button::new("Install this build")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Regular)
                        .disabled(!idle)
                        .on_press(|s: &mut Hooked| s.install_build(false))
                        .build(k)
                        .key("set-build-install"),
                ),
            );
        }
    }
    if let Some(e) = &u.pick_error {
        actions = actions.child(
            text(e.clone())
                .key("set-build-error")
                .font(k.ty.text_xsmall)
                .color(k.c.danger.fg)
                .wrap(),
        );
    }
    Some(block(
        k,
        "Builds",
        &format!("This app is build {}. Pick a build to put it in place of this app, newer or older: from GitHub (every merge to main is kept) or, with the Client builds extension on, from this service, which builds the app from its own checkout on demand. It is checked against its checksum like an update, and the app restarts on it.", fmt::BUILD_COMMIT),
        col().w_full().gap(8.0).child(source).child(list).child(actions),
    ))
}

fn flags_card(s: &Hooked, k: &Kit, v: &Value) -> El {
    let mut c = card(k, "set-flags", "FEATURE FLAGS");
    for &(key, title, hint) in &FEATURE_FLAGS {
        if key == "showPanels" && !s.extension_on("panels") {
            continue;
        }
        let on = v["featureFlags"][key].as_bool().unwrap_or(false);
        c = c.child(line(
            k,
            title,
            hint,
            toggle(k, key, on, move |s| {
                s.save_nested("featureFlags", key, json!(!on));
                if key == "accessControl" && !on {
                    s.load_access();
                }
            }),
        ));
    }
    // A flag of this app alone (its prefs, not the service's settings): see `crate::remote`.
    let on = s.remote_on;
    c = c.child(line(
        k,
        "Remote instances",
        "Lists the sessions of other hooked instances in this app, marked as remote everywhere, and drives them from here. Kept in this app only.",
        toggle(k, "remoteInstances", on, move |s| s.set_remote_enabled(!on)),
    ));
    if on {
        c = c.child(remote_instances(s, k));
    }
    c
}

/// Feature flags → Remote instances: the configured instances with what the last poll found,
/// and the form that adds one. Only drawn while the flag is on.
fn remote_instances(s: &Hooked, k: &Kit) -> El {
    use crate::remote::Status;
    let mut list = col().key("ri").w_full().pb(8.0).gap(8.0);
    for inst in &s.remotes {
        let status = crate::remote::status(&inst.url);
        let (label, color) = match &status {
            Status::Checking => ("checking…".to_string(), k.c.text_faint),
            Status::Ok(1) => ("1 session".to_string(), k.c.success.fg),
            Status::Ok(n) => (format!("{n} sessions"), k.c.success.fg),
            Status::Unreachable(_) => ("unreachable".to_string(), k.c.danger.fg),
        };
        // The reason gets a line of its own: on the row it pushed the URL out of sight.
        let via_hub = crate::remote::via_hub(&inst.url);
        let (label, color) = if via_hub {
            ("via the hub".to_string(), k.c.text_muted)
        } else {
            (label, color)
        };
        let why = match &status {
            _ if via_hub => Some(
                "Also a machine of the hub this app is connected to: its sessions are listed and driven through the hub, so this entry is skipped. You can remove it.".to_string(),
            ),
            Status::Unreachable(e) if e.contains("requires a token") => Some(format!(
                "{e}. Remove the instance and add it again with its token."
            )),
            Status::Unreachable(e) if crate::remote::local_network_blocked(e) => Some(format!(
                "{}. On macOS this usually means this app is not allowed on the local network yet: accept the system prompt, or turn “hooked” on in System Settings → Privacy & Security → Local Network.",
                crate::remote::brief_error(e)
            )),
            Status::Unreachable(e) => Some(format!(
                "{}. Is hooked running there, and listening on more than localhost (HOST=0.0.0.0)?",
                crate::remote::brief_error(e)
            )),
            _ => None,
        };
        let url = inst.url.clone();
        list = list.child(
            row()
                .key(format!("ri-{}", inst.url))
                .w_full()
                .gap(10.0)
                .center_y()
                .child(super::remote_badge(k, inst))
                .child(
                    text(inst.url.clone())
                        .font(k.ty.text_small)
                        .color(k.c.text_muted)
                        .truncate()
                        .grow(1.0)
                        .min_w(0.0),
                )
                .child(text(label).font(k.ty.text_xsmall_medium).color(color))
                .child(
                    IconButton::new(&icons::CLOSE)
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .label(format!("Remove {}", inst.name))
                        .help("Remove this instance")
                        .on_press(move |s: &mut Hooked| s.remove_remote(&url))
                        .build(k),
                ),
        );
        if let Some(why) = why {
            list = list.child(
                text(why)
                    .key(format!("ri-why-{}", inst.url))
                    .font(k.ty.text_xsmall)
                    .color(if via_hub {
                        k.c.text_muted
                    } else {
                        k.c.danger.fg
                    })
                    .wrap()
                    .w_full(),
            );
        }
    }
    let name = TextInput::new(&s.pages.remote_name)
        .width(Some(200.0))
        .placeholder("Name (optional)")
        .on_edit(|s: &mut Hooked| &mut s.pages.remote_name)
        .on_submit(|s: &mut Hooked, _| s.add_remote())
        .build(k)
        .key("ri-name");
    let url = TextInput::new(&s.pages.remote_url)
        .width(Some(280.0))
        .placeholder("http://host:4123")
        .on_edit(|s: &mut Hooked| &mut s.pages.remote_url)
        .on_submit(|s: &mut Hooked, _| s.add_remote())
        .build(k)
        .key("ri-url");
    let token = TextInput::new(&s.pages.remote_token)
        .secure()
        .width(Some(200.0))
        .placeholder("Token (optional)")
        .on_edit(|s: &mut Hooked| &mut s.pages.remote_token)
        .on_submit(|s: &mut Hooked, _| s.add_remote())
        .build(k)
        .key("ri-token");
    let add = Button::new("Add instance")
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut Hooked| s.add_remote())
        .build(k)
        .key("ri-add");
    if crate::hub::is_hub() {
        list = list.child(
            text("The hooked this app is connected to is a hub: the machines enrolled in it already show here, badged with their name, and are driven through it. An instance below that is also one of its machines is skipped.")
                .key("ri-hub")
                .font(k.ty.text_xsmall)
                .color(k.c.text_muted)
                .wrap()
                .w_full(),
        );
    }
    list.child(
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .flex_wrap()
            .child(name)
            .child(url)
            .child(token)
            .child(add),
    )
    .child(
        text("A remote session can be replied to and stopped from here. Give the instance a device token (hkd_…, from its Settings → Access) when its access control is on; without it, only add an instance you reach over a network you trust (VPN, Tailscale). Launching a new session, shells, the MCP lens and “open in editor” stay on this machine.")
            .font(k.ty.text_xsmall)
            .color(k.c.text_faint)
            .wrap()
            .w_full(),
    )
}

fn strs(v: &Value) -> Vec<String> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|x| x.as_str().map(str::to_string))
        .collect()
}

/// This app → Server: where this app finds the hooked service (a pref of this app alone, and the
/// way out when `localhost:4123` is not the service: hooked in WSL2 or on another machine), the
/// device token it presents (`crate::server`), and the pairing link that sets both.
fn server_block(s: &Hooked, k: &Kit) -> El {
    let mut hint = if crate::api::server_from_env() {
        format!(
            "HOOKED_URL is set to {} and takes precedence over this field.",
            crate::api::base()
        )
    } else {
        format!(
            "Where the hooked service answers, now {}. Leave it empty for localhost:4123. The service has to listen there: start it with HOST=0.0.0.0 to reach it from another machine.",
            crate::api::base_label()
        )
    };
    hint.push_str(" The token is a device token (hkd_…) from that hooked's Settings → Access, needed once its access control is on. Both are kept in this app's preferences file (readable by you alone).");
    if crate::server::auth_failed() {
        hint.push_str(" This hooked refused the last request: it requires a token.");
    }
    if crate::hub::is_hub() {
        let n = crate::hub::nodes()
            .iter()
            .filter(|n| n.status == "online")
            .count();
        hint.push_str(&format!(
            " It is a hub: {n} machine{} online.",
            if n == 1 { "" } else { "s" }
        ));
    }
    let url = TextInput::new(&s.pages.server_url)
        .width(Some(240.0))
        .placeholder("localhost:4123")
        .on_edit(|s: &mut Hooked| &mut s.pages.server_url)
        .on_submit(|s: &mut Hooked, _| s.apply_server())
        .build(k)
        .key("srv-url");
    let token = TextInput::new(&s.pages.server_token)
        .secure()
        .width(Some(220.0))
        .placeholder("Token (optional)")
        .invalid(crate::server::auth_failed())
        .on_edit(|s: &mut Hooked| &mut s.pages.server_token)
        .on_submit(|s: &mut Hooked, _| s.apply_server())
        .build(k)
        .key("srv-token");
    let save = Button::new("Connect")
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut Hooked| s.apply_server())
        .build(k)
        .key("srv-save");
    let reset = Button::new("Reset")
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .disabled(s.pages.server_url.text.is_empty())
        .on_press(|s: &mut Hooked| {
            s.pages.server_url = rune::TextEdit::new("");
            s.apply_server();
        })
        .build(k)
        .key("set-server-reset");
    let link = TextInput::new(&s.pages.server_link)
        .width(Some(360.0))
        .placeholder("hooked://connect?host=…&port=4123&code=… or &token=…")
        .on_edit(|s: &mut Hooked| &mut s.pages.server_link)
        .on_submit(|s: &mut Hooked, _| {
            let l = s.pages.server_link.text.clone();
            s.use_pairing_link(&l)
        })
        .build(k)
        .key("srv-link");
    // The field's link when one was typed, else whatever the clipboard holds.
    let paste = Button::new("Paste link")
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Regular)
        .on_press_tx(|s: &mut Hooked, tx| {
            let typed = s.pages.server_link.text.trim().to_string();
            if typed.is_empty() {
                tx.read_clipboard(|s: &mut Hooked, c, _| {
                    let l = c.text().to_string();
                    s.use_pairing_link(&l)
                });
            } else {
                s.use_pairing_link(&typed);
            }
        })
        .build(k)
        .key("srv-paste");
    block(
        k,
        "Server",
        &hint,
        col()
            .w_full()
            .gap(8.0)
            .child(
                row()
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .flex_wrap()
                    .child(url)
                    .child(token)
                    .child(save)
                    .child(reset),
            )
            .child(
                row()
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .flex_wrap()
                    .child(link)
                    .child(paste),
            ),
    )
}

/// A token's or a code's date: `Mon 3 Dec 09:00`, or `never`.
fn when(v: &Value) -> String {
    v.as_i64()
        .or_else(|| v.as_f64().map(|f| f as i64))
        .or_else(|| v.as_str().and_then(|t| fmt::parse_ts(t)))
        .map_or_else(|| "never".into(), fmt::stamp)
}

fn small_button(k: &Kit, label: &str, key: String, f: impl Fn(&mut Hooked) + 'static) -> El {
    Button::new(label.to_string())
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .on_press(f)
        .build(k)
        .key(key)
}

/// Settings → Access (`crate::access`): the authentication mode, the password, device tokens and
/// pairing codes.
fn access_card(s: &Hooked, k: &Kit, v: &Value) -> El {
    use crate::access::{mode_blocked, scopes};
    let a = &s.pages.access;
    let info = a.info.as_ref();
    let has_password = info.is_some_and(|i| i["hasPassword"] == true);
    let can_manage = info.is_some_and(|i| i["canManage"] == true);
    let signed_in = info.is_some_and(|i| i["principal"]["kind"] == "user");
    let mode = v["auth"].as_str().unwrap_or("off").to_string();
    let mut c = card(k, "set-access", "ACCESS");

    let modes = [("off", "Off"), ("login", "Login"), ("tokens", "Tokens")]
        .into_iter()
        .map(|(m, label)| {
            let blocked = mode != m && mode_blocked(m, has_password, a.tokens.len()).is_some();
            let label = match (blocked, mode_blocked(m, has_password, a.tokens.len())) {
                (true, Some(why)) => format!("{label} · {why}"),
                _ => label.to_string(),
            };
            chip(k, format!("acc-mode-{m}"), label, mode == m, move |s| {
                if !blocked {
                    s.access_set_mode(m)
                }
            })
        })
        .collect::<Vec<_>>();
    c = c.child(block(
        k,
        "Authentication",
        "Off: anyone who can reach the port (fine on 127.0.0.1, risky with HOST=0.0.0.0). Login: the browser asks for a password; apps and scripts use device tokens. Tokens: the API only takes device tokens, for headless use (no browser access). The desktop and mobile apps need a token once it is on.",
        row().gap(6.0).flex_wrap().children(modes),
    ));
    if signed_in && cfg!(target_arch = "wasm32") {
        c = c.child(line(
            k,
            "Signed in in this browser",
            "",
            Button::new("Sign out")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut Hooked| s.access_sign_out())
                .build(k)
                .key("acc-signout"),
        ));
    }

    // The password.
    let needs_current = has_password && !signed_in;
    let mut pw = row().w_full().gap(8.0).center_y().flex_wrap();
    if needs_current {
        pw = pw.child(
            TextInput::new(&a.pw_current)
                .secure()
                .width(Some(200.0))
                .placeholder("Current password")
                .on_edit(|s: &mut Hooked| &mut s.pages.access.pw_current)
                .build(k)
                .key("acc-pw-cur"),
        );
    }
    let can_save = !a.busy && a.pw_new.text.chars().count() >= 8;
    pw = pw
        .child(
            TextInput::new(&a.pw_new)
                .secure()
                .width(Some(240.0))
                .placeholder("New password (8+ characters)")
                .on_edit(|s: &mut Hooked| &mut s.pages.access.pw_new)
                .on_submit(move |s: &mut Hooked, _| {
                    if can_save {
                        s.access_save_password()
                    }
                })
                .build(k)
                .key("acc-pw-new"),
        )
        .child(
            Button::new(if has_password { "Change" } else { "Set password" })
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Regular)
                .disabled(!can_save)
                .on_press(|s: &mut Hooked| s.access_save_password())
                .build(k)
                .key("acc-pw-save"),
        );
    c = c.child(block(
        k,
        "Password",
        if has_password {
            "A password is set. Changing it signs every other browser out."
        } else {
            "No password yet: set one before switching to Login."
        },
        pw,
    ));

    if !can_manage {
        c = c.child(
            text("Tokens and pairing codes are managed by the signed-in owner, or from this machine while authentication is off.")
                .font(k.ty.text_small)
                .color(k.c.text_faint)
                .wrap()
                .w_full(),
        );
    } else {
        // Device tokens.
        let mut toks = col().w_full().gap(8.0).child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .child(
                    TextInput::new(&a.tok_name)
                        .width(Some(220.0))
                        .placeholder("Name, e.g. phone")
                        .on_edit(|s: &mut Hooked| &mut s.pages.access.tok_name)
                        .on_submit(|s: &mut Hooked, _| s.access_add_token())
                        .build(k)
                        .key("acc-tok-name"),
                )
                .child(
                    Switch::new(a.tok_drive)
                        .label("Can drive sessions")
                        .on_toggle(|s: &mut Hooked| s.pages.access.tok_drive = !s.pages.access.tok_drive)
                        .build(k)
                        .key("acc-tok-drive"),
                )
                .child(
                    Button::new("Create token")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Regular)
                        .on_press(|s: &mut Hooked| s.access_add_token())
                        .build(k)
                        .key("acc-tok-add"),
                ),
        );
        if let Some((name, token)) = a.tok_fresh.clone() {
            let copy = token.clone();
            toks = toks.child(
                col()
                    .key("acc-tok-fresh")
                    .w_full()
                    .padding(12.0)
                    .gap(8.0)
                    .radius(k.radius.md)
                    .fill(k.c.surface_raised)
                    .border(1.0, k.c.info.border)
                    .child(
                        text(format!("Token “{name}”: copy it now, it will not be shown again."))
                            .font(k.ty.text_small)
                            .color(k.c.text_base)
                            .wrap(),
                    )
                    .child(text(token).font(k.ty.mono).color(k.c.text_base).wrap())
                    .child(
                        row()
                            .gap(8.0)
                            .child(
                                Button::new("Copy")
                                    .icon(&icons::COPY)
                                    .variant(ButtonVariant::Outline)
                                    .control_size(ControlSize::Small)
                                    .on_press_tx(move |s: &mut Hooked, tx| {
                                        tx.copy(&copy);
                                        s.flash("Copied", false);
                                    })
                                    .build(k)
                                    .key("acc-tok-copy"),
                            )
                            .child(
                                small_button(k, "Done", "acc-tok-done".into(), |s| {
                                    s.pages.access.tok_fresh = None
                                }),
                            ),
                    ),
            );
        }
        for t in &a.tokens {
            let id = t["id"].as_str().unwrap_or("").to_string();
            let armed = a.armed.as_deref() == Some(format!("revoke:{id}").as_str());
            let rid = id.clone();
            toks = toks.child(
                row()
                    .key(format!("acc-tok-{id}"))
                    .w_full()
                    .gap(10.0)
                    .center_y()
                    .child(
                        col()
                            .grow(1.0)
                            .min_w(0.0)
                            .child(
                                text(format!("{} · {}", t["name"].as_str().unwrap_or(""), scopes(t)))
                                    .font(k.ty.text_small_medium)
                                    .color(k.c.text_base)
                                    .truncate(),
                            )
                            .child(
                                text(format!(
                                    "created {} · last used {}",
                                    when(&t["createdAt"]),
                                    when(&t["lastUsedAt"])
                                ))
                                .font(k.ty.text_xsmall)
                                .color(k.c.text_faint),
                            ),
                    )
                    .child(
                        Button::new(if armed { "Revoke?" } else { "Revoke" })
                            .variant(if armed { ButtonVariant::Danger } else { ButtonVariant::GhostMuted })
                            .control_size(ControlSize::Small)
                            .help("Whatever uses it loses access at once (click twice)")
                            .on_press(move |s: &mut Hooked| s.access_revoke_token(rid.clone()))
                            .build(k)
                            .key(format!("acc-tok-rm-{id}")),
                    ),
            );
        }
        c = c.child(block(
            k,
            "Device tokens",
            "Bearer tokens for apps, scripts and other machines (Authorization: Bearer …). Read tokens only look; drive tokens can also launch and drive sessions. A token is shown once, when created.",
            toks,
        ));

        // Pairing codes.
        let mut pair = col().w_full().gap(8.0).child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .child(
                    TextInput::new(&a.pair_name)
                        .width(Some(220.0))
                        .placeholder("Name, e.g. tablet (optional)")
                        .on_edit(|s: &mut Hooked| &mut s.pages.access.pair_name)
                        .on_submit(|s: &mut Hooked, _| s.access_add_pair_code())
                        .build(k)
                        .key("acc-pair-name"),
                )
                .child(
                    Switch::new(a.pair_drive)
                        .label("Can drive sessions")
                        .on_toggle(|s: &mut Hooked| s.pages.access.pair_drive = !s.pages.access.pair_drive)
                        .build(k)
                        .key("acc-pair-drive"),
                )
                .child(
                    Button::new("Create code")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Regular)
                        .on_press(|s: &mut Hooked| s.access_add_pair_code())
                        .build(k)
                        .key("acc-pair-add"),
                ),
        );
        if let Some(f) = a.pair_fresh.clone() {
            let code = f["code"].as_str().unwrap_or("").to_string();
            let link = f["link"].as_str().unwrap_or("").to_string();
            let mut copies = row().gap(8.0);
            if !link.is_empty() {
                let l = link.clone();
                copies = copies.child(
                    Button::new("Copy link")
                        .icon(&icons::COPY)
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .on_press_tx(move |s: &mut Hooked, tx| {
                            tx.copy(&l);
                            s.flash("Copied", false);
                        })
                        .build(k)
                        .key("acc-pair-copy"),
                );
            }
            copies = copies.child(
                small_button(k, "Done", "acc-pair-done".into(), |s| s.pages.access.pair_fresh = None),
            );
            pair = pair.child(
                col()
                    .key("acc-pair-fresh")
                    .w_full()
                    .padding(12.0)
                    .gap(8.0)
                    .radius(k.radius.md)
                    .fill(k.c.surface_raised)
                    .border(1.0, k.c.info.border)
                    .child(
                        text(format!("Code {code}, until {}.", when(&f["expiresAt"])))
                            .font(k.ty.mono)
                            .color(k.c.text_base),
                    )
                    .children((!link.is_empty()).then(|| {
                        text(link.clone()).font(k.ty.mono).color(k.c.text_muted).wrap()
                    }))
                    .child(copies),
            );
        }
        for p in &a.codes {
            let id = p["id"].as_str().unwrap_or("").to_string();
            let cid = id.clone();
            pair = pair.child(
                row()
                    .key(format!("acc-code-{id}"))
                    .w_full()
                    .gap(10.0)
                    .center_y()
                    .child(
                        text(format!(
                            "{} · {} · pending until {}",
                            p["name"].as_str().filter(|n| !n.is_empty()).unwrap_or("unnamed device"),
                            scopes(p),
                            when(&p["expiresAt"])
                        ))
                        .font(k.ty.text_small)
                        .color(k.c.text_muted)
                        .truncate()
                        .grow(1.0)
                        .min_w(0.0),
                    )
                    .child(
                        small_button(k, "Cancel", format!("acc-code-rm-{id}"), move |s| {
                            s.access_cancel_pair_code(cid.clone())
                        }),
                    ),
            );
        }
        c = c.child(block(
            k,
            "Pair a device",
            "A one-time code for the desktop, Android or iOS app: open the link on the device (or type the code in its connection screen) and it trades the code for its own device token. Valid 15 minutes, single use.",
            pair,
        ));
    }
    if !a.msg.is_empty() {
        c = c.child(
            text(a.msg.clone())
                .font(k.ty.text_small)
                .color(if a.msg.starts_with('✗') { k.c.danger.fg } else { k.c.text_muted })
                .wrap()
                .w_full(),
        );
    }
    c
}

/// Installing and updating this app: the copy on this PC, the latest pre-release, and the builds to
/// pick from GitHub or from the service. Only where the app can replace itself.
fn clients_card(s: &Hooked, k: &Kit) -> El {
    card(k, "set-clients", "CLIENTS")
        .children(install_line(s, k))
        .child(update_line(s, k))
        .children(downloads_block(s, k))
}

/// Downloads of any platform, for a machine this app cannot update itself on (the web app) or to
/// fetch another platform's build: a platform, a source and a build, then a download link.
fn downloads_block(s: &Hooked, k: &Kit) -> Option<El> {
    use crate::update::{DOWNLOAD_PLATFORMS, Source};
    let u = &s.upd;
    if u.downloads.is_empty() {
        return None;
    }
    let platform = s.dl_platform();
    let ext = s.extension_on("client-builds");
    let source = if ext { u.dl_source } else { Source::Github };
    let platforms = chips(
        DOWNLOAD_PLATFORMS
            .iter()
            .filter(|(p, _)| u.downloads.iter().any(|d| d.platform == *p))
            .map(|&(p, label)| {
                chip(k, format!("set-dl-platform-{p}"), label.to_string(), p == platform, move |s| {
                    s.dl_set_platform(p)
                })
            })
            .collect(),
    );
    let mut sources = vec![chip(k, "set-dl-source-github".into(), "GitHub".into(), source == Source::Github, |s| {
        s.dl_set_source(Source::Github)
    })];
    if ext {
        sources.push(chip(k, "set-dl-source-service".into(), "This service".into(), source == Source::Service, |s| {
            s.dl_set_source(Source::Service)
        }));
    }
    let shown: Vec<_> = u
        .downloads
        .iter()
        .filter(|d| d.platform == platform && d.source == source)
        .collect();
    // The newest of the list is picked until another is.
    let picked = u
        .dl_pick
        .as_deref()
        .and_then(|key| shown.iter().find(|d| d.key == key))
        .or(shown.first())
        .copied();
    let list = chips(
        shown
            .iter()
            .map(|d| {
                let key = d.key.clone();
                chip(
                    k,
                    format!("set-dl-{}", d.key),
                    d.label.clone(),
                    picked.is_some_and(|p| p.key == d.key),
                    move |s| s.dl_set_pick(&key),
                )
            })
            .collect(),
    );
    let mut actions = col().w_full().gap(8.0);
    match picked {
        Some(d) => {
            let href = d.href();
            actions = actions
                .child(
                    row().child(
                        Button::new("Download")
                            .variant(ButtonVariant::Neutral)
                            .control_size(ControlSize::Regular)
                            .on_press_tx(move |_: &mut Hooked, tx| {
                                let _ = tx.open_url(&href);
                            })
                            .build(k)
                            .key("set-dl-download"),
                    ),
                )
                .child(
                    text(format!("SHA-256 {}", d.sha256))
                        .key("set-dl-sha")
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_muted)
                        .wrap(),
                );
        }
        None => {
            actions = actions.child(
                text("Nothing to download for this platform from this source.")
                    .font(k.ty.text_xsmall)
                    .color(k.c.text_muted)
                    .wrap(),
            );
        }
    }
    Some(block(
        k,
        "Downloads",
        "A build of any platform, from GitHub (every merge to main is kept) or, with the Client builds extension on, from this service. Check the file against its SHA-256 before running it.",
        col().w_full().gap(8.0).child(platforms).child(chips(sources)).child(list).child(actions),
    ))
}

fn app_card(s: &Hooked, k: &Kit, v: &Value) -> El {
    let theme = |t: Theme, label: &str| {
        chip(
            k,
            format!("theme-{label}"),
            label.to_string(),
            s.theme == t,
            move |s: &mut Hooked| {
                s.theme = t;
                s.save_pref(crate::theme::PREF_THEME, &t);
            },
        )
    };
    let scheme = |cs: ColorScheme| {
        swatch_chip(
            k,
            format!("scheme-{}", cs.label()),
            cs.label().to_string(),
            cs.swatch(),
            s.scheme == cs,
            move |s: &mut Hooked| s.set_scheme(cs),
        )
    };
    let corners = |c: Corners, label: &str| {
        chip(
            k,
            format!("corners-{label}"),
            label.to_string(),
            s.corners == c,
            move |s: &mut Hooked| s.set_corners(c),
        )
    };
    let nav_on = strs(&v["navTabs"]);
    let home = v["defaultPage"].as_str().unwrap_or("deck").to_string();
    let review_split = s.prefs.get::<bool>("diffSplit").unwrap_or(false);
    // The web build is served by the hooked it talks to: no address, no token to set.
    card(k, "set-app", "THIS APP")
        .children((!cfg!(target_arch = "wasm32")).then(|| server_block(s, k)))
        .child(build_line(k))
        .child(line(k, "Theme", "Follows the system unless forced.", chips(vec![theme(Theme::System, "System"), theme(Theme::Light, "Light"), theme(Theme::Dark, "Dark")])))
        .child(line(
            k,
            "Color scheme",
            "Palette used for both light and dark. Coffee is the default; Indigo the previous one; Legacy warm cream and terracotta; Datadog a cool purple console with tight corners; Gruvbox the retro editor palette; Claude the Claude Desktop look.",
            chips(ColorScheme::ALL.into_iter().map(scheme).collect()),
        ))
        .child(line(
            k,
            "Corners",
            "Square removes every rounded corner. Combines with any theme and palette.",
            chips(vec![corners(Corners::Round, "Rounded"), corners(Corners::Sharp, "Square")]),
        ))
        .child(line(
            k,
            "Notifications",
            "A system notification when a session starts waiting on you, while the window is in the background.",
            toggle(k, "set-notify", s.notify, |s| {
                s.notify = !s.notify;
                let n = s.notify;
                s.save_pref("notify", &n);
            }),
        ))
        .child(line(
            k,
            "incident.io",
            &incidents_hint(s),
            toggle(k, "set-incidents", !s.inc.hidden, |s| {
                s.inc.hidden = !s.inc.hidden;
                let hidden = s.inc.hidden;
                s.save_pref("incidentsHidden", &hidden);
                s.inc.checked_at = 0;
                if hidden && s.page == crate::app::Page::Incidents {
                    s.go_deck();
                }
            }),
        ))
        .child(line(
            k,
            "Performance diagnostics",
            &format!(
                "Records frame timings, allocations and memory to a bounded local folder ({}). HOOKED_PERF=1 or 0 overrides this.",
                crate::perf::dir().display()
            ),
            toggle(k, "set-perf", crate::perf::enabled(), |s| {
                let on = !crate::perf::enabled();
                crate::perf::set_enabled(on);
                s.save_pref("perfDiagnostics", &on);
            }),
        ))
        .child(line(
            k,
            "PR window log",
            &format!(
                "Records what the pull request approval window does (requests, open, close, clicks, answers) to {}. For a window that stops answering.",
                crate::prlog::path().display()
            ),
            toggle(k, "set-prlog", crate::prlog::enabled(), |s| {
                let on = !crate::prlog::enabled();
                crate::prlog::set_enabled(on);
                s.save_pref("prWindowLog", &on);
            }),
        ))
        .child(block(
            k,
            "Navigation",
            &crate::fmt::keys("Which pages get a tab in the top bar. The others stay one search away (⌘K)."),
            chips(NAV.iter().copied().chain(nav_keys(s)).map(|(key, label)| chip(k, format!("nav-{key}"), label.into(), nav_on.iter().any(|x| x == key), move |s| s.toggle_in_list("navTabs", key))).collect()),
        ))
        .child(block(
            k,
            "Default page",
            "Where the app opens.",
            chips(
                std::iter::once(("deck", "Deck"))
                    .chain(NAV.iter().copied())
                    .chain(nav_keys(s))
                    .map(|(key, label)| chip(k, format!("home-{key}"), label.into(), home == key, move |s| s.save_setting("defaultPage", json!(key))))
                    .collect(),
            ),
        ))
        .child(line(
            k,
            "Review layout",
            "How the Review lens shows a diff until a layout is picked in the lens; the lens then keeps the last one picked.",
            chips(vec![
                chip(k, "rv-unified".into(), "Unified".into(), !review_split, |s| s.set_review_default(false)),
                chip(k, "rv-split".into(), "Side by side".into(), review_split, |s| s.set_review_default(true)),
            ]),
        ))
}

fn sessions_card(s: &Hooked, k: &Kit, v: &Value) -> El {
    let hidden = strs(&v["hiddenModels"]);
    let model = v["defaultModel"].as_str().unwrap_or("").to_string();
    let effort = v["defaultEffort"].as_str().unwrap_or("").to_string();
    let mode = v["defaultMode"].as_str().unwrap_or("default").to_string();
    let models = std::iter::once(chip(
        k,
        "dm-default".into(),
        "Claude's default".into(),
        model.is_empty(),
        |s| s.save_setting("defaultModel", json!("")),
    ))
    .chain(
        s.caps
            .models
            .iter()
            .filter(|(id, _)| !hidden.contains(id))
            .map(|(id, label)| {
                let id2 = id.clone();
                chip(
                    k,
                    format!("dm-{id}"),
                    label.clone(),
                    &model == id,
                    move |s| s.save_setting("defaultModel", json!(id2)),
                )
            }),
    )
    .collect();
    let efforts = s
        .caps
        .efforts
        .iter()
        .map(|e| {
            let e2 = e.clone();
            chip(k, format!("de-{e}"), e.clone(), &effort == e, move |s| {
                s.save_setting("defaultEffort", json!(e2))
            })
        })
        .collect();
    let modes = fmt::LAUNCH_MODES
        .iter()
        .map(|&m| {
            chip(
                k,
                format!("dmode-{m}"),
                fmt::mode_label(m).into(),
                mode == m,
                move |s| s.save_setting("defaultMode", json!(m)),
            )
        })
        .collect();
    let visible = s
        .caps
        .models
        .iter()
        .map(|(id, label)| {
            let id2 = id.clone();
            chip(
                k,
                format!("vm-{id}"),
                label.clone(),
                !hidden.contains(id),
                move |s| s.toggle_in_list("hiddenModels", &id2),
            )
        })
        .collect();
    // Same setting for the pi catalogue (`pi --list-models`, every provider pi is signed in to,
    // shared by every pi-based provider): read from the built-in `pi` provider's options, else
    // from the first enabled pi-based one. No id is protected there — everything can be hidden.
    let pi_hidden = strs(&v["hiddenPiModels"]);
    let pi_source = if s.providers.pi {
        Some("pi".to_string())
    } else {
        s.providers
            .list
            .iter()
            .find(|p| p.enabled && p.engine() == "pi")
            .map(|p| p.id.clone())
    };
    let pi_visible: Vec<El> = if let Some(src) = pi_source.as_deref() {
        s.opts_for(src)["models"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|m| {
                let alias = m["alias"]
                    .as_str()
                    .or(m["name"].as_str())
                    .unwrap_or("")
                    .to_string();
                let label = m["label"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| alias.clone());
                let off = pi_hidden.contains(&alias);
                let alias2 = alias.clone();
                chip(k, format!("vpm-{alias}"), label, !off, move |s| {
                    s.toggle_in_list("hiddenPiModels", &alias2)
                })
            })
            .collect()
    } else {
        Vec::new()
    };
    let project = s.pages.settings_project.as_ref().map_or_else(el, |p| {
        TextInput::new(p)
            .width(Some(360.0))
            .placeholder("/path/to/project")
            .on_edit(|s: &mut Hooked| s.pages.settings_project.as_mut().expect("loaded"))
            .on_submit(|s: &mut Hooked, _| {
                let p = s
                    .pages
                    .settings_project
                    .as_ref()
                    .map(|p| p.text.trim().to_string())
                    .unwrap_or_default();
                s.save_setting("quickLaunchProject", json!(p));
                s.flash("✓ Saved", false);
            })
            .build(k)
            .key("set-project")
    });
    let mut c = card(k, "set-sessions", "NEW SESSIONS")
        .child(block(
            k,
            "Default model",
            "Used when a session is launched without one.",
            chips(models),
        ))
        .child(block(k, "Default effort", "", chips(efforts)))
        .child(block(
            k,
            "Default permission mode",
            "Also the mode a Resume runs in.",
            chips(modes),
        ))
        .child(line(
            k,
            "Default project",
            "Pre-filled in New session. Enter to save.",
            project,
        ))
        .child(block(
            k,
            "Visible models",
            "Which Claude models the pickers offer. The list comes from your installed claude.",
            chips(visible),
        ));
    if pi_source.is_some() {
        c = c.child(block(
            k,
            "Visible pi models",
            "Which models the pi-based providers offer. The list comes from `pi --list-models` (every provider pi is signed in to).",
            chips(pi_visible),
        ));
    }
    c.children(s.extension_on("show-work").then(|| {
        line(
            k,
            "Show your work",
            "Ask Claude to narrate its steps between tool calls.",
            toggle(k, "set-showwork", flag(v, "showWork"), |s| {
                let on = s.setting("showWork").as_bool().unwrap_or(false);
                s.save_setting("showWork", json!(!on));
            }),
        )
    }))
    .children(s.extension_on("pr-gate").then(|| {
        line(
            k,
            "PR approval gate",
            "Before it opens a pull request, the agent waits for your approval in a card and in the PR window.",
            toggle(k, "set-prgate", flag(v, "prGate"), |s| {
                let on = s.setting("prGate").as_bool().unwrap_or(true);
                s.save_setting("prGate", json!(!on));
            }),
        )
    }))
}

/// Settings → Providers: the enabled mode of every provider (Auto / On / Off) and the default
/// one. Customising or adding a provider (label, command, models, an ACP agent…) is a JSON entry:
/// the web settings have the editor (cf. docs/providers.md).
fn providers_card(s: &Hooked, k: &Kit, v: &Value) -> El {
    let default = v["defaultProvider"]
        .as_str()
        .unwrap_or("claude")
        .to_string();
    let defaults: Vec<El> = s
        .providers
        .list
        .iter()
        .filter(|p| p.enabled || p.id == default)
        .map(|p| {
            let id = p.id.clone();
            chip(
                k,
                format!("dp-{id}"),
                p.label.clone(),
                default == id,
                move |s| {
                    s.save_setting("defaultProvider", json!(id));
                },
            )
        })
        .collect();
    let mut c = card(k, "set-providers", "PROVIDERS").child(block(
        k,
        "Default provider",
        "Used by launches that name none (shortcut, PR review, MCP start_session).",
        chips(defaults),
    ));
    for p in &s.providers.list {
        // The settings entry: a bare mode string, or an object whose `enabled` is the mode.
        let entry = v["providers"][p.id.as_str()].clone();
        let mode = entry
            .as_str()
            .or_else(|| entry["enabled"].as_str())
            .unwrap_or("auto")
            .to_string();
        // "off" is shown as Hidden: the provider leaves the launch pickers, its sessions stay listed
        // and still resume.
        let modes: Vec<El> = [("auto", "Auto"), ("on", "On"), ("off", "Hidden")]
            .into_iter()
            .map(|(m, label)| {
                let (id, entry) = (p.id.clone(), entry.clone());
                chip(
                    k,
                    format!("pm-{}-{m}", p.id),
                    label.into(),
                    mode == m,
                    move |s| {
                        // Keep a customised entry as an object; a built-in left with nothing but its
                        // mode keeps the bare-string shape.
                        let value = if entry.is_object() {
                            let mut e = entry.clone();
                            e["enabled"] = json!(m);
                            e
                        } else {
                            json!(m)
                        };
                        s.save_nested("providers", &id, value);
                        s.refresh_sessions();
                    },
                )
            })
            .collect();
        let state = if mode == "off" {
            "hidden"
        } else if p.enabled {
            "shown"
        } else {
            "unavailable"
        };
        let hint = format!(
            "{} · engine {} · {state}",
            p.id,
            if p.engine().is_empty() {
                "?"
            } else {
                p.engine()
            }
        );
        c = c.child(block(k, &p.label, &hint, chips(modes)));
    }
    c.child(
        text("Add or customise a provider (an ACP agent such as Gemini CLI, a pi narrowed to some models…) from the web settings.")
            .font(k.ty.text_xsmall)
            .color(k.c.text_faint)
            .wrap(),
    )
}

fn sidebar_card(k: &Kit, v: &Value) -> El {
    let sc = &v["sidebarCache"];
    let display = sc["display"].as_str().unwrap_or("badge").to_string();
    let window = sc["windowMin"].as_i64().unwrap_or(15);
    let editor = v["editor"].as_str().unwrap_or("vscode").to_string();
    let menu = &v["statusBar"];
    card(k, "set-display", "SIDEBAR AND SESSION")
        .child(line(
            k,
            "Prompt cache countdown",
            "Beside each row's age, or instead of it.",
            chips(vec![
                chip(
                    k,
                    "pc-badge".into(),
                    "Beside".into(),
                    display != "replace",
                    |s| s.save_nested("sidebarCache", "display", json!("badge")),
                ),
                chip(
                    k,
                    "pc-replace".into(),
                    "Instead".into(),
                    display == "replace",
                    |s| s.save_nested("sidebarCache", "display", json!("replace")),
                ),
            ]),
        ))
        .child(line(
            k,
            "Countdown shows",
            "Only once the cache has this little left (0 = always).",
            stepper(
                k,
                "pc-window",
                if window == 0 {
                    "always".into()
                } else {
                    format!("{window} min")
                },
                move |s| s.save_nested("sidebarCache", "windowMin", json!((window - 5).max(0))),
                move |s| s.save_nested("sidebarCache", "windowMin", json!((window + 5).min(60))),
            ),
        ))
        .child(block(
            k,
            "Code editor",
            "Used by Open in editor.",
            chips(
                EDITORS
                    .iter()
                    .map(|&(key, label)| {
                        chip(
                            k,
                            format!("ed-{key}"),
                            label.into(),
                            editor == key,
                            move |s| s.save_setting("editor", json!(key)),
                        )
                    })
                    .collect(),
            ),
        ))
        .child(block(
            k,
            "Session menu",
            "Controls the session header's ⋯ menu shows.",
            chips(
                MENU.iter()
                    .map(|&(key, label)| {
                        let on = menu[key].as_bool().unwrap_or(true);
                        chip(k, format!("sb-{key}"), label.into(), on, move |s| {
                            s.save_nested("statusBar", key, json!(!on))
                        })
                    })
                    .collect(),
            ),
        ))
}

fn service_card(s: &Hooked, k: &Kit, v: &Value) -> El {
    let dg = &v["digest"];
    let hour = dg["hour"].as_i64().unwrap_or(7);
    let ac = &v["autoCompact"];
    let ac_on = flag(ac, "enabled");
    let min_k = ac["minContextK"].as_i64().unwrap_or(100);
    let wu = &v["warmup"];
    let wu_on = flag(wu, "enabled");
    let days: Vec<i64> = wu["days"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_i64)
        .collect();
    let skip = wu["skipIfWeeklyOver"].as_i64().unwrap_or(90);
    let wu_model = wu["model"].as_str().unwrap_or("haiku").to_string();
    let hours = s.pages.hours.as_ref().map_or_else(el, |h| {
        TextInput::new(h)
            .width(Some(320.0))
            .placeholder("09:00-12:00, 14:00-18:00")
            .on_edit(|s: &mut Hooked| s.pages.hours.as_mut().expect("loaded"))
            .on_submit(|s: &mut Hooked, _| s.save_hours())
            .build(k)
            .key("wu-hours")
    });
    let c = card(k, "set-service", "HOOKED SERVICE")
        .children(if s.extension_on("digest") {
            vec![
                line(
                    k,
                    "Daily digest",
                    "Writes yesterday's summary every morning.",
                    toggle(k, "dg-auto", flag(dg, "auto"), |s| {
                        let on = flag(&s.setting("digest").clone(), "auto");
                        s.save_nested("digest", "auto", json!(!on));
                    }),
                ),
                line(
                    k,
                    "Digest time",
                    "Hour of the day the digest is written.",
                    stepper(
                        k,
                        "dg-hour",
                        format!("{hour:02}:00"),
                        move |s| s.save_nested("digest", "hour", json!((hour + 23) % 24)),
                        move |s| s.save_nested("digest", "hour", json!((hour + 1) % 24)),
                    ),
                ),
            ]
            .into_iter()
            .chain(digest_model_lines(s, k, dg))
            .collect()
        } else {
            Vec::new()
        })
        .child(line(
            k,
            "Auto-compact",
            "Runs /compact on a session waiting for you just before its prompt cache expires. Lossy: earlier turns become a summary.",
            toggle(k, "ac-on", ac_on, move |s| s.save_nested("autoCompact", "enabled", json!(!ac_on))),
        ))
        .child(line(
            k,
            "Only above",
            "Context size under which a cold resume is cheap anyway.",
            chips(
                [0i64, 50, 100, 200, 400]
                    .into_iter()
                    .map(|n| {
                        chip(k, format!("ac-{n}"), if n == 0 { "any size".into() } else { format!("{n}k") }, min_k == n, move |s| {
                            s.save_nested("autoCompact", "minContextK", json!(n))
                        })
                    })
                    .collect(),
            ),
        ))
        .children(if s.extension_on("warmup") && s.providers.claude_account() {
            // The 5 h window = the Claude account's: hidden when nothing uses that account.
            vec![line(
            k,
            "5-hour window",
            &match s.pages.warmup.as_ref().filter(|w| w["decision"].is_object()) {
                Some(w) => {
                    let d = &w["decision"];
                    let now = if d["act"] == true {
                        "ping due".to_string()
                    } else {
                        d["reason"].as_str().unwrap_or("").to_string()
                    };
                    let window = w["fiveHour"]["at"]
                        .as_str()
                        .map(|at| {
                            format!(
                                " · window open until {at} ({}% used)",
                                w["fiveHour"]["pct"].as_f64().unwrap_or(0.0)
                            )
                        })
                        .unwrap_or_default();
                    format!("Keep a usage window open across your working hours with a tiny early ping. Scheduler right now: {now}{window}.")
                }
                None => "Keep a usage window open across your working hours with a tiny early ping.".to_string(),
            },
            row()
                .gap(8.0)
                .center_y()
                .child(
                    Button::new("Run now")
                        .variant(ButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .disabled(s.pages.busy.is_some())
                        .help("Send the warm-up ping now")
                        .on_press(|s: &mut Hooked| s.run_warmup())
                        .build(k),
                )
                .child(toggle(k, "wu-on", wu_on, move |s| s.save_nested("warmup", "enabled", json!(!wu_on)))),
        )]
        } else {
            Vec::new()
        });
    if !s.extension_on("warmup") {
        return c;
    }
    c.child(line(
        k,
        "Working hours",
        "Slots separated by commas. Enter to save.",
        hours,
    ))
    .child(line(
        k,
        "Days",
        "",
        chips(
            DAYS.iter()
                .enumerate()
                .map(|(i, d)| {
                    let i = i as i64;
                    let mut next = days.clone();
                    if let Some(p) = next.iter().position(|x| *x == i) {
                        next.remove(p);
                    } else {
                        next.push(i);
                        next.sort();
                    }
                    chip(
                        k,
                        format!("wu-day-{i}"),
                        (*d).into(),
                        days.contains(&i),
                        move |s| s.save_nested("warmup", "days", json!(next)),
                    )
                })
                .collect(),
        ),
    ))
    .child(line(
        k,
        "Ping model",
        "",
        chips(
            ["haiku", "sonnet"]
                .into_iter()
                .map(|m| {
                    chip(k, format!("wu-m-{m}"), m.into(), wu_model == m, move |s| {
                        s.save_nested("warmup", "model", json!(m))
                    })
                })
                .collect(),
        ),
    ))
    .child(line(
        k,
        "Skip above",
        "No ping once the weekly limit is used this much.",
        stepper(
            k,
            "wu-skip",
            format!("{skip}%"),
            move |s| s.save_nested("warmup", "skipIfWeeklyOver", json!((skip - 5).max(0))),
            move |s| s.save_nested("warmup", "skipIfWeeklyOver", json!((skip + 5).min(100))),
        ),
    ))
}

fn tags_card(s: &Hooked, k: &Kit, v: &Value) -> El {
    let mut c = card(k, "set-tags", "TAGS")
        .children(s.extension_on("auto-tags").then(|| {
            line(
                k,
                "Auto tags",
                "Tag new sessions from their content (one Haiku call after the first turn).",
                toggle(k, "set-autotags", flag(v, "autoTags"), |s| {
                    let on = s.setting("autoTags").as_bool().unwrap_or(false);
                    s.save_setting("autoTags", json!(!on));
                }),
            )
        }))
        .children(s.extension_on("github").then(|| {
            line(
                k,
                "PR review tags",
                "Tag a session pr-approved / pr-changes-requested when its pull request gets reviewed.",
                toggle(k, "set-prtags", flag(v, "autoPrReviewTag"), |s| {
                    let on = s.setting("autoPrReviewTag").as_bool().unwrap_or(false);
                    s.save_setting("autoPrReviewTag", json!(!on));
                }),
            )
        }));
    let mut counts: std::collections::BTreeMap<&str, usize> = Default::default();
    for t in s.tags.values().flatten() {
        *counts.entry(t.as_str()).or_default() += 1;
    }
    for (t, n) in counts {
        let tag = t.to_string();
        let editing = s.pages.tag_edit.as_ref().filter(|(old, _)| old == t);
        let name: El = match editing {
            Some((_, edit)) => TextInput::new(edit)
                .width(Some(220.0))
                .on_edit(|s: &mut Hooked| &mut s.pages.tag_edit.as_mut().expect("editing").1)
                .on_submit(|s: &mut Hooked, _| s.rename_tag())
                .build(k)
                .key(format!("tag-edit-{t}")),
            None => super::tag_pill(s, k, t),
        };
        let (t1, t2, t3) = (tag.clone(), tag.clone(), tag.clone());
        let picking = s.pages.tag_hue_open.as_deref() == Some(t);
        let swatch = k
            .interactive(
                el().key(format!("tag-hue-{t}"))
                    .role("button")
                    .label(format!("Colour of #{t}"))
                    .help("Pick a colour")
                    .size(16.0, 16.0)
                    .radius(k.radius.sm)
                    .cursor(Cursor::Pointer)
                    .fill(s.tag_color(k.dark, t))
                    .border(
                        if picking { 2.0 } else { 1.0 },
                        if picking {
                            k.c.border_focus
                        } else {
                            k.c.border_strong
                        },
                    ),
            )
            .on_press(move |s: &mut Hooked| {
                s.pages.tag_hue_open = if s.pages.tag_hue_open.as_deref() == Some(t3.as_str()) {
                    None
                } else {
                    Some(t3.clone())
                };
            });
        c = c.child(
            row()
                .key(format!("tag-row-{t}"))
                .w_full()
                .py(6.0)
                .gap(10.0)
                .center_y()
                .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_weak)
                .child(swatch)
                .child(name)
                .child(
                    text(format!("{n} session{}", if n == 1 { "" } else { "s" }))
                        .font(k.ty.text_small)
                        .color(k.c.text_faint),
                )
                .child(el().grow(1.0))
                .child(
                    Button::new("Rename")
                        .variant(ButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut Hooked| {
                            let mut e = rune::TextEdit::new(t1.clone());
                            e.focused = true;
                            s.pages.tag_edit = Some((t1.clone(), e));
                        })
                        .build(k),
                )
                .child(
                    Button::new("Delete")
                        .variant(ButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut Hooked| s.delete_tag(&t2))
                        .build(k),
                ),
        );
        if picking {
            c = c.child(hue_picker(s, k, t));
        }
    }
    c
}

fn hue_picker(s: &Hooked, k: &Kit, tag: &str) -> El {
    let picked = s.tag_colors.get(tag).copied();
    let mut strip = row()
        .key(format!("tag-hues-{tag}"))
        .w_full()
        .pl(26.0)
        .pb(8.0)
        .gap(6.0)
        .center_y()
        .flex_wrap();
    for i in 0..crate::theme::TAG_HUE_COUNT {
        let hue = crate::theme::tag_hue(k.dark, i);
        let on = picked == Some(i);
        let t = tag.to_string();
        strip = strip.child(
            k.interactive(
                row()
                    .key(format!("tag-hue-{tag}-{i}"))
                    .role("radio")
                    .checked(on)
                    .label(format!("Hue {}", i + 1))
                    .h(22.0)
                    .px(7.0)
                    .center_y()
                    .radius(k.radius.sm)
                    .cursor(Cursor::Pointer)
                    .fill(hue.alpha(0.14))
                    .border(
                        if on { 2.0 } else { 1.0 },
                        if on { hue } else { hue.alpha(0.35) },
                    )
                    .child(
                        text(format!("#{tag}"))
                            .font(k.ty.text_xsmall_medium)
                            .color(hue),
                    ),
            )
            .on_press(move |s: &mut Hooked| s.set_tag_color(&t, Some(i))),
        );
    }
    let t = tag.to_string();
    strip.child(
        Button::new("Auto")
            .variant(if picked.is_none() {
                ButtonVariant::Outline
            } else {
                ButtonVariant::GhostMuted
            })
            .control_size(ControlSize::Small)
            .help("Back to the colour hooked derives from the name")
            .on_press(move |s: &mut Hooked| s.set_tag_color(&t, None))
            .build(k),
    )
}

fn remote_card(s: &Hooked, k: &Kit, v: &Value) -> El {
    let on = strs(&v["remoteControlProjects"]);
    let mut projects = strs(&v["favoriteProjects"]);
    for p in s.projects().into_iter().chain(on.iter().cloned()) {
        if !projects.contains(&p) {
            projects.push(p);
        }
    }
    let status = |cwd: &str| -> String {
        s.pages
            .rc
            .as_ref()
            .and_then(|r| r["projects"].as_array())
            .and_then(|l| l.iter().find(|p| p["cwd"].as_str() == Some(cwd)))
            .and_then(|p| p["status"].as_str().or(p["state"].as_str()))
            .unwrap_or("")
            .to_string()
    };
    let items = projects
        .iter()
        .take(16)
        .map(|p| {
            let name = p.rsplit('/').next().unwrap_or(p).to_string();
            let st = status(p);
            let label = if on.contains(p) && !st.is_empty() {
                format!("{name} · {st}")
            } else {
                name
            };
            let cwd = p.clone();
            chip(k, format!("rc-{p}"), label, on.contains(p), move |s| {
                s.toggle_in_list("remoteControlProjects", &cwd)
            })
        })
        .collect();
    card(k, "set-rc", "REMOTE CONTROL").child(block(
        k,
        "Projects",
        "hooked keeps a claude remote-control server running for these, so each shows up as an environment in the Claude app.",
        chips(items),
    ))
}

fn maintenance_card(s: &Hooked, k: &Kit, v: &Value) -> El {
    let claude = s.pages.claude.as_ref();
    let installed = claude
        .and_then(|c| c["installed"].as_str())
        .unwrap_or("…")
        .to_string();
    let method = claude
        .and_then(|c| c["install"]["label"].as_str())
        .unwrap_or("")
        .to_string();
    let can_upgrade = claude.is_some_and(|c| !c["install"]["upgrade"].is_null());
    let git = s.pages.git.as_ref();
    let branch = git
        .and_then(|g| g["current"].as_str())
        .unwrap_or("…")
        .to_string();
    let (ahead, behind) = git.map_or((0, 0), |g| {
        (
            g["ahead"].as_i64().unwrap_or(0),
            g["behind"].as_i64().unwrap_or(0),
        )
    });
    let busy = s.pages.busy.is_some();
    card(k, "set-maint", "MAINTENANCE")
        .child(line(
            k,
            "Live state",
            "Recompute every session's state now, to fix one stuck on working after it finished.",
            Button::new("Resync").icon(&icons::RESTART).variant(ButtonVariant::Outline).control_size(ControlSize::Small).disabled(busy).on_press(|s: &mut Hooked| s.resync_states()).build(k).key("set-resync"),
        ))
        .child(line(
            k,
            &format!("Claude Code {installed}"),
            &if method.is_empty() { "Running sessions keep their version until they restart.".to_string() } else { format!("Installed through {method}. Running sessions keep their version until they restart.") },
            Button::new("Upgrade")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .disabled(busy || !can_upgrade)
                .help(if can_upgrade { "Upgrade the claude binary" } else { "This install can't be upgraded from hooked" })
                .on_press(|s: &mut Hooked| s.upgrade_claude())
                .build(k)
                .key("set-upgrade"),
        ))
        .child(line(
            k,
            &format!("hooked on {branch}"),
            &format!("{ahead} ahead, {behind} behind its upstream."),
            Button::new(if s.pages.branches_open { "Close" } else { "Switch branch…" })
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut Hooked| s.pages.branches_open = !s.pages.branches_open)
                .build(k)
                .key("set-branches"),
        ))
        .child(branches(s, k))
        .child(line(
            k,
            "Auto git sync",
            "Keep hooked's own checkout up to date with its remote.",
            toggle(k, "set-gitsync", flag(v, "autoGitSync"), |s| {
                let on = s.setting("autoGitSync").as_bool().unwrap_or(false);
                s.save_setting("autoGitSync", json!(!on));
            }),
        ))
        .child(line(
            k,
            "Restart after an update",
            "Restart hooked by itself when a sync pulled changes and nothing is running.",
            toggle(k, "set-gitrestart", flag(v, "gitAutoRestartOnLock"), |s| {
                let on = s.setting("gitAutoRestartOnLock").as_bool().unwrap_or(false);
                s.save_setting("gitAutoRestartOnLock", json!(!on));
            }),
        ))
}

const IDLE_DAYS: [i64; 6] = [0, 3, 7, 14, 30, 90];

fn tilde(p: &str) -> String {
    match std::env::var("HOME") {
        Ok(h) if !h.is_empty() && p.starts_with(&h) => format!("~{}", &p[h.len()..]),
        _ => p.to_string(),
    }
}

fn report(k: &Kit, key: &str, lines: Vec<(String, bool)>) -> El {
    col()
        .key(key.to_string())
        .w_full()
        .gap(4.0)
        .pb(8.0)
        .children(lines.into_iter().map(|(t, warn)| {
            text(t)
                .font(k.ty.text_small)
                .color(if warn { k.c.warning.fg } else { k.c.text_muted })
                .wrap()
        }))
}

fn cleanup_report(s: &Hooked, k: &Kit) -> El {
    let Some(r) = s.pages.wt_cleanup.as_ref() else {
        return el();
    };
    let list = |key: &str| r[key].as_array().cloned().unwrap_or_default();
    let name = |x: &Value| {
        let branch = x["branch"]
            .as_str()
            .map(|b| format!(" ({b})"))
            .unwrap_or_default();
        format!("{}{branch}", tilde(x["path"].as_str().unwrap_or("")))
    };
    let mut lines: Vec<(String, bool)> = Vec::new();
    for x in list("removed") {
        let gone = if x["branchDeleted"] == true {
            ", branch deleted"
        } else {
            ""
        };
        lines.push((
            format!(
                "Removed {} · {}{gone}",
                name(&x),
                x["reason"].as_str().unwrap_or("")
            ),
            false,
        ));
    }
    for x in list("kept") {
        lines.push((
            format!("Kept {} · {}", name(&x), x["why"].as_str().unwrap_or("")),
            true,
        ));
    }
    for x in list("failed") {
        lines.push((
            format!(
                "Failed {} · {}",
                name(&x),
                x["error"].as_str().unwrap_or("")
            ),
            true,
        ));
    }
    if lines.is_empty() {
        lines.push(("Nothing to clean up.".into(), false));
    }
    report(k, "set-wt-cleanup-report", lines)
}

fn pull_report(s: &Hooked, k: &Kit) -> El {
    let Some(r) = s.pages.wt_pull.as_ref() else {
        return el();
    };
    let all = r["checkouts"].as_array().cloned().unwrap_or_default();
    let mut lines: Vec<(String, bool)> = Vec::new();
    let mut fresh = 0;
    for c in &all {
        let at = format!(
            "{}{}",
            tilde(c["path"].as_str().unwrap_or("")),
            c["branch"]
                .as_str()
                .map(|b| format!(" ({b})"))
                .unwrap_or_default()
        );
        match c["result"].as_str().unwrap_or("") {
            "pulled" => {
                let n = c["commits"].as_i64().unwrap_or(0);
                lines.push((
                    format!(
                        "Pulled {n} commit{} into {at}",
                        if n == 1 { "" } else { "s" }
                    ),
                    false,
                ));
            }
            "up to date" => fresh += 1,
            "failed" => lines.push((
                format!("Failed {at} · {}", c["why"].as_str().unwrap_or("")),
                true,
            )),
            _ => lines.push((
                format!("Skipped {at} · {}", c["why"].as_str().unwrap_or("")),
                false,
            )),
        }
    }
    if fresh > 0 || all.is_empty() {
        lines.push((
            format!(
                "{fresh} checkout{} up to date.",
                if fresh == 1 { "" } else { "s" }
            ),
            false,
        ));
    }
    report(k, "set-wt-pull-report", lines)
}

fn worktrees_card(s: &Hooked, k: &Kit, v: &Value) -> El {
    let wt = &v["worktrees"];
    let auto_name = wt["autoName"].as_bool().unwrap_or(true);
    let on_archive = wt["cleanup"]["onArchive"].as_bool().unwrap_or(false);
    let idle = wt["cleanup"]["inactiveDays"].as_i64().unwrap_or(0);
    let busy = s.pages.busy.is_some();
    let input =
        |edit: &Option<rune::TextEdit>, field: &'static str, placeholder: &str, key: &str| {
            edit.as_ref().map_or_else(el, |e| {
                TextInput::new(e)
                    .width(Some(320.0))
                    .placeholder(placeholder.to_string())
                    .on_edit(move |s: &mut Hooked| match field {
                        "location" => s.pages.wt_location.as_mut().expect("loaded"),
                        _ => s.pages.wt_names.as_mut().expect("loaded"),
                    })
                    .on_submit(move |s: &mut Hooked, _| s.save_wt_text(field))
                    .build(k)
                    .key(key.to_string())
            })
        };
    let days: Vec<El> = IDLE_DAYS
        .iter()
        .map(|&d| {
            let label = if d == 0 {
                "Never".to_string()
            } else {
                format!("{d} days")
            };
            chip(k, format!("wt-idle-{d}"), label, idle == d, move |s| {
                s.save_wt_cleanup("inactiveDays", json!(d))
            })
        })
        .collect();
    let mut c = card(k, "set-worktrees", "WORKTREES")
        .child(line(
            k,
            "Folder",
            "Where new worktrees go: an absolute path or ~/path. Existing worktrees stay where they are.",
            input(&s.pages.wt_location, "location", "~/.claude/hooked/worktrees", "set-wt-location"),
        ))
        .child(line(
            k,
            "Name branches from the first prompt",
            "One Haiku call, e.g. feat/dark-mode-toggle. The session starts on a temporary hooked/… branch, renamed a few seconds later.",
            toggle(k, "set-wt-autoname", auto_name, |s| {
                let on = s.setting("worktrees")["autoName"].as_bool().unwrap_or(true);
                s.save_nested("worktrees", "autoName", json!(!on));
            }),
        ))
        .child(line(
            k,
            "Naming instructions",
            "Added to the naming prompt, e.g. prefix with the Jira key when the prompt has one.",
            input(&s.pages.wt_names, "nameInstructions", "Extra instructions", "set-wt-names"),
        ));
    if s.extension_on("worktree-cleanup") {
        c = c
            .child(line(
                k,
                "Remove once archived",
                "Removes a worktree hooked created once every session in it is archived, a few seconds after the archive. A worktree with uncommitted or untracked files, or a running session, is kept; ignored files (.env, build output) go with it. The branch stays, and resuming a session checks its worktree out again.",
                toggle(k, "set-wt-onarchive", on_archive, |s| {
                    let on = s.setting("worktrees")["cleanup"]["onArchive"].as_bool().unwrap_or(false);
                    s.save_wt_cleanup("onArchive", json!(!on));
                }),
            ))
            .child(block(k, "Remove idle worktrees", "After this long without activity in any of its sessions. Checked hourly.", chips(days)))
            .child(line(
                k,
                "Clean up now",
                "Runs the rules above once.",
                Button::new("Clean up")
                    .icon(&icons::TRASH)
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .disabled(busy || !(on_archive || idle > 0))
                    .on_press(|s: &mut Hooked| s.cleanup_worktrees_now())
                    .build(k)
                    .key("set-wt-cleanup"),
            ))
            .child(cleanup_report(s, k));
    }
    if s.extension_on("auto-pull") {
        c = c
            .child(line(
                k,
                "Keep main checkouts up to date",
                "Every 10 minutes, fast-forwards the main checkout of each repository used in the last 30 days. Only on its default branch, with no changed or untracked file, no local commit and no running session.",
                toggle(k, "set-wt-autopull", flag(v, "autoPullProjects"), |s| {
                    let on = s.setting("autoPullProjects").as_bool().unwrap_or(false);
                    s.save_setting("autoPullProjects", json!(!on));
                }),
            ))
            .child(line(
                k,
                "Pull now",
                "Runs the pass once, whether the setting is on or not.",
                Button::new("Pull")
                    .icon(&icons::GIT_BRANCH)
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .disabled(busy)
                    .on_press(|s: &mut Hooked| s.pull_checkouts_now())
                    .build(k)
                    .key("set-wt-pull"),
            ))
            .child(pull_report(s, k));
    }
    c
}

pub fn view(s: &Hooked, k: &Kit) -> El {
    let Some(v) = s.pages.settings.as_ref() else {
        return page(k, "settings", "Settings", el(), loading(k));
    };
    let more = Button::new("Open the web settings")
        .icon(&icons::LINK)
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .on_press_tx(|_: &mut Hooked, tx| {
            let _ = tx.open_url(&format!("{}/settings", crate::api::base()));
        })
        .build(k)
        .key("set-web");
    let cards = [
        app_card(s, k, v),
        clients_card(s, k),
        sessions_card(s, k, v),
        providers_card(s, k, v),
        sidebar_card(k, v),
        service_card(s, k, v),
        if crate::access::access_on(v) {
            access_card(s, k, v)
        } else {
            el().key("set-access")
        },
        worktrees_card(s, k, v),
        tags_card(s, k, v),
        // Remote control = `claude --remote-control` daemons, on the Claude account: hidden when
        // nothing uses that account or its extension is off (the "set-rc" scroll anchor stays for
        // the rail).
        if s.providers.claude_account() && s.extension_on("remote-control") {
            remote_card(s, k, v)
        } else {
            el().key("set-rc")
        },
        terminal_card(s, k),
        shortcuts_card(s, k),
        maintenance_card(s, k, v),
        extensions_card(s, k),
        flags_card(s, k, v),
    ];
    let [_, view_h] = s.pages.settings_view;
    let tail = (view_h - s.pages.settings_last_h - 2.0 * PAD - GAP).max(0.0);
    let body = col()
        .key("set-inner")
        .w_full()
        .max_w(860.0)
        .self_center()
        .padding(PAD)
        .gap(GAP)
        .children(
            cards
                .into_iter()
                .enumerate()
                .map(|(i, c)| c.on_layout_tx(move |s: &mut Hooked, r, tx| card_moved(s, i, r, tx))),
        )
        .child(el().key("set-tail").h(tail));
    let viewport = scroll("set-scroll", body).on_layout_tx(|s: &mut Hooked, r, tx| {
        let v = [r[1], r[3]];
        if s.pages.settings_view == v {
            tx.live_only();
        } else {
            s.pages.settings_view = v;
        }
    });
    page(k, "settings", "Settings", more, viewport)
}

fn card_moved(s: &mut Hooked, i: usize, r: [f32; 4], tx: &mut Tx) {
    let p = &mut s.pages;
    if p.settings_tops.len() != SECTIONS.len() {
        p.settings_tops = vec![f32::MAX; SECTIONS.len()];
    }
    p.settings_tops[i] = r[1];
    let resized = i + 1 == SECTIONS.len() && (p.settings_last_h - r[3]).abs() > 0.5;
    if resized {
        p.settings_last_h = r[3];
    }
    let band = p.settings_view[0] + ACTIVE_BAND;
    let active = p
        .settings_tops
        .iter()
        .rposition(|&t| t <= band)
        .unwrap_or(0);
    if active == p.settings_active && !resized {
        tx.live_only();
    } else {
        p.settings_active = active;
    }
}

pub fn toc(s: &Hooked, k: &Kit) -> El {
    let mut sb = Sidebar::new()
        .label("Settings sections")
        .inset(8.0)
        .header_padding(10.0, 6.0)
        .row_gap(2.0)
        .header(
            row()
                .key("toc-head")
                .h(26.0)
                .px(8.0)
                .center_y()
                .child(section_title(k, "ON THIS PAGE")),
        );
    let rc_shown = s.providers.claude_account() && s.extension_on("remote-control");
    for (i, &(key, label, icon)) in SECTIONS.iter().enumerate() {
        if key == "set-rc" && !rc_shown {
            continue;
        }
        if key == "set-access" && !s.pages.settings.as_ref().is_some_and(crate::access::access_on) {
            continue;
        }
        sb = sb.child(
            SidebarRow::new(label)
                .icon(icon)
                .selected(s.pages.settings_active == i)
                .on_select(move |s: &mut Hooked, tx: &mut Tx| {
                    s.pages.settings_active = i;
                    tx.scroll_key_to(key, PAD);
                })
                .build(k)
                .key(format!("toc-{key}")),
        );
    }
    col()
        .key("settings-toc")
        .w(220.0)
        .h_full()
        .fill(k.c.bg_deep)
        .border_sides([0.0, 1.0, 0.0, 0.0], k.c.border_weak)
        .child(sb.build(k))
}

fn branches(s: &Hooked, k: &Kit) -> El {
    if !s.pages.branches_open {
        return el();
    }
    let git = s.pages.git.clone().unwrap_or_default();
    let busy = s.pages.busy.is_some();
    let mut c = col().w_full().gap(8.0).pb(8.0);
    if let Some(b) = s.pages.checkout_dirty.clone() {
        let (b1, b2) = (b.clone(), b.clone());
        c = c.child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    text("The working tree is dirty: choose how to proceed.")
                        .font(k.ty.text_small)
                        .color(k.c.warning.fg),
                )
                .child(
                    Button::new("Stash & checkout")
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .disabled(busy)
                        .on_press(move |s: &mut Hooked| s.checkout(b1.clone(), "stash"))
                        .build(k),
                )
                .child(
                    Button::new("Force (drop changes)")
                        .variant(ButtonVariant::Danger)
                        .control_size(ControlSize::Small)
                        .disabled(busy)
                        .on_press(move |s: &mut Hooked| s.checkout(b2.clone(), "force"))
                        .build(k),
                ),
        );
    }
    let list: Vec<El> = git["branches"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|b| b["locked"] != true)
        .take(40)
        .map(|b| {
            let name = b["name"].as_str().unwrap_or("").to_string();
            let current = b["current"] == true;
            let label = if b["remote"] == true && !current {
                format!("{name} ↓")
            } else {
                name.clone()
            };
            chip(k, format!("br-{name}"), label, current, move |s| {
                if !current {
                    s.checkout(name.clone(), "block");
                }
            })
        })
        .collect();
    c.child(chips(list))
}

fn terminal_card(s: &Hooked, k: &Kit) -> El {
    let size = s.term_font();
    card(k, "set-term", "TERMINAL")
        .child(line(
            k,
            "Font family",
            "Any installed family, or a list tried in order: \"Iosevka\", JetBrains Mono. Empty uses the app's monospace font.",
            row()
                .gap(6.0)
                .center_y()
                .child(
                    rune_kit::TextInput::new(&s.term.family)
                        .placeholder("SF Mono")
                        .width(Some(220.0))
                        .on_edit(|s: &mut Hooked| &mut s.term.family)
                        .on_submit(|s: &mut Hooked, _| s.apply_term_family())
                        .build(k)
                        .key("set-term-family"),
                )
                .child(
                    Button::new("Apply")
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut Hooked| s.apply_term_family())
                        .build(k),
                ),
        ))
        .child(line(
            k,
            "Font size",
            &crate::fmt::keys("⌘+ and ⌘- in a terminal do the same, ⌘0 resets it."),
            stepper(
                k,
                "set-term-size",
                format!("{size:.0} pt"),
                |s| s.zoom_term(-1),
                |s| s.zoom_term(1),
            ),
        ))
}

fn shortcuts_card(s: &Hooked, k: &Kit) -> El {
    use rune_kit::ShortcutRecorder;
    let mut c = card(k, "set-keys", "KEYBOARD SHORTCUTS");
    for (id, label, _) in crate::shortcuts::ACTIONS {
        if crate::shortcuts::action_page(id).is_some_and(|p| !s.nav_page_on(p)) {
            continue;
        }
        let Some(state) = s.shortcuts.get(id) else {
            continue;
        };
        let custom = state.shortcut().map(ToString::to_string)
            != crate::shortcuts::default_of(id).map(|d| d.to_string());
        let mut rec = ShortcutRecorder::new(format!("key-{id}"), state, move |s: &mut Hooked| {
            s.shortcuts.get_mut(id).expect("known shortcut")
        })
        .label(label)
        .width(200.0)
        .on_change(move |s: &mut Hooked, sc, _| {
            s.set_shortcut(id, sc);
            Ok(())
        });
        if id == "review-file" {
            rec = rec.allow_unmodified();
        }
        let mut right = row().gap(6.0).center_y().child(rec.build(k));
        if custom {
            right = right.child(
                Button::new("Reset")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut Hooked| s.reset_shortcut(id))
                    .build(k),
            );
        }
        c = c.child(line(k, label, "", right));
    }
    c
}
