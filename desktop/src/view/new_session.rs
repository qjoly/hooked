use std::path::{Path, PathBuf};

use rune::{Color, Cursor, El, ScrollSpec, TextStyle, col, el, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Placement, Switch,
    TextInput, popover,
};

use super::session::attachments_row;
use super::settings::{chip, chips};
use super::{glyph, pill, section_title};
use crate::app::{Hooked, Popup};
use crate::{fmt, icons};

/// Below this window width the page narrows; the composer bar's chips wrap, Launch stays right.
const SIDE_BY_SIDE_MIN_W: f32 = 1000.0;
const OPTIONS_W: f32 = 320.0;

/// The provider, account, model and effort pickers, shown in the agent chip's popover.
fn agent_controls(s: &Hooked, k: &Kit) -> El {
    let line = |label: &str, body: El| {
        col()
            .w_full()
            .gap(6.0)
            .child(section_title(k, label))
            .child(body.w_full())
    };
    // Any provider but Claude Code takes its pickers from /api/provider-options (opts).
    let info = s.providers.info(&s.new_provider);
    let is_pi = !info.is_claude();
    let opts = s.opts_for(&s.new_provider).clone();
    // Connection profile: where a Claude session sends its requests. Offered when there is a
    // choice beyond the main account; a server takes its own models and has no effort.
    let profile = (!is_pi).then(|| s.new_profile_now()).flatten();
    let on_server = s.is_server(profile.as_deref());
    let profile_line = (!is_pi && s.profiles.len() > 1).then(|| {
        let picked = profile.clone();
        let dir = s.new_project.text.trim();
        let dir_default = (!dir.is_empty() && !on_server).then(|| {
            let on =
                s.setting("dirProfiles")[dir].as_str() == Some(picked.as_deref().unwrap_or("default"));
            chip(k, "nprof-dir".into(), format!("Default for {}", base_name(dir)), on, |s| {
                s.toggle_dir_profile()
            })
        });
        line(
            "ACCOUNT",
            chips(
                s.profiles
                    .iter()
                    .map(|p| {
                        let id = (!p.implicit).then(|| p.id.clone());
                        let on = id == picked;
                        let label = if p.compatible() {
                            format!("{} (server)", p.name())
                        } else {
                            p.name()
                        };
                        chip(k, format!("nprof-{}", p.id), label, on, move |s| {
                            s.pick_new_profile(id.clone())
                        })
                    })
                    .chain(dir_default)
                    .collect(),
            ),
        )
    });
    // Provider picker — one chip per enabled provider, only offered when there are several;
    // with a single one the picker is hidden and new_provider is pinned on it (pinned_provider).
    let provider_line = if s.providers.both() {
        Some(line(
            "PROVIDER",
            chips(
                s.providers
                    .enabled_ids()
                    .into_iter()
                    .map(|id| {
                        let label = s.providers.info(&id).label;
                        let on = s.new_provider == id;
                        chip(k, format!("np-{id}"), label, on, move |s| {
                            s.new_provider = id.clone();
                            s.new_model = None;
                            s.new_effort = None;
                            s.new_mode = "default".into();
                            s.ensure_opts(&id);
                        })
                    })
                    .collect(),
            ),
        ))
    } else {
        None
    };
    let models: Vec<El> = if is_pi {
        // Models of the provider's catalogue: [{ name, alias, label, thinking }], minus the ids
        // hidden in Settings (same blacklist as the Claude list below).
        let list = s.visible_provider_models(&s.new_provider);
        std::iter::once(chip(k, "nm-default".into(), "Default".into(), s.new_model.is_none(), |s| {
            s.new_model = None;
        }))
        .chain(list.iter().map(|m| {
            let alias = m["alias"].as_str().or(m["name"].as_str()).unwrap_or("").to_string();
            let label = fmt::model_choice_label(m["label"].as_str(), &alias);
            let on = s.new_model.as_deref() == Some(alias.as_str());
            chip(k, format!("nm-{alias}"), label, on, move |s| {
                s.new_model = Some(alias.clone());
            })
        }))
        .collect()
    } else {
        // A server has no "Default" model: the CLI's own would be a Claude name it does not know.
        let default = (!on_server).then(|| {
            chip(
                k,
                "nm-default".into(),
                "Default".into(),
                s.new_model.is_none(),
                |s| s.new_model = None,
            )
        });
        default
            .into_iter()
            .chain(s.models_for(profile.as_deref()).into_iter().map(|(id, label)| {
                let on = s.new_model.as_deref() == Some(id.as_str());
                chip(k, format!("nm-{id}"), label, on, move |s| {
                    s.new_model = Some(id.clone())
                })
            }))
            .collect()
    };
    // Thinking / effort levels of the selected model (array in the entry), else the provider's.
    let pi_efforts: Vec<String> = if is_pi {
        let sel = s.new_model.clone().unwrap_or_default();
        let list = opts["models"].as_array().cloned().unwrap_or_default();
        let m = list
            .iter()
            .find(|m| m["alias"].as_str().or(m["name"].as_str()) == Some(sel.as_str()) || sel.is_empty())
            .cloned();
        match m.as_ref().map(|m| m["thinking"].clone()).unwrap_or(serde_json::Value::Null) {
            serde_json::Value::Array(a) => a.iter().filter_map(|v| v.as_str().map(String::from)).collect(),
            serde_json::Value::String(x) => x.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect(),
            _ => opts["thinkingLevels"].as_array().cloned().unwrap_or_default().iter().filter_map(|v| v.as_str().map(String::from)).collect(),
        }
    } else {
        Vec::new()
    };
    let efforts: Vec<El> = if is_pi {
        std::iter::once(chip(k, "ne-default".into(), "Default".into(), s.new_effort.is_none(), |s| {
            s.new_effort = None;
        }))
        .chain(pi_efforts.iter().map(|e| {
            let e = e.clone();
            chip(k, format!("ne-{e}"), e.clone(), s.new_effort.as_deref() == Some(e.as_str()), move |s| {
                s.new_effort = Some(e.clone());
            })
        }))
        .collect()
    } else {
        std::iter::once(chip(
            k,
            "ne-default".into(),
            "Default".into(),
            s.new_effort.is_none(),
            |s| s.new_effort = None,
        ))
        .chain(s.caps.efforts.iter().map(|e| {
        let e = e.clone();
        chip(
            k,
            format!("ne-{e}"),
            e.clone(),
            s.new_effort.as_deref() == Some(e.as_str()),
            move |s| s.new_effort = Some(e.clone()),
        )
        }))
        .collect()
    };
    let mut col = col()
        .key("new-controls")
        .w_full()
        .gap(14.0);
    if let Some(pl) = provider_line {
        col = col.child(pl);
    }
    if let Some(pl) = profile_line {
        col = col.child(pl);
    }
    // Détail du modèle sélectionné (nom complet, alias, niveaux de thinking côté Pi) —
    // sans ça les chips ne montrent qu'un label court.
    let model_detail: String = if is_pi {
        let list = opts["models"].as_array().cloned().unwrap_or_default();
        match s.new_model.as_deref().and_then(|a| {
            list.iter()
                .find(|m| m["alias"].as_str().or(m["name"].as_str()) == Some(a))
        }) {
            Some(m) => {
                let name = m["name"].as_str().unwrap_or("");
                let alias = m["alias"].as_str().unwrap_or("");
                let thinking = match &m["thinking"] {
                    serde_json::Value::Array(a) => a
                        .iter()
                        .filter_map(|v| v.as_str())
                        .collect::<Vec<_>>()
                        .join(", "),
                    serde_json::Value::String(x) => x.clone(),
                    _ => String::new(),
                };
                let mut d = if alias.is_empty() {
                    name.to_string()
                } else {
                    format!("{name} ({alias})")
                };
                if !thinking.is_empty() {
                    d.push_str(&format!(" — thinking: {thinking}"));
                }
                d
            }
            None if opts.is_null() => format!("loading {} options…", info.label),
            None => match opts["activeModel"].as_str() {
                Some(m) => format!("default: {m}"),
                None => "the agent's default model".to_string(),
            },
        }
    } else if on_server {
        match (s.new_model.as_ref(), s.models_note(profile.as_deref())) {
            (Some(id), _) => id.clone(),
            (None, Some(why)) => format!("no model to pick: {why}"),
            (None, None) => "loading the server's models…".to_string(),
        }
    } else {
        match s.new_model.as_ref() {
            Some(id) => {
                let label = s
                    .caps
                    .models
                    .iter()
                    .find(|(i, _)| i == id)
                    .map(|(_, l)| l.clone())
                    .unwrap_or_default();
                if label.is_empty() {
                    id.clone()
                } else {
                    format!("{id} — {label}")
                }
            }
            None => "default model of the installed CLI".to_string(),
        }
    };
    col = col
        .child(line("MODEL", chips(models)))
        .child(
            text(model_detail)
                .font(k.ty.text_xsmall)
                .color(k.c.text_faint)
                .wrap()
                .px(2.0),
        )
        ;
    // A server has no effort levels.
    if !on_server {
        col = col.child(line("EFFORT", chips(efforts)));
    }
    col
}

/// The permission modes the provider offers, as (id, label). Ids are hooked permission-mode keys
/// the server translates to the agent's own modes.
fn mode_choices(s: &Hooked) -> Vec<(String, String)> {
    if s.providers.info(&s.new_provider).is_claude() {
        return fmt::LAUNCH_MODES
            .iter()
            .map(|m| (m.to_string(), fmt::mode_label(m).to_string()))
            .collect();
    }
    s.opts_for(&s.new_provider)["modes"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let id = m["id"].as_str().unwrap_or("default").to_string();
            let label = m["label"].as_str().unwrap_or(&id).to_string();
            (id, label)
        })
        .collect()
}

/// The agent chip's label: provider · model · effort, the model short.
fn agent_summary(s: &Hooked) -> String {
    let info = s.providers.info(&s.new_provider);
    let model = match s.new_model.as_deref() {
        None => "default model".to_string(),
        Some(id) if info.is_claude() => {
            let profile = s.new_profile_now();
            s.models_for(profile.as_deref())
                .into_iter()
                .find(|(i, _)| i == id)
                .map(|(_, l)| l)
                .filter(|l| !l.is_empty())
                .unwrap_or_else(|| fmt::short_model(id))
        }
        Some(id) => s
            .visible_provider_models(&s.new_provider)
            .iter()
            .find(|m| m["alias"].as_str().or(m["name"].as_str()) == Some(id))
            .and_then(|m| m["label"].as_str().map(str::to_string))
            .filter(|l| !l.is_empty())
            .unwrap_or_else(|| id.to_string()),
    };
    // Named whenever there is a choice of account, the main one included.
    let account = (info.is_claude() && s.profiles.len() > 1)
        .then(|| {
            let picked = s.new_profile_now();
            s.profiles.iter().find(|p| match &picked {
                Some(id) => p.id == *id,
                None => p.implicit,
            })
        })
        .flatten();
    let mut out = match account {
        Some(a) => format!("{} · {} · {model}", info.label, a.name()),
        None => format!("{} · {model}", info.label),
    };
    if let Some(e) = &s.new_effort {
        out.push_str(&format!(" · {e}"));
    }
    out
}

fn mode_summary(s: &Hooked) -> String {
    mode_choices(s)
        .into_iter()
        .find(|(id, _)| *id == s.new_mode)
        .map(|(_, l)| l)
        .unwrap_or_else(|| fmt::mode_label(&s.new_mode).to_string())
}

/// Running sessions of this machine in `path` (or in its worktrees, when they are collapsed).
fn live_in(s: &Hooked, path: &str) -> usize {
    s.sessions
        .iter()
        .filter(|x| x.live && x.remote.is_none())
        .filter(|x| {
            x.project.as_deref() == Some(path)
                || (s.collapse_worktrees && x.worktree_of.as_deref() == Some(path))
        })
        .count()
}

fn tilde(p: &str) -> String {
    match std::env::var("HOME") {
        Ok(h) if !h.is_empty() && p.starts_with(&h) => format!("~{}", &p[h.len()..]),
        _ => p.to_string(),
    }
}

fn untilde(p: &str) -> String {
    match (p.strip_prefix('~'), std::env::var("HOME")) {
        (Some(rest), Ok(h)) if !h.is_empty() => format!("{h}{rest}"),
        _ => p.to_string(),
    }
}

pub(super) fn base_name(path: &str) -> String {
    let p = path.trim_end_matches('/');
    match p.rsplit('/').next().filter(|n| !n.is_empty()) {
        Some(n) => n.to_string(),
        None => path.to_string(),
    }
}

/// The branch checked out in `dir`, read from `HEAD` with no subprocess (the view runs on the
/// UI thread). A linked worktree's `.git` is a file naming its git dir. None when detached.
pub fn git_branch(dir: &str) -> Option<String> {
    let root = Path::new(dir).ancestors().find(|p| p.join(".git").exists())?;
    let dot = root.join(".git");
    let git_dir = if dot.is_file() {
        let t = std::fs::read_to_string(&dot).ok()?;
        let d = PathBuf::from(t.trim().strip_prefix("gitdir:")?.trim());
        if d.is_absolute() { d } else { root.join(d) }
    } else {
        dot
    };
    let head = std::fs::read_to_string(git_dir.join("HEAD")).ok()?;
    head.trim()
        .strip_prefix("ref: refs/heads/")
        .map(str::to_string)
}

fn pick_project(s: &mut Hooked, path: String) {
    s.new_custom = false;
    s.new_project = rune::TextEdit::new(path);
    close_popup(s);
}

fn close_popup(s: &mut Hooked) {
    s.popup = None;
    s.new_search = rune::TextEdit::new("");
    s.new_prompt.focused = true;
}

fn open_projects(s: &mut Hooked) {
    s.popup = Some(Popup::NewProject);
    s.new_search = rune::TextEdit::new("");
    s.new_search.focused = true;
    s.new_prompt.focused = false;
}

fn toggle_popup(s: &mut Hooked, p: Popup) {
    if s.popup == Some(p) {
        close_popup(s);
    } else if p == Popup::NewProject {
        open_projects(s);
    } else {
        s.popup = Some(p);
    }
}

/// Keys of the New session page: ⌘O opens the project picker, ⌘1…⌘9 pick the n-th project
/// of the list (favourites first), Esc closes a picker (the root's Esc handler also does).
pub fn on_key(s: &mut Hooked, ev: &rune::KeyEvent, tx: &rune::Tx) -> bool {
    if crate::shortcuts::chord_hit("mod+o", ev, tx) {
        toggle_popup(s, Popup::NewProject);
        return true;
    }
    for n in 1..=9 {
        if crate::shortcuts::chord_hit(&format!("mod+{n}"), ev, tx) {
            if let Some((path, _)) = s.launch_projects().into_iter().nth(n - 1) {
                pick_project(s, path);
            }
            return true;
        }
    }
    if ev.key == rune::Key::Escape && is_new_popup(s.popup) {
        close_popup(s);
        return true;
    }
    false
}

fn is_new_popup(p: Option<Popup>) -> bool {
    matches!(p, Some(Popup::NewProject | Popup::NewAgent | Popup::NewMode))
}

/// A keyboard hint drawn as a small keycap: `⌘1`, `⌘O`.
fn kbd(k: &Kit, label: &str) -> El {
    row()
        .h(18.0)
        .px(5.0)
        .center_y()
        .radius(k.radius.xs)
        .fill(k.c.layer_02)
        .child(
            text(fmt::keys(label))
                .font(k.ty.text_xsmall)
                .color(k.c.text_faint),
        )
}

/// A chip of the composer bar: an optional leading glyph, a label, a chevron when it opens a
/// picker. `dashed` draws an option that is off.
struct BarChip {
    key: String,
    lead: Option<El>,
    label: String,
    chevron: bool,
    on: bool,
    dashed: bool,
    tint: Option<Color>,
    help: String,
}

impl BarChip {
    fn new(key: impl Into<String>, label: impl Into<String>) -> Self {
        BarChip {
            key: key.into(),
            lead: None,
            label: label.into(),
            chevron: false,
            on: false,
            dashed: false,
            tint: None,
            help: String::new(),
        }
    }

    fn build(self, k: &Kit, f: impl Fn(&mut Hooked) + 'static) -> El {
        let c = &k.c;
        let border = match (self.on, self.tint) {
            (true, _) => c.border_focus,
            (false, Some(t)) => t.alpha(0.45),
            (false, None) => c.border_weak,
        };
        let fill = match (self.on, self.tint) {
            (_, Some(t)) => t.alpha(0.10),
            (true, None) => c.layer_02,
            (false, None) => Color::TRANSPARENT,
        };
        let mut r = row()
            .key(self.key)
            .role("button")
            .label(self.label.clone())
            .h(28.0)
            .px(9.0)
            .gap(6.0)
            .center_y()
            .radius(k.radius.sm)
            .cursor(Cursor::Pointer)
            .fill(fill)
            .border(1.0, border)
            .min_w(0.0);
        if self.dashed {
            r = r.border_dash(4.0, 3.0);
        }
        if !self.help.is_empty() {
            r = r.description(self.help);
        }
        if let Some(l) = self.lead {
            r = r.child(l);
        }
        r = r.child(
            text(self.label)
                .font(k.ty.text_small_medium)
                .color(if self.dashed { c.text_muted } else { c.text_base })
                .truncate()
                .shrink(),
        );
        if self.chevron {
            r = r.child(glyph(&icons::CHEVRON_DOWN, 12.0, c.icon_muted));
        }
        k.interactive(r).on_press(f)
    }
}

/// Mounts an open picker of the page under its chip: an outside press closes it.
fn popover(s: &Hooked, k: &Kit, layer: &mut Vec<El>, which: Popup, anchor: &str, w: f32, body: El) {
    if s.popup != Some(which) {
        return;
    }
    layer.push(rune_kit::scrim(format!("{anchor}-scrim"), close_popup));
    let surface = popover::raised(
        k,
        col()
            .key(format!("{anchor}-pop"))
            .role("dialog")
            .w(w)
            .min_h(0.0)
            .padding(8.0)
            .gap(6.0)
            .child(body),
        k.radius.md,
    );
    layer.push(popover::anchored(k, surface, anchor, Placement::BottomStart, 6.0));
}

fn project_square(k: &Kit, path: Option<&str>, size: f32) -> El {
    let (hue, icon) = match path {
        Some(p) => (crate::theme::folder_color(k.dark, p), &icons::FOLDER),
        None => (k.c.icon_muted, &icons::FOLDER),
    };
    row()
        .size(size, size)
        .center()
        .radius(k.radius.sm)
        .fill(hue.alpha(0.14))
        .child(glyph(icon, (size * 0.5).round(), hue))
}

/// One row of the project picker: hue square, name over path, live count, ⌘n, star.
fn project_row(s: &Hooked, k: &Kit, path: &str, fav: bool, hint: Option<usize>) -> El {
    let on = !s.new_custom && s.new_project.text.trim() == path;
    let live = live_in(s, path);
    let (pick, star) = (path.to_string(), path.to_string());
    let mut end = row().gap(6.0).center_y();
    if live > 0 {
        end = end.child(pill(k, format!("{live} live"), k.c.success.fg, k.c.success.bg));
    }
    if let Some(n) = hint {
        end = end.child(kbd(k, &format!("⌘{n}")));
    }
    // The favorites are the hub's own setting: not offered for another machine.
    end = end.children(s.new_machine.is_none().then(|| {
        IconButton::new(&icons::STAR)
            .variant(if fav {
                IconButtonVariant::Neutral
            } else {
                IconButtonVariant::GhostMuted
            })
            .control_size(ControlSize::Small)
            .label(if fav { "Unpin" } else { "Pin" })
            .help(if fav { "Unpin" } else { "Pin to the top" })
            .on_press(move |s: &mut Hooked| s.toggle_in_list("favoriteProjects", &star))
            .build(k)
    }));
    k.interactive(
        row()
            .key(format!("proj-{path}"))
            .role("option")
            .checked(on)
            .w_full()
            .px(8.0)
            .py(5.0)
            .gap(10.0)
            .center_y()
            .radius(k.radius.md)
            .cursor(Cursor::Pointer)
            .fill(if on { k.c.layer_02 } else { Color::TRANSPARENT })
            .border(1.0, if on { k.c.border_focus } else { Color::TRANSPARENT })
            .child(project_square(k, Some(path), 26.0))
            .child(
                col()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .gap(1.0)
                    .child(
                        text(base_name(path))
                            .font(k.ty.ui_medium)
                            .color(k.c.text_base)
                            .truncate(),
                    )
                    .child(
                        text(tilde(path))
                            .font(TextStyle { size: 11.0, ..k.ty.mono })
                            .color(k.c.text_faint)
                            .truncate(),
                    ),
            )
            .child(end),
    )
    .on_press(move |s: &mut Hooked| pick_project(s, pick.clone()))
}

/// The search query as a folder to launch in, when it is a path rather than a filter.
fn typed_path(q: &str) -> Option<String> {
    let q = q.trim();
    (q.starts_with('/') || q.starts_with("~/") || q == "~").then(|| untilde(q))
}

fn project_picker(s: &Hooked, k: &Kit) -> El {
    let q = s.new_search.text.trim().to_lowercase();
    let all = s.launch_projects();
    let hits: Vec<(usize, &(String, bool))> = all
        .iter()
        .enumerate()
        .filter(|(_, (p, _))| q.is_empty() || p.to_lowercase().contains(&q))
        .take(24)
        .collect();
    let search = TextInput::new(&s.new_search)
        .placeholder("Search a project, or type a path…")
        .leading_icon(&icons::SEARCH)
        .width(None)
        .on_edit(|s: &mut Hooked| &mut s.new_search)
        .on_key(|s: &mut Hooked, ev: &rune::KeyEvent, _| {
            match ev.key {
                rune::Key::Escape => close_popup(s),
                rune::Key::Enter => {
                    let q = s.new_search.text.clone();
                    let first = s
                        .launch_projects()
                        .into_iter()
                        .map(|(p, _)| p)
                        .find(|p| p.to_lowercase().contains(&q.trim().to_lowercase()));
                    match typed_path(&q).or(first) {
                        Some(p) => pick_project(s, p),
                        None => return true,
                    }
                }
                _ => return false,
            }
            true
        })
        .build(k)
        .key("new-search")
        .grow(1.0)
        .min_w(0.0);
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(search)
        .child(kbd(k, "⌘O"));
    let collapse = row()
        .w_full()
        .px(4.0)
        .gap(8.0)
        .center_y()
        .child(
            text("Collapse worktrees")
                .font(k.ty.text_small)
                .color(k.c.text_muted),
        )
        .child(el().grow(1.0))
        .child(
            Switch::new(s.collapse_worktrees)
                .hide_label()
                .label("Collapse worktrees")
                .on_toggle(|s: &mut Hooked| {
                    s.collapse_worktrees = !s.collapse_worktrees;
                    let v = s.collapse_worktrees;
                    s.save_pref("collapseWorktrees", &v);
                })
                .build(k)
                .key("new-collapse"),
        );
    let group = |label: &str| {
        row()
            .px(8.0)
            .pt(6.0)
            .pb(2.0)
            .child(section_title(k, label))
    };
    let mut list = col().key("new-projects").w_full().gap(1.0);
    let pinned: Vec<_> = hits.iter().filter(|(_, (_, f))| *f).collect();
    let recent: Vec<_> = hits.iter().filter(|(_, (_, f))| !*f).collect();
    if !pinned.is_empty() {
        list = list.child(group("PINNED"));
        for (i, (p, f)) in pinned {
            list = list.child(project_row(s, k, p, *f, (*i < 9).then_some(i + 1)));
        }
    }
    if !recent.is_empty() {
        list = list.child(group("RECENT"));
        for (i, (p, f)) in recent {
            list = list.child(project_row(s, k, p, *f, (*i < 9).then_some(i + 1)));
        }
    }
    if let Some(p) = typed_path(&s.new_search.text) {
        let pick = p.clone();
        list = list.child(
            k.interactive(
                row()
                    .key("proj-typed")
                    .role("option")
                    .w_full()
                    .px(8.0)
                    .py(5.0)
                    .gap(10.0)
                    .center_y()
                    .radius(k.radius.md)
                    .cursor(Cursor::Pointer)
                    .child(project_square(k, None, 26.0))
                    .child(
                        text(format!("Use {}", tilde(&p)))
                            .font(k.ty.ui_medium)
                            .color(k.c.text_base)
                            .truncate()
                            .shrink(),
                    )
                    .child(el().grow(1.0))
                    .child(kbd(k, "↵")),
            )
            .on_press(move |s: &mut Hooked| pick_project(s, pick.clone())),
        );
    } else if hits.is_empty() {
        list = list.child(
            text("No project matches. Type a path, or browse.")
                .font(k.ty.text_small)
                .color(k.c.text_faint)
                .px(8.0)
                .py(8.0),
        );
    }
    let browse = k
        .interactive(
            row()
                .key("proj-browse")
                .role("option")
                .w_full()
                .px(8.0)
                .py(5.0)
                .gap(10.0)
                .center_y()
                .radius(k.radius.md)
                .cursor(Cursor::Pointer)
                .child(
                    row()
                        .size(26.0, 26.0)
                        .center()
                        .radius(k.radius.sm)
                        .fill(k.c.layer_02)
                        .child(glyph(&icons::FOLDER, 13.0, k.c.icon_muted)),
                )
                .child(text("Browse…").font(k.ty.ui_medium).color(k.c.text_muted))
                .child(el().grow(1.0))
                .child(kbd(k, if cfg!(target_os = "macos") { "Finder" } else { "Files" })),
        )
        .on_press(|s: &mut Hooked| {
            close_popup(s);
            s.pick_folder();
        });
    col()
        .w_full()
        .min_h(0.0)
        .shrink()
        .gap(4.0)
        .child(head)
        .child(collapse)
        .child(popover::fit_scroll(list))
        // The folder picker opens on the hub's own screen: another machine's folder is typed.
        .children(s.new_machine.is_none().then(|| el().w_full().h(1.0).fill(k.c.border_weak)))
        .children(s.new_machine.is_none().then_some(browse))
}

fn mode_picker(s: &Hooked, k: &Kit) -> El {
    let mut list = col().key("new-modes").w_full().gap(1.0);
    for (id, label) in mode_choices(s) {
        let on = s.new_mode == id;
        list = list.child(
            k.interactive(
                row()
                    .key(format!("nmode-{id}"))
                    .role("option")
                    .checked(on)
                    .w_full()
                    .px(8.0)
                    .h(30.0)
                    .gap(8.0)
                    .center_y()
                    .radius(k.radius.md)
                    .cursor(Cursor::Pointer)
                    .fill(if on { k.c.layer_02 } else { Color::TRANSPARENT })
                    .child(text(label).font(k.ty.ui).color(k.c.text_base).grow(1.0))
                    .child(if on {
                        glyph(&icons::CIRCLE_CHECK, 14.0, k.c.icon_muted)
                    } else {
                        el()
                    }),
            )
            .on_press(move |s: &mut Hooked| {
                s.new_mode = id.clone();
                close_popup(s);
            }),
        );
    }
    list
}

/// The bar under the prompt: the chips on the left (wrapping), Launch on the right.
fn composer_bar(s: &Hooked, k: &Kit, layer: &mut Vec<El>) -> El {
    let info = s.providers.info(&s.new_provider);
    let project = s.new_project.text.trim().to_string();
    let open = s.popup;
    let hue = (!project.is_empty()).then(|| crate::theme::folder_color(k.dark, &project));
    let mut proj = BarChip::new(
        "new-chip-project",
        if project.is_empty() {
            "Pick a project".to_string()
        } else {
            base_name(&project)
        },
    );
    proj.lead = Some(glyph(&icons::FOLDER, 13.0, hue.unwrap_or(k.c.icon_muted)));
    proj.chevron = true;
    proj.tint = hue;
    proj.on = open == Some(Popup::NewProject);
    proj.help = fmt::keys("Project (⌘O)");
    let mut agent = BarChip::new("new-chip-agent", agent_summary(s));
    agent.lead = Some(glyph(&icons::BOT, 13.0, k.c.icon_muted));
    agent.chevron = true;
    agent.on = open == Some(Popup::NewAgent);
    agent.help = "Provider, model and effort".into();
    let mut chips = vec![
        proj.build(k, |s| toggle_popup(s, Popup::NewProject)),
        agent.build(k, |s| toggle_popup(s, Popup::NewAgent)),
    ];
    if let Some(f) = s.folders.iter().find(|f| Some(&f.id) == s.new_folder.as_ref()) {
        let mut folder = BarChip::new("new-chip-folder", format!("In folder {}", f.name));
        folder.lead = Some(glyph(&icons::FOLDER, 13.0, k.c.icon_muted));
        folder.on = true;
        folder.help = "Click to launch outside any folder".into();
        chips.push(folder.build(k, |s| s.new_folder = None));
        if !project.is_empty() {
            let is_default = f.cwd.as_deref() == Some(project.as_str());
            let verb = if is_default { "Starts" } else { "Start" };
            let mut start = BarChip::new(
                "new-chip-folder-cwd",
                format!("{verb} in {} by default", base_name(&project)),
            );
            start.on = is_default;
            start.help = "What the folder's « + » preselects".into();
            let id = f.id.clone();
            let cwd = if is_default { String::new() } else { project.clone() };
            chips.push(start.build(k, move |s| {
                s.folder_op(serde_json::json!({ "op": "cwd", "id": id, "cwd": cwd }), None)
            }));
        }
    }
    if !mode_choices(s).is_empty() {
        let mut mode = BarChip::new("new-chip-mode", mode_summary(s));
        mode.lead = Some(glyph(&icons::LOCK, 13.0, k.c.icon_muted));
        mode.chevron = true;
        mode.on = open == Some(Popup::NewMode);
        mode.help = "Permission mode".into();
        chips.push(mode.build(k, |s| toggle_popup(s, Popup::NewMode)));
    }
    if info.can("worktree") && crate::app::in_git_repo(&project) {
        let mut wt = BarChip::new("nw-worktree", "Worktree");
        wt.lead = Some(glyph(&icons::GIT_BRANCH, 13.0, k.c.icon_muted));
        wt.on = s.new_worktree;
        wt.dashed = !s.new_worktree;
        wt.help = "Run the session in a new git worktree".into();
        chips.push(wt.build(k, |s| s.new_worktree = !s.new_worktree));
    }
    if info.can("ephemeral") {
        let mut eph = BarChip::new("nw-ephemeral", "Ephemeral");
        eph.lead = Some(glyph(&icons::TIMER, 13.0, k.c.icon_muted));
        eph.on = s.new_ephemeral;
        eph.dashed = !s.new_ephemeral;
        eph.help = "Archive the session once its task is done".into();
        chips.push(eph.build(k, |s| s.new_ephemeral = !s.new_ephemeral));
    }
    popover(s, k, layer, Popup::NewProject, "new-chip-project", 440.0, project_picker(s, k));
    popover(
        s,
        k,
        layer,
        Popup::NewAgent,
        "new-chip-agent",
        OPTIONS_W + 40.0,
        popover::fit_scroll(col().w_full().padding(6.0).child(agent_controls(s, k))),
    );
    popover(s, k, layer, Popup::NewMode, "new-chip-mode", 220.0, mode_picker(s, k));
    let launch = Button::new(if s.sending { "Launching…" } else { "Launch" })
        .icon(&icons::PLAY)
        .variant(ButtonVariant::Contrast)
        .shortcut(fmt::keys("↵"))
        .disabled(
            s.sending
                || project.is_empty()
                || (s.new_prompt.text.trim().is_empty() && s.attachments.is_empty()),
        )
        .on_press(|s: &mut Hooked| s.launch())
        .build(k)
        .key("new-launch");
    let save_defaults = s.new_folder.is_some().then(|| {
        Button::new("Save as folder defaults")
            .variant(ButtonVariant::GhostMuted)
            .help("New sessions in this folder start with these picks")
            .on_press(|s: &mut Hooked| s.save_folder_defaults())
            .build(k)
            .key("new-save-defaults")
    });
    row()
        .key("new-bar")
        .w_full()
        .px(8.0)
        .py(8.0)
        .gap(10.0)
        .items_start()
        .child(
            row()
                .key("new-chips")
                .gap(6.0)
                .flex_wrap()
                .center_y()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .children(chips),
        )
        .children(save_defaults)
        .child(launch)
}

/// The line under the card: where the session will run.
fn target_line(s: &Hooked, k: &Kit) -> El {
    let project = s.new_project.text.trim();
    if project.is_empty() {
        return el();
    }
    let dot = || text("·").font(k.ty.text_small).color(k.c.text_faint);
    let mut r = row()
        .key("new-target")
        .w_full()
        .px(4.0)
        .gap(8.0)
        .center_y()
        .child(
            text(tilde(project))
                .font(TextStyle { size: 11.5, ..k.ty.mono })
                .color(k.c.text_faint)
                .truncate()
                .shrink(),
        );
    if let Some(b) = git_branch(project) {
        r = r.child(dot()).child(
            row()
                .gap(4.0)
                .center_y()
                .child(glyph(&icons::GIT_BRANCH, 12.0, k.c.icon_muted))
                .child(text(b).font(k.ty.text_small).color(k.c.text_faint)),
        );
    }
    let live = live_in(s, project);
    if live > 0 {
        r = r.child(dot()).child(pill(
            k,
            format!("{live} running here"),
            k.c.success.fg,
            k.c.success.bg,
        ));
    }
    r
}

const RECENT_CHIPS: usize = 5;

fn recent_projects(s: &Hooked, k: &Kit) -> El {
    let current = s.new_project.text.trim().to_string();
    let mut chips: Vec<El> = s
        .launch_projects()
        .into_iter()
        .take(RECENT_CHIPS)
        .enumerate()
        .map(|(i, (path, _))| {
            let on = !s.new_custom && current == path;
            let pick = path.clone();
            k.interactive(
                row()
                    .key(format!("new-recent-{path}"))
                    .role("option")
                    .checked(on)
                    .h(32.0)
                    .pl(4.0)
                    .pr(8.0)
                    .gap(8.0)
                    .center_y()
                    .radius(k.radius.sm)
                    .cursor(Cursor::Pointer)
                    .fill(if on { k.c.layer_02 } else { Color::TRANSPARENT })
                    .border(1.0, if on { k.c.border_focus } else { k.c.border_weak })
                    .description(tilde(&path))
                    .child(project_square(k, Some(&path), 24.0))
                    .child(
                        text(base_name(&path))
                            .font(k.ty.text_small_medium)
                            .color(k.c.text_base)
                            .truncate()
                            .shrink(),
                    )
                    .child(
                        text(fmt::keys(&format!("⌘{}", i + 1)))
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_faint),
                    ),
            )
            .on_press(move |s: &mut Hooked| pick_project(s, pick.clone()))
        })
        .collect();
    // The folder picker opens on the hub's own screen: not for another machine.
    if s.new_machine.is_none() {
    chips.push(
        k.interactive(
            row()
                .key("new-recent-browse")
                .role("button")
                .h(32.0)
                .px(10.0)
                .gap(6.0)
                .center_y()
                .radius(k.radius.sm)
                .cursor(Cursor::Pointer)
                .border(1.0, k.c.border_weak)
                .border_dash(4.0, 3.0)
                .child(glyph(&icons::FOLDER, 13.0, k.c.icon_muted))
                .child(
                    text("Browse…")
                        .font(k.ty.text_small_medium)
                        .color(k.c.text_muted),
                ),
        )
        .on_press(|s: &mut Hooked| s.pick_folder()),
    );
    }
    col()
        .key("new-recent")
        .w_full()
        .gap(8.0)
        .child(section_title(k, "RECENT PROJECTS"))
        .child(row().w_full().gap(6.0).flex_wrap().center_y().children(chips))
}

pub fn view(s: &Hooked, k: &Kit, layer: &mut Vec<El>) -> El {
    let header = row()
        .key("new-head")
        .w_full()
        .gap(10.0)
        .center_y()
        .child(
            IconButton::new(&icons::ARROW_LEFT)
                .variant(IconButtonVariant::GhostMuted)
                .label("Back")
                .on_press(|s: &mut Hooked| s.go_deck())
                .build(k)
                .key("new-back"),
        )
        .child(
            col()
                .gap(2.0)
                .child(
                    text("New session")
                        .font(k.ty.body_medium)
                        .color(k.c.text_base),
                )
                .child(
                    text(fmt::keys("Enter launches · ⇧Enter new line · ⌘V image"))
                        .font(k.ty.text_small)
                        .color(k.c.text_faint),
                ),
        );
    let placeholder = format!(
        "What should {} do?",
        s.providers.info(&s.new_provider).label
    );
    let c = &k.c;
    let mut card = col()
        .key("new-card")
        .w_full()
        .radius(k.radius.md)
        .fill(c.bg_base)
        .token_motion(k.motion.control)
        .child(prompt_field(s, k, &placeholder))
        .child(el().w_full().h(1.0).fill(c.border_weak))
        .child(composer_bar(s, k, layer));
    if s.new_prompt.focused && s.popup.is_none() {
        card = card.outline(1.0, -1.0, c.border_focus);
    } else {
        for sh in k.shadow_layers(k.elevation.input()) {
            card = card.box_shadow(sh);
        }
    }
    let mut form = col()
        .key("new-form")
        .w_full()
        .max_w(if s.window_w >= SIDE_BY_SIDE_MIN_W { 920.0 } else { 820.0 })
        .self_center()
        .padding(28.0)
        .gap(14.0)
        .child(header)
        .child(card)
        .child(target_line(s, k));
    if !s.attachments.is_empty() {
        form = form.child(attachments_row(s, k));
    }
    let form = form
        .child(fable_notice(s, k))
        .child(el().h(6.0))
        .children(machine_picker(s, k))
        .child(recent_projects(s, k))
        .child(el().h(6.0))
        .child(prompt_pills(s, k));
    col()
        .key("new-page")
        .w_full()
        .h_full()
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(form)
}

/// A hub with machines online: where the session runs. A machine's projects and the launch go
/// through the hub's `/n/<node>/api/…`.
fn machine_picker(s: &Hooked, k: &Kit) -> Option<El> {
    let machines = s.launch_machines();
    if machines.is_empty() {
        return None;
    }
    let row_ = chips(
        machines
            .into_iter()
            .map(|m| {
                let key = format!("nm-machine-{}", m.node.as_deref().unwrap_or(""));
                let on = s.new_machine == m.node;
                chip(k, key, m.label, on, move |s| s.pick_machine(m.node.clone()))
            })
            .collect(),
    );
    Some(
        col()
            .key("new-machine")
            .w_full()
            .gap(8.0)
            .child(section_title(k, "MACHINE"))
            .child(row_),
    )
}

/// The new-session prompt field, built on the bare `text_input` like the session composer
/// (composer_field in session.rs): the kit's TextArea has no paste hook, and ⌘V is taken by the
/// native Paste menu item before any key handler while the root's `on_paste_content` never runs
/// while a field has focus — without `on_input_paste` here, a pasted image would be dropped.
fn prompt_field(s: &Hooked, k: &Kit, placeholder: &str) -> El {
    let c = &k.c;
    let style = rune::TextStyle {
        line_height: (13.0f32 * 1.35 * 2.0).round() / 2.0,
        ..k.ty.ui
    };
    let field = rune::text_input(&s.new_prompt, style)
        .key("input")
        .w_full()
        .color(c.text_base)
        .rich_style(rune::RichStyle {
            link: c.text_accent,
            code_fg: None,
            code_bg: c.layer_03,
            code_block_bg: c.layer_02,
            quote_bar: c.border_strong,
            marker: Some(c.text_muted),
        })
        .placeholder(placeholder.to_string(), c.text_faint)
        .caret(c.text_base, k.selection())
        .label(placeholder.to_string())
        .on_edit(|s: &mut Hooked| &mut s.new_prompt)
        .on_input_paste(|s: &mut Hooked, c: &rune::ClipboardContent, _| {
            if !c.text().is_empty() {
                return false; // plain text: let the native paste insert it
            }
            let Some(img) = c.image() else {
                return false;
            };
            let n = s.attach_seq + 1;
            s.attach(format!("pasted-{n}.png"), "image/png", img.png().to_vec());
            true
        })
        .on_input_key(|s: &mut Hooked, ev: &rune::KeyEvent, _| {
            // Enter launches, like the session composer; Shift/Alt+Enter insert a new line.
            if ev.key == rune::Key::Enter && !ev.mods.shift && !ev.mods.alt {
                let empty = s.new_prompt.text.trim().is_empty() && s.attachments.is_empty();
                if !s.sending && !empty {
                    s.launch();
                }
                return true;
            }
            false
        });
    // The card around it (view) draws the shell: base fill, focus ring, input elevation.
    col()
        .key("new-prompt")
        .role("textbox")
        .w_full()
        .px(12.0)
        .pt(10.0)
        .pb(8.0)
        .child(rune::auto_grow(field, 4, 16))
}

fn prompt_pills(s: &Hooked, k: &Kit) -> El {
    let list = s.prompts();
    let mut r = row().w_full().gap(6.0).flex_wrap().center_y();
    if list.is_empty() {
        return el();
    }
    for (i, (name, text)) in list.into_iter().enumerate() {
        r = r.child(chip(k, format!("np-{i}"), name, false, move |s| {
            let cur = s.new_prompt.text.trim_end().to_string();
            let next = if cur.is_empty() {
                text.clone()
            } else {
                format!("{cur}\n\n{text}")
            };
            let end = next.len();
            s.new_prompt.replace_text(next);
            s.new_prompt.set_caret(end);
            s.new_prompt.focused = true;
        }));
    }
    if s.page_on(crate::app::Page::Prompts) {
        r = r.child(
            Button::new("Manage")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut Hooked| s.go(crate::app::Page::Prompts))
                .build(k),
        );
    }
    col()
        .key("new-prompts")
        .w_full()
        .gap(8.0)
        .child(section_title(k, "PROMPTS"))
        .child(r)
}

fn fable_notice(s: &Hooked, k: &Kit) -> El {
    let Some(f) = s.fable_spent().filter(|_| s.new_fallback()) else {
        return el();
    };
    let reset = f["resetInMin"]
        .as_f64()
        .map(|m| {
            if m >= 60.0 {
                format!(" (resets in {:.0}h)", m / 60.0)
            } else {
                format!(" (resets in {m:.0}m)")
            }
        })
        .unwrap_or_default();
    row()
        .key("new-fable")
        .w_full()
        .padding(10.0)
        .gap(8.0)
        .center_y()
        .radius(k.radius.md)
        .fill(k.c.warning.bg)
        .border(1.0, k.c.warning.border)
        .child(
            text(format!(
                "{} weekly limit reached{reset}. Defaulting to Opus so the session doesn't fail on its first turn.",
                f["label"].as_str().unwrap_or("Fable")
            ))
            .font(k.ty.text_small)
            .color(k.c.warning.fg)
            .wrap(),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_branch_of_a_checkout_and_of_a_worktree() {
        let dir = std::env::temp_dir().join(format!("hooked-ns-{}", std::process::id()));
        let main = dir.join("main");
        let wt_git = main.join(".git/worktrees/wt");
        std::fs::create_dir_all(main.join("sub")).unwrap();
        std::fs::create_dir_all(&wt_git).unwrap();
        std::fs::write(main.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(wt_git.join("HEAD"), "ref: refs/heads/feat/x\n").unwrap();
        let wt = dir.join("wt");
        std::fs::create_dir_all(&wt).unwrap();
        std::fs::write(wt.join(".git"), format!("gitdir: {}\n", wt_git.display())).unwrap();
        assert_eq!(git_branch(main.join("sub").to_str().unwrap()).as_deref(), Some("main"));
        assert_eq!(git_branch(wt.to_str().unwrap()).as_deref(), Some("feat/x"));
        std::fs::write(main.join(".git/HEAD"), "0123abcd\n").unwrap();
        assert_eq!(git_branch(main.to_str().unwrap()), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_query_is_a_path_only_when_it_looks_like_one() {
        assert_eq!(typed_path("/tmp/x").as_deref(), Some("/tmp/x"));
        assert!(typed_path("hooked").is_none());
        assert!(typed_path("~/code").is_some_and(|p| !p.starts_with('~')));
    }

    #[test]
    fn base_name_ignores_a_trailing_slash() {
        assert_eq!(base_name("/a/b/hooked/"), "hooked");
        assert_eq!(base_name("/"), "/");
    }
}
