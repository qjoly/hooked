use rune::{Color, Cursor, El, Phase, ScrollSpec, col, el, row, text};
use rune_kit::diff::{Annotation, DiffMode, DiffView};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Kit, SegmentedControl, Spinner, TextArea, TextInput,
};

use super::new_session::base_name;
use super::{column_grip, column_width, glyph, section_title};
use crate::api::{Detail, McpServer, TraceSpan};
use crate::app::Hooked;
use crate::lenses::ReviewSource;
use crate::mddiff::is_markdown;
use crate::{fmt, icons};

pub(super) fn bar(k: &Kit, key: &str) -> El {
    row()
        .key(key.to_string())
        .w_full()
        .h(44.0)
        .px(16.0)
        .gap(10.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_weak)
}

pub(super) fn empty(k: &Kit, key: &str, msg: &str) -> El {
    col()
        .key(key.to_string())
        .w_full()
        .grow(1.0)
        .center()
        .child(text(msg.to_string()).font(k.ty.body).color(k.c.text_faint))
}

/// From how many branches the picker offers to filter them, as the web's does.
const BRANCH_FILTER_FROM: usize = 8;

fn branch_panel(s: &Hooked, k: &Kit) -> El {
    use super::settings::{chip, chips};
    let ld = &s.lens_data;
    // Each branch with whether it is the one checked out.
    let all: Vec<(String, bool)> = ld
        .branches
        .as_ref()
        .and_then(|v| v["branches"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|b| Some((b["name"].as_str()?.to_string(), b["current"] == true)))
        .collect();
    // A repo with many branches gets a filter; it narrows both rows.
    let filterable = all.len() > BRANCH_FILTER_FROM;
    let needle = ld.branch_filter.text.trim().to_lowercase();
    let names: Vec<&(String, bool)> = all
        .iter()
        .filter(|(n, _)| !filterable || needle.is_empty() || n.to_lowercase().contains(&needle))
        .collect();
    let row_of = |title: &str, base: bool| {
        let current = if base { &ld.base } else { &ld.branch };
        let items: Vec<El> = names
            .iter()
            .map(|(n, checked_out)| {
                let name = n.clone();
                chip(
                    k,
                    format!("br-{}-{n}", if base { "base" } else { "head" }),
                    if *checked_out && !base {
                        format!("{n} · current")
                    } else {
                        n.clone()
                    },
                    current.as_deref() == Some(n.as_str()),
                    move |s| {
                        if base {
                            s.set_branch(None, Some(name.clone()))
                        } else {
                            s.set_branch(Some(name.clone()), None)
                        }
                    },
                )
            })
            .collect();
        let none = items.is_empty();
        let mut r = col()
            .w_full()
            .gap(6.0)
            .child(section_title(k, title))
            .child(chips(items));
        if none && !all.is_empty() {
            r = r.child(
                text(format!(
                    "No branch matching “{}”.",
                    ld.branch_filter.text.trim()
                ))
                .font(k.ty.text_small)
                .color(k.c.text_faint),
            );
        }
        r
    };
    let mut c = col().w_full().gap(10.0);
    if ld.repos.len() > 1 {
        let items = ld
            .repos
            .iter()
            .map(|r| {
                let root = r.root.clone();
                let label = if r.primary {
                    format!("{} · primary", r.name())
                } else {
                    r.name().to_string()
                };
                chip(
                    k,
                    format!("br-repo-{}", r.root),
                    label,
                    ld.branch_root.as_deref() == Some(r.root.as_str()),
                    move |s| s.select_repo(root.clone()),
                )
            })
            .collect();
        c = c.child(
            col()
                .w_full()
                .gap(6.0)
                .child(section_title(k, "REPOSITORY"))
                .child(chips(items)),
        );
    }
    if filterable {
        c = c.child(
            TextInput::new(&ld.branch_filter)
                .placeholder("Filter branches…")
                .width(Some(280.0))
                .on_edit(|s: &mut Hooked| &mut s.lens_data.branch_filter)
                .build(k)
                .key("br-filter"),
        );
    }
    c = c.child(row_of("BRANCH", false)).child(row_of("BASE", true));
    if !ld.commits.is_empty() {
        let mut list = col().w_full().gap(1.0).child(
            k.interactive(
                row()
                    .key("commit-all")
                    .role("checkbox")
                    .checked(ld.picked.is_empty())
                    .w_full()
                    .h(26.0)
                    .px(8.0)
                    .gap(8.0)
                    .center_y()
                    .radius(k.radius.sm)
                    .cursor(Cursor::Pointer)
                    .child(glyph(
                        if ld.picked.is_empty() {
                            &icons::CIRCLE_CHECK
                        } else {
                            &icons::CIRCLE
                        },
                        13.0,
                        if ld.picked.is_empty() {
                            k.c.icon_accent
                        } else {
                            k.c.icon_faint
                        },
                    ))
                    .child(
                        text(format!("All {} commits", ld.commits.len()))
                            .font(k.ty.text_small_medium)
                            .color(k.c.text_base),
                    ),
            )
            .on_press(|s: &mut Hooked| s.pick_commit(None)),
        );
        let span = s.branch_span();
        for (i, cm) in ld.commits.iter().enumerate() {
            let rev = cm["rev"].as_str().unwrap_or("").to_string();
            let on = ld.picked.contains(&rev);
            let inside = span.is_some_and(|(lo, hi)| i >= lo && i <= hi);
            let r = rev.clone();
            list = list.child(
                k.interactive(
                    row()
                        .key(format!("commit-{rev}"))
                        .role("checkbox")
                        .checked(on)
                        .w_full()
                        .h(26.0)
                        .px(8.0)
                        .gap(8.0)
                        .center_y()
                        .radius(k.radius.sm)
                        .cursor(Cursor::Pointer)
                        .fill(if inside {
                            k.c.layer_02
                        } else {
                            Color::TRANSPARENT
                        })
                        .child(glyph(
                            if on {
                                &icons::CIRCLE_CHECK
                            } else {
                                &icons::CIRCLE
                            },
                            13.0,
                            if on { k.c.icon_accent } else { k.c.icon_faint },
                        ))
                        .child(
                            text(rev.chars().take(7).collect::<String>())
                                .font(k.ty.mono)
                                .color(k.c.text_muted),
                        )
                        .child(
                            text(cm["subject"].as_str().unwrap_or("").to_string())
                                .font(k.ty.text_small)
                                .color(k.c.text_base)
                                .truncate()
                                .grow(1.0)
                                .min_w(0.0),
                        )
                        .child(
                            text(cm["author"].as_str().unwrap_or("").to_string())
                                .font(k.ty.text_xsmall)
                                .color(k.c.text_faint),
                        )
                        .child(
                            text(fmt::ago_short(cm["ts"].as_str(), s.now))
                                .font(k.ty.text_xsmall)
                                .color(k.c.text_faint),
                        ),
                )
                .on_press(move |s: &mut Hooked| s.pick_commit(Some(r.clone()))),
            );
        }
        c = c
            .child(section_title(
                k,
                "COMMITS · pick one or more to review just that range",
            ))
            .child(list);
    }
    col()
        .key("review-branch")
        .w_full()
        .max_h(340.0)
        .px(12.0)
        .py(8.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_weak)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(c)
}

/// From how many worktrees the picker offers to filter them, as the web's does.
const WORKTREE_FILTER_FROM: usize = 8;

/// The Worktree scope's picker: the worktree under review among those the session offers, and
/// every other worktree hooked knows of, to attach to the session.
fn worktree_panel(s: &Hooked, d: &Detail, k: &Kit) -> El {
    use super::settings::{chip, chips};
    let ld = &s.lens_data;
    let hint = |t: &str| {
        text(t.to_string())
            .font(k.ty.text_small)
            .color(k.c.text_faint)
    };
    let known = ld.known_worktrees.as_deref().unwrap_or_default();
    let inside = |p: &str, dir: &str| p == dir || p.starts_with(&format!("{dir}/"));
    // Named after its repository and branch once hooked has listed it.
    let label = |p: &str| match known.iter().find(|w| inside(p, &w.path)) {
        Some(w) => format!(
            "{} · {}",
            base_name(&w.root),
            w.branch.clone().unwrap_or_else(|| {
                let head = w.head.as_deref().unwrap_or_default();
                head.chars().take(8).collect()
            })
        ),
        None => base_name(p),
    };
    let project = d.session.project.as_deref().unwrap_or_default();
    let offered = s.review_worktrees();
    let current = s.review_worktree();

    let mut under = col()
        .w_full()
        .gap(6.0)
        .child(section_title(k, "WORKTREE · under review"));
    if offered.is_empty() {
        under = under.child(hint(
            "This session does not run in a git worktree, and none is attached to it yet.",
        ));
    } else {
        let items = offered
            .iter()
            .map(|w| {
                let path = w.as_deref().unwrap_or(project);
                let pick = w.clone();
                chip(
                    k,
                    format!("wt-{path}"),
                    format!(
                        "{} · {}",
                        label(path),
                        if w.is_none() { "session" } else { "attached" }
                    ),
                    current.as_ref() == Some(w),
                    move |s| s.pick_worktree(pick.clone()),
                )
            })
            .collect();
        under = under.child(chips(items));
        if let Some(Some(root)) = &current {
            let r = root.clone();
            under = under
                .child(hint(
                    "Detaching only takes it off this session's review: the worktree stays on disk.",
                ))
                .child(chips(vec![chip(
                    k,
                    format!("wt-detach-{root}"),
                    format!("Detach {}", label(root)),
                    false,
                    move |s| s.detach_worktree(r.clone()),
                )]));
        }
    }

    let candidates: Vec<&crate::api::KnownWorktree> = known
        .iter()
        .filter(|w| {
            !offered
                .iter()
                .any(|o| inside(o.as_deref().unwrap_or(project), &w.path))
        })
        .collect();
    let filterable = candidates.len() > WORKTREE_FILTER_FROM;
    let typed = ld.worktree_filter.text.trim();
    let needle = typed.to_lowercase();
    let shown: Vec<El> = candidates
        .iter()
        .filter(|w| {
            let hay = format!("{} {}", w.path, w.branch.as_deref().unwrap_or_default());
            !filterable || needle.is_empty() || hay.to_lowercase().contains(&needle)
        })
        .map(|w| {
            let p = w.path.clone();
            chip(
                k,
                format!("wt-attach-{p}"),
                format!("+ {}", label(&w.path)),
                false,
                move |s| s.attach_worktree(p.clone()),
            )
        })
        .collect();
    let title = "ATTACH A WORKTREE · kept with this session";
    let mut attach = col().w_full().gap(6.0).child(section_title(k, title));
    if filterable {
        attach = attach.child(
            TextInput::new(&ld.worktree_filter)
                .placeholder("Filter worktrees…")
                .width(Some(280.0))
                .on_edit(|s: &mut Hooked| &mut s.lens_data.worktree_filter)
                .build(k)
                .key("wt-filter"),
        );
    }
    attach = if ld.known_worktrees.is_none() {
        attach.child(hint("Looking for worktrees…"))
    } else if shown.is_empty() {
        attach.child(hint(&if filterable && !needle.is_empty() {
            format!("No other worktree matching “{typed}”.")
        } else {
            "No other worktree.".to_string()
        }))
    } else {
        attach.child(chips(shown))
    };

    col()
        .key("review-worktree")
        .w_full()
        .max_h(340.0)
        .px(12.0)
        .py(8.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_weak)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(col().w_full().gap(10.0).child(under).child(attach))
}

fn turns_panel(s: &Hooked, d: &Detail, k: &Kit) -> El {
    let ld = &s.lens_data;
    let files_of = |turn: usize| {
        d.changes
            .iter()
            .filter(|c| {
                c.raw_ops
                    .iter()
                    .any(|o| crate::lenses::op_turn(&d.change_turns, o) == turn)
            })
            .count()
    };
    let mut list = col().w_full().gap(1.0);
    let all = ld.turns.is_empty();
    list = list.child(
        k.interactive(
            row()
                .key("turn-all")
                .role("checkbox")
                .checked(all)
                .w_full()
                .h(28.0)
                .px(8.0)
                .gap(8.0)
                .center_y()
                .radius(k.radius.sm)
                .cursor(Cursor::Pointer)
                .child(glyph(
                    if all {
                        &icons::CIRCLE_CHECK
                    } else {
                        &icons::CIRCLE
                    },
                    13.0,
                    if all { k.c.icon_accent } else { k.c.icon_faint },
                ))
                .child(
                    text("The whole conversation (net change)")
                        .font(k.ty.text_small_medium)
                        .color(k.c.text_base),
                ),
        )
        .on_press(|s: &mut Hooked| s.toggle_turn(None)),
    );
    for t in &d.change_turns {
        let n = files_of(t.turn);
        if n == 0 {
            continue;
        }
        let on = ld.turns.contains(&t.turn);
        let turn = t.turn;
        list = list.child(
            k.interactive(
                row()
                    .key(format!("turn-{turn}"))
                    .role("checkbox")
                    .checked(on)
                    .w_full()
                    .h(28.0)
                    .px(8.0)
                    .gap(8.0)
                    .center_y()
                    .radius(k.radius.sm)
                    .cursor(Cursor::Pointer)
                    .child(glyph(
                        if on {
                            &icons::CIRCLE_CHECK
                        } else {
                            &icons::CIRCLE
                        },
                        13.0,
                        if on { k.c.icon_accent } else { k.c.icon_faint },
                    ))
                    .child(
                        text(format!("P{}", turn + 1))
                            .font(k.ty.text_small_medium)
                            .color(k.c.text_muted)
                            .w(34.0),
                    )
                    .child(
                        text(fmt::first_line(&t.prompt, 140))
                            .font(k.ty.text_small)
                            .color(k.c.text_base)
                            .truncate()
                            .grow(1.0)
                            .min_w(0.0),
                    )
                    .child(
                        text(format!("{n} file{}", if n == 1 { "" } else { "s" }))
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_faint),
                    ),
            )
            .on_press(move |s: &mut Hooked| s.toggle_turn(Some(turn))),
        );
    }
    col()
        .key("review-turns")
        .w_full()
        .max_h(280.0)
        .px(12.0)
        .py(6.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_weak)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(list)
}

fn thread_row(s: &Hooked, k: &Kit, t: &serde_json::Value, archived: bool) -> El {
    let tid = t["id"].as_str().unwrap_or("").to_string();
    let anchor = crate::lenses::anchor_label(t);
    let first = fmt::first_line(t["messages"][0]["text"].as_str().unwrap_or(""), 90);
    let sent = t["sent"].as_bool() == Some(true);
    let armed = s.lens_data.delete_armed.as_deref() == Some(tid.as_str());
    // No scope shows a retired key any more, nor a worktree the session no longer offers.
    let reachable = archived
        || match crate::lenses::thread_context(t["opIndex"].as_str().unwrap_or("")) {
            Some(crate::lenses::ThreadContext::Worktree { root }) => {
                s.review_worktrees().contains(&root)
            }
            Some(_) => true,
            None => false,
        };
    let (j, d, r) = (tid.clone(), tid.clone(), tid.clone());
    let label = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(1.0)
        .child(
            row()
                .gap(6.0)
                .child(
                    text(anchor)
                        .font(k.ty.text_xsmall_medium)
                        .color(k.c.text_muted),
                )
                .child(
                    text(match (archived, sent) {
                        (true, true) => "",
                        (true, false) => "never sent",
                        (false, true) => "sent",
                        (false, false) => "pending",
                    })
                    .font(k.ty.text_xsmall)
                    .color(if archived {
                        k.c.text_faint
                    } else if sent {
                        k.c.info.fg
                    } else {
                        k.c.warning.fg
                    }),
                )
                .child(if reachable {
                    el()
                } else {
                    text("unreachable")
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_faint)
                })
                .child(match t["messages"].as_array().map_or(0, Vec::len) {
                    0 | 1 => el(),
                    n => text(format!("{n} msg"))
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_faint),
                }),
        )
        .child(
            text(first)
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .truncate(),
        );
    // An archived thread is out of the diff, so its row has nowhere to jump to; nor has one
    // written on a diff no scope produces any more.
    let label = if archived {
        label.help("Archived: restore it to see it in the diff again")
    } else if !reachable {
        label.help(crate::lenses::UNREACHABLE)
    } else {
        k.interactive(label.role("link").cursor(Cursor::Pointer))
            .on_press_tx(move |s: &mut Hooked, tx| s.jump_to_thread(&j, tx))
    };
    let line = row()
        .key(format!("tl-{tid}"))
        .w_full()
        .gap(6.0)
        .center_y()
        .child(label)
        .child(
            rune_kit::IconButton::new(if archived {
                &icons::UNARCHIVE
            } else {
                &icons::ARCHIVE
            })
            .variant(rune_kit::IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label(if archived { "Restore" } else { "Archive" })
            .help(if archived {
                "Restore: put it back in the diff"
            } else {
                "Archive: take it out of the diff, keep the conversation"
            })
            .on_press(move |s: &mut Hooked| s.archive_thread(r.clone(), !archived))
            .build(k),
        );
    line.child(
        Button::new(if armed { "Delete?" } else { "×" })
            .variant(if armed {
                ButtonVariant::Danger
            } else {
                ButtonVariant::GhostFaint
            })
            .control_size(ControlSize::Small)
            .help("Delete this thread (click twice)")
            .on_press(move |s: &mut Hooked| {
                if s.lens_data.delete_armed.as_deref() == Some(d.as_str()) {
                    s.lens_data.delete_armed = None;
                    s.delete_thread(d.clone());
                } else {
                    s.lens_data.delete_armed = Some(d.clone());
                }
            })
            .build(k),
    )
}

fn threads_panel(s: &Hooked, k: &Kit) -> El {
    let threads = &s.lens_data.threads;
    let mut c = col().w_full().gap(10.0).padding(10.0);
    for archived in [false, true] {
        let list: Vec<&serde_json::Value> = threads
            .iter()
            .filter(|t| (t["status"] == "archived") == archived)
            .collect();
        if list.is_empty() {
            continue;
        }
        c = c.child(section_title(
            k,
            if archived { "ARCHIVED" } else { "COMMENTS" },
        ));
        let mut files: Vec<&str> = Vec::new();
        for t in &list {
            let f = t["file"].as_str().unwrap_or("");
            if !files.contains(&f) {
                files.push(f);
            }
        }
        for f in files {
            let mut group: Vec<&&serde_json::Value> = list
                .iter()
                .filter(|t| t["file"].as_str() == Some(f))
                .collect();
            group.sort_by_key(|t| {
                (
                    t["sent"].as_bool() == Some(true),
                    t["start"].as_u64().unwrap_or(0),
                )
            });
            c = c.child(
                text(f.rsplit('/').next().unwrap_or(f).to_string())
                    .font(k.ty.text_xsmall_medium)
                    .color(k.c.text_faint)
                    .help(f.to_string()),
            );
            for t in group {
                c = c.child(thread_row(s, k, t, archived));
            }
        }
    }
    if threads.is_empty() {
        c = c.child(
            text("No comments yet. + on a line starts one.")
                .font(k.ty.text_small)
                .color(k.c.text_faint),
        );
    }
    c = c.child(pull_request_card(s, k));
    row()
        .key("review-threads")
        .w(column_width(s, s.review_threads_w))
        .h_full()
        .border_sides([0.0, 0.0, 0.0, 1.0], k.c.border_weak)
        .child(column_grip(
            "threads-resize",
            |s| s.review_threads_w,
            |s, w| s.review_threads_w = w,
            |s, w| s.save_pref("reviewThreadsW", &w),
        ))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .h_full()
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(c),
        )
}

fn pull_request_card(s: &Hooked, k: &Kit) -> El {
    let links = s.detail.as_ref().map_or(&[][..], |d| &d.pr_links[..]);
    let mut c = col()
        .key("review-pr")
        .w_full()
        .gap(8.0)
        .pt(8.0)
        .child(section_title(k, "PULL REQUEST"));
    for l in links {
        let url = l.clone();
        let short = l
            .split_once("://")
            .and_then(|(_, rest)| rest.split_once('/'))
            .map_or(l.as_str(), |(_, path)| path);
        c = c.child(
            k.interactive(
                row()
                    .key(format!("review-pr-{l}"))
                    .w_full()
                    .gap(6.0)
                    .center_y()
                    .child(super::glyph(&icons::PULL_REQUEST, 13.0, k.c.text_muted))
                    .child(
                        text(short.to_string())
                            .font(k.ty.text_small)
                            .color(k.c.text_base)
                            .truncate_head(),
                    ),
            )
            .on_press_tx(move |s: &mut Hooked, tx| crate::app::open_link(s, &url, tx)),
        );
    }
    if links.is_empty() {
        c = c.child(
            text("No PR yet. Let the session push the branch and draft the description.")
                .font(k.ty.text_small)
                .color(k.c.text_faint),
        );
    }
    c.child(
        Button::new(if s.sending {
            "Asking…"
        } else {
            "Ask Claude to open the PR"
        })
        .icon(&icons::PULL_REQUEST)
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .disabled(s.sending || s.detail.is_none())
        .help("Ask the session to push the branch and open a pull request")
        .on_press(|s: &mut Hooked| s.ask_open_pr())
        .build(k),
    )
}

fn rendered_panel(s: &Hooked, k: &Kit) -> El {
    use crate::mddiff::{Kind, covered, file_pieces};
    let ld = &s.lens_data;
    let file = ld.diff.visible_file();
    let Some(f) = ld.diff.files().get(file).filter(|f| is_markdown(f.path())) else {
        return el();
    };
    let pieces = file_pieces(f);
    let lit = ld
        .diff
        .selection()
        .filter(|sel| sel.file == file)
        .and_then(|sel| covered(&pieces, sel));
    let mut doc = col().w_full().gap(2.0);
    if pieces.is_empty() {
        doc = doc.child(
            text("Empty document.")
                .font(k.ty.text_small)
                .color(k.c.text_faint),
        );
    }
    for (i, p) in pieces.into_iter().enumerate() {
        let (sign, tint) = match p.kind {
            Kind::Add => ("+", Some(k.c.success)),
            Kind::Del => ("−", Some(k.c.danger)),
            Kind::Ctx => ("", None),
        };
        let fill = if lit.as_ref().is_some_and(|r| r.contains(&i)) {
            Some(k.c.info)
        } else {
            tint
        };
        let source = p.source();
        let mut b = row()
            .key(format!("mdd-{i}"))
            .w_full()
            .py(2.0)
            .gap(6.0)
            .child(
                text(sign)
                    .font(k.ty.mono)
                    .color(tint.map_or(k.c.text_faint, |t| t.fg))
                    .w(14.0),
            )
            .child(
                col()
                    .grow(1.0)
                    .min_w(0.0)
                    .child(super::md(p.text).selectable(true).build(k)),
            );
        if let Some(t) = fill {
            b = b.fill(t.bg).border_sides([0.0, 0.0, 0.0, 3.0], t.icon);
        }
        if let Some((side, lines)) = source {
            b = b.on_press_tx(move |s: &mut Hooked, tx| {
                s.show_md_source(file, side, lines.clone(), tx)
            });
        }
        doc = doc.child(b);
    }
    row()
        .key("review-rendered")
        .w(column_width(s, s.rendered_w))
        .h_full()
        .border_sides([0.0, 0.0, 0.0, 1.0], k.c.border_weak)
        .child(column_grip(
            "rendered-resize",
            |s| s.rendered_w,
            |s, w| s.rendered_w = w,
            |s, w| s.save_pref("renderedW", &w),
        ))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .h_full()
                .child(
                    row()
                        .w_full()
                        .h(32.0)
                        .px(12.0)
                        .center_y()
                        .child(section_title(k, "RENDERED"))
                        .child(el().grow(1.0))
                        .child(
                            text(f.path().rsplit('/').next().unwrap_or("").to_string())
                                .font(k.ty.text_xsmall)
                                .color(k.c.text_faint),
                        ),
                )
                .child(
                    col()
                        .w_full()
                        .grow(1.0)
                        .min_h(0.0)
                        .pr(16.0)
                        .pb(16.0)
                        .scroll(ScrollSpec {
                            stick_bottom: false,
                        })
                        .child(doc),
                ),
        )
}

fn file_actions(s: &Hooked, k: &Kit, i: usize) -> El {
    let mut r = row().gap(6.0).center_y();
    if s.lens_data
        .diff
        .files()
        .get(i)
        .is_some_and(|f| is_markdown(f.path()))
    {
        let on = s.lens_data.rendered;
        r = r.child(
            Button::new("Rendered")
                .icon(&icons::EYE)
                .variant(if on {
                    ButtonVariant::Outline
                } else {
                    ButtonVariant::GhostMuted
                })
                .control_size(ControlSize::Small)
                .help("Show the document rendered beside its diff")
                .on_press_tx(move |s: &mut Hooked, tx| {
                    s.lens_data.rendered = !s.lens_data.rendered;
                    s.lens_data.diff.scroll_to_file(i, tx);
                })
                .build(k),
        );
    }
    // An editor would open on this machine: not offered for a remote session's files.
    let local = s
        .selected
        .as_deref()
        .and_then(|id| s.session(id))
        .is_none_or(|x| x.remote.is_none());
    let absolute = s
        .lens_data
        .anchors
        .get(i)
        .is_some_and(|(path, _)| path.starts_with('/'));
    if local && absolute {
        r = r.child(
            rune_kit::IconButton::new(&icons::CODE)
                .variant(rune_kit::IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label("Open in editor")
                .help("Open this file in the editor chosen in Settings")
                .on_press(move |s: &mut Hooked| s.open_in_editor(i))
                .build(k),
        );
    }
    let binary = s.lens_data.diff.files().get(i).is_some_and(|f| f.binary);
    // A truncated diff holds part of the file: edit it once it is loaded whole.
    if s.can_edit_lines() && !binary && s.truncated_at(i).is_none() {
        r = r.child(if s.lens_data.diff.editing() == Some(i) {
            Button::new("Done")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .help("Stop editing: what is left is saved, and the diff is read again (Escape)")
                .on_press(|s: &mut Hooked| s.close_in_place())
                .build(k)
                .key(format!("in-place-done-{i}"))
        } else {
            Button::new("Edit")
                .icon(&icons::PENCIL)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .help("Edit this file right in its diff: click a line and type, it saves as you go")
                .on_press(move |s: &mut Hooked| s.start_in_place(i))
                .build(k)
                .key(format!("in-place-edit-{i}"))
        });
    }
    if let Some(path) = s.truncated_at(i) {
        let loading = s.lens_data.full.contains_key(&path);
        r = r.child(
            Button::new(if loading {
                "Loading…"
            } else {
                "Truncated · load the full diff"
            })
            .variant(ButtonVariant::Warning)
            .control_size(ControlSize::Small)
            .disabled(loading)
            .on_press(move |s: &mut Hooked| s.load_full_change(path.clone()))
            .build(k),
        );
    }
    r.child(reviewed_toggle(s, k, i))
}

fn reviewed_toggle(s: &Hooked, k: &Kit, i: usize) -> El {
    let on = s.is_reviewed(i);
    Button::new(if on { "Reviewed" } else { "Mark reviewed" })
        .icon(if on {
            &icons::CIRCLE_CHECK
        } else {
            &icons::CIRCLE
        })
        .variant(if on {
            ButtonVariant::Outline
        } else {
            ButtonVariant::GhostMuted
        })
        .control_size(ControlSize::Small)
        .help("Mark this file reviewed (v)")
        .on_press_tx(move |s: &mut Hooked, tx| s.toggle_reviewed(i, Some(tx)))
        .build(k)
}

/// How narrow and how wide the files rail can be dragged, as on the web.
const FILES_W: (f32, f32) = (150.0, 520.0);

fn files_rail(s: &Hooked, k: &Kit, width: f32) -> El {
    let ld = &s.lens_data;
    let files = ld.diff.files();
    let visible = ld.diff.visible_file();
    let done = s.reviewed_count();
    let mut list = col().w_full().gap(1.0);
    // A load still in flight when the source changed would leave the previous tree's repos behind.
    let repos: &[String] = if ld.review_source == ReviewSource::Tree {
        &ld.file_repos
    } else {
        &[]
    };
    for (i, f) in files.iter().enumerate() {
        if let Some(repo) = repos.get(i)
            && (i == 0 || repos.get(i - 1) != Some(repo))
        {
            list = list.child(
                row()
                    .key(format!("rf-repo-{i}"))
                    .w_full()
                    .h(24.0)
                    .px(8.0)
                    .gap(6.0)
                    .center_y()
                    .child(glyph(&icons::FOLDER, 11.0, k.c.icon_muted))
                    .child(
                        text(repo.clone())
                            .font(k.ty.text_small_medium)
                            .color(k.c.text_base)
                            .truncate()
                            .min_w(0.0),
                    ),
            );
        }
        let on = i == visible;
        let reviewed = s.is_reviewed(i);
        let path = f.path().to_string();
        let (file, part) = path.split_once(" · ").unwrap_or((path.as_str(), ""));
        let base = file.rsplit('/').next().unwrap_or(file);
        let name = if part.is_empty() {
            base.to_string()
        } else {
            format!("{base} · {}", part.trim_start_matches("edit "))
        };
        list = list.child(
            row()
                .key(format!("rf-{i}"))
                .w_full()
                .h(28.0)
                .pl(4.0)
                .pr(8.0)
                .gap(4.0)
                .center_y()
                .radius(k.radius.sm)
                .fill(if on { k.c.layer_02 } else { Color::TRANSPARENT })
                .child(
                    k.interactive(
                        row()
                            .role("checkbox")
                            .checked(reviewed)
                            .label(format!("{name} reviewed"))
                            .size(22.0, 22.0)
                            .center()
                            .cursor(Cursor::Pointer)
                            .child(glyph(
                                if reviewed {
                                    &icons::CIRCLE_CHECK
                                } else {
                                    &icons::CIRCLE
                                },
                                13.0,
                                if reviewed {
                                    k.c.success.icon
                                } else {
                                    k.c.icon_faint
                                },
                            )),
                    )
                    .on_press_tx(move |s: &mut Hooked, tx| s.toggle_reviewed(i, Some(tx))),
                )
                .child(
                    k.interactive(
                        row()
                            .role("link")
                            .grow(1.0)
                            .min_w(0.0)
                            .h_full()
                            .gap(6.0)
                            .center_y()
                            .cursor(Cursor::Pointer)
                            .help(path.clone())
                            .child(
                                text(name)
                                    .font(k.ty.text_small)
                                    .color(if reviewed {
                                        k.c.text_faint
                                    } else {
                                        k.c.text_base
                                    })
                                    .truncate()
                                    .grow(1.0)
                                    .min_w(0.0),
                            )
                            .child(match ld.badges.get(i).copied().unwrap_or_default() {
                                "" => el(),
                                badge => row()
                                    .px(4.0)
                                    .radius(k.radius.sm)
                                    .border(1.0, k.c.border_weak)
                                    .help(if badge == "cmd" {
                                        "Changed by a shell command, not an edit tool"
                                    } else {
                                        "Changed by a subagent"
                                    })
                                    .child(
                                        text(badge).font(k.ty.text_xsmall).color(k.c.text_faint),
                                    ),
                            })
                            .children(if f.binary {
                                vec![text("bin").font(k.ty.text_xsmall).color(k.c.text_faint)]
                            } else {
                                vec![
                                    text(format!("+{}", f.additions()))
                                        .font(k.ty.text_xsmall)
                                        .color(k.c.success.fg),
                                    text(format!("−{}", f.deletions()))
                                        .font(k.ty.text_xsmall)
                                        .color(k.c.danger.fg),
                                ]
                            }),
                    )
                    .on_press_tx(move |s: &mut Hooked, tx| s.lens_data.diff.scroll_to_file(i, tx)),
                ),
        );
    }
    let truncated = match ld.review_source {
        ReviewSource::Tree => ld.tree_truncated,
        ReviewSource::Worktree => ld.worktree.as_ref().is_some_and(|w| w.truncated),
        _ => false,
    };
    if truncated {
        list = list.child(
            text("File limit reached: some files are not listed.")
                .key("rf-truncated")
                .font(k.ty.text_xsmall)
                .color(k.c.text_faint)
                .wrap()
                .px(8.0)
                .py(6.0),
        );
    }
    // The grip on the rail's right edge: dragging it right widens the rail, Escape puts the
    // width back, and the release saves it.
    let grip = el()
        .key("rf-resize")
        .w(6.0)
        .h_full()
        .cursor(Cursor::ResizeColumn)
        .help("Drag to resize")
        .on_drag(|s: &mut Hooked, d: &mut rune::Drag, _| {
            if d.phase == Phase::Down {
                d.data = s.review_files_w;
            }
            if d.cancelled() {
                s.review_files_w = d.data;
                return;
            }
            s.review_files_w = (d.data + d.dx).clamp(FILES_W.0, FILES_W.1);
            if d.phase == Phase::Up {
                let w = s.review_files_w;
                s.save_pref("reviewFilesW", &w);
            }
        });
    let rail = col()
        .grow(1.0)
        .min_w(0.0)
        .h_full()
        .child(
            row()
                .w_full()
                .h(32.0)
                .px(10.0)
                .center_y()
                .child(section_title(k, "FILES"))
                .child(el().grow(1.0))
                .child(
                    text(format!("{done}/{} reviewed", files.len()))
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_faint),
                ),
        )
        .child(
            col()
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .px(4.0)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(list),
        )
        .child(
            col()
                .key("review-files-foot")
                .w_full()
                .px(10.0)
                .py(8.0)
                .gap(6.0)
                .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_weak)
                .child(
                    row()
                        .w_full()
                        .h(2.0)
                        .fill(k.c.layer_02)
                        .child(el().h_full().grow(done as f32).fill(k.c.success.icon))
                        .child(el().grow(files.len().saturating_sub(done) as f32)),
                )
                .child(
                    text("j/k hunks · [ ] files · v reviewed · + on a line comments")
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_faint)
                        .wrap(),
                ),
        );
    row()
        .key("review-files")
        .w(width)
        .h_full()
        .border_sides([0.0, 1.0, 0.0, 0.0], k.c.border_weak)
        .child(rail)
        .child(grip)
}

pub fn review(s: &Hooked, d: &Detail, k: &Kit) -> El {
    let ld = &s.lens_data;
    let sources: Vec<ReviewSource> = [
        ReviewSource::Claude,
        ReviewSource::Worktree,
        ReviewSource::Tree,
        ReviewSource::Branch,
    ]
    .into_iter()
    .collect();
    let labels: Vec<String> = sources
        .iter()
        .map(|x| match x {
            ReviewSource::Claude => format!(
                "{}'s edits · {}",
                fmt::agent_label(d.session.provider.as_deref()),
                d.changes.len()
            ),
            ReviewSource::Worktree => "Worktree".to_string(),
            ReviewSource::Tree => "Working tree".to_string(),
            ReviewSource::Branch => "Branch".to_string(),
        })
        .collect();
    let src = sources.iter().position(|&x| x == ld.review_source);
    let split = ld.diff.mode() == DiffMode::Split;
    // The bar holds more than a narrow window fits on one line: it wraps rather than push its
    // last controls (the layout toggle) out of the window.
    let mut top = row()
        .key("review-bar")
        .w_full()
        .min_h(44.0)
        .px(16.0)
        .py(7.0)
        .gap(10.0)
        .center_y()
        .flex_wrap()
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_weak)
        .child(
            SegmentedControl::new(&labels, src)
                .label("Diff source")
                .fit()
                .on_pick(move |s: &mut Hooked, i, _| {
                    if let Some(&x) = sources.get(i) {
                        s.set_review_source(x)
                    }
                })
                .build(k)
                .key("review-source"),
        )
        .child(
            text(format!(
                "{} file{} · {} hunks",
                ld.diff_count,
                if ld.diff_count == 1 { "" } else { "s" },
                ld.diff.files().iter().map(|f| f.hunks.len()).sum::<usize>()
            ))
            .font(k.ty.text_small)
            .color(k.c.text_faint),
        )
        .child(
            text(format!(
                "+{}",
                ld.diff.files().iter().map(|f| f.additions()).sum::<usize>()
            ))
            .font(k.ty.text_small)
            .color(k.c.success.fg),
        )
        .child(
            text(format!(
                "−{}",
                ld.diff.files().iter().map(|f| f.deletions()).sum::<usize>()
            ))
            .font(k.ty.text_small)
            .color(k.c.danger.fg),
        )
        .child(el().grow(1.0));
    if ld.diff_loading {
        top = top.child(Spinner::new().build(k));
    }
    if ld.review_source == ReviewSource::Branch {
        let label = match (&ld.branch, &ld.base) {
            (Some(b), Some(base)) => {
                // The review covers a contiguous slice: every commit between two picks counts.
                let n = ld.commits.len();
                let plural = if n == 1 { "" } else { "s" };
                let commits = match s.branch_span() {
                    _ if n == 0 => String::new(),
                    Some((lo, hi)) => format!(" · {} of {n} commit{plural}", hi - lo + 1),
                    None => format!(" · all {n} commit{plural}"),
                };
                format!("{b} vs {base}{commits}")
            }
            _ => "Loading branches…".to_string(),
        };
        let label = match ld
            .repos
            .iter()
            .find(|r| ld.branch_root.as_deref() == Some(r.root.as_str()))
        {
            Some(r) if ld.repos.len() > 1 => format!("{label} · {}", r.name()),
            _ => label,
        };
        top = top.child(
            Button::new(label)
                .icon(&icons::GIT_BRANCH)
                .variant(if ld.branch_open {
                    ButtonVariant::Outline
                } else {
                    ButtonVariant::GhostMuted
                })
                .control_size(ControlSize::Regular)
                .help("Pick the branch, its base and the commits to review")
                .on_press(|s: &mut Hooked| s.lens_data.branch_open = !s.lens_data.branch_open)
                .build(k)
                .key("review-branch-toggle"),
        );
    }
    if ld.review_source == ReviewSource::Worktree {
        let label = match s.review_worktree() {
            Some(root) => base_name(
                root.as_deref()
                    .or(d.session.project.as_deref())
                    .unwrap_or_default(),
            ),
            None => "Attach a worktree…".to_string(),
        };
        top = top.child(
            Button::new(label)
                .icon(&icons::GIT_BRANCH)
                .variant(if ld.worktree_open {
                    ButtonVariant::Outline
                } else {
                    ButtonVariant::GhostMuted
                })
                .control_size(ControlSize::Regular)
                .help("Pick the worktree under review, or attach another one to this session")
                .on_press(|s: &mut Hooked| s.toggle_worktree_picker())
                .build(k)
                .key("review-worktree-toggle"),
        );
    }
    if ld.review_source == ReviewSource::Worktree
        && let Some(wt) = ld.worktree.as_ref().filter(|w| w.merge_base.is_some())
    {
        top = top.child(
            row()
                .gap(6.0)
                .center_y()
                .child(glyph(&icons::GIT_BRANCH, 12.0, k.c.icon_muted))
                .child(
                    text(format!(
                        "{} vs {} · {} commit{} + uncommitted{}",
                        wt.branch.as_deref().unwrap_or("HEAD"),
                        wt.base.as_deref().unwrap_or_default(),
                        wt.commits,
                        if wt.commits == 1 { "" } else { "s" },
                        if wt.truncated { " · truncated" } else { "" }
                    ))
                    .font(k.ty.text_small)
                    .color(k.c.text_muted),
                ),
        );
    }
    if ld.review_source != ReviewSource::Claude {
        top = top.child(
            rune_kit::IconButton::new(&icons::RESTART)
                .variant(rune_kit::IconButtonVariant::GhostMuted)
                .label("Reload the diff")
                .help(match ld.review_source {
                    ReviewSource::Branch => "Reload the branches and the diff",
                    ReviewSource::Worktree => "Reload the worktree diff",
                    _ => "Reload the working-tree diff",
                })
                .disabled(ld.diff_loading)
                .on_press(|s: &mut Hooked| s.reload_review())
                .build(k)
                .key("review-reload"),
        );
    }
    // One prompt leaves nothing to narrow the review to.
    if ld.review_source == ReviewSource::Claude && d.change_turns.len() > 1 {
        let label = if ld.turns.is_empty() {
            "All prompts".to_string()
        } else {
            ld.turns
                .iter()
                .map(|t| format!("P{}", t + 1))
                .collect::<Vec<_>>()
                .join(", ")
        };
        top = top.child(
            Button::new(label)
                .icon(&icons::CHEVRON_DOWN)
                .variant(if ld.turns.is_empty() {
                    ButtonVariant::GhostMuted
                } else {
                    ButtonVariant::Outline
                })
                .control_size(ControlSize::Regular)
                .help("Review only what some of your prompts changed")
                .on_press(|s: &mut Hooked| s.lens_data.turns_open = !s.lens_data.turns_open)
                .build(k)
                .key("review-turns-toggle"),
        );
    }
    // A filter only narrows what is on screen: with every file hidden, the review still has a diff.
    if !ld.diff.files().is_empty() || !ld.hidden_files.is_empty() {
        top = top.child(
            Button::new(if ld.asking {
                "Asking…"
            } else {
                "Review with Claude"
            })
            .icon(&icons::BOT)
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Regular)
            .disabled(ld.asking)
            .help("Claude reviews the diff on screen and opens a thread for each finding")
            .on_press(|s: &mut Hooked| s.review_with_claude())
            .build(k)
            .key("review-claude"),
        );
    }
    let live = ld
        .threads
        .iter()
        .filter(|t| t["status"] != "archived")
        .count();
    top = top.child(
        Button::new(format!("Comments · {live}"))
            .icon(&icons::CONVERSE)
            .variant(if ld.threads_open {
                ButtonVariant::Outline
            } else {
                ButtonVariant::GhostMuted
            })
            .control_size(ControlSize::Regular)
            .help("Every comment of this review, archived ones included")
            .on_press(|s: &mut Hooked| s.lens_data.threads_open = !s.lens_data.threads_open)
            .build(k)
            .key("review-threads-toggle"),
    );
    let pending = s.pending_threads().len();
    if pending > 0 {
        top = top.child(
            Button::new(if ld.sending_review {
                "Sending…".to_string()
            } else {
                format!(
                    "Send {pending} comment{} to {}",
                    if pending == 1 { "" } else { "s" },
                    fmt::agent_label(d.session.provider.as_deref())
                )
            })
            .disabled(ld.sending_review)
            .icon(&icons::ARROW_UP)
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Regular)
            .on_press(|s: &mut Hooked| s.send_review())
            .build(k)
            .key("review-send"),
        );
    }
    // In the bar rather than the files rail, which a narrow lens hides: a filter that hid every
    // file must stay one click from undoing it.
    for hit in &ld.filter_hits {
        let on = s.review_hidden.contains(&hit.key);
        let key = hit.key.clone();
        top = top.child(
            Button::new(format!("{} · {}", hit.label, hit.files))
                .icon(&icons::EYE_OFF)
                .variant(if on {
                    ButtonVariant::Outline
                } else {
                    ButtonVariant::GhostMuted
                })
                .control_size(ControlSize::Regular)
                .help(if hit.title.is_empty() {
                    hit.label.clone()
                } else {
                    hit.title.clone()
                })
                .on_press(move |s: &mut Hooked| s.toggle_review_filter(&key))
                .build(k)
                .key(format!("review-filter-{}", hit.key)),
        );
    }
    top = top.child(
        Button::new("Compact")
            .variant(if s.review_compact {
                ButtonVariant::Outline
            } else {
                ButtonVariant::GhostMuted
            })
            .control_size(ControlSize::Regular)
            .help("Hide the unchanged lines around each change")
            .on_press(|s: &mut Hooked| {
                s.review_compact = !s.review_compact;
                let on = s.review_compact;
                s.save_pref("reviewCompact", &on);
            })
            .build(k)
            .key("review-compact"),
    );
    // A narrow lens shows its diff unified whatever is picked (see `fit_review`), so the
    // choice is not offered there.
    if !s.review_narrow() {
        top = top.child(
            SegmentedControl::new(&["Unified", "Split"], Some(usize::from(split)))
                .label("Diff layout")
                .fit()
                .on_pick(|s: &mut Hooked, i, _| s.pick_review_mode(i == 1))
                .build(k)
                .key("review-mode"),
        );
    }
    let body = if ld.diff.files().is_empty() {
        let note = empty(k, "review-empty", &crate::lenses::empty_message(ld));
        // The comments panel stays within reach of an empty diff: a comment written on
        // another scope is how to get back to it.
        if ld.threads_open {
            row()
                .key("review-body")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .child(col().grow(1.0).min_w(0.0).h_full().child(note))
                .child(threads_panel(s, k))
        } else {
            note
        }
    } else {
        let diff = col()
            .key("review-diff")
            .grow(1.0)
            .h_full()
            .min_w(0.0)
            // A narrow diff (a wide rendered column) would let the sticky file header spill
            // over the column beside it.
            .clip_rounded(0.0)
            // What is selected in the diff paints its other occurrences, and a ⌘-double-click
            // on a name opens its definition.
            .on_selection_change(|s: &mut Hooked, change, tx| {
                s.diff_selection_changed(change);
                if tx.mods().cmd
                    && !change.dragging()
                    && let Some(sel) = change.selection()
                {
                    s.def_from_selection(sel);
                }
            })
            .child(
                DiffView::new(
                    |s: &Hooked| &s.lens_data.diff,
                    |s: &mut Hooked| &mut s.lens_data.diff,
                )
                .key("diff")
                .annotation({
                    let k = k.clone();
                    move |s: &Hooked, a: &Annotation| annotation(s, a, &k)
                })
                .on_comment(|s: &mut Hooked, range, _| s.start_comment(range))
                .on_visible_file(|_: &mut Hooked, _| {})
                .on_select(|s: &mut Hooked, sel, tx| {
                    s.blame_line(sel);
                    s.reveal_md_block(sel, tx);
                    if tx.mods().cmd
                        && let Some(r) = sel
                    {
                        let word = tx.text_selection().map(|t| t.text().trim().to_string());
                        s.def_click(r, word);
                    }
                })
                .header_actions({
                    let k = k.clone();
                    move |s: &Hooked, i| file_actions(s, &k, i)
                })
                .on_edit(|s: &mut Hooked, file, ev, tx| s.on_diff_edit(file, ev, tx))
                .build(s, k),
            );
        // A narrow lens keeps its room for the diff: the rail shrinks, and gives way entirely
        // to a column opened beside the diff, or when there is no room left for it.
        let narrow = s.review_narrow();
        let rail =
            s.review_w >= crate::lenses::NO_RAIL_W && !(narrow && (ld.rendered || ld.threads_open));
        let mut body = row().key("review-body").w_full().grow(1.0).min_h(0.0);
        if rail {
            let w = s.review_files_w.clamp(FILES_W.0, FILES_W.1);
            body = body.child(files_rail(s, k, if narrow { w.min(180.0) } else { w }));
        }
        body = body.child(diff);
        if ld.rendered {
            body = body.child(rendered_panel(s, k));
        }
        if ld.threads_open {
            body = body.child(threads_panel(s, k));
        }
        body
    };
    let mut out = col()
        .key("review")
        .w_full()
        .h_full()
        .on_layout(|s: &mut Hooked, r: [f32; 4]| {
            if (s.review_w - r[2]).abs() > 0.5 {
                s.review_w = r[2];
            }
        })
        .child(top);
    if let Some(b) = s.blame_text() {
        out = out.child(
            row()
                .key("review-blame")
                .w_full()
                .h(26.0)
                .px(16.0)
                .gap(8.0)
                .center_y()
                .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_weak)
                .child(glyph(&icons::GIT_BRANCH, 12.0, k.c.icon_muted))
                .child(
                    text(b)
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_muted)
                        .truncate()
                        .grow(1.0)
                        .min_w(0.0),
                ),
        );
    }
    if ld.turns_open && ld.review_source == ReviewSource::Claude {
        out = out.child(turns_panel(s, d, k));
    }
    if ld.branch_open && ld.review_source == ReviewSource::Branch {
        out = out.child(branch_panel(s, k));
    }
    if ld.worktree_open && ld.review_source == ReviewSource::Worktree {
        out = out.child(worktree_panel(s, d, k));
    }
    if ld.review_source == ReviewSource::Branch
        && ld.branch_info.merged
        && !ld.diff.files().is_empty()
    {
        out = out.child(
            row()
                .key("review-merged")
                .w_full()
                .h(28.0)
                .px(16.0)
                .gap(8.0)
                .center_y()
                .fill(k.c.success.bg)
                .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_weak)
                .child(glyph(&icons::CIRCLE_CHECK, 12.0, k.c.success.icon))
                .child(
                    text(format!(
                        "Already merged into {}: showing the branch's historical diff, recovered from its merge commit.",
                        ld.base.as_deref().unwrap_or("its base")
                    ))
                    .font(k.ty.text_xsmall)
                    .color(k.c.text_muted)
                    .truncate()
                    .grow(1.0)
                    .min_w(0.0),
                ),
        );
    }
    out.child(body)
}

fn mcp_dot(k: &Kit, state: &str) -> Color {
    match state {
        "connected" => k.c.success.icon,
        "needs-auth" | "needs_auth" | "auth" | "legacy" => k.c.warning.icon,
        "failed" | "error" => k.c.danger.icon,
        _ => k.c.icon_faint,
    }
}

fn mcp_row(s: &Hooked, x: &McpServer, k: &Kit) -> El {
    let open = s.lens_data.mcp_open.as_deref() == Some(x.name.as_str());
    // OAuth login/logout is the Claude Code flow; pi has nothing to re-authenticate here, but its
    // servers can be managed (enable/disable, edit, remove), since they live in editable mcp.json files.
    let is_pi = s.lens_data.mcp_provider.as_deref() == Some("pi");
    let oauth = x.authable && !is_pi;
    let (n1, n2, n3, n4, n5, n6) = (
        x.name.clone(),
        x.name.clone(),
        x.name.clone(),
        x.name.clone(),
        x.name.clone(),
        x.name.clone(),
    );
    let mut actions = row().gap(6.0).center_y().child(
        Button::new(if open { "Hide" } else { "Details" })
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut Hooked| s.mcp_toggle_detail(n1.clone()))
            .build(k)
            .key(format!("mcp-det-{}", x.name)),
    );
    // A session of another machine: its servers are shown, never changed from here.
    let can_edit = s.lens_data.mcp_node.is_none();
    if is_pi && can_edit {
        let armed = s.lens_data.mcp_delete_armed.as_deref() == Some(x.name.as_str());
        let disabled = x.enabled == Some(false) || x.state == "disabled";
        actions = actions
            .child(
                Button::new(if disabled { "Enable" } else { "Disable" })
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut Hooked| s.mcp_toggle_enabled(n4.clone()))
                    .build(k)
                    .key(format!("mcp-tgl-{}", x.name)),
            )
            .child(
                Button::new("Edit")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut Hooked| s.mcp_open_editor(Some(n5.clone())))
                    .build(k)
                    .key(format!("mcp-edit-{}", x.name)),
            );
        // A legacy server (old config.toml) is in no mcp.json: no Remove,
        // the migration writes it to ~/.pi/agent/mcp.json.
        if x.state == "legacy" {
            actions = actions.child(
                Button::new("Migrer")
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .help("Copy this server to ~/.pi/agent/mcp.json (pi 1.6 no longer reads config.toml)")
                    .on_press(|s: &mut Hooked| s.mcp_migrate_legacy())
                    .build(k)
                    .key(format!("mcp-mig-{}", x.name)),
            );
        } else {
            actions = actions.child(
                Button::new(if armed { "Delete?" } else { "Remove" })
                    .variant(if armed {
                        ButtonVariant::Danger
                    } else {
                        ButtonVariant::GhostFaint
                    })
                    .control_size(ControlSize::Small)
                    .help("Remove this server (click twice)")
                    .on_press(move |s: &mut Hooked| s.mcp_remove_server(n6.clone()))
                    .build(k)
                    .key(format!("mcp-del-{}", x.name)),
            );
        }
    }
    if oauth && can_edit {
        actions = actions
            .child(
                Button::new("Re-authenticate")
                    .variant(if x.state == "connected" {
                        ButtonVariant::GhostMuted
                    } else {
                        ButtonVariant::Contrast
                    })
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut Hooked| s.mcp_reauth(n2.clone()))
                    .build(k)
                    .key(format!("mcp-auth-{}", x.name)),
            )
            .child(
                Button::new("Log out")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut Hooked| s.mcp_logout(n3.clone()))
                    .build(k)
                    .key(format!("mcp-out-{}", x.name)),
            );
    }
    let mut card = col()
        .key(format!("mcp-{}", x.name))
        .w_full()
        .padding(10.0)
        .gap(6.0)
        .radius(k.radius.md)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_weak)
        .child(
            row()
                .w_full()
                .gap(10.0)
                .center_y()
                .child(el().size(8.0, 8.0).radius(4.0).fill(mcp_dot(k, &x.state)))
                .child(
                    text(x.name.clone())
                        .font(k.ty.ui_medium)
                        .color(k.c.text_base),
                )
                .child(
                    text(format!(
                        "{} · {}",
                        x.transport.clone().unwrap_or_default(),
                        x.target.clone().unwrap_or_default()
                    ))
                    .font(k.ty.text_xsmall)
                    .color(k.c.text_faint)
                    .truncate()
                    .grow(1.0)
                    .shrink(),
                )
                .child(
                    text(x.status.clone().unwrap_or_else(|| x.state.clone()))
                        .font(k.ty.text_small)
                        .color(k.c.text_muted),
                )
                .child(actions),
        );
    if open {
        let raw = s
            .lens_data
            .mcp_detail
            .get(&x.name)
            .cloned()
            .unwrap_or_else(|| "Loading…".into());
        card = card.child(
            text(raw)
                .font(k.ty.mono)
                .color(k.c.text_muted)
                .wrap_anywhere()
                .selectable(true),
        );
    }
    card
}

/// Add/edit form of a pi MCP server: name + scope (project/user) + JSON config.
fn mcp_editor(s: &Hooked, k: &Kit) -> Option<El> {
    let ed = s.lens_data.mcp_editor.as_ref()?;
    let title = match &ed.original_name {
        Some(n) => format!("Edit “{n}”"),
        None => "Add an MCP server".to_string(),
    };
    let labels = ["Project · .pi/mcp.json", "User · ~/.pi/agent/mcp.json"];
    let mut c = col()
        .key("mcp-editor")
        .w_full()
        .padding(12.0)
        .gap(8.0)
        .radius(k.radius.md)
        .fill(k.c.surface_raised)
        .border(1.0, k.c.border_base);
    c = c.child(
        row()
            .w_full()
            .child(
                text(title)
                    .font(k.ty.ui_medium)
                    .color(k.c.text_base)
                    .grow(1.0),
            )
            .child(
                Button::new("Close")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut Hooked| s.mcp_close_editor())
                    .build(k)
                    .key("mcp-editor-close"),
            ),
    );
    c = c.child(
        row()
            .gap(10.0)
            .child(
                TextInput::new(&ed.name)
                    .placeholder("server-name")
                    .width(Some(220.0))
                    .on_edit(|s: &mut Hooked| {
                        &mut s.lens_data.mcp_editor.as_mut().expect("editor").name
                    })
                    .build(k)
                    .key("mcp-editor-name"),
            )
            .child(
                SegmentedControl::new(&labels, Some(ed.scope))
                    .on_pick(|s: &mut Hooked, i, _| {
                        if let Some(e) = s.lens_data.mcp_editor.as_mut() {
                            e.scope = i;
                        }
                    })
                    .build(k)
                    .key("mcp-editor-scope"),
            ),
    );
    c = c.child(
        text("Config JSON — stdio: {\"command\",\"args\",\"env\"} · http: {\"url\",\"headers\",\"type\"} · \"enabled\": false to disable")
            .font(k.ty.text_xsmall)
            .color(k.c.text_faint),
    );
    c = c.child(
        TextArea::new(&ed.json)
            .placeholder("{ \"command\": \"…\", \"args\": [] }")
            .width(None)
            .auto_grow(4, 14)
            .on_edit(|s: &mut Hooked| &mut s.lens_data.mcp_editor.as_mut().expect("editor").json)
            .on_key(|s: &mut Hooked, ev: &rune::KeyEvent, _| match ev.key {
                rune::Key::Enter if ev.mods.cmd => {
                    s.mcp_save_editor();
                    true
                }
                rune::Key::Escape => {
                    s.mcp_close_editor();
                    true
                }
                _ => false,
            })
            .build(k)
            .key("mcp-editor-json"),
    );
    if let Some(e) = &ed.error {
        c = c.child(
            text(e.clone())
                .font(k.ty.text_xsmall)
                .color(k.c.danger.icon),
        );
    }
    c = c.child(
        row()
            .gap(8.0)
            .child(
                Button::new("Save")
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .disabled(ed.name.text.trim().is_empty())
                    .on_press(|s: &mut Hooked| s.mcp_save_editor())
                    .build(k)
                    .key("mcp-editor-save"),
            )
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut Hooked| s.mcp_close_editor())
                    .build(k)
                    .key("mcp-editor-cancel"),
            ),
    );
    Some(c)
}

fn mcp_login(s: &Hooked, k: &Kit) -> El {
    let Some(l) = s.lens_data.mcp_login.as_ref() else {
        return el();
    };
    let mut c = col()
        .key("mcp-login")
        .w_full()
        .padding(14.0)
        .gap(10.0)
        .radius(k.radius.lg)
        .fill(k.c.surface_raised)
        .border(1.0, k.c.info.border)
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    text(format!("Signing in to {}", l.name))
                        .font(k.ty.ui_medium)
                        .color(k.c.text_base),
                )
                .child(el().grow(1.0))
                .child(if l.done {
                    el()
                } else {
                    Spinner::new().build(k)
                }),
        );
    if let Some(url) = l.url.clone() {
        c = c.child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    Button::new("Open the sign-in page")
                        .icon(&icons::LINK)
                        .variant(ButtonVariant::Contrast)
                        .on_press_tx({
                            let url = url.clone();
                            move |_: &mut Hooked, tx| {
                                let _ = tx.open_url(&url);
                            }
                        })
                        .build(k)
                        .key("mcp-login-open"),
                )
                .child(
                    text(url)
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_faint)
                        .truncate()
                        .shrink(),
                ),
        );
    }
    if l.done {
        let msg = if l.out_of_band {
            "Finish the approval on claude.ai; the connector picks it up next time Claude Code starts."
        } else if l.exit_code == Some(0) {
            "Signed in."
        } else {
            "The login ended without success; see the output below."
        };
        c = c.child(text(msg).font(k.ty.ui).color(k.c.text_muted).wrap());
    } else if l.needs_paste {
        c = c.child(
            TextInput::new(&s.lens_data.mcp_redirect)
                .placeholder("Paste the redirect URL from the browser…")
                .width(None)
                .on_edit(|s: &mut Hooked| &mut s.lens_data.mcp_redirect)
                .on_submit(|s: &mut Hooked, _| s.mcp_send_redirect())
                .build(k)
                .key("mcp-redirect"),
        );
    }
    if !l.output.trim().is_empty() {
        c = c.child(
            col()
                .w_full()
                .max_h(160.0)
                .scroll(ScrollSpec { stick_bottom: true })
                .child(
                    text(l.output.trim().to_string())
                        .font(k.ty.mono)
                        .color(k.c.text_faint)
                        .wrap_anywhere(),
                ),
        );
    }
    c.child(
        row().justify_end().child(
            Button::new(if l.done { "Close" } else { "Cancel" })
                .variant(ButtonVariant::Outline)
                .on_press(|s: &mut Hooked| s.mcp_cancel_login())
                .build(k)
                .key("mcp-login-cancel"),
        ),
    )
}

pub fn mcp(s: &Hooked, d: &Detail, k: &Kit) -> El {
    let ld = &s.lens_data;
    let project = d.session.project.clone().unwrap_or_default();
    let mut top = bar(k, "mcp-bar")
        .child(glyph(&icons::PLUG, 14.0, k.c.icon_muted))
        .child(
            text(format!("MCP servers · {project}"))
                .font(k.ty.ui_medium)
                .color(k.c.text_base)
                .truncate()
                .shrink(),
        )
        .child(el().grow(1.0));
    if ld.mcp_loading {
        top = top
            .child(
                text("health-checking…")
                    .font(k.ty.text_xsmall)
                    .color(k.c.text_faint),
            )
            .child(Spinner::new().build(k));
    }
    let is_pi = ld.mcp_provider.as_deref() == Some("pi");
    if let Some(node) = ld.mcp_node.as_deref() {
        let name = crate::hub::nodes()
            .into_iter()
            .find(|n| n.id == node)
            .map_or(node.to_string(), |n| n.label);
        top = top.child(
            text(format!("{name} · read-only"))
                .font(k.ty.text_xsmall)
                .color(k.c.text_faint),
        );
    } else if is_pi {
        top = top.child(
            Button::new("Add server")
                .icon(&icons::PLUS)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut Hooked| s.mcp_open_editor(None))
                .build(k)
                .key("mcp-add"),
        );
    }
    top = top.child(
        Button::new("Refresh")
            .icon(&icons::RESTART)
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .disabled(ld.mcp_loading)
            .on_press(|s: &mut Hooked| s.load_mcp(false))
            .build(k)
            .key("mcp-refresh"),
    );
    let mut list = col()
        .key("mcp-list")
        .w_full()
        .max_w(1000.0)
        .self_center()
        .padding(16.0)
        .gap(8.0);
    if let Some(n) = ld.mcp_notice.as_ref() {
        list = list.child(text(n.clone()).font(k.ty.ui).color(k.c.text_muted));
    }
    if is_pi {
        if let Some(ed) = mcp_editor(s, k) {
            list = list.child(ed);
        }
    }
    list = list.child(mcp_login(s, k));
    let mut scope = None;
    for x in &ld.mcp {
        if scope.as_ref() != Some(&x.scope_label) {
            scope = Some(x.scope_label.clone());
            list = list.child(
                row().pt(8.0).child(section_title(
                    k,
                    &x.scope_label
                        .clone()
                        .unwrap_or_else(|| "Other".into())
                        .to_uppercase(),
                )),
            );
        }
        list = list.child(mcp_row(s, x, k));
    }
    if ld.mcp.is_empty() && !ld.mcp_loading {
        list = list.child(
            text("No MCP servers for this project.")
                .font(k.ty.body)
                .color(k.c.text_faint),
        );
    }
    col().key("mcp").w_full().h_full().child(top).child(
        col()
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .scroll(ScrollSpec {
                stick_bottom: false,
            })
            .child(list),
    )
}

fn dur(ms: f64) -> String {
    if ms < 1000.0 {
        format!("{ms:.0}ms")
    } else if ms < 60_000.0 {
        format!("{:.1}s", ms / 1000.0)
    } else {
        format!(
            "{}m{}s",
            (ms / 60_000.0) as i64,
            ((ms % 60_000.0) / 1000.0) as i64
        )
    }
}

fn span_row(s: &Hooked, sp: &TraceSpan, t0: f64, total: f64, k: &Kit) -> El {
    let end = sp.end.unwrap_or(s.now as f64);
    let off = ((sp.start - t0) / total).clamp(0.0, 1.0) as f32;
    let len = (((end - sp.start) / total) as f32)
        .max(0.004)
        .min((1.0 - off).max(0.0));
    let open = s.lens_data.trace_open.as_deref() == Some(sp.id.as_str());
    let color = if sp.error {
        k.c.danger.icon
    } else if sp.end.is_none() {
        k.c.info.icon
    } else {
        k.c.icon_muted
    };
    let id = sp.id.clone();
    let head = k
        .interactive(
            row()
                .key(format!("span-{}", sp.id))
                .role("button")
                .expanded(open)
                .w_full()
                .h(26.0)
                .px(6.0)
                .gap(10.0)
                .center_y()
                .radius(k.radius.sm)
                .cursor(Cursor::Pointer)
                .child(
                    text(sp.name.clone())
                        .font(k.ty.text_small_medium)
                        .color(k.c.text_muted)
                        .w(110.0)
                        .truncate(),
                )
                .child(
                    text(sp.detail.clone().unwrap_or_default())
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_faint)
                        .truncate()
                        .w(280.0),
                )
                .child(
                    row()
                        .grow(1.0)
                        .h(8.0)
                        .radius(2.0)
                        .fill(k.c.layer_02)
                        .child(el().w_frac(off).h(8.0))
                        .child(el().w_frac(len).h(8.0).radius(2.0).fill(color)),
                )
                .child(
                    text(dur(end - sp.start))
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_faint)
                        .w(56.0),
                ),
        )
        .on_press(move |s: &mut Hooked| s.trace_toggle(id.clone()));
    let mut c = col().key(format!("spanc-{}", sp.id)).w_full().child(head);
    if open {
        let (input, result) = s
            .lens_data
            .trace_tool
            .get(&sp.id)
            .cloned()
            .unwrap_or(("Loading…".into(), String::new()));
        let block = |label: &str, body: String| {
            col()
                .w_full()
                .gap(4.0)
                .px(12.0)
                .pb(8.0)
                .child(
                    text(label.to_string())
                        .font(k.ty.text_xsmall_medium)
                        .color(k.c.text_faint),
                )
                .child(
                    text(clip(&body, 40))
                        .font(k.ty.mono)
                        .color(k.c.text_muted)
                        .wrap_anywhere()
                        .selectable(true),
                )
        };
        c = c.child(block("Input", input));
        if !result.is_empty() {
            c = c.child(block("Result", result));
        }
    }
    c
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

pub fn trace(s: &Hooked, k: &Kit) -> El {
    let ld = &s.lens_data;
    let spans: usize = ld.trace.iter().map(|t| t.spans.len()).sum();
    let mut top = bar(k, "trace-bar")
        .child(glyph(&icons::ACTIVITY, 14.0, k.c.icon_muted))
        .child(
            text(format!("{} turns · {spans} tool calls", ld.trace.len()))
                .font(k.ty.ui_medium)
                .color(k.c.text_base),
        )
        .child(el().grow(1.0));
    if ld.trace_loading {
        top = top.child(Spinner::new().build(k));
    }
    let mut list = col().key("trace-list").w_full().padding(16.0).gap(16.0);
    for (ti, t) in ld.trace.iter().enumerate().rev() {
        let end = t.end.unwrap_or(s.now as f64);
        let total = (end - t.start).max(1.0);
        let mut turn = col().key(format!("turn-{ti}")).w_full().gap(2.0).child(
            row()
                .w_full()
                .gap(10.0)
                .pb(4.0)
                .center_y()
                .child(
                    text(format!("Turn {}", ti + 1))
                        .font(k.ty.text_small_medium)
                        .color(k.c.text_base),
                )
                .child(
                    text(fmt::first_line(t.prompt.as_deref().unwrap_or(""), 120))
                        .font(k.ty.text_small)
                        .color(k.c.text_muted)
                        .truncate()
                        .grow(1.0)
                        .shrink(),
                )
                .child(
                    text(format!("{} · {} calls", dur(total), t.spans.len()))
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_faint),
                ),
        );
        for sp in &t.spans {
            turn = turn.child(span_row(s, sp, t.start, total, k));
        }
        list = list.child(turn);
    }
    if ld.trace.is_empty() && !ld.trace_loading {
        list = list.child(
            text("No tool calls yet.")
                .font(k.ty.body)
                .color(k.c.text_faint),
        );
    }
    col().key("trace").w_full().h_full().child(top).child(
        col()
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .scroll(ScrollSpec {
                stick_bottom: false,
            })
            .child(list),
    )
}

fn annotation(s: &Hooked, a: &Annotation, k: &Kit) -> El {
    let agent = fmt::agent_label(s.selected.as_deref().and_then(|id| s.provider_of(id)));
    if a.id == "def" {
        return def_card(s, k);
    }
    let shell = |key: String| {
        col()
            .key(key)
            .w_full()
            .max_w(720.0)
            .mx(12.0)
            .my(6.0)
            .padding(12.0)
            .gap(8.0)
            .radius(k.radius.md)
            .fill(k.c.surface_raised)
            .border(1.0, k.c.border_base)
    };
    if a.id == "draft" {
        let Some((range, edit)) = s.lens_data.draft.as_ref() else {
            return el();
        };
        return shell("draft".into())
            .child(
                text(crate::lenses::draft_label(range))
                    .font(k.ty.text_xsmall_medium)
                    .color(k.c.text_muted),
            )
            .child(
                TextArea::new(edit)
                    .placeholder(crate::fmt::keys(
                        "Leave a comment… (⌘Enter saves, Esc cancels)",
                    ))
                    .width(None)
                    .auto_grow(2, 10)
                    .on_edit(|s: &mut Hooked| &mut s.lens_data.draft.as_mut().expect("draft").1)
                    .on_key(|s: &mut Hooked, ev: &rune::KeyEvent, _| match ev.key {
                        rune::Key::Enter if ev.mods.cmd => {
                            s.save_comment();
                            true
                        }
                        rune::Key::Escape => {
                            s.cancel_comment();
                            true
                        }
                        _ => false,
                    })
                    .build(k)
                    .key("draft-field"),
            )
            .child(
                row()
                    .gap(8.0)
                    .justify_end()
                    .child(
                        Button::new("Cancel")
                            .variant(ButtonVariant::GhostMuted)
                            .control_size(ControlSize::Small)
                            .on_press(|s: &mut Hooked| s.cancel_comment())
                            .build(k)
                            .key("draft-cancel"),
                    )
                    .child(
                        Button::new("Comment")
                            .variant(ButtonVariant::Contrast)
                            .control_size(ControlSize::Small)
                            .on_press(|s: &mut Hooked| s.save_comment())
                            .build(k)
                            .key("draft-save"),
                    ),
            );
    }
    let Some(t) = s
        .lens_data
        .threads
        .iter()
        .find(|t| t["id"].as_str() == Some(a.id.as_str()))
    else {
        return el();
    };
    let tid = a.id.clone();
    let sent = t["sent"].as_bool() == Some(true);
    let status = if sent {
        ("sent", k.c.info.fg)
    } else {
        ("pending · not sent yet", k.c.warning.fg)
    };
    let (t1, t2, t3) = (tid.clone(), tid.clone(), tid.clone());
    let lit = s.lens_data.flash.as_ref().is_some_and(|(id, _)| *id == tid);
    let shell = |key: String| {
        let c = shell(key);
        if lit {
            c.fill(k.c.info.bg).border(1.0, k.c.border_focus)
        } else {
            c
        }
    };
    let placed = s.lens_data.placed.get(&tid);
    let outdated = placed.is_some_and(|p| p.outdated);
    let lost = placed.is_some_and(|p| p.lost);
    let anchor = placed.map_or_else(|| crate::lenses::anchor_label(t), |p| p.label());
    // A thread whose file left the diff sits in another file's: it names its own.
    let anchor = match t["file"].as_str().filter(|_| lost) {
        Some(file) => format!("{} {anchor}", file.rsplit('/').next().unwrap_or(file)),
        None => anchor,
    };
    let anchor = if outdated {
        format!("was {anchor}")
    } else {
        anchor
    };
    if s.lens_data.folded.contains(&tid) {
        let n = t["messages"].as_array().map_or(0, Vec::len);
        let first = fmt::first_line(t["messages"][0]["text"].as_str().unwrap_or(""), 160);
        let tf = tid.clone();
        return k
            .interactive(
                row()
                    .key(format!("thread-{tid}"))
                    .role("button")
                    .w_full()
                    .max_w(720.0)
                    .mx(12.0)
                    .my(6.0)
                    .h(30.0)
                    .px(12.0)
                    .gap(8.0)
                    .center_y()
                    .radius(k.radius.md)
                    .fill(k.c.surface_raised)
                    .border(1.0, k.c.border_base)
                    .cursor(Cursor::Pointer)
                    .help("Open this comment again")
                    .child(glyph(&icons::CHEVRON_RIGHT, 12.0, k.c.icon_muted))
                    .child(text(anchor).font(k.ty.mono).color(k.c.text_muted))
                    .child(
                        text(format!("{n} message{}", if n == 1 { "" } else { "s" }))
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_faint),
                    )
                    .child(
                        text(first)
                            .font(k.ty.text_small)
                            .color(k.c.text_muted)
                            .truncate()
                            .grow(1.0)
                            .min_w(0.0),
                    ),
            )
            .on_press(move |s: &mut Hooked| s.toggle_fold(&tf));
    }
    let tf = tid.clone();
    let mut c = shell(format!("thread-{tid}")).child(
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(
                rune_kit::IconButton::new(&icons::CHEVRON_DOWN)
                    .variant(rune_kit::IconButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .label("Collapse")
                    .help("Collapse this comment to one line")
                    .on_press(move |s: &mut Hooked| s.toggle_fold(&tf))
                    .build(k)
                    .key(format!("th-fold-{tid}")),
            )
            .child(text(anchor).font(k.ty.mono).color(k.c.text_muted))
            .child(if lost {
                text("left the diff")
                    .font(k.ty.text_xsmall_medium)
                    .color(k.c.danger.fg)
                    .help(format!(
                        "{} is no longer in this diff",
                        t["file"].as_str().unwrap_or("Its file")
                    ))
            } else if outdated {
                text("outdated")
                    .font(k.ty.text_xsmall_medium)
                    .color(k.c.danger.fg)
                    .help("The code this comment was anchored to has changed")
            } else {
                el()
            })
            .child(text(status.0).font(k.ty.text_xsmall_medium).color(status.1))
            .child(el().grow(1.0))
            .child(if !sent {
                let te = tid.clone();
                Button::new("Edit")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut Hooked| s.start_edit_thread(te.clone()))
                    .build(k)
            } else {
                el()
            })
            // Archiving is for a thread Claude has seen: a pending one is edited or deleted.
            .child(if sent {
                Button::new("Archive")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(ControlSize::Small)
                    .help("Take it out of the diff: it stays in the comments panel, restorable")
                    .on_press(move |s: &mut Hooked| s.archive_thread(t1.clone(), true))
                    .build(k)
                    .key(format!("th-arch-{tid}"))
            } else {
                el()
            })
            .child({
                // A sent thread may hold Claude's replies: deleting it takes a second click,
                // as in the comments panel. A pending one is still a draft.
                let armed = s.lens_data.delete_armed.as_deref() == Some(tid.as_str());
                Button::new(if armed { "Delete?" } else { "Delete" })
                    .variant(if armed {
                        ButtonVariant::Danger
                    } else {
                        ButtonVariant::GhostMuted
                    })
                    .control_size(ControlSize::Small)
                    .help(if sent {
                        "Delete this thread and its replies (click twice)"
                    } else {
                        "Delete this comment: it has not been sent yet"
                    })
                    .on_press(move |s: &mut Hooked| {
                        if !sent || s.lens_data.delete_armed.as_deref() == Some(t2.as_str()) {
                            s.lens_data.delete_armed = None;
                            s.delete_thread(t2.clone());
                        } else {
                            s.lens_data.delete_armed = Some(t2.clone());
                        }
                    })
                    .build(k)
                    .key(format!("th-del-{tid}"))
            }),
    );
    // An outdated thread sits at the head of its file, so it shows the code it was about.
    if outdated && let Some(snippet) = t["snippet"].as_str().filter(|x| !x.is_empty()) {
        const SHOWN: usize = 12;
        let mut code = col().px(8.0).py(4.0);
        for l in snippet.lines().take(SHOWN) {
            code = code.child(
                text(if l.is_empty() { " " } else { l }.to_string())
                    .font(k.ty.mono)
                    .color(k.c.text_muted),
            );
        }
        let more = snippet.lines().count().saturating_sub(SHOWN);
        if more > 0 {
            code = code.child(
                text(format!(
                    "… {more} more line{}",
                    if more == 1 { "" } else { "s" }
                ))
                .font(k.ty.text_xsmall)
                .color(k.c.text_faint),
            );
        }
        // Code lines keep their width, as in the diff: a long one scrolls sideways inside the
        // box (the web's `overflow-x: auto`) instead of running past the card's edge.
        c = c.child(
            col()
                .w_full()
                .min_w(0.0)
                .radius(k.radius.sm)
                .fill(k.c.bg_deep)
                .border(1.0, k.c.border_weak)
                .scroll_x()
                .child(code),
        );
    }
    if let Some((_, edit)) = s.lens_data.editing.as_ref().filter(|(e, _)| *e == tid) {
        return c
            .child(
                TextArea::new(edit)
                    .width(None)
                    .auto_grow(2, 10)
                    .on_edit(|s: &mut Hooked| &mut s.lens_data.editing.as_mut().expect("editing").1)
                    .on_key(|s: &mut Hooked, ev: &rune::KeyEvent, _| match ev.key {
                        rune::Key::Enter if ev.mods.cmd => {
                            s.save_edit_thread();
                            true
                        }
                        rune::Key::Escape => {
                            s.lens_data.editing = None;
                            true
                        }
                        _ => false,
                    })
                    .build(k)
                    .key(format!("th-edit-{tid}")),
            )
            .child(
                row()
                    .gap(8.0)
                    .justify_end()
                    .child(
                        Button::new("Cancel")
                            .variant(ButtonVariant::GhostMuted)
                            .control_size(ControlSize::Small)
                            .on_press(|s: &mut Hooked| s.lens_data.editing = None)
                            .build(k),
                    )
                    .child(
                        Button::new("Save")
                            .variant(ButtonVariant::Contrast)
                            .control_size(ControlSize::Small)
                            .on_press(|s: &mut Hooked| s.save_edit_thread())
                            .build(k),
                    ),
            );
    }
    for (i, m) in t["messages"].as_array().into_iter().flatten().enumerate() {
        let claude = m["author"].as_str() == Some("claude");
        c = c.child(
            col()
                .key(format!("th-{tid}-{i}"))
                .w_full()
                .gap(2.0)
                .child(
                    text(if claude {
                        agent.clone()
                    } else {
                        "You".to_string()
                    })
                    .font(k.ty.text_xsmall_medium)
                    .color(k.c.text_faint),
                )
                .child(super::md(m["text"].as_str().unwrap_or("").to_string()).build(k)),
        );
    }
    if sent {
        let empty = rune::TextEdit::new("");
        let edit = s.lens_data.replies.get(&tid).unwrap_or(&empty);
        let (send, drop) = (tid.clone(), tid.clone());
        c = c.child(
            TextArea::new(edit)
                .placeholder(crate::fmt::keys(&format!(
                    "Reply… (⌘Enter sends to {}, Esc cancels)",
                    agent
                )))
                .width(None)
                .auto_grow(1, 10)
                .on_edit(move |s: &mut Hooked| {
                    s.lens_data
                        .replies
                        .entry(t3.clone())
                        .or_insert_with(|| rune::TextEdit::new(""))
                })
                .on_key(move |s: &mut Hooked, ev: &rune::KeyEvent, _| match ev.key {
                    rune::Key::Enter if ev.mods.cmd => {
                        s.reply_thread(send.clone());
                        true
                    }
                    rune::Key::Escape => s.lens_data.replies.remove(&drop).is_some(),
                    _ => false,
                })
                .build(k)
                .key(format!("th-reply-{tid}")),
        );
        if !edit.text.trim().is_empty() {
            let (send, drop) = (tid.clone(), tid.clone());
            c = c.child(
                row()
                    .gap(8.0)
                    .justify_end()
                    .child(
                        Button::new("Cancel")
                            .variant(ButtonVariant::GhostMuted)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut Hooked| {
                                s.lens_data.replies.remove(&drop);
                            })
                            .build(k),
                    )
                    .child(
                        Button::new("Reply")
                            .variant(ButtonVariant::Contrast)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut Hooked| s.reply_thread(send.clone()))
                            .build(k),
                    ),
            );
        }
    }
    c
}

fn def_card(s: &Hooked, k: &Kit) -> El {
    use crate::defs::DefState;
    let Some(d) = s.lens_data.def.as_ref() else {
        return el();
    };
    let title = match (&d.state, d.symbol.as_deref()) {
        (DefState::Choose, _) | (_, None) => "Go to definition of…".to_string(),
        (
            DefState::List {
                refs_only: true, ..
            },
            Some(w),
        ) => format!("References to {w}"),
        (DefState::List { items, .. }, Some(w)) => {
            format!("{} possible declarations of {w}", items.len())
        }
        (_, Some(w)) => format!("Definition of {w}"),
    };
    let mut head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(glyph(&icons::CODE, 13.0, k.c.icon_muted))
        .child(
            text(title)
                .font(k.ty.text_small_medium)
                .color(k.c.text_base)
                .truncate()
                .grow(1.0)
                .min_w(0.0),
        );
    if let Some(prev) = d.trail.last() {
        head = head.child(
            Button::new(prev.symbol.clone().unwrap_or_else(|| "Back".into()))
                .icon(&icons::ARROW_LEFT)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut Hooked| s.def_up())
                .build(k),
        );
    } else if d.choices.len() > 1 && !matches!(d.state, DefState::Choose) {
        head = head.child(
            Button::new("Other name")
                .icon(&icons::ARROW_LEFT)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut Hooked| s.def_back())
                .build(k),
        );
    }
    head = head.child(
        rune_kit::IconButton::new(&icons::CLOSE)
            .variant(rune_kit::IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label("Close (Esc)")
            .on_press(|s: &mut Hooked| s.close_def())
            .build(k),
    );
    let note = |msg: String| text(msg).font(k.ty.text_small).color(k.c.text_faint).wrap();
    let body = match &d.state {
        DefState::Choose if d.choices.is_empty() => note("No name on this line to look up.".into()),
        DefState::Choose => row()
            .w_full()
            .gap(6.0)
            .flex_wrap()
            .children(d.choices.iter().map(|w| {
                let word = w.clone();
                k.interactive(
                    row()
                        .key(format!("def-pick-{w}"))
                        .role("button")
                        .h(24.0)
                        .px(8.0)
                        .center_y()
                        .radius(k.radius.sm)
                        .cursor(Cursor::Pointer)
                        .border(1.0, k.c.border_weak)
                        .child(text(w.clone()).font(k.ty.mono).color(k.c.text_base)),
                )
                .on_press(move |s: &mut Hooked| s.def_lookup(word.clone()))
            })),
        DefState::Loading => note(format!("Looking up {}…", d.symbol.as_deref().unwrap_or(""))),
        DefState::Note(msg) => note(msg.clone()),
        DefState::List { items, .. } => {
            col()
                .w_full()
                .gap(2.0)
                .children(items.iter().enumerate().map(|(i, it)| {
                    let target = it.clone();
                    k.interactive(
                        col()
                            .key(format!("def-cand-{i}"))
                            .role("button")
                            .w_full()
                            .px(8.0)
                            .py(4.0)
                            .gap(2.0)
                            .radius(k.radius.sm)
                            .cursor(Cursor::Pointer)
                            .child(
                                row()
                                    .gap(8.0)
                                    .child(
                                        text(format!(
                                            "{}:{}",
                                            it["rel"].as_str().unwrap_or(""),
                                            it["line"].as_u64().unwrap_or(0)
                                        ))
                                        .font(k.ty.text_xsmall_medium)
                                        .color(k.c.text_accent),
                                    )
                                    .child(
                                        text(
                                            it["reason"]
                                                .as_str()
                                                .or(it["kind"].as_str())
                                                .unwrap_or("")
                                                .to_string(),
                                        )
                                        .font(k.ty.text_xsmall)
                                        .color(k.c.text_faint)
                                        .truncate()
                                        .min_w(0.0),
                                    ),
                            )
                            .child(
                                text(it["text"].as_str().unwrap_or("").trim().to_string())
                                    .font(k.ty.mono)
                                    .color(k.c.text_muted)
                                    .truncate(),
                            ),
                    )
                    .on_press(move |s: &mut Hooked| s.def_pick(target.clone()))
                }))
        }
        DefState::Source {
            target, data, err, ..
        } => {
            let at = target["line"].as_u64().unwrap_or(0);
            let mut c = col().w_full().gap(4.0).child(
                row()
                    .gap(8.0)
                    .child(
                        text(format!("{}:{at}", target["rel"].as_str().unwrap_or("")))
                            .font(k.ty.text_xsmall_medium)
                            .color(k.c.text_accent),
                    )
                    .child(
                        text(target["kind"].as_str().unwrap_or("").to_string())
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_faint),
                    ),
            );
            match (data, err) {
                (_, Some(e)) => c = c.child(note(e.clone())),
                (None, None) => c = c.child(note("Loading the file…".into())),
                (Some(v), None) => {
                    let from = v["from"].as_u64().unwrap_or(1);
                    let total = v["total"].as_u64().unwrap_or(0);
                    let lines = v["lines"].as_array().cloned().unwrap_or_default();
                    let more = |label: &str, up: bool| {
                        Button::new(label.to_string())
                            .variant(ButtonVariant::GhostMuted)
                            .control_size(ControlSize::Small)
                            .on_press(move |s: &mut Hooked| s.def_expand(up))
                            .build(k)
                    };
                    if from > 1 {
                        c = c.child(more("Earlier lines", true));
                    }
                    let mut code = col()
                        .w_full()
                        .py(4.0)
                        .radius(k.radius.sm)
                        .fill(k.c.bg_deep)
                        .border(1.0, k.c.border_weak);
                    for (i, l) in lines.iter().enumerate() {
                        let n = from + i as u64;
                        let here = n == at;
                        code = code.child(
                            row()
                                .w_full()
                                .px(8.0)
                                .gap(10.0)
                                .fill(if here {
                                    k.c.warning.bg
                                } else {
                                    Color::TRANSPARENT
                                })
                                .child(
                                    text(n.to_string())
                                        .font(k.ty.mono)
                                        .color(k.c.text_faint)
                                        .w(36.0),
                                )
                                .child(
                                    text(l.as_str().unwrap_or("").to_string())
                                        .font(k.ty.mono)
                                        .color(if here { k.c.text_base } else { k.c.text_muted })
                                        .single_line()
                                        .grow(1.0)
                                        .min_w(0.0)
                                        .selectable(true),
                                ),
                        );
                    }
                    c = c.child(code);
                    if from + (lines.len() as u64) <= total {
                        c = c.child(more("Later lines", false));
                    }
                }
            }
            c
        }
    };
    col()
        .key("def-card")
        .w_full()
        .max_w(820.0)
        .mx(12.0)
        .my(6.0)
        .padding(12.0)
        .gap(8.0)
        .radius(k.radius.md)
        .fill(k.c.surface_raised)
        .border(1.0, k.c.border_focus)
        .child(head)
        .child(body)
}
