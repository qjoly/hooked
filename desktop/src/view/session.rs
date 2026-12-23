use std::hash::{Hash, Hasher};

use rune::{Color, Cursor, El, Key, ScrollSpec, col, el, memo, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Menu, MenuItem,
    Placement, Spinner, TextInput,
};

use super::{Shadows, dot, glyph, pill, state_color};
use crate::api::{Detail, Message, Part, PendingPlan, PendingQuestion, Session, Tool};
use crate::app::{Hooked, Lens, Popup};
use crate::knobs::{get, knobs};
use crate::{fmt, icons};

knobs! {
    "Chat" at "chat" under "Conversation";
    CHAT_PAD_X = 20.0, 0.0..=64.0, "Padding left and right", step 1.0;
    CHAT_PAD_Y = 16.0, 0.0..=64.0, "Padding top and bottom", step 1.0;
    CHAT_MESSAGE_GAP = 14.0, 0.0..=48.0, "Gap between messages", step 1.0;
}

knobs! {
    "Bubble" at "transcript" under "Conversation";
    BUBBLE_MAX_W_PCT = 85.0, 40.0..=100.0, "Max width (% of the chat)", step 1.0;
    BUBBLE_PAD = 12.0, 0.0..=32.0, "Padding", step 0.5;
    BUBBLE_GAP = 8.0, 0.0..=24.0, "Gap between header and parts", step 0.5;
    BUBBLE_RADIUS = 14.0, 0.0..=32.0, "Corner radius", step 0.5;
    BUBBLE_TAIL_RADIUS = 4.0, 0.0..=32.0, "Corner radius on the speaker's side", step 0.5;
}

pub fn view(s: &Hooked, k: &Kit, layer: &mut Vec<El>) -> El {
    let Some(d) = s.detail.as_ref() else {
        // A failed load (the error went out as a flash) must not read as a load that never ends.
        let msg = if s.detail_loading {
            "Loading…"
        } else if s.selected.is_some() {
            "Could not load this session."
        } else {
            "Pick a session in the sidebar."
        };
        return col()
            .key("detail-empty")
            .w_full()
            .h_full()
            .center()
            .child(text(msg).font(k.ty.body).color(k.c.text_faint));
    };
    let body = match s.lens {
        Lens::Converse => converse(s, d, k, layer),
        Lens::Review => super::lenses::review(s, d, k),
        // MCP scopes are read from the disk of the machine the session runs on.
        Lens::Mcp if d.session.remote.is_some() => col().w_full().h_full().center().child(
            text("MCP servers belong to the machine a session runs on: open this lens on that hooked instance.")
                .font(k.ty.body)
                .color(k.c.text_faint),
        ),
        Lens::Mcp => super::lenses::mcp(s, d, k),
        // Until `ensure_lens` falls back, an extension switched off shows Converse.
        Lens::Trace if !s.lens_on(Lens::Trace) => converse(s, d, k, layer),
        Lens::Trace => super::lenses::trace(s, k),
        Lens::Artifacts if !s.lens_on(Lens::Artifacts) => converse(s, d, k, layer),
        Lens::Artifacts => super::artifacts::view(s, k, layer),
        Lens::UniversalArtifacts if !s.lens_on(Lens::UniversalArtifacts) => converse(s, d, k, layer),
        Lens::UniversalArtifacts => super::universal_artifacts::view(s, k, layer),
    };
    // No shell for a session of a remote hooked instance: it would open on this machine.
    let shell = d.session.remote.is_none();
    let beside = shell && super::terminal::beside(s);
    col()
        .key("detail")
        .w_full()
        .h_full()
        .child(head(s, d, k, layer))
        .child(lenses(s, d, k))
        .child(if beside {
            row()
                .key("lens-row")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .child(
                    col()
                        .key("lens-body")
                        .grow(1.0)
                        .min_w(0.0)
                        .h_full()
                        .child(body),
                )
                .child(super::terminal::panel(s, k))
        } else {
            col()
                .key("lens-body")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .child(body)
        })
        .child(if beside || !shell {
            el()
        } else {
            super::terminal::panel(s, k)
        })
}

fn head(s: &Hooked, d: &Detail, k: &Kit, layer: &mut Vec<El>) -> El {
    let x = &d.session;
    let state_txt = if x.state == "working" {
        format!(
            "{}…",
            x.activity.clone().unwrap_or_else(|| "Working".into())
        )
    } else {
        fmt::state_label_for(&x.state, x.provider.as_deref())
    };
    let sc = state_color(k, &x.state);
    let mut meta = row().gap(5.0).center_y().child(
        text(x.project_label())
            .font(k.ty.ui)
            .color(k.c.text_muted)
            .truncate(),
    );
    if let Some(b) = x.git_branch.as_ref().filter(|b| !b.is_empty()) {
        meta = meta
            .child(text("·").font(k.ty.ui).color(k.c.text_faint))
            .child(glyph(&icons::GIT_BRANCH, 12.0, k.c.icon_faint))
            .child(text(b.clone()).font(k.ty.ui).color(k.c.text_muted));
    }
    let renaming = s
        .renaming
        .as_ref()
        .filter(|(rid, _, in_header)| *rid == x.id && *in_header);
    let left = row()
        .key("head-left")
        .grow(1.0)
        .shrink()
        .gap(10.0)
        .center_y()
        .child(
            IconButton::new(&icons::ARROW_LEFT)
                .variant(IconButtonVariant::GhostMuted)
                .label("Back to the Deck")
                .help("Back to the Deck")
                .on_press(|s: &mut Hooked| s.go_deck())
                .build(k)
                .key("pane-back"),
        )
        .child(match renaming {
            Some((_, edit, _)) => super::rename_input(k, edit),
            None => {
                let rename = x.id.clone();
                k.interactive(
                    text(s.title_of(x))
                        .font(k.ty.body_medium)
                        .color(k.c.text_base)
                        .truncate()
                        .shrink()
                        .min_w(60.0)
                        .key("sess-name")
                        .cursor(Cursor::Text),
                )
                .help("Rename this session")
                .on_press(move |s: &mut Hooked| s.start_rename(&rename, true))
            }
        })
        .children(
            x.remote
                .iter()
                .map(|r| super::remote_badge(k, r).key("remote-badge")),
        )
        .children(
            x.profile
                .iter()
                .filter(|_| x.remote.is_none())
                .map(|p| super::profile_badge(k, p).key("profile-badge")),
        )
        .child(
            row()
                .key("state-badge")
                .shrink()
                .h(22.0)
                .px(8.0)
                .gap(6.0)
                .center_y()
                .radius(11.0)
                .fill(k.c.layer_02)
                .child(el().size(7.0, 7.0).radius(3.5).fill(sc))
                .child(
                    text(state_txt)
                        .font(k.ty.text_xsmall_medium)
                        .color(k.c.text_muted)
                        .truncate(),
                ),
        );
    let mut sub_line = row()
        .key("head-sub")
        .w_full()
        .h(24.0)
        .pl(54.0)
        .pr(14.0)
        .gap(12.0)
        .center_y()
        .child(meta.shrink().min_w(0.0).clip_rounded(0.0).key("head-meta"))
        .child(head_tags(s, &x.id, k).shrink().min_w(0.0).clip_rounded(0.0))
        .child(el().grow(1.0));
    let mut line = row().key("head-right").gap(10.0).center_y();
    if let Some(pct) = d.context.as_ref().and_then(|c| c.pct) {
        let p = pct.clamp(0.0, 100.0) as f32;
        let fill = if p >= 90.0 {
            k.c.danger.icon
        } else if p >= 75.0 {
            k.c.warning.icon
        } else {
            k.c.icon_muted
        };
        sub_line = sub_line.child(
            row()
                .key("ctx-gauge")
                .gap(6.0)
                .center_y()
                .help("Context window fill")
                .child(
                    text("CTX")
                        .font(k.ty.text_xsmall_medium)
                        .color(k.c.text_faint),
                )
                .child(
                    el().w(48.0)
                        .h(4.0)
                        .radius(2.0)
                        .fill(k.c.layer_03)
                        .child(el().w(48.0 * p / 100.0).h(4.0).radius(2.0).fill(fill)),
                )
                .child(
                    text(format!("{pct:.0}%"))
                        .font(k.ty.text_xsmall_medium)
                        .color(k.c.text_muted),
                ),
        );
    }
    if let Some(c) = x.cache.as_ref() {
        let left = fmt::cache_left(c.last_request_at.as_deref(), c.ttl.as_deref(), s.now);
        let (label, color) = match left {
            Some(ms) => (format!("⚡ warm {}", fmt::span(ms, " ")), k.c.success.fg),
            None => ("cold cache".to_string(), k.c.text_faint),
        };
        sub_line = sub_line.child(
            text(label)
                .font(k.ty.text_xsmall_medium)
                .color(color)
                .help("Prompt cache: replying while warm re-reads the conversation at the cached rate")
                .key("cache-badge"),
        );
    }
    if !x.live {
        line = line.child(
            Button::new("Resume")
                .icon(&icons::PLAY)
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Regular)
                .help(format!(
                    "Resume this {} session, driven by hooked",
                    s.providers
                        .info(x.provider.as_deref().unwrap_or("claude"))
                        .label
                ))
                .on_press(|s: &mut Hooked| s.resume())
                .build(k)
                .key("resume-btn"),
        );
    }
    let archived = s.meta.get(&x.id).is_some_and(|m| m.archived);
    let aid = x.id.clone();
    line = line.child(
        IconButton::new(if archived {
            &icons::UNARCHIVE
        } else {
            &icons::ARCHIVE
        })
        .variant(IconButtonVariant::GhostMuted)
        .label(if archived { "Restore" } else { "Archive" })
        .help(if archived {
            "Restore this session to the live fleet"
        } else if x.live {
            "Archive: stop the running session and move it to Archived"
        } else {
            "Archive: move this session to Archived"
        })
        .on_press(move |s: &mut Hooked| s.toggle_archive(&aid))
        .build(k)
        .key("archive-btn"),
    );
    line = line.child(
        IconButton::new(&icons::SPLIT)
            .variant(if !s.splits.is_empty() {
                IconButtonVariant::Neutral
            } else {
                IconButtonVariant::GhostMuted
            })
            .label("Split view")
            .help(if !s.splits.is_empty() {
                crate::fmt::keys("Close the split (⌘⇧S)")
            } else {
                crate::fmt::keys("Split with the most recent session (⌘⇧S)")
            })
            .expanded(!s.splits.is_empty())
            .on_press(|s: &mut Hooked| s.toggle_split())
            .build(k)
            .key("split-btn"),
    );
    line = line
        .child(
            IconButton::new(if s.dock_open {
                &icons::PANEL_RIGHT
            } else {
                &icons::SIDEBAR
            })
            .variant(IconButtonVariant::GhostMuted)
            .label("Toggle the context panel")
            .help("Context panel")
            .expanded(s.dock_open)
            .on_press(|s: &mut Hooked| s.toggle_dock())
            .build(k)
            .key("dock-toggle"),
        )
        .child(
            IconButton::new(if s.focus {
                &icons::SIDEBAR
            } else {
                &icons::MONITOR
            })
            .variant(if s.focus {
                IconButtonVariant::Ghost
            } else {
                IconButtonVariant::GhostMuted
            })
            .label("Focus mode")
            .help(if s.focus {
                crate::fmt::keys("Exit focus mode (⌘⇧F or Esc)")
            } else {
                crate::fmt::keys("Focus mode: the conversation alone (⌘⇧F)")
            })
            .expanded(s.focus)
            .on_press(|s: &mut Hooked| s.focus = !s.focus)
            .build(k)
            .key("focus-toggle"),
        );
    let right = line.child(more_menu(s, d, k, layer));
    let mut head = col().key("head").w_full().pb(4.0);
    if x.remote.is_some() {
        // The same wash and rail as its sidebar row, so the pane never reads as a local session.
        head = head
            .fill(super::remote_wash(k, false))
            .border_sides([3.0, 0.0, 0.0, 0.0], crate::theme::remote_color(k.dark));
    }
    head.child(
        row()
            .key("head-line")
            .w_full()
            .h(40.0)
            .px(14.0)
            .gap(12.0)
            .center_y()
            .child(left)
            .child(right),
    )
    .child(sub_line)
}

fn head_tags(s: &Hooked, id: &str, k: &Kit) -> El {
    let tags = s.session_tags(id);
    if tags.is_empty() {
        return el();
    }
    let id = id.to_string();
    k.interactive(
        row()
            .key("head-tags")
            .role("button")
            .gap(4.0)
            .center_y()
            .cursor(Cursor::Pointer)
            .help("Edit tags")
            .children(tags.iter().map(|t| super::tag_pill(s, k, t))),
    )
    .on_press(move |s: &mut Hooked| s.open_tags(id.clone()))
}

fn more_menu(s: &Hooked, d: &Detail, k: &Kit, layer: &mut Vec<El>) -> El {
    let x = &d.session;
    // The Model and Effort submenus hang off this menu, so it stays open while one of them is.
    let open = matches!(s.popup, Some(Popup::More | Popup::Model | Popup::Effort));
    let trigger = IconButton::new(&icons::MORE)
        .variant(IconButtonVariant::GhostMuted)
        .label("More actions")
        .help("More actions")
        .expanded(open)
        .on_press(move |s: &mut Hooked| s.popup = if open { None } else { Some(Popup::More) })
        .build(k)
        .key("hdr-more");
    let mode = d
        .permission_mode
        .clone()
        .unwrap_or_else(|| "default".into());
    let mut m = Menu::new("hdr-menu")
        .trigger(trigger)
        .open(open)
        .min_width(280.0)
        .on_close(|s: &mut Hooked| s.popup = None);
    // The session's provider: its capabilities decide which controls show, and any engine but
    // Claude Code takes its model / effort / mode lists from /api/provider-options.
    let pid = x.provider.clone().unwrap_or_else(|| "claude".into());
    let pinfo = s.providers.info(&pid);
    if x.live {
        let is_pi = !pinfo.is_claude();
        let current = s.model_of(x);
        let effort_now = x.effort.clone().unwrap_or_default();
        let on_server = on_server(s, x);
        if s.menu_shows("modelEffort") {
            m = m
                .group_label(format!("Model · {}", fmt::short_model(&current)))
                .item(
                    MenuItem::new("Model")
                        .badge(fmt::short_model(&current))
                        .submenu(
                            model_items(s, x)
                                .into_iter()
                                .map(rune_kit::MenuEntry::item)
                                .collect(),
                            s.popup == Some(Popup::Model),
                        )
                        .on_select(|s: &mut Hooked| s.popup = Some(Popup::Model)),
                );
            // A server has no effort levels to list.
            if !on_server {
                m = m.item(
                    MenuItem::new("Effort")
                        .badge(effort_now.clone())
                        .submenu(
                            effort_items(s, x)
                                .into_iter()
                                .map(rune_kit::MenuEntry::item)
                                .collect(),
                            s.popup == Some(Popup::Effort),
                        )
                        .on_select(|s: &mut Hooked| s.popup = Some(Popup::Effort)),
                );
            }
            m = m.separator();
        }
        if s.menu_shows("permissionMode") && pinfo.can("modes") {
            m = m.group_label("Permission mode");
            for i in mode_items(s, x, &mode) {
                m = m.item(i);
            }
        }
        if pinfo.can("autoApprove") {
            m = m.item(
                MenuItem::new(format!(
                    "Auto-approve · {}",
                    if d.auto_approve { "on" } else { "off" }
                ))
                .checked(d.auto_approve)
                .description("Allow tool permission requests without asking")
                .on_select(|s: &mut Hooked| s.toggle_auto_approve()),
            );
        }
        if !is_pi {
            m = m.separator();
        }
    }
    // Only engines with a CLI that resumes by id have a command (an ACP agent resumes through
    // hooked): the copy then falls back to the plain cd.
    let resume_cmd = match pinfo.engine() {
        "claude" => format!(
            "cd {} && claude --resume {}",
            x.project.clone().unwrap_or_default(),
            x.id
        ),
        "pi" => format!(
            "cd {} && pi --session-id {}",
            x.project.clone().unwrap_or_default(),
            x.id
        ),
        _ => format!("cd {}", x.project.clone().unwrap_or_default()),
    };
    let link = format!("{}/session/{}", crate::api::base_of(&x.id), x.id);
    let m = if s.can_move(&x.id) {
        m.item(
            MenuItem::new("Move to account…")
                .icon(&icons::LINK)
                .description("Resume it on another account or server, keeping its conversation")
                .on_select(|s: &mut Hooked| s.open_move()),
        )
    } else {
        m
    };
    let m = m
        .item(
            MenuItem::new("Copy as Markdown")
                .icon(&icons::COPY)
                .description("The whole conversation, tool calls included")
                .on_select_tx(|s: &mut Hooked, tx: &mut rune::Tx| {
                    s.popup = None;
                    if let Some(d) = s.detail.as_ref() {
                        tx.copy(crate::export::conversation(d));
                        s.flash("✓ Conversation copied as Markdown", false);
                    }
                }),
        )
        .item(
            MenuItem::new(format!("Cost · {}", fmt::cost(x.cost)))
                .description("Where the money went: input, output, cache")
                .on_select(|s: &mut Hooked| {
                    s.popup = None;
                    s.picker = Some(crate::organize::Picker::Cost);
                }),
        )
        .separator()
        .item({
            let id = x.id.clone();
            MenuItem::new("Edit tags…")
                .icon(&icons::TAG)
                .on_select(move |s: &mut Hooked| s.open_tags(id.clone()))
        })
        .item({
            let id = x.id.clone();
            MenuItem::new("Move to group…")
                .icon(&icons::LIST)
                .on_select(move |s: &mut Hooked| s.open_group_picker(id.clone()))
        })
        .item({
            let id = x.id.clone();
            let grouped = s.group_of(&x.id).is_some();
            let leads = !grouped && s.group_members(&x.id).len() > 1;
            if grouped {
                MenuItem::new("Leave the group").on_select(move |s: &mut Hooked| {
                    s.group_op("leave", id.clone(), serde_json::json!({}))
                })
            } else if leads {
                MenuItem::new("Rename the group…")
                    .on_select(move |s: &mut Hooked| s.open_rename_group(id.clone()))
            } else {
                MenuItem::new("Not in a group").disabled(true)
            }
        })
        .item({
            let id = x.id.clone();
            let on = s.meta.get(&x.id).is_some_and(|m| m.incognito);
            MenuItem::new(if on {
                "Remove from incognito"
            } else {
                "Mark incognito"
            })
            .icon(if on { &icons::EYE } else { &icons::EYE_OFF })
            .description("Incognito sessions stay visible in incognito mode")
            .on_select(move |s: &mut Hooked| {
                s.popup = None;
                s.toggle_incognito(&id)
            })
        })
        .separator();
    let actions = crate::extensions::session_actions(&s.ext.list, x.live);
    let empty = actions.is_empty();
    let m = actions.into_iter().fold(m, |m, (ext, a)| {
        let (ext, post, id) = (
            ext.to_string(),
            a["post"].as_str().unwrap_or("").to_string(),
            x.id.clone(),
        );
        m.item(
            MenuItem::new(a["label"].as_str().unwrap_or(&post).to_string())
                .icon(crate::extensions::icon_named(
                    a["icon"].as_str().unwrap_or(""),
                ))
                .on_select(move |s: &mut Hooked| {
                    s.popup = None;
                    s.run_session_action(&ext, &post, &id);
                }),
        )
    });
    let m = if empty { m } else { m.separator() };
    // An editor would open on the machine the session runs on: not offered for a remote one.
    let m = if x.remote.is_none() {
        m.item(
            MenuItem::new("Open in editor")
                .icon(&icons::CODE)
                .on_select(|s: &mut Hooked| s.open_editor()),
        )
    } else {
        m
    };
    m.item(
        MenuItem::new("Open in the web dashboard")
            .icon(&icons::LINK)
            .on_select_tx(move |s: &mut Hooked, tx| {
                s.popup = None;
                let _ = tx.open_url(&link);
            }),
    )
    .item(
        MenuItem::new("Copy resume command")
            .icon(&icons::COPY)
            .on_select_tx(move |s: &mut Hooked, tx| {
                s.popup = None;
                tx.copy(&resume_cmd);
                s.flash("✓ Copied", false);
            }),
    )
    .item(
        MenuItem::new(if s.all_tools_open {
            "Collapse tool calls"
        } else {
            "Expand tool calls"
        })
        .icon(&icons::TOOL)
        .on_select(|s: &mut Hooked| {
            s.all_tools_open = !s.all_tools_open;
            s.popup = None;
        }),
    )
    .separator()
    .item(
        MenuItem::new(format!("Restart {}", pinfo.label))
            .icon(&icons::RESTART)
            .description(if pinfo.is_claude() {
                "Stop the process and resume it from its transcript"
            } else {
                "Stop the process and resume it from its session"
            })
            .on_select(|s: &mut Hooked| s.restart()),
    )
    .item(
        MenuItem::new("Move to trash")
            .icon(&icons::TRASH)
            .danger(true)
            .on_select(|s: &mut Hooked| s.delete()),
    )
    .build(k, layer)
}

/// The model, effort and permission-mode choices of a live session, shared by the ⋯ menu and the
/// strip under the composer.
/// A session on a server picks among that server's models, and has no effort levels.
fn on_server(s: &Hooked, x: &Session) -> bool {
    let is_claude = s
        .providers
        .info(x.provider.as_deref().unwrap_or("claude"))
        .is_claude();
    is_claude && s.is_server(session_profile(x).as_deref())
}

fn session_profile(x: &Session) -> Option<String> {
    x.profile
        .as_ref()
        .filter(|_| x.remote.is_none())
        .map(|p| p.id.clone())
}

fn model_items(s: &Hooked, x: &Session) -> Vec<MenuItem> {
    let pid = x.provider.clone().unwrap_or_else(|| "claude".into());
    let current = s.model_of(x);
    if !s.providers.info(&pid).is_claude() {
        // The provider's catalogue, minus the ones hidden in Settings.
        return s
            .visible_provider_models(&pid)
            .into_iter()
            .map(|m| {
                let alias = m["alias"]
                    .as_str()
                    .or(m["name"].as_str())
                    .unwrap_or("")
                    .to_string();
                let label = fmt::model_choice_label(m["label"].as_str(), &alias);
                MenuItem::new(label)
                    .checked(current == alias)
                    .on_select(move |s: &mut Hooked| {
                        let effort = s.detail.as_ref().and_then(|d| d.session.effort.clone());
                        s.set_model(Some(alias.clone()), effort, false);
                    })
            })
            .collect();
    }
    let on_server = on_server(s, x);
    s.models_for(session_profile(x).as_deref())
        .into_iter()
        .map(|(id, label)| {
            MenuItem::new(label)
                .checked(if on_server {
                    current == id
                } else {
                    current.contains(id.trim_start_matches("claude-"))
                })
                .on_select(move |s: &mut Hooked| {
                    let effort = s.detail.as_ref().and_then(|d| d.session.effort.clone());
                    let force = s
                        .held_switch
                        .as_ref()
                        .is_some_and(|(m, _)| m.as_deref() == Some(id.as_str()));
                    s.held_switch = None;
                    s.set_model(Some(id.clone()), effort, force);
                })
        })
        .collect()
}

fn effort_items(s: &Hooked, x: &Session) -> Vec<MenuItem> {
    let pid = x.provider.clone().unwrap_or_else(|| "claude".into());
    let current = s.model_of(x);
    let effort_now = x.effort.clone().unwrap_or_default();
    let item = |e: String| {
        MenuItem::new(e.clone())
            .checked(effort_now == e)
            .on_select(move |s: &mut Hooked| s.set_model(None, Some(e.clone()), false))
    };
    if s.providers.info(&pid).is_claude() {
        if on_server(s, x) {
            return Vec::new();
        }
        return s.caps.efforts.iter().cloned().map(item).collect();
    }
    // thinking levels of the current model (or the provider's list). The catalogue has
    // `provider/id` refs while the session reports a bare id: match either.
    let popts = s.opts_for(&pid);
    let list = popts["models"].as_array().cloned().unwrap_or_default();
    let m = list.iter().find(|m| {
        let a = m["alias"].as_str().or(m["name"].as_str()).unwrap_or("");
        a == current || a.split_once('/').is_some_and(|(_, b)| b == current)
    });
    let levels = m
        .map(|m| m["thinking"].clone())
        .unwrap_or_else(|| popts["thinkingLevels"].clone());
    let arr: Vec<serde_json::Value> = match &levels {
        serde_json::Value::Array(a) => a.clone(),
        serde_json::Value::String(x) => x
            .split(',')
            .map(|v| serde_json::Value::String(v.trim().to_string()))
            .collect(),
        _ => popts["thinkingLevels"]
            .as_array()
            .cloned()
            .unwrap_or_default(),
    };
    arr.iter()
        .filter_map(|v| v.as_str().map(String::from))
        .map(item)
        .collect()
}

fn mode_items(s: &Hooked, x: &Session, mode: &str) -> Vec<MenuItem> {
    let pid = x.provider.clone().unwrap_or_else(|| "claude".into());
    if s.providers.info(&pid).is_claude() {
        return fmt::LIVE_MODES
            .iter()
            .map(|&md| {
                MenuItem::new(fmt::mode_label(md))
                    .checked(mode == md)
                    .on_select(move |s: &mut Hooked| s.set_mode(md))
            })
            .collect();
    }
    // The provider's modes (hooked permission-mode keys the server maps onto the agent's own);
    // "plan" only when the provider has a plan mode.
    s.opts_for(&pid)["modes"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|mv| {
            // set_mode takes a &'static str: map the dynamic id onto the known keys.
            let id: &'static str = match mv["id"].as_str().unwrap_or("default") {
                "acceptEdits" => "acceptEdits",
                "auto" => "auto",
                "plan" => "plan",
                "bypassPermissions" => "bypassPermissions",
                _ => "default",
            };
            let label = mv["label"].as_str().unwrap_or(id).to_string();
            MenuItem::new(label)
                .checked(mode == id)
                .on_select(move |s: &mut Hooked| s.set_mode(id))
        })
        .collect()
}

fn lenses(s: &Hooked, d: &Detail, k: &Kit) -> El {
    let tab = |key: &'static str,
               i: &'static rune::Icon,
               label: &'static str,
               kbd: &'static str,
               count: usize,
               lens: Lens| {
        let on = s.lens == lens;
        let mut r = row()
            .key(key)
            .role("tab")
            .label(label)
            .checked(on)
            .h(32.0)
            .px(10.0)
            .gap(6.0)
            .center_y()
            .cursor(Cursor::Pointer)
            .border_sides(
                [0.0, 0.0, 2.0, 0.0],
                if on {
                    k.c.text_accent
                } else {
                    Color::TRANSPARENT
                },
            )
            .child(glyph(
                i,
                14.0,
                if on { k.c.icon_base } else { k.c.icon_muted },
            ))
            .child(text(label).font(k.ty.ui_medium).color(if on {
                k.c.text_base
            } else {
                k.c.text_muted
            }));
        if count > 0 {
            r = r.child(
                text(count.to_string())
                    .font(k.ty.text_xsmall)
                    .color(k.c.text_faint),
            );
        }
        let key_cap = row()
            .h(16.0)
            .px(4.0)
            .center()
            .radius(3.0)
            .border(1.0, k.c.border_weak)
            .child(text(kbd).font(k.ty.text_xsmall).color(k.c.text_faint));
        r.child(key_cap)
            .help(format!("{label} — key {kbd}"))
            .on_press(move |s: &mut Hooked| s.lens = lens)
    };
    row()
        .key("lenses")
        .w_full()
        .px(14.0)
        .gap(4.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_weak)
        .child(tab(
            "lens-chat",
            &icons::CONVERSE,
            "Converse",
            "1",
            d.messages.len(),
            Lens::Converse,
        ))
        .child(tab(
            "lens-review",
            &icons::SHIP,
            "Review",
            "3",
            d.changes.len(),
            Lens::Review,
        ))
        .children(
            d.session
                .remote
                .is_none()
                .then(|| tab("lens-mcp", &icons::PLUG, "MCP", "4", 0, Lens::Mcp)),
        )
        .children(
            s.lens_on(Lens::Trace)
                .then(|| tab("lens-trace", &icons::ACTIVITY, "Trace", "5", 0, Lens::Trace)),
        )
        // Only once the session has produced one: most never do.
        .children({
            let n = s.session_artifacts().len();
            (s.lens_on(Lens::Artifacts) && n > 0).then(|| {
                tab(
                    "lens-artifacts",
                    &icons::IMAGE,
                    "Artifacts",
                    "6",
                    n,
                    Lens::Artifacts,
                )
            })
        })
        // Same: only once the session created a universal artifact.
        .children({
            let n = s.session_universal_artifacts().len();
            (s.lens_on(Lens::UniversalArtifacts) && n > 0).then(|| {
                tab(
                    "lens-universal-artifacts",
                    &icons::SPARKLE,
                    "Universal",
                    "7",
                    n,
                    Lens::UniversalArtifacts,
                )
            })
        })
}

pub(super) fn hash_of(v: impl Hash) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    v.hash(&mut h);
    h.finish()
}

fn converse(s: &Hooked, d: &Detail, k: &Kit, layer: &mut Vec<El>) -> El {
    let agent_owned = fmt::agent_label(d.session.provider.as_deref());
    let agent = agent_owned.as_str();
    let n = d.messages.len();
    let start = n.saturating_sub(s.visible);
    let mut chat = col()
        .key("chat")
        .w_full()
        .px(get(&CHAT_PAD_X))
        .py(get(&CHAT_PAD_Y))
        .gap(get(&CHAT_MESSAGE_GAP));
    if start > 0 {
        chat = chat.child(
            Button::new(format!("Show earlier messages · {start} hidden"))
                .icon(&icons::ARROW_UP)
                .variant(ButtonVariant::GhostMuted)
                .on_press(|s: &mut Hooked| s.show_earlier())
                .build(k)
                .key("show-earlier"),
        );
    }
    if n == 0 && s.queued.is_empty() {
        chat = chat.child(
            text("Empty conversation.")
                .font(k.ty.body)
                .color(k.c.text_faint)
                .key("chat-empty"),
        );
    }
    let busy = d.session.state == "working" || s.live.as_ref().is_some_and(|l| l.busy);
    for (i, m) in d.messages.iter().enumerate().skip(start) {
        let steps = Steps::of(m, i + 1 == n, busy);
        let version = bubble_version(s, &d.session.id, m, k, steps);
        chat = chat.child(memo(format!("msg-{}-{i}", d.session.id), version, || {
            bubble(s, &d.session.id, m, k, i, steps)
                .on_layout_tx(move |s: &mut Hooked, r, tx| s.chat_row_moved(i, r, tx))
        }));
    }
    for (i, q) in s.queued.iter().enumerate() {
        chat = chat.child(
            lane(
                true,
                col()
                    .gap(6.0)
                    .padding(get(&BUBBLE_PAD))
                    .corners(bubble_corners(true))
                    .fill(k.c.warning.bg)
                    .border(1.0, k.c.warning.fg)
                    .border_dash(4.0, 3.0)
                    .child(who(k, true, "queued", agent, k.c.text_muted))
                    .child(text(q.clone()).font(k.ty.body).color(k.c.text_base).wrap()),
            )
            .key(format!("queued-{i}")),
        );
    }
    if let Some(lead) = d.pending_lead_in.as_ref().filter(|t| !t.trim().is_empty()) {
        chat = chat.child(
            lane(
                false,
                assistant_skin(col().gap(6.0), k)
                    .border_dash(4.0, 3.0)
                    .child(who(k, false, "live stream", agent, k.c.text_muted))
                    .child(super::md(lead.clone()).streaming(true).build(k)),
            )
            .key("leadin"),
        );
    } else if let Some(l) = s
        .live
        .as_ref()
        .filter(|l| !l.text.is_empty() || !l.thinking.is_empty())
    {
        let mut b = assistant_skin(col().gap(6.0), k)
            .border(1.0, k.c.border_focus.alpha(0.6))
            .child(who(k, false, "live", agent, k.c.text_muted));
        if !l.thinking.is_empty() {
            b = b.child(
                text(fmt::first_line(&l.thinking, 400))
                    .font(k.ty.text_small)
                    .color(k.c.text_faint)
                    .wrap(),
            );
        }
        if !l.text.is_empty() {
            b = b.child(super::md(l.text.clone()).streaming(true).build(k));
        }
        chat = chat.child(lane(false, b).key("streaming"));
    }
    if busy {
        let verb = s
            .live
            .as_ref()
            .and_then(|l| l.tool.clone())
            .or_else(|| d.session.activity.clone())
            .unwrap_or_else(|| "Working".into());
        let elapsed = s.working_since.map(|t| {
            let sec = ((s.now - t) / 1000).max(0);
            if sec < 60 {
                format!("{sec}s")
            } else {
                format!("{}m{}s", sec / 60, sec % 60)
            }
        });
        let mut w = row()
            .key("working-live")
            .gap(8.0)
            .center_y()
            .child(Spinner::new().build(k))
            .child(
                text(format!("{verb}…"))
                    .font(k.ty.ui_medium)
                    .color(k.c.text_muted),
            );
        if let Some(e) = elapsed {
            w = w.child(text(format!("· {e}")).font(k.ty.ui).color(k.c.text_faint));
        }
        chat = chat.child(w);
    }
    let chat = chat
        .on_selection_change(|s: &mut Hooked, change, tx| s.reply_selection_changed(change, tx))
        .on_layout_tx(|s: &mut Hooked, r, tx| s.chat_moved(0, r[1] + r[3], tx));
    let scroller = col()
        .key("transcript")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: true })
        // Turns that land while the reader is scrolled up take the oldest messages drawn out
        // of the window above: without the anchor, what is being read would slide away.
        .scroll_anchor()
        .scroll_edge_fade(12.0)
        .child(chat)
        .on_layout_tx(|s: &mut Hooked, r, tx| {
            s.chat_view_top = r[1];
            s.chat_moved(1, r[1] + r[3], tx)
        });
    let mut pane = col().key("transcript-pane").w_full().grow(1.0).min_h(0.0).child(scroller);
    if s.chat_up {
        // Only there while the conversation is scrolled away from its end.
        pane = pane.child(
            IconButton::new(&icons::ARROW_DOWN)
                .variant(IconButtonVariant::Neutral)
                .label("Back to the latest message")
                .help("Back to the latest message")
                .on_press_tx(|_: &mut Hooked, tx| tx.scroll_to_bottom("transcript"))
                .build(k)
                .key("to-latest")
                .pin(None, None, Some(18.0), Some(14.0)),
        );
    }
    let mut out = col().key("converse").w_full().h_full().child(pane);
    if let Some(q) = d.pending_question.as_ref() {
        out = out.child(question(s, q, k));
    }
    if let Some(p) = d.pending_plan.as_ref() {
        out = out.child(plan(s, p, k));
    }
    if d.session.live {
        out = out.child(composer(s, d, k, busy, layer));
    } else {
        if s.ac.is_some() {
            out = out.child(row().w_full().px(20.0).child(autocomplete(s, k)));
        }
        out = out.child(
            row()
                .key("resume-bar")
                .w_full()
                .px(20.0)
                .py(12.0)
                .gap(10.0)
                .center_y()
                .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_weak)
                .child(text("This session is not running. Send a message to resume it, or press Resume.").font(k.ty.ui).color(k.c.text_muted).grow(1.0))
                .child(composer_field(s, k, "Message to resume with…"))
                .child(send_button(s, k)),
        );
    }
    out
}

/// The "Comment" button floating over the passage selected in a reply, `None` while that
/// passage is scrolled out of the conversation (`transcript`, its viewport). `rects` are the
/// selection's line boxes, in window points.
pub(super) fn comment_button(k: &Kit, rects: &[[f32; 4]], transcript: [f32; 4]) -> Option<El> {
    const H: f32 = 26.0;
    const GAP: f32 = 6.0;
    let [x, y, w, _] = *rects.first()?;
    let [tx, ty, tw, th] = transcript;
    if y < ty || y > ty + th {
        return None;
    }
    // Above the first line; below it when that would cover the header.
    let top = if y - H - GAP >= ty {
        y - H - GAP
    } else {
        y + rects[0][3] + GAP
    };
    let left = (x + w / 2.0 - 48.0).clamp(tx, (tx + tw - 96.0).max(tx));
    Some(
        row()
            .key("reply-comment")
            .absolute(left, top)
            // A press must leave the selection alone: it is what the button quotes.
            .keeps_text_selection()
            .radius(k.radius.md)
            .box_shadows(&k.elevation.overlay)
            .child(
                Button::new("Comment")
                    .icon(&icons::CONVERSE)
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .help("Quote this passage in your reply")
                    .on_press_tx(|s: &mut Hooked, tx| s.comment_on_reply(tx))
                    .build(k),
            ),
    )
}

fn bubble_corners(user: bool) -> [f32; 4] {
    let (r, tail) = (get(&BUBBLE_RADIUS), get(&BUBBLE_TAIL_RADIUS));
    if user {
        [r, r, tail, r]
    } else {
        [r, r, r, tail]
    }
}

fn lane(user: bool, bubble: El) -> El {
    let gutter = el().w_frac((100.0 - get(&BUBBLE_MAX_W_PCT)) / 100.0);
    let bubble = bubble.shrink();
    if user {
        row().w_full().justify_end().child(gutter).child(bubble)
    } else {
        row().w_full().child(bubble).child(gutter)
    }
}

fn on_accent(k: &Kit) -> Kit {
    let mut k = k.clone();
    let ink = k.c.text_contrast;
    k.c.text_base = ink;
    k.c.icon_base = ink;
    k.c.text_muted = ink.alpha(0.85);
    k.c.icon_muted = ink.alpha(0.85);
    k.c.text_faint = ink.alpha(0.7);
    k.c.icon_faint = ink.alpha(0.7);
    k.c.layer_02 = ink.alpha(0.16);
    k
}

fn assistant_skin(b: El, k: &Kit) -> El {
    b.padding(get(&BUBBLE_PAD))
        .corners(bubble_corners(false))
        .fill(k.c.surface_raised)
        .border(1.0, k.c.border_weak)
}

fn who(k: &Kit, user: bool, extra: &str, agent: &str, ink: Color) -> El {
    let mut r = row()
        .gap(6.0)
        .center_y()
        .child(glyph(
            if user { &icons::USER } else { &icons::BOT },
            13.0,
            ink,
        ))
        .child(
            text(if user {
                "You".to_string()
            } else {
                agent.to_string()
            })
            .font(k.ty.text_small_medium)
            .color(ink),
        );
    if !extra.is_empty() {
        r = r.child(
            text(extra.to_string())
                .font(k.ty.text_xsmall)
                .color(ink.alpha(0.75)),
        );
    }
    r
}

/// What a bubble draws from beyond the message itself: it is only rebuilt when this changes.
pub(super) fn bubble_version(s: &Hooked, session: &str, m: &Message, k: &Kit, steps: Steps) -> u64 {
    let open_ids: Vec<String> = m
        .render_parts()
        .into_iter()
        .filter_map(|p| if let Part::Tool(t) = p { t.id } else { None })
        .filter(|id| s.tools_open.contains(id))
        .chain(
            m.render_parts()
                .into_iter()
                .enumerate()
                .filter(|(_, p)| matches!(p, Part::Thinking(_)))
                .map(|(pi, _)| thinking_id(m, pi))
                .filter(|id| s.tools_open.contains(id)),
        )
        .collect();
    let tall_ids: Vec<String> = m
        .render_parts()
        .into_iter()
        .filter_map(|p| if let Part::Tool(t) = p { t.id } else { None })
        .filter(|id| diff_is_tall(s, id))
        .collect();
    let pictures: Vec<bool> = message_media(m)
        .iter()
        .map(|p| {
            s.media
                .get(p)
                .and_then(Option::as_ref)
                .is_some_and(rune::Image::is_ready)
        })
        .collect();
    let full = m
        .fork_uuid
        .as_ref()
        .and_then(|u| s.full_texts.get(u))
        .map(Option::is_some);
    let pty = (m.role == "user")
        .then(|| crate::terminal::pty_fence(&m.text))
        .flatten()
        .map(|f| match s.ptys.terms.iter().find(|t| t.id == f.id) {
            Some(t) => {
                let me = crate::terminal::TermFocus::Pty(f.id.clone());
                let focused = s.term_focus.as_ref() == Some(&me);
                let sel = s
                    .term
                    .sel
                    .filter(|_| s.term.sel_owner.as_ref() == Some(&me));
                (
                    1u8,
                    t.exited,
                    t.vt.lines
                        .iter()
                        .map(|l| l.version)
                        .fold(0u64, u64::wrapping_add),
                    t.vt.cursor.map(|c| (c.x, c.y)),
                    t.vt.size(),
                    sel.map(|s| (s.anchor, s.head)),
                    focused.then(|| (crate::terminal::blink_on(), s.term.preedit.clone())),
                    (t.vt.viewport_top(), t.vt.image_generation()),
                )
            }
            None => (
                u8::from(s.ptys.dead.contains(&f.id)) + 2,
                false,
                0,
                None,
                (0, 0),
                None,
                None,
                (0, 0),
            ),
        });
    let media: Vec<_> = m
        .render_parts()
        .into_iter()
        .filter_map(|p| if let Part::Tool(t) = p { t.show } else { None })
        .filter(|show| show["kind"] == "video" || show["kind"] == "audio")
        .flat_map(|show| {
            ["path", "compare"].map(|f| show[f].as_str().and_then(|p| s.players.look(p)))
        })
        .collect();
    // Its code blocks' Runs (button state, output pane), looked up as `bubble` does.
    let runs: Vec<_> = m
        .render_parts()
        .into_iter()
        .filter_map(|p| match p {
            Part::Text(t) if m.role != "user" => Some(s.code_runs_in(session, &t)),
            _ => None,
        })
        .collect();
    hash_of((
        // The View buttons of Grafana queries come and go with their extension.
        (&m.text, runs, s.extension_on("grafana")),
        pty,
        media,
        full,
        pictures,
        m.tools.len(),
        m.ts.as_deref(),
        k.dark,
        s.all_tools_open,
        (
            open_ids,
            steps,
            s.tools_open.contains(&steps_id(m, &m.render_parts())),
        ),
        tall_ids,
        crate::knobs::generation(),
    ))
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Steps {
    Flat,
    Folded,
    Live,
}

impl Steps {
    pub(super) fn of(m: &Message, last: bool, busy: bool) -> Self {
        if m.role == "assistant" && last && busy {
            Steps::Live
        } else {
            Steps::Folded
        }
    }
}

fn is_step(p: &Part) -> bool {
    match p {
        Part::Text(_) => false,
        Part::Thinking(_) => true,
        Part::Tool(t) => t.show.is_none() && t.send.is_none(),
    }
}

/// Media and files shown to the user stay out; folding a single row is pointless.
fn folded_parts(parts: &[Part], steps: Steps) -> Vec<usize> {
    let Some(last) = parts.iter().rposition(is_step) else {
        return Vec::new();
    };
    let end = match steps {
        Steps::Flat => return Vec::new(),
        Steps::Folded => last + 1,
        Steps::Live => last,
    };
    let hidden: Vec<usize> = (0..end)
        .filter(|&i| !matches!(&parts[i], Part::Tool(t) if t.show.is_some() || t.send.is_some()))
        .collect();
    if hidden.len() < 2 { Vec::new() } else { hidden }
}

/// Keyed on the turn's first tool call: the fork point and timestamp move as the turn grows.
fn steps_id(m: &Message, parts: &[Part]) -> String {
    match parts.iter().find_map(|p| match p {
        Part::Tool(t) => t.id.as_deref(),
        _ => None,
    }) {
        Some(id) => format!("steps:{id}"),
        None => format!("steps:{}", thinking_id(m, 0)),
    }
}

fn steps_summary(parts: &[Part], hidden: &[usize]) -> (String, String) {
    let mut names: Vec<&str> = Vec::new();
    let (mut calls, mut thoughts) = (0, 0);
    for p in hidden.iter().map(|&i| &parts[i]) {
        match p {
            Part::Tool(t) => {
                calls += 1;
                if !names.contains(&t.name.as_str()) {
                    names.push(&t.name);
                }
            }
            Part::Thinking(_) => thoughts += 1,
            Part::Text(_) => {}
        }
    }
    let plural = |n: usize, one: &str| format!("{n} {one}{}", if n == 1 { "" } else { "s" });
    let label = match (calls, thoughts) {
        (c, 0) => plural(c, "tool call"),
        (0, t) => plural(t, "thought"),
        (c, t) => format!("{} · {}", plural(c, "tool call"), plural(t, "thought")),
    };
    (label, names.join(", "))
}

fn steps_row(k: &Kit, id: String, open: bool, summary: (String, String), key: String) -> El {
    let (label, peek) = summary;
    k.interactive(
        row()
            .key(key)
            .role("button")
            .label(label.clone())
            .expanded(open)
            .w_full()
            .h(28.0)
            .px(8.0)
            .gap(8.0)
            .center_y()
            .radius(k.radius.md)
            .border(1.0, k.c.border_weak)
            .cursor(Cursor::Pointer)
            .child(glyph(
                if open {
                    &icons::CHEVRON_DOWN
                } else {
                    &icons::CHEVRON_RIGHT
                },
                12.0,
                k.c.icon_faint,
            ))
            .child(glyph(&icons::TOOL, 12.0, k.c.icon_faint))
            .child(
                text(label)
                    .font(k.ty.text_small_medium)
                    .color(k.c.text_muted),
            )
            .child(
                text(peek)
                    .font(k.ty.text_small)
                    .color(k.c.text_faint)
                    .truncate()
                    .grow(1.0)
                    .min_w(0.0),
            ),
    )
    .help(if open {
        "Fold the steps"
    } else {
        "Show every step"
    })
    .on_press(move |s: &mut Hooked| {
        if !s.tools_open.remove(&id) {
            s.tools_open.insert(id.clone());
        }
    })
}

pub(super) fn bubble(
    s: &Hooked,
    session: &str,
    m: &Message,
    k: &Kit,
    i: usize,
    steps: Steps,
) -> El {
    let user = m.role == "user";
    if user && let Some(f) = crate::terminal::pty_fence(&m.text) {
        return row()
            .w_full()
            .justify_end()
            .child(super::terminal::pty_block(s, k, &f).w_frac(0.85));
    }
    if m.role == "system" {
        return row().w_full().justify_center().child(
            text(fmt::first_line(&m.text, 160))
                .font(k.ty.text_xsmall)
                .color(k.c.text_faint),
        );
    }
    let ts =
        m.ts.as_deref()
            .map(|t| fmt::ago_short(Some(t), s.now))
            .unwrap_or_default();
    let uk = user.then(|| on_accent(k));
    let ck = uk.as_ref().unwrap_or(k);
    let ink = ck.c.text_muted;
    let agent_owned = fmt::agent_label(s.provider_of(session));
    let agent = agent_owned.as_str();
    let mut head = row().w_full().gap(8.0).center_y().child(who(
        k,
        user,
        if m.auto { "auto" } else { &ts },
        agent,
        ink,
    ));
    if let Some(uuid) = m.fork_uuid.clone() {
        let opts = uuid.clone();
        head = head
            .child(el().grow(1.0))
            .child(
                Button::new("Fork")
                    .icon(&icons::FORK)
                    .variant(ButtonVariant::GhostFaint)
                    .control_size(ControlSize::Small)
                    .help("Fork here without a message: an independent branch waiting for you")
                    .on_press(move |s: &mut Hooked| s.fork_at(uuid.clone()))
                    .build(ck),
            )
            .child(
                IconButton::new(&icons::CHEVRON_DOWN)
                    .variant(IconButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .label("Fork options")
                    .help("Fork options (model, effort, mode, a first message)")
                    .on_press(move |s: &mut Hooked| s.fork_options(opts.clone()))
                    .build(ck),
            );
    }
    let mut b = col().gap(get(&BUBBLE_GAP)).child(head);
    let full = m
        .fork_uuid
        .as_ref()
        .and_then(|u| s.full_texts.get(u))
        .cloned();
    let parts = m.render_parts();
    let hidden = folded_parts(&parts, steps);
    let steps_key = steps_id(m, &parts);
    let steps_open = s.all_tools_open || s.tools_open.contains(&steps_key);
    let mut summary = (!hidden.is_empty()).then(|| steps_summary(&parts, &hidden));
    for (pi, p) in parts.into_iter().enumerate() {
        if hidden.first() == Some(&pi)
            && let Some(sum) = summary.take()
        {
            b = b.child(steps_row(
                k,
                steps_key.clone(),
                steps_open,
                sum,
                format!("steps-{i}"),
            ));
        }
        if !steps_open && hidden.contains(&pi) {
            continue;
        }
        let p = match (p, &full) {
            (Part::Text(_), Some(Some(t))) if user => Part::Text(t.clone()),
            (p, _) => p,
        };
        b = b.child(match p {
            Part::Text(t) if user => {
                let (images, rest) = crate::api::split_message_images(&t);
                let mut c = col().w_full().gap(8.0).key(format!("t-{i}-{pi}"));
                if !images.is_empty() {
                    c = c.child(
                        row()
                            .gap(8.0)
                            .flex_wrap()
                            .children(images.iter().map(|p| picture(s, k, p, 220.0, 160.0))),
                    );
                }
                if !rest.is_empty() {
                    c = c.child(
                        text(rest)
                            .font(k.ty.body)
                            .color(k.c.text_contrast)
                            .wrap()
                            .selectable(true),
                    );
                }
                c
            }
            Part::Text(t) => {
                let runs = s.code_runs_in(session, &t);
                super::md_code(
                    t,
                    k,
                    Some(session.to_string()),
                    runs,
                    s.extension_on("grafana"),
                )
                .selectable(true)
                .build(k)
                .key(format!("md-{i}-{pi}"))
            }
            Part::Thinking(t) => {
                thinking_block(s, &t, k, thinking_id(m, pi), format!("think-{i}-{pi}"))
            }
            Part::Tool(t) => tool_chip(s, session, &t, k, format!("tool-{i}-{pi}")),
        });
    }
    if user
        && m.truncated
        && !matches!(full, Some(Some(_)))
        && let Some(uuid) = m.fork_uuid.clone()
    {
        let session = session.to_string();
        b = b.child(
            Button::new(if full.is_some() {
                "Loading…"
            } else {
                "Show the full message"
            })
            .icon(&icons::CHEVRON_DOWN)
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut Hooked| s.load_full_text(session.clone(), uuid.clone()))
            .build(ck),
        );
    }
    let b = if user {
        b.padding(get(&BUBBLE_PAD))
            .corners(bubble_corners(true))
            .fill(if m.auto { k.c.info.fg } else { k.c.bg_accent })
    } else {
        assistant_skin(b, k)
    };
    lane(user, b)
}

/// Open/closed state of a thinking block lives in `tools_open`, under an id stable across
/// refetches (the message's fork point, else its timestamp, plus the part's position).
fn thinking_id(m: &Message, pi: usize) -> String {
    let base = m.fork_uuid.as_deref().or(m.ts.as_deref()).unwrap_or("");
    format!("think:{base}:{pi}")
}

/// Model reasoning, folded by default to one muted line with a peek at its first sentence;
/// a click unfolds the whole text. Kept for every turn, unlike the live stream's.
fn thinking_block(s: &Hooked, t: &str, k: &Kit, id: String, key: String) -> El {
    let open = s.tools_open.contains(&id);
    let head = k
        .interactive(
            row()
                .key(format!("{key}-head"))
                .role("button")
                .label("Thinking")
                .expanded(open)
                .w_full()
                .h(24.0)
                .px(4.0)
                .gap(6.0)
                .center_y()
                .radius(k.radius.sm)
                .cursor(Cursor::Pointer)
                .child(glyph(
                    if open {
                        &icons::CHEVRON_DOWN
                    } else {
                        &icons::CHEVRON_RIGHT
                    },
                    12.0,
                    k.c.icon_faint,
                ))
                .child(glyph(&icons::BRAIN, 12.0, k.c.icon_faint))
                .child(
                    text("Thinking")
                        .font(k.ty.text_small_medium)
                        .color(k.c.text_muted),
                )
                .child(
                    text(if open {
                        String::new()
                    } else {
                        fmt::first_line(t, 200)
                    })
                    .font(k.ty.text_small)
                    .color(k.c.text_faint)
                    .truncate()
                    .grow(1.0)
                    .min_w(0.0),
                ),
        )
        .on_press(move |s: &mut Hooked| {
            if !s.tools_open.remove(&id) {
                s.tools_open.insert(id.clone());
            }
        });
    let mut c = col().key(key).w_full().gap(4.0).child(head);
    if open {
        c = c.child(
            text(t.to_string())
                .font(k.ty.text_small)
                .color(k.c.text_faint)
                .wrap()
                .selectable(true)
                .px(8.0),
        );
    }
    c
}

fn message_media(m: &Message) -> Vec<String> {
    let mut out = if m.role == "user" {
        crate::api::split_message_images(&m.text).0
    } else {
        Vec::new()
    };
    for p in m.render_parts() {
        if let Part::Tool(t) = p {
            out.extend(crate::api::tool_media(&t));
        }
    }
    out
}

fn file_name(p: &str) -> String {
    p.rsplit('/').next().unwrap_or(p).to_string()
}

pub(super) fn picture(s: &Hooked, k: &Kit, path: &str, max_w: f32, max_h: f32) -> El {
    let img = s.media.get(path).and_then(Option::as_ref);
    let fitted = img.and_then(|i| i.size()).map(|[w, h]| {
        let (w, h) = (w.max(1) as f32 / 2.0, h.max(1) as f32 / 2.0);
        let scale = (max_w / w).min(max_h / h).min(1.0);
        (w * scale, h * scale)
    });
    let name = file_name(path);
    let tile = match (img, fitted) {
        (Some(img), Some((w, h))) => el().size(w, h).pixels(img.pixels()),
        _ => col()
            .size(max_w.min(180.0), max_h.min(110.0))
            .gap(6.0)
            .center()
            .fill(k.c.layer_02)
            .child(glyph(&icons::IMAGE, 18.0, k.c.icon_faint))
            .child(
                text(if img.is_none() && s.media.contains_key(path) {
                    "loading…".to_string()
                } else {
                    name.clone()
                })
                .font(k.ty.text_xsmall)
                .color(k.c.text_faint)
                .truncate(),
            ),
    };
    k.interactive(
        tile.key(format!("pic-{path}"))
            .role("link")
            .label(name.clone())
            .help(format!("{name} · click to enlarge"))
            .radius(k.radius.md)
            .clip_rounded(k.radius.md)
            .border(1.0, k.c.border_weak)
            .cursor(Cursor::Pointer),
    )
    .on_press({
        let path = path.to_string();
        move |s: &mut Hooked| s.open_image(vec![path.clone()], 0)
    })
}

fn sent_files(s: &Hooked, k: &Kit, send: &serde_json::Value) -> El {
    let mut c = col().w_full().gap(6.0).px(10.0).pb(10.0);
    if let Some(cap) = send["caption"].as_str().filter(|c| !c.is_empty()) {
        c = c.child(
            text(cap.to_string())
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .wrap(),
        );
    }
    let files = send["files"].as_array().cloned().unwrap_or_default();
    let mut pics = row().gap(8.0).flex_wrap();
    let mut others = row().gap(6.0).flex_wrap();
    for f in &files {
        let Some(p) = f["path"].as_str() else {
            continue;
        };
        if f["kind"] == "image" {
            pics = pics.child(picture(s, k, p, 320.0, 220.0));
        } else {
            let url = format!("file://{p}");
            others = others.child(
                k.interactive(
                    row()
                        .key(format!("file-{p}"))
                        .role("link")
                        .h(24.0)
                        .px(8.0)
                        .gap(5.0)
                        .center_y()
                        .radius(k.radius.sm)
                        .border(1.0, k.c.border_weak)
                        .cursor(Cursor::Pointer)
                        .help(p.to_string())
                        .child(glyph(&icons::LINK, 12.0, k.c.icon_muted))
                        .child(
                            text(file_name(p))
                                .font(k.ty.text_small)
                                .color(k.c.text_base),
                        ),
                )
                .on_press_tx(move |_: &mut Hooked, tx| {
                    let _ = tx.open_url(&url);
                }),
            );
        }
    }
    c.child(pics).child(others)
}

/// A clip played in place: the video itself (or a strip for audio), play / pause, a bar to seek,
/// the time, sound for video, and the system player as a fallback.
fn media_player(s: &Hooked, k: &Kit, path: &str, audio: bool, label: Option<&str>) -> El {
    let p = s.players.get(path, audio);
    let (time, dur) = (p.time(), p.duration());
    let frac = dur.filter(|d| *d > 0.0).map_or(0.0, |d| (time / d) as f32);
    let playing = p.is_playing();
    let key = path.to_string();
    let mut c = col().key(format!("media-{path}")).gap(6.0);
    if let Some(l) = label {
        c = c.child(
            text(l.to_string())
                .font(k.ty.text_xsmall_medium)
                .color(k.c.text_faint),
        );
    }
    if !audio {
        let (nw, nh) = p.natural_size().unwrap_or((16, 9));
        let mut w = 520.0f32;
        let mut h = w * nh as f32 / nw.max(1) as f32;
        if h > 380.0 {
            w *= 380.0 / h;
            h = 380.0;
        }
        let k2 = key.clone();
        c = c.child(
            k.interactive(
                el().w(w)
                    .h(h)
                    .radius(k.radius.md)
                    .clip_rounded(k.radius.md)
                    .fill(Color::BLACK)
                    .cursor(Cursor::Pointer)
                    .video(&p, rune::SurfaceFit::Fit),
            )
            .on_press(move |s: &mut Hooked| s.toggle_play(&k2)),
        );
    }
    let (kp, ks, km, ko) = (key.clone(), key.clone(), key.clone(), key.clone());
    let bar = el()
        .grow(1.0)
        .min_w(80.0)
        .h(16.0)
        .cursor(Cursor::Pointer)
        .on_drag(move |s: &mut Hooked, d: &mut rune::Drag, _| {
            if d.w > 0.0 {
                s.seek_media(&ks, d.x / d.w);
            }
        })
        .child(
            el().absolute(0.0, 6.0)
                .w_full()
                .h(4.0)
                .radius(2.0)
                .fill(k.c.layer_03)
                .child(
                    el().w_frac(frac.clamp(0.0, 1.0))
                        .h(4.0)
                        .radius(2.0)
                        .fill(k.c.text_accent),
                ),
        );
    let mut controls = row()
        .w(if audio { 420.0 } else { 520.0 })
        .gap(8.0)
        .center_y()
        .child(
            rune_kit::IconButton::new(if playing { &icons::PAUSE } else { &icons::PLAY })
                .label(if playing { "Pause" } else { "Play" })
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut Hooked| s.toggle_play(&kp))
                .build(k),
        );
    if audio {
        controls = controls.child(glyph(&icons::MUSIC, 13.0, k.c.icon_muted));
    }
    controls = controls.child(bar).child(
        text(format!(
            "{} / {}",
            crate::media::clock(time),
            dur.map_or("–:––".to_string(), crate::media::clock)
        ))
        .font(k.ty.text_xsmall)
        .color(k.c.text_faint),
    );
    if !audio {
        controls = controls.child(
            rune_kit::IconButton::new(if p.muted() {
                &icons::MUTED
            } else {
                &icons::VOLUME
            })
            .label(if p.muted() { "Sound on" } else { "Mute" })
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut Hooked| s.toggle_mute(&km))
            .build(k),
        );
    }
    let url = format!("file://{ko}");
    controls = controls.child(
        rune_kit::IconButton::new(&icons::LINK)
            .label("Open in the system player")
            .control_size(ControlSize::Small)
            .on_press_tx(move |_: &mut Hooked, tx| {
                let _ = tx.open_url(&url);
            })
            .build(k),
    );
    c = c.child(controls);
    if let Some(e) = crate::media::failed(&p) {
        c = c.child(
            text(format!("{}: {e}", file_name(path)))
                .font(k.ty.text_xsmall)
                .color(k.c.danger.fg)
                .wrap(),
        );
    }
    c
}

fn show_work(s: &Hooked, k: &Kit, show: &serde_json::Value) -> El {
    let str_of = |key: &str| show[key].as_str().unwrap_or("").to_string();
    let title = Some(str_of("title"))
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| str_of("name"));
    let mut head = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(glyph(&icons::IMAGE, 13.0, k.c.icon_muted))
        .child(
            text(title)
                .font(k.ty.text_small_medium)
                .color(k.c.text_base)
                .truncate()
                .grow(1.0)
                .min_w(0.0),
        );
    let page = str_of("url");
    if !page.is_empty() {
        head = head.child(
            Button::new("Open page")
                .icon(&icons::LINK)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press_tx(move |_: &mut Hooked, tx| {
                    let _ = tx.open_url(&page);
                })
                .build(k),
        );
    }
    let mut c = col().w_full().gap(8.0).px(10.0).pb(10.0).child(head);
    let path = str_of("path");
    let before = str_of("compare");
    let timed = show["kind"] != "image";
    if timed {
        let audio = show["kind"] == "audio";
        if before.is_empty() {
            c = c.child(media_player(s, k, &path, audio, None));
        } else {
            c = c.child(
                row()
                    .gap(10.0)
                    .items_start()
                    .flex_wrap()
                    .child(media_player(s, k, &before, audio, Some("Before")))
                    .child(media_player(s, k, &path, audio, Some("After"))),
            );
        }
    }
    let figure = |label: &str, p: &str, w: f32| {
        col()
            .gap(4.0)
            .child(
                text(label.to_string())
                    .font(k.ty.text_xsmall_medium)
                    .color(k.c.text_faint),
            )
            .child(picture(s, k, p, w, 360.0))
    };
    c = c.child(if timed {
        el()
    } else if before.is_empty() {
        picture(s, k, &path, 640.0, 420.0)
    } else {
        row()
            .gap(10.0)
            .child(figure("Before", &before, 320.0))
            .child(figure("After", &path, 320.0))
    });
    let at = |v: &serde_json::Value| {
        v["at"]
            .as_f64()
            .filter(|_| timed)
            .map(|t| format!("{}:{:02} ", t as u64 / 60, t as u64 % 60))
            .unwrap_or_default()
    };
    for ch in show["changes"].as_array().into_iter().flatten() {
        let mut line = text(format!(
            "• {}{}",
            at(ch),
            ch["title"].as_str().unwrap_or("")
        ))
        .font(k.ty.text_small_medium)
        .color(k.c.text_base)
        .wrap();
        if let Some(detail) = ch["detail"].as_str().filter(|d| !d.is_empty()) {
            line = text(format!(
                "• {}{} — {detail}",
                at(ch),
                ch["title"].as_str().unwrap_or("")
            ))
            .font(k.ty.text_small)
            .color(k.c.text_base)
            .wrap();
        }
        c = c.child(line);
    }
    let checks: Vec<&serde_json::Value> = show["checks"].as_array().into_iter().flatten().collect();
    if !checks.is_empty() {
        c = c.child(
            row()
                .gap(6.0)
                .flex_wrap()
                .children(checks.into_iter().map(|ch| {
                    let ok = ch["ok"].as_bool().unwrap_or(false);
                    let (fg, bg) = if ok {
                        (k.c.success.fg, k.c.success.bg)
                    } else {
                        (k.c.danger.fg, k.c.danger.bg)
                    };
                    pill(
                        k,
                        format!(
                            "{} {}",
                            if ok { "✓" } else { "✗" },
                            ch["name"].as_str().unwrap_or("")
                        ),
                        fg,
                        bg,
                    )
                })),
        );
    }
    c
}

const BIG_DIFF: usize = 12;

fn diff_lines(diff: &serde_json::Value) -> usize {
    let n = |v: &serde_json::Value| v.as_str().map_or(0, |s| s.lines().count().max(1));
    diff["ops"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|o| n(&o["old"]).max(n(&o["new"])).max(n(&o["content"])))
        .sum()
}

/// A line of an inline diff: its code in the language's colours, with the words that changed
/// from the line it replaces (or that replaces it) on a stronger tint.
fn code_text(k: &Kit, lang: Option<&str>, l: &rune_kit::diff::Line) -> El {
    use rune_kit::diff::LineKind;
    if l.text.is_empty() {
        return text(" ");
    }
    let theme = rune_kit::syntax::SyntaxTheme::from_kit(k);
    let syntax = theme.spans(&rune_kit::syntax::highlight(lang, &l.text), 0);
    if l.changes.is_empty() {
        return text(l.text.clone()).spans(syntax);
    }
    let word = match l.kind {
        LineKind::Removed => k.c.danger.icon,
        _ => k.c.success.icon,
    }
    .alpha(0.3);
    let mut cuts: Vec<usize> = vec![0, l.text.len()];
    cuts.extend(
        syntax
            .iter()
            .flat_map(|s| [s.start as usize, s.end as usize]),
    );
    cuts.extend(l.changes.iter().flat_map(|r| [r.start, r.end]));
    cuts.sort_unstable();
    cuts.dedup();
    let spans: Vec<rune::Span> = cuts
        .windows(2)
        .filter_map(|w| {
            let (a, b) = (w[0], w[1]);
            let color = syntax
                .iter()
                .find(|s| s.start as usize <= a && b <= s.end as usize)
                .and_then(|s| s.color);
            let changed = l.changes.iter().any(|r| r.start <= a && b <= r.end);
            if color.is_none() && !changed {
                return None;
            }
            let mut sp = rune::Span::new(a, b);
            sp.color = color;
            sp.bg = changed.then_some(word);
            Some(sp)
        })
        .collect();
    text(l.text.clone()).spans(spans)
}

/// The line number of an inline diff's row, right against its sign.
fn line_no(k: &Kit, n: Option<u32>) -> El {
    row().w(30.0).justify_end().child(
        text(n.map(|n| n.to_string()).unwrap_or_default())
            .font(k.ty.mono)
            .color(k.c.text_faint),
    )
}

fn diff_cell(k: &Kit, lang: Option<&str>, line: Option<&rune_kit::diff::Line>) -> El {
    use rune_kit::diff::LineKind;
    let Some(l) = line else {
        return row().w_frac(0.5).min_w(0.0).fill(k.c.layer_02);
    };
    let (sign, fill, ink) = match l.kind {
        LineKind::Added => ("+", k.c.success.bg, k.c.success.fg),
        LineKind::Removed => ("-", k.c.danger.bg, k.c.danger.fg),
        _ => (" ", Color::TRANSPARENT, k.c.text_faint),
    };
    row()
        .w_frac(0.5)
        .min_w(0.0)
        .px(6.0)
        .gap(6.0)
        .fill(fill)
        .child(line_no(k, l.new.or(l.old)))
        .child(text(sign).font(k.ty.mono).color(ink).w(10.0))
        .child(
            code_text(k, lang, l)
                .font(k.ty.mono)
                .color(if l.kind == LineKind::Context {
                    k.c.text_muted
                } else {
                    k.c.text_base
                })
                .wrap_anywhere()
                .grow(1.0)
                .min_w(0.0)
                .selectable(true),
        )
}

/// Side by side: context on both sides, a run of removed lines paired with the added run after it.
fn split_rows(k: &Kit, lang: Option<&str>, lines: &[rune_kit::diff::Line]) -> Vec<El> {
    use rune_kit::diff::LineKind;
    let mut out = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        if lines[i].kind == LineKind::Context {
            out.push(
                row()
                    .w_full()
                    .child(diff_cell(k, lang, Some(&lines[i])))
                    .child(diff_cell(k, lang, Some(&lines[i]))),
            );
            i += 1;
            continue;
        }
        let start = i;
        while i < lines.len() && lines[i].kind == LineKind::Removed {
            i += 1;
        }
        let removed = &lines[start..i];
        let mid = i;
        while i < lines.len() && lines[i].kind == LineKind::Added {
            i += 1;
        }
        let added = &lines[mid..i];
        for j in 0..removed.len().max(added.len()) {
            out.push(
                row()
                    .w_full()
                    .child(diff_cell(k, lang, removed.get(j)))
                    .child(diff_cell(k, lang, added.get(j))),
            );
        }
    }
    out
}

/// The most lines an inline diff draws for one edit.
const INLINE_DIFF_MAX: usize = 400;

/// A short diff shows at a glance in the conversation, up to this height (the web's clamp);
/// past it the rest is behind "Show more".
const INLINE_CLAMP_H: f32 = 260.0;

/// A short diff that turned out taller than the clamp once laid out.
fn diff_is_tall(s: &Hooked, id: &str) -> bool {
    s.tool_diff_h
        .get(id)
        .is_some_and(|h| *h > INLINE_CLAMP_H + 8.0)
}

pub(crate) fn inline_diff(k: &Kit, diff: &serde_json::Value, split: bool) -> El {
    use rune_kit::diff::{FileDiff, LineKind};
    let name = diff["name"].as_str().unwrap_or("").to_string();
    let mut c = col().w_full().gap(6.0);
    for op in diff["ops"].as_array().into_iter().flatten() {
        if op["all"].as_bool() == Some(true) {
            c = c.child(
                text("replace all occurrences")
                    .font(k.ty.text_xsmall)
                    .color(k.c.text_faint),
            );
        }
        let old = if op["kind"] == "notebook" {
            ""
        } else {
            op["old"].as_str().unwrap_or("")
        };
        let new = if op["kind"] == "write" {
            op["content"].as_str().unwrap_or("")
        } else {
            op["new"].as_str().unwrap_or("")
        };
        let fd = FileDiff::from_texts_with_context(name.clone(), old, new, 3);
        let lang = fd.language();
        let mut block = col()
            .w_full()
            .radius(k.radius.sm)
            .border(1.0, k.c.border_weak)
            .clip_rounded(k.radius.sm);
        let mut shown = 0;
        // Where the previous hunk ended on the new side (or the old one for a deletion): what
        // lies between two hunks is unchanged, and the diff says how much it leaves out.
        let at = |l: &rune_kit::diff::Line| l.new.or(l.old).unwrap_or(0);
        let mut last = 0;
        let note = |msg: String| {
            row()
                .w_full()
                .px(8.0)
                .py(2.0)
                .fill(k.c.layer_02)
                .child(text(msg).font(k.ty.text_xsmall).color(k.c.text_faint))
        };
        for (hi, h) in fd.hunks.iter().enumerate() {
            if hi > 0 && shown < INLINE_DIFF_MAX {
                let hidden = h.lines.first().map_or(0, at).saturating_sub(last + 1);
                block = block.child(note(format!(
                    "⋯ {hidden} unchanged line{}",
                    if hidden == 1 { "" } else { "s" }
                )));
            }
            last = h.lines.last().map_or(last, at);
            if split && !old.is_empty() {
                let lines = &h.lines[..h.lines.len().min(INLINE_DIFF_MAX.saturating_sub(shown))];
                shown += lines.len();
                block = block.children(split_rows(k, lang, lines));
                continue;
            }
            for l in &h.lines {
                if shown >= INLINE_DIFF_MAX {
                    break;
                }
                shown += 1;
                let (sign, fill, ink) = match l.kind {
                    LineKind::Added => ("+", k.c.success.bg, k.c.success.fg),
                    LineKind::Removed => ("-", k.c.danger.bg, k.c.danger.fg),
                    _ => (" ", Color::TRANSPARENT, k.c.text_faint),
                };
                block = block.child(
                    row()
                        .w_full()
                        .px(6.0)
                        .gap(6.0)
                        .fill(fill)
                        .child(line_no(k, l.new.or(l.old)))
                        .child(text(sign).font(k.ty.mono).color(ink).w(10.0))
                        .child(
                            code_text(k, lang, l)
                                .font(k.ty.mono)
                                .color(if l.kind == LineKind::Context {
                                    k.c.text_muted
                                } else {
                                    k.c.text_base
                                })
                                .wrap_anywhere()
                                .grow(1.0)
                                .min_w(0.0)
                                .selectable(true),
                        ),
                );
            }
        }
        // A very long diff is cut: it says so, and where the rest can be read.
        let total: usize = fd.hunks.iter().map(|h| h.lines.len()).sum();
        if total > shown {
            let more = total - shown;
            block = block.child(note(format!(
                "{more} more line{}: the Review lens shows the whole change",
                if more == 1 { "" } else { "s" }
            )));
        }
        c = c.child(block);
    }
    c
}

fn tool_chip(s: &Hooked, session: &str, t: &Tool, k: &Kit, key: String) -> El {
    let id = t.id.clone().unwrap_or_else(|| key.clone());
    // "Expand all" opens the calls' input and output, not the long diffs: those open one by
    // one, and a click must be able to close them again.
    let open = (s.all_tools_open && t.diff.is_none()) || s.tools_open.contains(&id);
    // A TodoWrite (Claude Code's, or hooked's pi package's in every pi session) reads as "Tasks" with
    // its progress and the running task, and opens on a checklist instead of the raw JSON.
    let todos = t.todos.as_deref();
    let (name, detail) = match todos {
        Some(ts) => {
            let done = ts.iter().filter(|x| x.status == "completed").count();
            let cur = ts
                .iter()
                .find(|x| x.status == "in_progress")
                .map(|x| x.active_form.clone().unwrap_or_else(|| x.content.clone()));
            let progress = format!("{done}/{}", ts.len());
            (
                "Tasks".to_string(),
                cur.map_or(progress.clone(), |c| format!("{progress} · {c}")),
            )
        }
        None => (t.name.clone(), t.detail.clone().unwrap_or_default()),
    };
    let changed = t.diff.as_ref().map(diff_lines);
    let big = changed.is_some_and(|n| n > BIG_DIFF);
    let head = k
        .interactive(
            row()
                .key(format!("{key}-head"))
                .role("button")
                .label(format!("{} {}", name, detail))
                .expanded(open)
                .help(if detail.is_empty() {
                    name.clone()
                } else {
                    detail.clone()
                })
                .w_full()
                .h(28.0)
                .px(8.0)
                .gap(8.0)
                .center_y()
                .radius(k.radius.sm)
                .cursor(Cursor::Pointer)
                .child(glyph(
                    if todos.is_some() {
                        &icons::TASKS
                    } else {
                        &icons::TOOL
                    },
                    12.0,
                    k.c.icon_faint,
                ))
                .child(
                    text(name.clone())
                        .font(k.ty.text_small_medium)
                        .color(k.c.text_muted),
                )
                .child(
                    // One line, as the web chip: a multi-line command would spill out of the 28 px row.
                    text(detail.split_whitespace().collect::<Vec<_>>().join(" "))
                        .font(k.ty.mono)
                        .color(k.c.text_faint)
                        .truncate()
                        .grow(1.0)
                        .min_w(0.0),
                )
                .child(
                    text(if big {
                        format!("{} lines", changed.unwrap_or(0))
                    } else {
                        String::new()
                    })
                    .font(k.ty.text_xsmall)
                    .color(k.c.text_faint),
                ),
        )
        .on_press(move |s: &mut Hooked| {
            if !s.tools_open.remove(&id) {
                s.tools_open.insert(id.clone());
            }
        });
    let mut chip = col()
        .key(key.clone())
        .w_full()
        .radius(k.radius.md)
        .border(1.0, k.c.border_weak)
        .fill(k.c.layer_01)
        .child(head);
    if crate::querywin::is_query_tool(&t.name)
        && s.extension_on("grafana")
        && let Some(tid) = t.id.clone().filter(|_| t.result.is_some())
    {
        let session = session.to_string();
        chip = chip.child(
            row().px(8.0).pb(6.0).child(
                Button::new("View the result")
                    .icon(&icons::CHART)
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .help("Draw the result, then re-run it live through mcp-gateway")
                    .on_press(move |s: &mut Hooked| {
                        s.open_query_result(session.clone(), tid.clone())
                    })
                    .build(k),
            ),
        );
    }
    if let Some(diff) = t.diff.as_ref() {
        if !big || open {
            let id = t.id.clone().unwrap_or_else(|| key.clone());
            let body = inline_diff(
                k,
                diff,
                s.lens_data.diff.mode() == rune_kit::diff::DiffMode::Split,
            );
            // A short diff is shown without a click, so it is the one that gets clamped: its
            // height is only known once laid out (long lines wrap), and "Show more" follows it.
            let long = !big && diff_is_tall(s, &id);
            let body = if big {
                body
            } else {
                let measured = id.clone();
                // Reported on every frame of a scroll: only a new height is a change.
                let body = body.on_layout_tx(move |s: &mut Hooked, r: [f32; 4], tx| {
                    let known = s.tool_diff_h.get(&measured).copied().unwrap_or(0.0);
                    if (known - r[3]).abs() > 0.5 {
                        s.tool_diff_h.insert(measured.clone(), r[3]);
                    } else {
                        tx.live_only();
                    }
                });
                let mut frame = col().w_full();
                if !open {
                    frame = frame.max_h(INLINE_CLAMP_H).clip_rounded(k.radius.sm);
                }
                frame.child(body)
            };
            let mut wrap = col().w_full().gap(4.0).px(10.0).pb(10.0).child(body);
            if long {
                wrap = wrap.child(
                    row().child(
                        Button::new(if open { "Show less" } else { "Show more" })
                            .icon(if open {
                                &icons::ARROW_UP
                            } else {
                                &icons::CHEVRON_DOWN
                            })
                            .variant(ButtonVariant::GhostMuted)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut Hooked| {
                                if !s.tools_open.remove(&id) {
                                    s.tools_open.insert(id.clone());
                                }
                            })
                            .build(k)
                            .key(format!("{key}-more")),
                    ),
                );
            }
            chip = chip.child(wrap);
        }
    } else if open {
        let mono = |label: &str, body: String| {
            col()
                .w_full()
                .gap(4.0)
                .px(10.0)
                .pb(8.0)
                .child(
                    text(label.to_string())
                        .font(k.ty.text_xsmall_medium)
                        .color(k.c.text_faint),
                )
                .child(
                    text(clip(&body, 60))
                        .font(k.ty.mono)
                        .color(k.c.text_muted)
                        .wrap_anywhere()
                        .selectable(true),
                )
        };
        if let Some(ts) = todos {
            chip = chip.child(
                col()
                    .w_full()
                    .gap(4.0)
                    .px(10.0)
                    .pb(8.0)
                    .children(ts.iter().map(|x| super::dock::todo_row(k, x))),
            );
        } else if let Some(qs) = t.ask.as_deref() {
            // AskUserQuestion: the questions read-only, the options picked checked, then the answer,
            // instead of the raw JSON (as on the web).
            let picked = t.ask_answers();
            let is_picked = |label: &str| {
                picked
                    .iter()
                    .any(|a| a == label || a.split(',').map(str::trim).any(|x| x == label))
            };
            let mut qcol = col().w_full().gap(10.0).px(10.0).pb(8.0);
            for q in qs {
                let mut b = col().w_full().gap(4.0);
                if let Some(h) = q.header.clone().filter(|h| !h.is_empty()) {
                    b = b.child(row().child(pill(k, h, k.c.text_muted, k.c.layer_03)));
                }
                b = b.child(
                    text(q.question.clone())
                        .font(k.ty.text_small_medium)
                        .color(k.c.text_base)
                        .wrap(),
                );
                if q.multi_select {
                    b = b.child(
                        text("Multiple choices allowed")
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_faint),
                    );
                }
                for o in &q.options {
                    let sel = is_picked(&o.label);
                    let mut line = col().gap(1.0).grow(1.0).min_w(0.0).child(
                        text(o.label.clone())
                            .font(k.ty.text_small)
                            .color(if sel { k.c.text_base } else { k.c.text_muted })
                            .wrap(),
                    );
                    if let Some(d) = o.description.clone().filter(|d| !d.is_empty()) {
                        line =
                            line.child(text(d).font(k.ty.text_xsmall).color(k.c.text_faint).wrap());
                    }
                    b = b.child(
                        row()
                            .w_full()
                            .gap(6.0)
                            .child(glyph(
                                if sel {
                                    &icons::CIRCLE_CHECK
                                } else {
                                    &icons::CIRCLE
                                },
                                12.0,
                                if sel {
                                    k.c.success.icon
                                } else {
                                    k.c.icon_faint
                                },
                            ))
                            .child(line),
                    );
                }
                qcol = qcol.child(b);
            }
            chip = chip.child(qcol);
            let answer = if picked.is_empty() {
                t.result_text().unwrap_or_default()
            } else {
                picked.join("  ·  ")
            };
            if !answer.trim().is_empty() {
                chip = chip.child(mono("Answer", answer));
            }
        } else {
            if let Some(input) = t.input_text.clone() {
                chip = chip.child(mono("Input", input));
            }
            if let Some(r) = t.result_text() {
                chip = chip.child(mono("Result", r));
            }
        }
    }
    if let Some(send) = t.send.as_ref() {
        chip = chip.child(sent_files(s, k, send));
    }
    if let Some(show) = t.show.as_ref() {
        chip = chip.child(show_work(s, k, show));
    }
    chip
}

fn clip(s: &str, max_lines: usize) -> String {
    let lines: Vec<&str> = s.lines().collect();
    if lines.len() <= max_lines {
        return s.to_string();
    }
    format!(
        "{}\n… {} more lines",
        lines[..max_lines].join("\n"),
        lines.len() - max_lines
    )
}

fn card(k: &Kit, key: &str, accent: Color) -> El {
    col()
        .key(key.to_string())
        .self_stretch()
        .mx(20.0)
        .mb(10.0)
        .padding(14.0)
        .gap(10.0)
        .radius(k.radius.lg)
        .fill(k.c.surface_raised)
        .border(1.0, accent)
        .box_shadows(&k.elevation.raised)
}

fn question(s: &Hooked, q: &PendingQuestion, k: &Kit) -> El {
    if q.is_permission() {
        let ask = q
            .questions
            .first()
            .map(|x| x.question.clone())
            .unwrap_or_default();
        let tool = q.tool_name.clone().unwrap_or_else(|| "a tool".into());
        return card(k, "permission", k.c.warning.border)
            .child(
                row()
                    .gap(8.0)
                    .center_y()
                    .child(dot(k, "waiting", 8.0))
                    .child(
                        text(format!("Permission · {tool}"))
                            .font(k.ty.ui_medium)
                            .color(k.c.text_base),
                    ),
            )
            .child(
                text(ask)
                    .font(k.ty.mono)
                    .color(k.c.text_muted)
                    .wrap_anywhere(),
            )
            .child(
                row()
                    .gap(8.0)
                    .child(
                        Button::new("Allow once")
                            .variant(ButtonVariant::Contrast)
                            .on_press(|s: &mut Hooked| s.answer_permission(0))
                            .build(k)
                            .key("perm-once"),
                    )
                    .child(
                        Button::new("Allow always")
                            .variant(ButtonVariant::Neutral)
                            .on_press(|s: &mut Hooked| s.answer_permission(1))
                            .build(k)
                            .key("perm-always"),
                    )
                    .child(
                        Button::new("Deny")
                            .variant(ButtonVariant::Danger)
                            .on_press(|s: &mut Hooked| s.answer_permission(2))
                            .build(k)
                            .key("perm-deny"),
                    ),
            );
    }
    let c = card(k, "question", k.c.warning.border).child(
        row()
            .gap(8.0)
            .center_y()
            .child(dot(k, "waiting", 8.0))
            .child(
                text(format!(
                    "{} is asking",
                    fmt::agent_label(s.selected.as_deref().and_then(|id| s.provider_of(id)))
                ))
                .font(k.ty.ui_medium)
                .color(k.c.text_base),
            ),
    );
    let mut body = col()
        .key("q-body")
        .w_full()
        .gap(10.0)
        .max_h((s.window_h * 0.45).max(200.0))
        .scroll(ScrollSpec {
            stick_bottom: false,
        });
    for (qi, qq) in q.questions.iter().enumerate() {
        let mut block = col().key(format!("q-{qi}")).w_full().gap(6.0);
        if let Some(h) = qq.header.as_ref() {
            block = block.child(pill(k, h.clone(), k.c.text_muted, k.c.layer_02));
        }
        block = block.child(
            text(qq.question.clone())
                .font(k.ty.body_medium)
                .color(k.c.text_base)
                .wrap(),
        );
        let role = if qq.multi_select { "checkbox" } else { "radio" };
        for (oi, o) in qq.options.iter().enumerate() {
            let on = s.q_sel.get(qi).is_some_and(|set| set.contains(&oi));
            let mut opt = col().gap(2.0).child(
                text(o.label.clone())
                    .font(k.ty.ui_medium)
                    .color(k.c.text_base),
            );
            if let Some(dsc) = o.description.as_ref() {
                opt = opt.child(
                    text(dsc.clone())
                        .font(k.ty.text_small)
                        .color(k.c.text_muted)
                        .wrap(),
                );
            }
            let noted = s.q_notes.contains_key(&(qi, oi));
            let choice = q_choice(k, format!("q-{qi}-{oi}"), role, on, opt)
                .on_press(move |s: &mut Hooked| s.pick_option(qi, oi));
            block = block.child(
                row()
                    .key(format!("q-{qi}-{oi}-row"))
                    .w_full()
                    .gap(4.0)
                    .center_y()
                    .child(choice.grow(1.0).min_w(0.0))
                    .child(
                        IconButton::new(&icons::PENCIL)
                            .variant(if noted {
                                IconButtonVariant::Ghost
                            } else {
                                IconButtonVariant::GhostMuted
                            })
                            .control_size(ControlSize::Small)
                            .label(if noted {
                                "Remove the note"
                            } else {
                                "Take this option and add a note"
                            })
                            .help(if noted {
                                "Remove the note"
                            } else {
                                "Take this option and add a note"
                            })
                            .on_press(move |s: &mut Hooked| s.toggle_note(qi, oi))
                            .build(k)
                            .key(format!("q-{qi}-{oi}-pen")),
                    ),
            );
            if let Some(note) = s.q_notes.get(&(qi, oi)) {
                block = block.child(
                    row().w_full().pl(26.0).child(
                        TextInput::new(note)
                            .placeholder(format!("Note on «{}»…", o.label))
                            .width(None)
                            .on_edit(move |s: &mut Hooked| s.note_edit(qi, oi))
                            .on_submit(|s: &mut Hooked, _| s.answer())
                            .build(k)
                            .key(format!("q-{qi}-{oi}-note")),
                    ),
                );
            }
        }
        // The TUI's automatic "Other" choice: every question also takes a typed answer.
        let other = s.q_other.get(qi).and_then(Option::as_ref);
        block = block.child(
            q_choice(
                k,
                format!("q-{qi}-other"),
                role,
                other.is_some(),
                col().child(text("Other").font(k.ty.ui_medium).color(k.c.text_base)),
            )
            .on_press(move |s: &mut Hooked| s.toggle_other(qi)),
        );
        if let Some(t) = other {
            block = block.child(
                row().w_full().pl(26.0).child(
                    TextInput::new(t)
                        .placeholder("Type your own answer…")
                        .width(None)
                        .on_edit(move |s: &mut Hooked| s.other_edit(qi))
                        .on_submit(|s: &mut Hooked, _| s.answer())
                        .build(k)
                        .key(format!("q-{qi}-other-text")),
                ),
            );
        }
        body = body.child(block);
    }
    c.child(body).child(
        row().justify_end().child(
            Button::new("Answer")
                .variant(ButtonVariant::Contrast)
                .disabled(!s.question_answered())
                .on_press(|s: &mut Hooked| s.answer())
                .build(k)
                .key("q-answer"),
        ),
    )
}

/// One choice of a question: a radio or checkbox row, ticked or not.
fn q_choice(k: &Kit, key: String, role: &'static str, on: bool, content: El) -> El {
    k.interactive(
        row()
            .key(key)
            .role(role)
            .checked(on)
            .w_full()
            .padding(10.0)
            .gap(10.0)
            .radius(k.radius.md)
            .cursor(Cursor::Pointer)
            .border(
                1.0,
                if on {
                    k.c.border_focus
                } else {
                    k.c.border_weak
                },
            )
            .fill(if on { k.c.layer_02 } else { Color::TRANSPARENT })
            .child(glyph(
                if on {
                    &icons::CIRCLE_CHECK
                } else {
                    &icons::CIRCLE
                },
                16.0,
                if on { k.c.icon_base } else { k.c.icon_faint },
            ))
            .child(content.grow(1.0).min_w(0.0)),
    )
}

fn plan_comments(s: &Hooked, k: &Kit) -> El {
    let quote = |q: &str| {
        row()
            .w_full()
            .pl(8.0)
            .border_sides([0.0, 0.0, 0.0, 2.0], k.c.border_strong)
            .child(
                text(q.to_string())
                    .font(k.ty.text_small)
                    .color(k.c.text_muted)
                    .wrap()
                    .max_lines(4),
            )
    };
    let mut c = col().w_full().gap(8.0);
    for (i, (q, note)) in s.plan_comments.iter().enumerate() {
        c = c.child(
            row()
                .key(format!("pc-{i}"))
                .w_full()
                .gap(8.0)
                .items_start()
                .child(
                    col().grow(1.0).min_w(0.0).gap(4.0).child(quote(q)).child(
                        text(note.clone())
                            .font(k.ty.text_small)
                            .color(k.c.text_base)
                            .wrap(),
                    ),
                )
                .child(
                    Button::new("Remove")
                        .variant(ButtonVariant::GhostFaint)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut Hooked| {
                            if i < s.plan_comments.len() {
                                s.plan_comments.remove(i);
                            }
                        })
                        .build(k),
                ),
        );
    }
    let mut actions = row().w_full().gap(8.0).center_y();
    if let Some(q) = s.plan_quote.as_ref() {
        c = c.child(quote(q));
        actions = actions
            .child(
                Button::new("Add the comment")
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut Hooked| {
                        let note = s.plan_feedback.text.trim().to_string();
                        if let (Some(q), false) = (s.plan_quote.take(), note.is_empty()) {
                            s.plan_comments.push((q, note));
                            s.plan_feedback = rune::TextEdit::new("");
                        }
                    })
                    .build(k),
            )
            .child(
                Button::new("Drop the quote")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut Hooked| s.plan_quote = None)
                    .build(k),
            );
    } else {
        actions = actions.child(
            Button::new("Comment on the selection")
                .icon(&icons::CONVERSE)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .help("Select a passage of the plan first")
                .on_press_tx(|s: &mut Hooked, tx| {
                    match tx.text_selection().map(|t| t.text().trim().to_string()) {
                        Some(q) if !q.is_empty() => {
                            s.plan_quote = Some(q);
                            s.plan_feedback.focused = true;
                        }
                        _ => s.flash("Select a passage of the plan first", true),
                    }
                })
                .build(k),
        );
    }
    if !s.plan_comments.is_empty() {
        actions = actions.child(el().grow(1.0)).child(
            text(format!(
                "{} comment{} go out with Keep planning",
                s.plan_comments.len(),
                if s.plan_comments.len() == 1 { "" } else { "s" }
            ))
            .font(k.ty.text_xsmall)
            .color(k.c.text_faint),
        );
    }
    c.child(actions)
}

fn plan(s: &Hooked, p: &PendingPlan, k: &Kit) -> El {
    card(k, "plan", k.c.info.border)
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(dot(k, "working", 8.0))
                .child(
                    text("Plan ready for review")
                        .font(k.ty.ui_medium)
                        .color(k.c.text_base),
                ),
        )
        .child(
            col()
                .key("plan-body")
                .w_full()
                .max_h(320.0)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(super::md(p.plan.clone()).selectable(true).build(k)),
        )
        .child(plan_comments(s, k))
        .child(
            TextInput::new(&s.plan_feedback)
                .placeholder(if s.plan_quote.is_some() {
                    "Your comment on the quoted passage…"
                } else {
                    "Feedback (sent when you keep planning)…"
                })
                .width(None)
                .on_edit(|s: &mut Hooked| &mut s.plan_feedback)
                .build(k)
                .key("plan-feedback"),
        )
        .child(
            row()
                .gap(8.0)
                .justify_end()
                .child(
                    Button::new("Keep planning")
                        .variant(ButtonVariant::Outline)
                        .on_press(|s: &mut Hooked| s.plan_action("reject"))
                        .build(k)
                        .key("plan-reject"),
                )
                .child(
                    Button::new("Approve · accept edits")
                        .variant(ButtonVariant::Neutral)
                        .on_press(|s: &mut Hooked| s.plan_action("acceptEdits"))
                        .build(k)
                        .key("plan-accept"),
                )
                .child(
                    Button::new("Approve · auto")
                        .variant(ButtonVariant::Contrast)
                        .on_press(|s: &mut Hooked| s.plan_action("auto"))
                        .build(k)
                        .key("plan-auto"),
                ),
        )
}

/// The composer, built like rune-kit's `TextArea::auto_grow(1, 10)` but on the bare
/// `text_input`, because the kit field has no paste hook. A focused field without
/// `on_input_paste` only hears the clipboard's text (⌘V is taken by the native Paste menu
/// item before any key handler), and the root's `on_paste_content` never runs while a field
/// has focus, so a pasted image would be dropped.
fn composer_field(s: &Hooked, k: &Kit, placeholder: &str) -> El {
    let c = &k.c;
    let style = rune::TextStyle {
        line_height: (13.0f32 * 1.35 * 2.0).round() / 2.0,
        ..k.ty.ui
    };
    let field = rune::text_input(&s.composer, style)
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
        .on_edit(|s: &mut Hooked| &mut s.composer)
        .on_input_change(|s: &mut Hooked, _| s.composer_changed())
        .on_input_paste(|s: &mut Hooked, c: &rune::ClipboardContent, _| {
            if !c.text().is_empty() {
                return false;
            }
            let Some(img) = c.image() else {
                return false;
            };
            let n = s.attach_seq + 1;
            s.attach(format!("pasted-{n}.png"), "image/png", img.png().to_vec());
            true
        })
        .on_input_key(|s: &mut Hooked, ev: &rune::KeyEvent, _| match ev.key {
            Key::Down if s.ac.is_some() => {
                s.ac_move(1);
                true
            }
            Key::Up if s.ac.is_some() => {
                s.ac_move(-1);
                true
            }
            Key::Tab | Key::Enter if s.ac.is_some() => {
                s.ac_accept(None);
                true
            }
            Key::Escape if s.ac.is_some() => {
                s.ac = None;
                true
            }
            Key::Tab if !ev.mods.shift && s.composer.text.trim().is_empty() => match s.followup() {
                Some(f) => {
                    s.use_followup(f);
                    true
                }
                None => false,
            },
            Key::Enter if !ev.mods.shift && !ev.mods.alt => {
                s.send();
                true
            }
            Key::Escape => {
                let busy = s
                    .detail
                    .as_ref()
                    .is_some_and(|d| d.session.state == "working")
                    || s.live.as_ref().is_some_and(|l| l.busy);
                if busy {
                    s.interrupt();
                    return true;
                }
                false
            }
            _ => false,
        });
    // The kit's field shell: padded box, base fill, focus ring, input elevation when at rest.
    let mut shell = col()
        .role("textbox")
        .padding(8.0)
        .child(rune::auto_grow(field, 1, 10))
        .w_full()
        .radius(k.radius.md)
        .fill(c.bg_base)
        .token_motion(k.motion.control);
    if s.composer.focused {
        shell = shell.outline(1.0, -1.0, c.border_focus);
    } else {
        for sh in k.shadow_layers(k.elevation.input()) {
            shell = shell.box_shadow(sh);
        }
        shell = shell.hover(c.hover);
    }
    shell.key("composer-field").grow(1.0).min_w(0.0)
}

fn autocomplete(s: &Hooked, k: &Kit) -> El {
    let Some(ac) = s.ac.as_ref() else {
        return el();
    };
    let start = ac.sel.saturating_sub(7);
    let rows = ac
        .items
        .iter()
        .enumerate()
        .skip(start)
        .take(8)
        .map(|(i, it)| {
            let on = i == ac.sel;
            k.interactive(
                row()
                    .key(format!("ac-{i}"))
                    .role("option")
                    .checked(on)
                    .w_full()
                    .h(30.0)
                    .px(10.0)
                    .gap(10.0)
                    .center_y()
                    .radius(k.radius.sm)
                    .cursor(Cursor::Pointer)
                    .fill(if on { k.c.layer_02 } else { Color::TRANSPARENT })
                    .child(
                        text(it.label.clone())
                            .font(k.ty.text_small_medium)
                            .color(k.c.text_base),
                    )
                    .child(
                        text(it.sub.clone())
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_faint)
                            .truncate()
                            .grow(1.0)
                            .min_w(0.0),
                    )
                    .child(
                        text(it.badge.clone())
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_faint),
                    ),
            )
            .on_press(move |s: &mut Hooked| s.ac_accept(Some(i)))
        });
    col()
        .key("composer-ac")
        .w_full()
        .padding(4.0)
        .gap(1.0)
        .radius(k.radius.md)
        .fill(k.c.bg_base)
        .border(1.0, k.c.border_base)
        .children(rows)
        .child(
            text("↑↓ to choose · Tab or Enter to insert · Esc to close")
                .font(k.ty.text_xsmall)
                .color(k.c.text_faint)
                .px(10.0)
                .py(4.0),
        )
}

/// Attachment chips (thumbnail once uploaded, status, remove) — shared by the session composer
/// and the New-session prompt, so a pasted image is visible and removable in both.
pub fn attachments_row(s: &Hooked, k: &Kit) -> El {
    row()
        .key("attachments")
        .w_full()
        .gap(6.0)
        .flex_wrap()
        .children(s.attachments.iter().map(|a| {
            let id = a.id;
            let (status, color) = match (&a.path, a.failed) {
                (_, true) => ("failed", k.c.danger.fg),
                (Some(_), _) => ("ready", k.c.success.fg),
                (None, _) => ("uploading…", k.c.text_faint),
            };
            // The uploaded image's thumbnail once it is in the media cache, else the icon.
            let thumb = a.path.as_ref().and_then(|p| {
                let img = s.media.get(p).and_then(Option::as_ref)?;
                let [w, h] = img.size()?;
                let (w, h) = (w.max(1) as f32 / 2.0, h.max(1) as f32 / 2.0);
                let scale = (96.0 / w).min(64.0 / h).min(1.0);
                let path = p.clone();
                Some(
                    k.interactive(
                        el().size(w * scale, h * scale)
                            .pixels(img.pixels())
                            .radius(k.radius.sm)
                            .clip_rounded(k.radius.sm)
                            .role("link")
                            .label(a.name.clone())
                            .help(format!("{} · click to enlarge", a.name))
                            .cursor(Cursor::Pointer),
                    )
                    .on_press(move |s: &mut Hooked| s.open_image(vec![path.clone()], 0)),
                )
            });
            let has_thumb = thumb.is_some();
            let chip = row()
                .key(format!("att-{id}"))
                .pl(if has_thumb { 4.0 } else { 8.0 })
                .pr(2.0)
                .gap(6.0)
                .center_y()
                .radius(k.radius.md)
                .fill(k.c.layer_02);
            let chip = if has_thumb {
                chip.py(4.0)
            } else {
                chip.h(26.0)
            };
            chip.child(thumb.unwrap_or_else(|| glyph(&icons::IMAGE, 12.0, k.c.icon_muted)))
                .child(
                    text(a.name.clone())
                        .font(k.ty.text_small)
                        .color(k.c.text_base),
                )
                .child(text(status).font(k.ty.text_xsmall).color(color))
                .child(
                    IconButton::new(&icons::CLOSE)
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .label("Remove")
                        .on_press(move |s: &mut Hooked| s.attachments.retain(|x| x.id != id))
                        .build(k),
                )
        }))
}

fn send_button(s: &Hooked, k: &Kit) -> El {
    IconButton::new(&icons::ARROW_UP)
        .variant(IconButtonVariant::Contrast)
        .label("Send")
        .help("Send (Enter) · Shift+Enter for a new line")
        .disabled(s.sending || (s.composer.text.trim().is_empty() && s.attachments.is_empty()))
        .on_press(|s: &mut Hooked| s.send())
        .build(k)
        .key("composer-send")
}

/// A value shown under the composer that opens the menu of its alternatives; plain text when
/// there is nothing to choose from.
fn hint_menu(
    s: &Hooked,
    k: &Kit,
    layer: &mut Vec<El>,
    popup: Popup,
    label: String,
    help: &'static str,
    items: Vec<MenuItem>,
) -> El {
    let key = format!("{popup:?}");
    if items.is_empty() {
        return text(label).font(k.ty.text_xsmall).color(k.c.text_faint);
    }
    let open = s.popup == Some(popup);
    let trigger = Button::new(label)
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .help(help)
        .expanded(open)
        .on_press(move |s: &mut Hooked| s.popup = if open { None } else { Some(popup) })
        .build(k)
        .key(key.clone());
    let mut m = Menu::new(format!("{key}-menu"))
        .trigger(trigger)
        .open(open)
        .placement(Placement::TopStart)
        .min_width(180.0)
        .on_close(|s: &mut Hooked| s.popup = None);
    for i in items {
        m = m.item(i);
    }
    m.build(k, layer)
}

fn composer(s: &Hooked, d: &Detail, k: &Kit, busy: bool, layer: &mut Vec<El>) -> El {
    let mut c = col()
        .key("composer")
        .w_full()
        .px(20.0)
        .pb(14.0)
        .pt(6.0)
        .gap(8.0);
    for (key, q) in s.side_quests() {
        let (start_key, start_q, dismiss_key) = (key.clone(), q.clone(), key.clone());
        let mut info = col().gap(2.0).grow(1.0).min_w(0.0).child(
            text(format!("Side quest: {}", q.title))
                .font(k.ty.ui)
                .color(k.c.text_base)
                .truncate(),
        );
        if !q.why.is_empty() {
            info = info.child(
                text(fmt::first_line(&q.why, 200))
                    .font(k.ty.text_xsmall)
                    .color(k.c.text_faint)
                    .truncate(),
            );
        }
        c = c.child(
            row()
                .key(format!("quest-{key}"))
                .w_full()
                .px(10.0)
                .py(6.0)
                .gap(8.0)
                .center_y()
                .radius(k.radius.md)
                .border(1.0, k.c.border_weak)
                .child(glyph(&icons::ZAP, 12.0, k.c.icon_muted))
                .child(info)
                .child(
                    Button::new("Start session")
                        .icon(&icons::PLUS)
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .disabled(s.sending)
                        .help(fmt::first_line(&q.prompt, 400))
                        .on_press(move |s: &mut Hooked| {
                            s.start_side_quest(start_key.clone(), start_q.clone())
                        })
                        .build(k),
                )
                .child(
                    IconButton::new(&icons::CLOSE)
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .label("Dismiss")
                        .on_press(move |s: &mut Hooked| s.dismiss_side_quest(dismiss_key.clone()))
                        .build(k),
                ),
        );
    }
    if let Some(f) = s.followup() {
        let use_it = f.clone();
        c = c.child(
            k.interactive(
                row()
                    .key("followup")
                    .role("button")
                    .w_full()
                    .px(10.0)
                    .py(6.0)
                    .gap(8.0)
                    .center_y()
                    .radius(k.radius.md)
                    .border(1.0, k.c.border_weak)
                    .cursor(Cursor::Pointer)
                    .child(glyph(&icons::ZAP, 12.0, k.c.icon_muted))
                    .child(
                        text(fmt::first_line(&f, 200))
                            .font(k.ty.ui)
                            .color(k.c.text_muted)
                            .truncate()
                            .grow(1.0)
                            .min_w(0.0),
                    )
                    .child(
                        text("Click to send · Tab ↹ to edit")
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_faint),
                    ),
            )
            .help("Suggested follow-up: click to send it, or press Tab to edit it first")
            .on_press(move |s: &mut Hooked| s.send_suggestion(use_it.clone())),
        );
    }
    if s.ac.is_some() {
        c = c.child(autocomplete(s, k));
    }
    if !s.attachments.is_empty() {
        c = c.child(attachments_row(s, k));
    }
    let reply_placeholder = if busy {
        "Queue a message… (Esc interrupts)".to_string()
    } else {
        format!(
            "Reply to {}…",
            fmt::agent_label(s.selected.as_deref().and_then(|id| s.provider_of(id)))
        )
    };
    let mut bar =
        row()
            .w_full()
            .gap(8.0)
            .items_end()
            .child(composer_field(s, k, &reply_placeholder));
    if busy {
        bar = bar.child(
            IconButton::new(&icons::STOP)
                .variant(IconButtonVariant::Neutral)
                .label("Interrupt")
                .help("Interrupt (Esc)")
                .on_press(|s: &mut Hooked| s.interrupt())
                .build(k)
                .key("composer-stop"),
        );
    }
    bar = bar.child(send_button(s, k));
    let x = &d.session;
    let mode = d
        .permission_mode
        .clone()
        .unwrap_or_else(|| "default".into());
    let effort = x.effort.clone().unwrap_or_default();
    let pid = x.provider.clone().unwrap_or_else(|| "claude".into());
    let modes = if s.menu_shows("permissionMode") && s.providers.info(&pid).can("modes") {
        mode_items(s, x, &mode)
    } else {
        Vec::new()
    };
    let (models, efforts) = if s.menu_shows("modelEffort") {
        (model_items(s, x), effort_items(s, x))
    } else {
        (Vec::new(), Vec::new())
    };
    let hint = row()
        .key("composer-hint")
        .w_full()
        .gap(4.0)
        .center_y()
        .child(hint_menu(
            s,
            k,
            layer,
            Popup::HintMode,
            format!("Mode: {}", fmt::mode_label(&mode)),
            "Change the permission mode",
            modes,
        ))
        .child(hint_menu(
            s,
            k,
            layer,
            Popup::HintModel,
            fmt::short_model(&s.model_of(x)),
            "Change the model",
            models,
        ))
        .children(
            (!on_server(s, x)).then(|| text("·").font(k.ty.text_xsmall).color(k.c.text_faint)),
        )
        .children((!on_server(s, x)).then(|| {
            hint_menu(
                s,
                k,
                layer,
                Popup::HintEffort,
                effort,
                "Change the effort",
                efforts,
            )
        }))
        .child(el().grow(1.0))
        .child(
            text("Enter to send · Shift+Enter new line")
                .font(k.ty.text_xsmall)
                .color(k.c.text_faint),
        );
    // The hub refused the last reply: another machine's session is read-only there.
    if let Some((_, why)) = s.read_only.as_ref().filter(|(id, _)| *id == d.session.id) {
        c = c.child(
            row()
                .key("composer-read-only")
                .w_full()
                .px(10.0)
                .py(6.0)
                .gap(8.0)
                .center_y()
                .radius(k.radius.md)
                .fill(k.c.warning.bg)
                .child(glyph(&icons::EYE, 12.0, k.c.warning.fg))
                .child(
                    text(format!(
                        "{why}. Driving the sessions of another machine needs the multiMachineDrive feature flag on the hub (Settings → Feature flags there)."
                    ))
                    .font(k.ty.text_small)
                    .color(k.c.warning.fg)
                    .wrap()
                    .grow(1.0)
                    .min_w(0.0),
                ),
        );
    }
    c.child(bar).child(hint)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(name: &str) -> Part {
        Part::Tool(Tool {
            id: Some(format!("id-{name}")),
            name: name.into(),
            ..Default::default()
        })
    }

    fn txt(t: &str) -> Part {
        Part::Text(t.into())
    }

    #[test]
    fn a_done_turn_folds_everything_before_its_answer() {
        let parts = [txt("looking"), tool("Read"), tool("Bash"), txt("done")];
        assert_eq!(folded_parts(&parts, Steps::Folded), [0, 1, 2]);
        assert!(folded_parts(&parts, Steps::Flat).is_empty());
    }

    #[test]
    fn a_live_turn_keeps_its_latest_step_out() {
        let parts = [tool("Read"), txt("next"), tool("Bash")];
        assert_eq!(folded_parts(&parts, Steps::Live), [0, 1]);
        assert!(folded_parts(&[tool("Read"), tool("Bash")], Steps::Live).is_empty());
    }

    #[test]
    fn shown_media_stay_out_of_the_fold() {
        let shown = Part::Tool(Tool {
            name: "show_image".into(),
            show: Some(serde_json::json!({ "kind": "image" })),
            ..Default::default()
        });
        let parts = [tool("Read"), shown, tool("Bash"), txt("done")];
        assert_eq!(folded_parts(&parts, Steps::Folded), [0, 2]);
    }

    #[test]
    fn a_single_step_is_not_folded() {
        assert!(folded_parts(&[tool("Read"), txt("done")], Steps::Folded).is_empty());
        assert!(folded_parts(&[txt("only text")], Steps::Folded).is_empty());
    }

    #[test]
    fn the_summary_counts_calls_and_lists_each_tool_once() {
        let parts = [tool("Read"), tool("Bash"), tool("Read"), txt("x")];
        let (label, peek) = steps_summary(&parts, &[0, 1, 2, 3]);
        assert_eq!(label, "3 tool calls");
        assert_eq!(peek, "Read, Bash");
        let think = [Part::Thinking("hm".into()), tool("Read")];
        assert_eq!(steps_summary(&think, &[0, 1]).0, "1 tool call · 1 thought");
    }
}
