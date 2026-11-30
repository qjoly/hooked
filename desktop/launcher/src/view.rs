use hooked_ui::widgets::{
    StepState, connection_dot, glyph, list_row, list_row_lines, list_row_subtitle, list_row_title,
    pill, section_title, step_glyph, topbar,
};
use hooked_ui::{icons, logo, theme};
use rune::{Cursor, Cx, El, ScrollSpec, TextEdit, col, el, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Kit, SegmentedControl, StateColors, Switch, TextInput,
};

use crate::branches::{self, Row};
use crate::extensions::Ext;
use crate::flow::Step;
use crate::search;
use crate::{Kind, Rollback, Run, State, Status, Tab};

const LOG_TAIL_LINES: usize = 30;
/// The log tail scrolls on its own past this height, inside the run page that scrolls too.
const LOG_MAX_H: f32 = 240.0;

pub fn view(s: &State, cx: &mut Cx<State>) -> El {
    let k = theme::kit(s.theme.dark(cx.system_dark()));
    let body = match &s.run {
        Some(run) => run_panel(run, &k),
        None if s.tab == Tab::Extensions => extensions(s, &k),
        None => list(s, &k),
    };
    let base = col()
        .w_full()
        .h_full()
        .fill(k.c.bg_deep)
        .child(header(s, &k, cx.titlebar_inset()))
        .child(body);
    rune_kit::root(base, [])
}

fn header(s: &State, k: &Kit, inset: f32) -> El {
    let mark = match &s.logo {
        Some(images) => logo::mark(images, k.dark),
        None => glyph(&icons::CIRCLE_DOT, 16.0, k.c.text_base),
    };
    let mut bar = topbar(k, inset).child(mark).child(
        text("hooked launcher")
            .font(k.ty.ui_medium)
            .color(k.c.text_base)
            .single_line(),
    );
    if s.run.is_none() {
        let at = if s.tab == Tab::Extensions { 1 } else { 0 };
        bar = bar.child(
            SegmentedControl::new(&["Branches", "Extensions"], Some(at))
                .label("View")
                .fit()
                .on_pick(|s: &mut State, i, _| {
                    s.tab = if i == 1 {
                        Tab::Extensions
                    } else {
                        Tab::Branches
                    }
                })
                .build(k)
                .key("tabs"),
        );
    }
    bar = bar.child(el().grow(1.0));
    if s.run.is_none() {
        bar = bar.child(
            Button::new(if s.loading { "Fetching…" } else { "Refresh" })
                .icon(&icons::REFRESH)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .disabled(s.loading)
                .help("Fetch the branches again")
                .on_press(|s: &mut State| s.refresh())
                .build(k)
                .key("refresh"),
        );
    }
    // Unknown until the first poll answers: no dot rather than a red one.
    if let Some(up) = s.reachable {
        let help = if up {
            "The hooked service answers"
        } else {
            "The hooked service is unreachable"
        };
        bar = bar.child(connection_dot(k, up, help));
    }
    bar
}

/// A message on its state's soft fill, as the app's flash: success, warning or danger.
fn callout(k: &Kit, tone: &StateColors, msg: impl Into<String>) -> El {
    row()
        .w_full()
        .padding(10.0)
        .radius(k.radius.md)
        .fill(tone.bg)
        .border(1.0, tone.border)
        .child(
            text(msg.into())
                .font(k.ty.text_small)
                .color(tone.fg)
                .wrap()
                .selectable(true)
                .grow(1.0)
                .min_w(0.0),
        )
}

fn list(s: &State, k: &Kit) -> El {
    let heading = row()
        .w_full()
        .px(10.0)
        .pb(6.0)
        .gap(12.0)
        .center_y()
        .child(section_title(k, "BRANCHES"))
        .child(
            text(s.repo.display().to_string())
                .font(k.ty.text_xsmall)
                .color(k.c.text_faint)
                .single_line()
                .truncate_head()
                .grow(1.0)
                .min_w(0.0),
        );
    let mut out = col().w_full().gap(2.0).child(heading);
    if let Some(e) = &s.list_error {
        out = out.child(callout(k, &k.c.danger, e.clone()));
    }
    if let Some(e) = &s.stale {
        out = out.child(callout(
            k,
            &k.c.warning,
            format!("Fetch failed, showing the last known branches: {e}"),
        ));
    }
    if s.rows.is_empty() && s.loading {
        out = out.child(
            text("Loading branches…")
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .px(10.0),
        );
    }
    let q = &s.branch_query.text;
    let shown: Vec<&Row> = s.rows.iter().filter(|r| shows_branch(q, r)).collect();
    if shown.is_empty() && !s.rows.is_empty() {
        out = out.child(no_match(k, "branch", q));
    }
    let now = crate::now();
    for r in shown {
        out = out.child(branch_row(r, now, k));
    }
    let field = search_field(
        k,
        &s.branch_query,
        "Search branches…",
        "branch-query",
        |s| &mut s.branch_query,
    );
    searchable(
        field,
        page("branches", out.padding(12.0), Vec::new(), PageEnd::Top, k),
    )
}

/// What a branch row shows: its name, and its last commit's subject and author.
fn shows_branch(q: &str, r: &Row) -> bool {
    let b = &r.branch;
    search::matches(q, [b.name.as_str(), b.subject.as_str(), b.author.as_str()])
}

fn shows_extension(q: &str, e: &Ext) -> bool {
    search::matches(q, [e.label.as_str(), e.id.as_str(), e.description.as_str()])
}

/// The desktop app's search field (its Memory and Skills pages), full width over the tab's content.
fn search_field(
    k: &Kit,
    edit: &TextEdit,
    placeholder: &str,
    key: &str,
    field: fn(&mut State) -> &mut TextEdit,
) -> El {
    TextInput::new(edit)
        .placeholder(placeholder)
        .width(None)
        .on_edit(field)
        .build(k)
        .key(key.to_string())
}

/// The search field sits outside the page's scroll, so it stays in view while the list scrolls.
fn searchable(field: El, page: El) -> El {
    col()
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(row().w_full().px(12.0).pt(12.0).child(field))
        .child(page)
}

fn no_match(k: &Kit, what: &str, q: &str) -> El {
    text(format!("No {what} matches \"{}\"", q.trim()))
        .key("no-match")
        .font(k.ty.text_small)
        .color(k.c.text_muted)
        .px(10.0)
}

fn extensions(s: &State, k: &Kit) -> El {
    let mut out = col().w_full().gap(8.0);
    if !s.exts_live && !s.exts.is_empty() {
        out = out.child(callout(
            k,
            &k.c.warning,
            "The service is unreachable: read from disk, switches disabled.",
        ));
    }
    if let Some(e) = &s.ext_error {
        out = out.child(callout(k, &k.c.danger, e.clone()));
    }
    let q = &s.ext_query.text;
    let shown: Vec<&Ext> = s.exts.iter().filter(|e| shows_extension(q, e)).collect();
    if s.exts.is_empty() {
        out = out.child(
            text("No extension.")
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .px(10.0),
        );
    } else if shown.is_empty() {
        out = out.child(no_match(k, "extension", q));
    }
    // Tiles that wrap: as many per line as the window holds, each growing up to TILE_MAX.
    let tiles = shown.into_iter().fold(
        row().key("ext-tiles").w_full().gap(8.0).flex_wrap(),
        |r, e| r.child(extension_tile(s, e, k)),
    );
    let field = search_field(k, &s.ext_query, "Search extensions…", "ext-query", |s| {
        &mut s.ext_query
    });
    searchable(
        field,
        page(
            "extensions",
            out.child(tiles).padding(12.0),
            Vec::new(),
            PageEnd::Top,
            k,
        ),
    )
}

/// Where a page's scroll stays when its content grows.
#[derive(Clone, Copy, PartialEq, Eq)]
enum PageEnd {
    /// The rows in view stay put when rows are added or removed above them (a refresh).
    Top,
    /// Follows the end while it is in view: a run's latest step, outcome and log.
    Bottom,
}

/// A page under the top bar: `content` scrolls, and `actions` sit in a bar pinned under it, so
/// they stay in the window however long the content and however small the window.
///
/// The viewport itself has no padding: Rune leaves a viewport's bottom padding out of its scroll
/// range, so the last row (or a button under it) ended flush with the window's bottom edge, as if
/// cut. `content` carries its own padding, which scrolls with it.
fn page(key: &str, content: El, actions: Vec<El>, end: PageEnd, k: &Kit) -> El {
    let mut viewport = col()
        .key(key.to_string())
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: end == PageEnd::Bottom,
        })
        .child(content.w_full());
    if end == PageEnd::Top {
        viewport = viewport.scroll_anchor();
    }
    let out = col().w_full().grow(1.0).shrink().min_h(0.0).child(viewport);
    if actions.is_empty() {
        return out;
    }
    out.child(
        row()
            .key(format!("{key}-actions"))
            .w_full()
            .px(20.0)
            .py(10.0)
            .gap(8.0)
            .center_y()
            .fill(k.c.bg_deep)
            .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_weak)
            .children(actions),
    )
}

const TILE_MIN: f32 = 220.0;
const TILE_MAX: f32 = 340.0;

/// An extension as a tile: its name and switch, what it does, where it comes from, and
/// for an installed one its Update and Uninstall buttons.
fn extension_tile(s: &State, e: &Ext, k: &Kit) -> El {
    let (id, on) = (e.id.clone(), e.enabled);
    let switch = Switch::new(on)
        .label(format!("{} on", e.label))
        .hide_label()
        .disabled(
            !s.exts_live
                || s.ext_busy.is_some()
                || e.errors.iter().any(|x| x.starts_with("rejected")),
        )
        .on_toggle(move |s: &mut State| s.set_extension(id.clone(), !on))
        .build(k);
    let mut head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(list_row_title(k, e.label.clone()));
    if !e.errors.is_empty() {
        head = head.child(pill(k, "error", k.c.danger.fg, k.c.danger.bg));
    }
    let head = head.child(switch);
    let mut tile = col()
        .key(format!("ext-{}", e.id))
        .min_w(TILE_MIN)
        .grow(1.0)
        .max_w(TILE_MAX)
        .padding(12.0)
        .gap(6.0)
        .radius(k.radius.md)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_weak)
        .child(head);
    if !e.description.is_empty() {
        tile = tile.child(
            text(e.description.clone())
                .font(k.ty.text_xsmall)
                .color(k.c.text_muted)
                .wrap()
                .max_lines(2),
        );
    }
    if let Some(err) = e.errors.first() {
        tile = tile.child(
            text(err.clone())
                .font(k.ty.text_xsmall)
                .color(k.c.danger.fg)
                .wrap()
                .max_lines(2),
        );
    }
    tile = tile.child(list_row_subtitle(k, e.origin()));
    if e.source == "installed" {
        let (update, uninstall) = (e.clone(), e.id.clone());
        tile = tile.child(
            row()
                .gap(6.0)
                .pt(4.0)
                .child(
                    Button::new("Update")
                        .control_size(ControlSize::Small)
                        .disabled(e.from.is_none())
                        .help(if e.from.is_none() {
                            "No .origin.json: installed by hand"
                        } else {
                            "Fetch its source again"
                        })
                        .on_press(move |s: &mut State| s.update_extension(&update))
                        .build(k)
                        .key("update"),
                )
                .child(
                    Button::new("Uninstall")
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut State| s.uninstall(uninstall.clone()))
                        .build(k)
                        .key("uninstall"),
                ),
        );
    }
    tile
}

/// A sidebar row: the branch over its last commit.
fn branch_row(r: &Row, now: i64, k: &Kit) -> El {
    let b = &r.branch;
    // At rest the pills and the commit's age trail the name; on hover the switch button takes
    // their place, as the sidebar's row actions do.
    let mut resting = row().gap(6.0).center_y().group_opacity(1.0, 0.0);
    if r.running {
        resting = resting.child(pill(k, "running", k.c.success.fg, k.c.success.bg));
    }
    if r.update {
        resting = resting.child(pill(k, "update available", k.c.warning.fg, k.c.warning.bg));
    }
    resting = resting.child(
        text(branches::ago(now, b.time))
            .font(k.ty.text_xsmall)
            .color(k.c.text_faint)
            .single_line(),
    );
    let title = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(list_row_title(k, b.name.clone()))
        .child(resting);
    let branch = b.name.clone();
    let switch = Button::new("Build and switch")
        .control_size(ControlSize::Small)
        .on_press(move |s: &mut State| s.start(branch.clone()))
        .build(k)
        .key("switch");
    let mut line = list_row(k, 0)
        .key(format!("branch-{}", b.name))
        .label(b.name.clone())
        .cursor(Cursor::Default)
        .child(list_row_lines(
            title,
            list_row_subtitle(k, format!("{} · {}", b.subject, b.author)),
        ))
        .child(
            row()
                .center_y()
                .pin(None, Some(0.0), Some(8.0), Some(0.0))
                .group_opacity(0.0, 1.0)
                .child(switch),
        );
    if r.running {
        line = line.fill(k.c.pressed);
    }
    k.interactive(line)
}

fn run_panel(run: &Run, k: &Kit) -> El {
    let mut steps = col().gap(8.0);
    for (step, status) in &run.steps {
        steps = steps.child(step_line(*step, *status, run, k));
    }
    let mut panel = col()
        .w_full()
        .padding(20.0)
        .gap(14.0)
        .child(
            col()
                .gap(4.0)
                .child(section_title(k, heading(run.kind)))
                .child(
                    text(run.name.clone())
                        .font(k.ty.body_medium)
                        .color(k.c.text_base)
                        .single_line()
                        .truncate(),
                ),
        )
        .child(steps);
    let mut actions = Vec::new();
    if let Some(msg) = &run.confirm {
        panel = panel.child(callout(k, &k.c.warning, msg.to_string()));
        actions.extend(confirmation(run, k));
    }
    for note in &run.notes {
        panel = panel.child(callout(k, &k.c.warning, note.clone()));
    }
    if run.cancelled {
        panel = panel.child(
            text("Cancelled: nothing was changed.")
                .font(k.ty.text_small)
                .color(k.c.text_base),
        );
    }
    if let Some(n) = run.busy {
        let control = run.control.clone();
        let cancel = run.control.clone();
        panel = panel.child(callout(
            k,
            &k.c.warning,
            format!("{n} session(s) mid-turn: the restart waits for them."),
        ));
        actions.push(
            Button::new("Restart anyway")
                .variant(ButtonVariant::Warning)
                .control_size(ControlSize::Small)
                .on_press(move |_: &mut State| {
                    control
                        .restart_anyway
                        .store(true, std::sync::atomic::Ordering::Relaxed)
                })
                .build(k)
                .key("restart-anyway"),
        );
        actions.push(
            Button::new("Cancel")
                .control_size(ControlSize::Small)
                .on_press(move |_: &mut State| {
                    cancel
                        .cancel
                        .store(true, std::sync::atomic::Ordering::Relaxed)
                })
                .build(k)
                .key("cancel"),
        );
    }
    if run.verified() {
        panel = panel.child(callout(k, &k.c.success, success(run)));
    }
    if let Some(f) = &run.app_failure {
        panel = panel.child(app_failure(f, k));
    }
    if let Some(f) = &run.failure {
        panel = panel.child(failure(f, run.kind, k));
    }
    if run.finished() {
        actions.push(
            Button::new("Back")
                .icon(&icons::ARROW_LEFT)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut State| s.close_run())
                .build(k)
                .key("back"),
        );
    }
    let full_log = match (&run.failure, &run.app_failure) {
        (Some(f), _) if f.rollback == Rollback::NotNeeded => Some(f.log.clone()),
        (Some(f), _) => Some(format!("{}\n\n--- rollback ---\n{}", f.log, f.undo_log)),
        (None, Some(f)) => Some(f.log.clone()),
        (None, None) => None,
    };
    if let Some(full_log) = full_log {
        actions.push(
            Button::new("Copy log")
                .icon(&icons::COPY)
                .control_size(ControlSize::Small)
                .on_press_tx(move |_: &mut State, tx| tx.copy(&full_log))
                .build(k)
                .key("copy-log"),
        );
    }
    page("run", panel, actions, PageEnd::Bottom, k)
}

fn heading(kind: Kind) -> &'static str {
    match kind {
        Kind::Switch => "SWITCHING TO",
        Kind::Install => "INSTALLING",
        Kind::Update => "UPDATING",
        Kind::Uninstall => "UNINSTALLING",
    }
}

fn success(run: &Run) -> String {
    match run.kind {
        Kind::Switch => format!("hooked now runs {}.", run.name),
        Kind::Install | Kind::Update => format!("{} is installed.", run.name),
        Kind::Uninstall => format!(
            "{} is uninstalled. Its data and settings files are kept.",
            run.name
        ),
    }
}

/// The extension flow stops here until the user accepts the source it shows.
fn confirmation(run: &Run, k: &Kit) -> [El; 2] {
    let (accept, cancel) = (run.control.clone(), run.control.clone());
    let verb = match run.kind {
        Kind::Uninstall => "Uninstall",
        Kind::Update => "Update",
        _ => "Install",
    };
    [
        Button::new(verb)
            .variant(ButtonVariant::Warning)
            .control_size(ControlSize::Small)
            .on_press(move |_: &mut State| {
                accept
                    .confirm
                    .store(true, std::sync::atomic::Ordering::Relaxed)
            })
            .build(k)
            .key("confirm"),
        Button::new("Cancel")
            .control_size(ControlSize::Small)
            .on_press(move |_: &mut State| {
                cancel
                    .cancel
                    .store(true, std::sync::atomic::Ordering::Relaxed)
            })
            .build(k)
            .key("cancel"),
    ]
}

fn step_line(step: Step, status: Status, run: &Run, k: &Kit) -> El {
    let state = match status {
        Status::Pending => StepState::Pending,
        Status::Running => StepState::Active,
        Status::Done => StepState::Done,
        Status::Failed => StepState::Failed,
    };
    let (mark, color) = step_glyph(k, state);
    let label = if step == Step::Build
        && run.steps.iter().position(|(s, _)| *s == Step::WaitTurns)
            < run.steps.iter().position(|(s, _)| *s == Step::Build)
    {
        "Install dependencies and build".to_string()
    } else {
        step.label().to_string()
    };
    row()
        .gap(8.0)
        .center_y()
        .child(glyph(mark, 14.0, color))
        .child(
            text(label)
                .font(k.ty.text_small)
                .color(if state == StepState::Pending {
                    k.c.text_muted
                } else {
                    k.c.text_base
                }),
        )
}

fn failure(f: &crate::Failure, kind: Kind, k: &Kit) -> El {
    let note = |msg: &str| text(msg).font(k.ty.text_small).color(k.c.text_base).wrap();
    let what = if kind == Kind::Switch {
        "the checkout"
    } else {
        "the extensions folder"
    };
    let undo = match &f.rollback {
        Rollback::Running => callout(k, &k.c.warning, "Rolling back…"),
        Rollback::Done(Ok(())) => note(&format!(
            "Rolled back: {what} and the service are as before."
        )),
        Rollback::Done(Err(e)) => callout(
            k,
            &k.c.danger,
            format!("Rollback incomplete, fix by hand:\n{e}"),
        ),
        Rollback::NotNeeded => note(&format!(
            "Nothing was changed: {what} and the service are as before."
        )),
    };
    let out = col()
        .gap(10.0)
        .child(callout(
            k,
            &k.c.danger,
            format!("{} failed: {}", f.step.label(), f.error),
        ))
        .child(undo);
    with_log_tail(out, &f.log, k)
}

fn app_failure(f: &crate::AppFailure, k: &Kit) -> El {
    let msg = format!(
        "The desktop app was not updated: {}. The previous version is still installed.",
        f.error.trim_end_matches('.')
    );
    let out = col().gap(10.0).child(callout(k, &k.c.warning, msg));
    with_log_tail(out, &f.log, k)
}

fn with_log_tail(out: El, log: &str, k: &Kit) -> El {
    let tail: Vec<&str> = log
        .lines()
        .rev()
        .take(LOG_TAIL_LINES)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    if tail.is_empty() {
        return out;
    }
    out.child(
        col()
            .key("log")
            .w_full()
            .max_h(LOG_MAX_H)
            .padding(10.0)
            .radius(k.radius.md)
            .fill(k.c.layer_01)
            .border(1.0, k.c.border_weak)
            .scroll(ScrollSpec { stick_bottom: true })
            .child(
                text(tail.join("\n"))
                    .font(k.ty.mono)
                    .color(k.c.text_muted)
                    .w_full()
                    .wrap()
                    .selectable(true),
            ),
    )
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use rune::{Env, Runtime};

    use super::*;
    use crate::branches::Branch;
    use crate::runner::Control;
    use crate::{Failure, Rollback};

    const TOP: f32 = hooked_ui::widgets::TOPBAR_H;

    fn row(i: usize) -> Row {
        let branch = Branch {
            name: format!("feat/branch-{i}"),
            sha: i.to_string(),
            subject: format!("feat: change {i}"),
            author: "Ada".into(),
            time: 1_700_000_000 - i as i64,
        };
        Row {
            branch,
            running: false,
            update: false,
        }
    }

    fn state(rows: usize) -> State {
        State {
            tab: Tab::Branches,
            branch_query: TextEdit::default(),
            ext_query: TextEdit::default(),
            repo: "/tmp/hooked".into(),
            rows: (0..rows).map(row).collect(),
            loading: false,
            list_error: None,
            stale: None,
            reachable: Some(true),
            run: None,
            exts: Vec::new(),
            exts_live: true,
            ext_busy: None,
            ext_error: None,
            theme: hooked_ui::theme::Theme::Dark,
            logo: None,
            images: None,
            minute: 0,
        }
    }

    fn runtime(s: State, size: (f32, f32)) -> Runtime<State> {
        let mut rt = Runtime::new(s, view, size, Env::new(true, 2.0));
        rt.frame(0.0);
        rt
    }

    /// Where `key` is drawn: x, y, width, height.
    fn rect(rt: &Runtime<State>, key: &str) -> [f32; 4] {
        rt.elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some(key) && !e.exiting)
            .unwrap_or_else(|| panic!("{key} is not drawn"))
            .rect
    }

    fn bottom(r: [f32; 4]) -> f32 {
        r[1] + r[3]
    }

    /// Fully inside the window, under the top bar.
    fn assert_in_window(rt: &Runtime<State>, key: &str) {
        let r = rect(rt, key);
        let (_, h) = rt.window_viewport();
        assert!(
            r[1] >= TOP - 0.5 && bottom(r) <= h + 0.5,
            "{key} at {r:?} leaves the window (0..{h})"
        );
    }

    fn settle(rt: &mut Runtime<State>) {
        for _ in 0..120 {
            rt.frame(1.0 / 60.0);
        }
    }

    fn scroll_to_end(rt: &mut Runtime<State>) {
        let (w, h) = rt.window_viewport();
        rt.wheel(w / 2.0, (TOP + h) / 2.0, -1.0e6);
        settle(rt);
    }

    fn ext(i: usize) -> Ext {
        Ext {
            id: format!("ext-{i}"),
            label: format!("Extension {i}"),
            description: "Does something useful for the test.".into(),
            source: "installed".into(),
            version: Some("1.0.0".into()),
            commit: None,
            from: None,
            enabled: true,
            active: true,
            errors: Vec::new(),
        }
    }

    #[test]
    fn extensions_show_as_tiles_that_wrap() {
        let mut s = state(2);
        s.tab = Tab::Extensions;
        s.exts = (0..3).map(ext).collect();
        let mut rt = runtime(s, (640.0, 900.0));
        settle(&mut rt);
        let [a, b, c] = ["ext-ext-0", "ext-ext-1", "ext-ext-2"].map(|key| rect(&rt, key));
        // Side by side, then the third wraps to the next line.
        assert!((a[1] - b[1]).abs() < 0.5 && b[0] > a[0] + a[2]);
        assert!(c[1] >= bottom(a));
        for r in [a, b, c] {
            assert!(
                r[2] >= TILE_MIN - 0.5 && r[2] <= TILE_MAX + 0.5,
                "tile width {}",
                r[2]
            );
        }
    }

    /// 40 branches: the list's last row.
    fn listed() -> (State, String) {
        (state(40), "branch-feat/branch-39".into())
    }

    #[test]
    fn branches_and_extensions_are_two_tabs() {
        let mut s = state(3);
        s.exts = vec![ext(0)];
        let mut rt = runtime(s, (640.0, 600.0));
        settle(&mut rt);
        let drawn = |rt: &Runtime<State>, key: &str| {
            rt.elements()
                .into_iter()
                .any(|e| e.key.as_deref() == Some(key) && !e.exiting)
        };
        assert!(drawn(&rt, "branch-feat/branch-0") && !drawn(&rt, "ext-ext-0"));
        rt.update(|s, _| s.tab = Tab::Extensions);
        settle(&mut rt);
        assert!(drawn(&rt, "ext-ext-0") && !drawn(&rt, "branch-feat/branch-0"));
        assert!(drawn(&rt, "tabs"));
    }

    /// Where the scrolling list ends: the bottom of the window (no action bar under it).
    fn list_end(rt: &Runtime<State>) -> f32 {
        rt.window_viewport().1
    }

    #[test]
    fn the_last_row_scrolls_fully_into_view_with_its_margin() {
        for size in [(640.0, 600.0), (520.0, 360.0)] {
            let (s, last) = listed();
            let mut rt = runtime(s, size);
            scroll_to_end(&mut rt);
            assert_in_window(&rt, &last);
            // The content's bottom padding scrolls into view too: the row does not end flush with
            // the window's bottom, as when the padding sat on the viewport.
            assert!(
                (list_end(&rt) - bottom(rect(&rt, &last)) - 12.0).abs() < 0.5,
                "at {size:?}"
            );
        }
    }

    #[test]
    fn a_window_grown_after_scrolling_to_the_end_shows_no_blank_below_the_list() {
        let (s, last) = listed();
        let mut rt = runtime(s, (640.0, 400.0));
        scroll_to_end(&mut rt);
        rt.set_viewport((640.0, 1400.0), 2.0);
        settle(&mut rt);
        assert!((list_end(&rt) - bottom(rect(&rt, &last)) - 12.0).abs() < 0.5);
        // Shrunk again, the rows at the top stay; the scroll range follows, down to the last row.
        rt.set_viewport((520.0, 360.0), 2.0);
        settle(&mut rt);
        scroll_to_end(&mut rt);
        assert_in_window(&rt, &last);
    }

    #[test]
    fn a_refresh_with_fewer_branches_while_scrolled_brings_the_list_back_in_view() {
        let mut rt = runtime(state(40), (640.0, 600.0));
        scroll_to_end(&mut rt);
        rt.update(|s, _| s.rows.truncate(3));
        settle(&mut rt);
        for i in 0..3 {
            assert_in_window(&rt, &format!("branch-feat/branch-{i}"));
        }
    }

    #[test]
    fn a_branch_added_above_keeps_the_rows_in_view_in_place() {
        let mut rt = runtime(state(40), (640.0, 600.0));
        rt.wheel(320.0, 300.0, -400.0);
        settle(&mut rt);
        let before = rect(&rt, "branch-feat/branch-20");
        rt.update(|s, _| s.rows.insert(1, row(99)));
        settle(&mut rt);
        assert!((rect(&rt, "branch-feat/branch-20")[1] - before[1]).abs() < 0.5);
    }

    fn drawn(rt: &Runtime<State>, key: &str) -> bool {
        rt.elements()
            .into_iter()
            .any(|e| e.key.as_deref() == Some(key) && !e.exiting)
    }

    fn click(rt: &mut Runtime<State>, key: &str) {
        let r = rect(rt, key);
        let (x, y) = (r[0] + r[2] / 2.0, r[1] + r[3] / 2.0);
        rt.pointer_move(x, y);
        rt.frame(1.0 / 60.0);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(rt);
    }

    /// Clicks into the search field `key` and types `query` in it.
    fn search(rt: &mut Runtime<State>, key: &str, query: &str) {
        click(rt, key);
        rt.paste(query);
        settle(rt);
    }

    fn extensions_tab(n: usize) -> State {
        let mut s = state(3);
        s.tab = Tab::Extensions;
        s.exts = (0..n).map(ext).collect();
        s.exts[1].description = "Shows a gauge.".into();
        s
    }

    #[test]
    fn typing_in_the_branch_search_keeps_the_matching_rows() {
        let mut rt = runtime(state(12), (640.0, 600.0));
        settle(&mut rt);
        assert_in_window(&rt, "branch-query");
        search(&mut rt, "branch-query", "BRANCH-1");
        // branch-1, branch-10, branch-11: by name, whatever the case.
        assert!(drawn(&rt, "branch-feat/branch-1") && drawn(&rt, "branch-feat/branch-11"));
        assert!(!drawn(&rt, "branch-feat/branch-2") && !drawn(&rt, "no-match"));
        rt.update(|s, _| s.branch_query = TextEdit::new("change 7"));
        settle(&mut rt);
        assert!(drawn(&rt, "branch-feat/branch-7") && !drawn(&rt, "branch-feat/branch-1"));
    }

    #[test]
    fn the_extension_search_matches_name_id_and_description() {
        let mut rt = runtime(extensions_tab(3), (640.0, 600.0));
        settle(&mut rt);
        assert_in_window(&rt, "ext-query");
        for (q, key) in [
            ("extension 2", "ext-ext-2"),
            ("EXT-0", "ext-ext-0"),
            ("gauge", "ext-ext-1"),
        ] {
            rt.update(move |s, _| s.ext_query = TextEdit::new(q));
            settle(&mut rt);
            let keys = ["ext-ext-0", "ext-ext-1", "ext-ext-2"];
            assert!(keys.iter().all(|k| drawn(&rt, k) == (*k == key)), "{q}");
        }
    }

    fn no_match_text(rt: &Runtime<State>) -> Option<String> {
        rt.elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some("no-match") && !e.exiting)?
            .text
    }

    #[test]
    fn a_search_with_no_match_says_so() {
        let mut s = state(5);
        s.branch_query = TextEdit::new("nope");
        s.ext_query = TextEdit::new("nada");
        s.exts = vec![ext(0)];
        let mut rt = runtime(s, (640.0, 600.0));
        settle(&mut rt);
        assert_eq!(
            no_match_text(&rt).as_deref(),
            Some("No branch matches \"nope\"")
        );
        rt.update(|s, _| s.tab = Tab::Extensions);
        settle(&mut rt);
        assert_eq!(
            no_match_text(&rt).as_deref(),
            Some("No extension matches \"nada\"")
        );
    }

    #[test]
    fn the_search_field_stays_in_view_while_the_list_scrolls() {
        let (s, last) = listed();
        let mut rt = runtime(s, (520.0, 360.0));
        scroll_to_end(&mut rt);
        assert_in_window(&rt, &last);
        assert_in_window(&rt, "branch-query");
    }

    #[test]
    fn each_tab_keeps_its_query_across_tab_switches_and_runs() {
        let mut s = state(12);
        s.exts = (0..3).map(ext).collect();
        let mut rt = runtime(s, (640.0, 600.0));
        settle(&mut rt);
        search(&mut rt, "branch-query", "branch-7");
        rt.update(|s, _| s.tab = Tab::Extensions);
        settle(&mut rt);
        search(&mut rt, "ext-query", "extension 1");
        rt.update(|s, _| s.tab = Tab::Branches);
        settle(&mut rt);
        assert!(drawn(&rt, "branch-feat/branch-7") && !drawn(&rt, "branch-feat/branch-0"));
        let mut run = failed_run(1);
        if let Some(f) = run.failure.as_mut() {
            f.rollback = Rollback::NotNeeded;
        }
        rt.update(move |s, _| s.run = Some(run));
        settle(&mut rt);
        assert!(!drawn(&rt, "branch-query"));
        rt.update(|s, _| s.close_run());
        settle(&mut rt);
        assert!(drawn(&rt, "branch-feat/branch-7") && !drawn(&rt, "branch-feat/branch-0"));
        rt.update(|s, _| s.tab = Tab::Extensions);
        settle(&mut rt);
        assert!(drawn(&rt, "ext-ext-1") && !drawn(&rt, "ext-ext-0"));
        rt.update(|s, _| {
            assert_eq!(
                (s.branch_query.text.as_str(), s.ext_query.text.as_str()),
                ("branch-7", "extension 1")
            )
        });
    }

    /// The run a button started: its kind and target.
    fn started(rt: &mut Runtime<State>) -> Option<(Kind, String)> {
        let mut out = None;
        rt.update(|s, _| out = s.run.as_ref().map(|r| (r.kind, r.name.clone())));
        out
    }

    #[test]
    fn a_button_on_a_filtered_list_acts_on_the_row_it_shows() {
        // The top row is branch-7, where branch-0 sits unfiltered.
        let mut rt = runtime(state(12), (640.0, 600.0));
        settle(&mut rt);
        let top = rect(&rt, "branch-feat/branch-0")[1];
        rt.update(|s, _| s.branch_query = TextEdit::new("branch-7"));
        settle(&mut rt);
        assert!((rect(&rt, "branch-feat/branch-7")[1] - top).abs() < 0.5);
        click(&mut rt, "switch");
        assert_eq!(
            started(&mut rt),
            Some((Kind::Switch, "feat/branch-7".into()))
        );

        let mut s = extensions_tab(3);
        s.ext_query = TextEdit::new("extension 2");
        let mut rt = runtime(s, (640.0, 600.0));
        settle(&mut rt);
        click(&mut rt, "uninstall");
        assert_eq!(started(&mut rt), Some((Kind::Uninstall, "ext-2".into())));
    }

    fn failed_run(log_lines: usize) -> Run {
        let mut run = Run::new("feat/x".into(), true, Arc::new(Control::default()));
        let log = (0..log_lines)
            .map(|i| format!("line {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        run.failure = Some(Failure {
            step: Step::Build,
            error: "vite build failed with a long message that wraps on a narrow window".into(),
            log,
            rollback: Rollback::Done(Ok(())),
            undo_log: String::new(),
        });
        run
    }

    #[test]
    fn an_extension_run_failing_before_any_change_ends_with_its_back_button() {
        let mut run = crate::Run::extension(
            crate::Kind::Install,
            "hello".into(),
            Arc::new(Control::default()),
        );
        run.apply(crate::runner::Event::Start(Step::Fetch));
        run.apply(crate::runner::Event::Failed {
            step: Step::Fetch,
            error: "api 2, hooked offers 1".into(),
            log: String::new(),
            rollback: false,
        });
        assert_eq!(
            run.failure.as_ref().map(|f| &f.rollback),
            Some(&Rollback::NotNeeded)
        );
        let mut s = state(3);
        s.run = Some(run);
        let mut rt = runtime(s, (520.0, 360.0));
        settle(&mut rt);
        assert_in_window(&rt, "back");
    }

    #[test]
    fn a_finished_run_keeps_its_buttons_in_a_small_window() {
        let mut s = state(3);
        s.run = Some(failed_run(200));
        let mut rt = runtime(s, (520.0, 360.0));
        settle(&mut rt);
        assert_in_window(&rt, "back");
        assert_in_window(&rt, "copy-log");
        // The page scrolls to the failure and its log instead of pushing the buttons out.
        scroll_to_end(&mut rt);
        assert_in_window(&rt, "back");
        assert!(rect(&rt, "log")[3] <= LOG_MAX_H + 0.5);
    }

    #[test]
    fn a_run_waiting_for_turns_keeps_restart_and_cancel_in_a_small_window() {
        let mut s = state(3);
        let mut run = Run::new("feat/x".into(), true, Arc::new(Control::default()));
        run.busy = Some(2);
        s.run = Some(run);
        let rt = runtime(s, (520.0, 360.0));
        assert_in_window(&rt, "restart-anyway");
        assert_in_window(&rt, "cancel");
    }
}
