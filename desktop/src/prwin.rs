//! The pull request approval window: a session asked to open a PR (the `request_pr_approval`
//! tool, server/prApprovals.js) and waits for the decision. The window stays on top, queues the
//! requests of every session, shows the branch's changes and lets the user edit the title and the
//! description before Open / Draft / Deny. The web card answers the same requests: the first
//! answer wins, and the server's `closed` event takes the request out of this window.

use std::sync::OnceLock;

use rune::tok::{Family, TextStyle};
use rune::{
    AppHandle, AppSpec, Chrome, Color, Cursor, Cx, El, Key, KeyEvent, ScrollSpec, TextEdit, Tx,
    WindowOptions, col, el, row, text,
};
use rune_kit::{Button, ButtonVariant, Kit, TextArea, TextInput};
use serde_json::{Value, json};

use crate::api;
use crate::prlog::log;

pub static PRWIN: OnceLock<AppHandle<PrWin>> = OnceLock::new();

const TITLE: &str = "Pull request approval";
const SIZE: (f32, f32) = (620.0, 720.0);
const MIN: (f32, f32) = (460.0, 520.0);
const PAD: f32 = 14.0;
const HEADER_H: f32 = 28.0;

#[derive(PartialEq, Clone, Copy)]
enum Tab {
    Description,
    Changes,
}

enum Diff {
    None,
    Loading,
    Ready(Value),
    Failed(String),
}

struct Item {
    a: Value,
    title: TextEdit,
    body: TextEdit,
    note: TextEdit,
    diff: Diff,
    file: Option<usize>,
    err: String,
    busy: bool,
}

impl Item {
    fn new(a: Value) -> Item {
        let s = |k: &str| a[k].as_str().unwrap_or("").to_string();
        Item {
            title: TextEdit::new(&s("title")),
            body: TextEdit::new(&s("body")),
            note: TextEdit::new(""),
            a,
            diff: Diff::None,
            file: None,
            err: String::new(),
            busy: false,
        }
    }
    fn id(&self) -> &str {
        self.a["id"].as_str().unwrap_or("")
    }
    fn field(&self, k: &str) -> &str {
        self.a[k].as_str().unwrap_or("")
    }
}

pub struct PrWin {
    me: Option<AppHandle<PrWin>>,
    items: Vec<Item>,
    sel: usize,
    tab: Tab,
    scratch: TextEdit,
}

impl PrWin {
    fn new(me: AppHandle<PrWin>) -> PrWin {
        PrWin {
            me: Some(me),
            items: Vec::new(),
            sel: 0,
            tab: Tab::Description,
            scratch: TextEdit::new(""),
        }
    }

    /// The queued request ids, for the log.
    fn ids(&self) -> String {
        self.items
            .iter()
            .map(|it| it.id())
            .collect::<Vec<_>>()
            .join(", ")
    }

    fn cur(&mut self) -> Option<&mut Item> {
        self.items.get_mut(self.sel)
    }

    fn edit(&mut self, which: fn(&mut Item) -> &mut TextEdit) -> &mut TextEdit {
        match self.items.get_mut(self.sel) {
            Some(it) => which(it),
            None => &mut self.scratch,
        }
    }

    fn step(&mut self, delta: isize) {
        let n = self.items.len() as isize;
        if n > 0 {
            self.sel = (self.sel as isize + delta).rem_euclid(n) as usize;
            log(|| format!("step {delta:+} -> {} of {n}", self.sel + 1));
            self.ensure_diff();
        }
    }

    /// A request opened on the server (SSE event or the list read at connect time).
    fn add(&mut self, a: Value) {
        let id = a["id"].as_str().unwrap_or("").to_string();
        if id.is_empty() || self.items.iter().any(|it| it.id() == id) {
            log(|| {
                format!(
                    "add {id:?}: skipped ({})",
                    if id.is_empty() {
                        "no id"
                    } else {
                        "already queued"
                    }
                )
            });
            return;
        }
        self.items.push(Item::new(a));
        log(|| {
            format!(
                "add {id}: queue {} [{}], sel {}",
                self.items.len(),
                self.ids(),
                self.sel
            )
        });
        if self.items.len() == 1 {
            self.sel = 0;
            self.tab = Tab::Description;
        }
        self.ensure_diff();
    }

    /// A request answered elsewhere (or here), cancelled or gone.
    fn remove(&mut self, id: &str) {
        let Some(i) = self.items.iter().position(|it| it.id() == id) else {
            log(|| format!("remove {id}: not in queue [{}]", self.ids()));
            return;
        };
        self.items.remove(i);
        if i < self.sel || self.sel >= self.items.len() {
            self.sel = self.sel.saturating_sub(1);
        }
        log(|| {
            format!(
                "remove {id}: queue {} [{}], sel {}",
                self.items.len(),
                self.ids(),
                self.sel
            )
        });
        if self.items.is_empty() {
            if let Some(me) = self.me.as_ref() {
                log(|| "queue empty: AppHandle::close()".into());
                me.close();
            }
        } else {
            self.ensure_diff();
        }
    }

    /// Replaces the queue with the server's list, keeping the edits of requests still pending.
    fn sync(&mut self, list: Vec<Value>) {
        let ids: Vec<String> = list
            .iter()
            .filter_map(|a| a["id"].as_str().map(String::from))
            .collect();
        log(|| format!("sync: server [{}], window [{}]", ids.join(", "), self.ids()));
        let gone: Vec<String> = self
            .items
            .iter()
            .map(|it| it.id().to_string())
            .filter(|id| !ids.contains(id))
            .collect();
        for id in gone {
            self.remove(&id);
        }
        for a in list {
            self.add(a);
        }
    }

    fn ensure_diff(&mut self) {
        let Some(me) = self.me.clone() else { return };
        let Some(it) = self.items.get_mut(self.sel) else {
            return;
        };
        if !matches!(it.diff, Diff::None) {
            return;
        }
        it.diff = Diff::Loading;
        let id = it.id().to_string();
        // The session routes the request to its machine (a hub, a remote instance): the approval
        // id alone names none, and the wait lives where the session runs.
        let session = match it.field("session") {
            "" => String::new(),
            sid => format!("&session={}", urlencoding(sid)),
        };
        crate::app::spawn_named("hooked-pr-diff", move || {
            log(|| format!("diff {id}: GET"));
            let r = api::get(&format!(
                "/api/pr-approval/changes?id={}{session}",
                urlencoding(&id)
            ));
            log(|| match &r {
                Ok(v) => format!(
                    "diff {id}: {} file(s)",
                    v["changes"].as_array().map_or(0, |c| c.len())
                ),
                Err(e) => format!("diff {id}: failed: {e}"),
            });
            me.update(move |s: &mut PrWin, _| {
                if let Some(it) = s.items.iter_mut().find(|it| it.id() == id) {
                    it.diff = match r {
                        Ok(v) => {
                            if v["changes"].as_array().is_some_and(|c| c.len() == 1) {
                                it.file = Some(0);
                            }
                            Diff::Ready(v)
                        }
                        Err(e) => Diff::Failed(e),
                    };
                }
            });
        });
    }

    fn decide(&mut self, decision: &'static str) {
        let sel = self.sel;
        let Some(me) = self.me.clone() else {
            log(|| format!("decide {decision}: no app handle"));
            return;
        };
        let Some(it) = self.cur() else {
            log(|| format!("decide {decision}: no request at sel {sel}"));
            return;
        };
        if it.busy || (decision != "denied" && it.title.text.trim().is_empty()) {
            let (id, busy) = (it.id().to_string(), it.busy);
            log(|| {
                format!(
                    "decide {decision} {id}: ignored ({})",
                    if busy {
                        "an answer is in flight"
                    } else {
                        "empty title"
                    }
                )
            });
            return;
        }
        it.busy = true;
        it.err.clear();
        let id = it.id().to_string();
        let mut body = json!({
            "op": "answer",
            "id": id,
            "decision": decision,
            "title": it.title.text.trim(),
            "body": it.body.text,
            "note": it.note.text.trim(),
        });
        if !it.field("session").is_empty() {
            body["session"] = json!(it.field("session"));
        }
        log(|| format!("decide {decision} {id}: POST"));
        crate::app::spawn_named("hooked-pr-answer", move || {
            let r = api::post_any("/api/pr-approval", body);
            log(|| match &r {
                Ok(v) => format!("decide {decision} {id}: answer {v}"),
                Err(e) => format!("decide {decision} {id}: transport error: {e}"),
            });
            me.update(move |s: &mut PrWin, _| match r {
                Ok(v) if v["ok"] == true => s.remove(&id),
                Ok(v) if v["error"].is_string() => {
                    // Already answered elsewhere: the request is gone.
                    if v["error"]
                        .as_str()
                        .is_some_and(|e| e.starts_with("no pending"))
                    {
                        s.remove(&id);
                    } else if let Some(it) = s.items.iter_mut().find(|it| it.id() == id) {
                        it.busy = false;
                        it.err = v["error"].as_str().unwrap_or("").to_string();
                    }
                }
                Ok(_) | Err(_) => {
                    if let Some(it) = s.items.iter_mut().find(|it| it.id() == id) {
                        it.busy = false;
                        it.err = r
                            .err()
                            .unwrap_or_else(|| "unexpected answer from hooked".into());
                    }
                }
            });
        });
    }
}

fn urlencoding(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn mono(style: TextStyle) -> TextStyle {
    TextStyle {
        family: Family::SystemMono,
        ..style
    }
}

fn meta_line(k: &Kit, label: &str, value: &str) -> El {
    row()
        .gap(8.0)
        .child(
            text(label.to_owned())
                .font(k.ty.small_medium)
                .color(k.c.text_faint)
                .w(64.0),
        )
        .child(
            text(value.to_owned())
                .font(mono(k.ty.small))
                .color(k.c.text_muted)
                .truncate()
                .grow(1.0)
                .shrink(),
        )
}

fn header(s: &PrWin, k: &Kit, lights: f32) -> El {
    let mut bar = row()
        .key("header")
        .window_drag()
        .w_full()
        .h(HEADER_H)
        .pl((lights - PAD + 14.0).max(0.0))
        .center_y()
        .gap(8.0)
        .child(
            text(TITLE)
                .font(k.ty.ui_medium)
                .color(k.c.text_base)
                .grow(1.0),
        );
    if s.items.len() > 1 {
        bar = bar
            .child(
                Button::new("‹")
                    .variant(ButtonVariant::Ghost)
                    .help("Previous (⌘[)")
                    .on_press(|s: &mut PrWin| s.step(-1))
                    .build(k),
            )
            .child(
                text(format!("{} of {}", s.sel + 1, s.items.len()))
                    .font(k.ty.small)
                    .color(k.c.text_muted),
            )
            .child(
                Button::new("›")
                    .variant(ButtonVariant::Ghost)
                    .help("Next (⌘])")
                    .on_press(|s: &mut PrWin| s.step(1))
                    .build(k),
            );
    }
    bar
}

fn card(it: &Item, k: &Kit) -> El {
    let base = match it.field("base") {
        "" => "default branch",
        b => b,
    };
    let mut c = col()
        .w_full()
        .gap(4.0)
        .padding(10.0)
        .radius(k.radius.md)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_muted)
        .child(
            text(match it.field("repo") {
                "" => "?".to_string(),
                r => r.to_string(),
            })
            .font(mono(k.ty.ui_medium))
            .color(k.c.text_base),
        )
        .child(meta_line(
            k,
            "branch",
            &format!("{}  →  {base}", it.field("head")),
        ));
    if !it.field("workdir").is_empty() {
        c = c.child(meta_line(k, "checkout", it.field("workdir")));
    }
    if !it.field("context").is_empty() {
        c = c.child(
            text(it.field("context").to_owned())
                .wrap()
                .w_full()
                .font(k.ty.small)
                .color(k.c.text_base)
                .pt(4.0),
        );
    }
    c
}

fn tab_button(k: &Kit, label: String, on: bool, tab: Tab) -> El {
    k.interactive(
        row()
            .key(format!(
                "tab-{}",
                if tab == Tab::Description {
                    "desc"
                } else {
                    "changes"
                }
            ))
            .px(10.0)
            .py(5.0)
            .radius(k.radius.sm)
            .cursor(Cursor::Pointer)
            .fill(if on { k.c.layer_02 } else { Color::TRANSPARENT })
            .child(text(label).font(k.ty.small_medium).color(if on {
                k.c.text_base
            } else {
                k.c.text_muted
            })),
    )
    .on_press(move |s: &mut PrWin| {
        s.tab = tab;
        s.ensure_diff();
    })
}

fn changes_label(it: &Item) -> String {
    match &it.diff {
        Diff::Ready(v) => {
            let n = v["changes"].as_array().map_or(0, |c| c.len());
            format!("Changes · {n} file{}", if n == 1 { "" } else { "s" })
        }
        _ => "Changes".into(),
    }
}

fn description(it: &Item, k: &Kit) -> El {
    let mut mono_kit = k.clone();
    mono_kit.ty.ui = mono(k.ty.ui);
    let title = TextInput::new(&it.title)
        .placeholder("PR title")
        .label("PR title")
        .width(None)
        .on_edit(|s: &mut PrWin| s.edit(|it| &mut it.title))
        .build(k)
        .key(format!("title-{}", it.id()));
    let body = TextArea::new(&it.body)
        .placeholder("Description")
        .label("PR description")
        .width(None)
        .rows(400)
        .max_height(2000.0)
        .on_edit(|s: &mut PrWin| s.edit(|it| &mut it.body))
        .build(&mono_kit)
        .key(format!("body-{}", it.id()));
    col()
        .w_full()
        .gap(6.0)
        .child(text("Title").font(k.ty.small_medium).color(k.c.text_faint))
        .child(title)
        .child(
            text("Description")
                .font(k.ty.small_medium)
                .color(k.c.text_faint)
                .pt(6.0),
        )
        .child(body)
}

fn changes(it: &Item, k: &Kit) -> El {
    let v = match &it.diff {
        Diff::None | Diff::Loading => {
            return text("Loading the changes…")
                .font(k.ty.small)
                .color(k.c.text_faint);
        }
        Diff::Failed(e) => {
            return text(format!("Could not read the changes: {e}"))
                .wrap()
                .font(k.ty.small)
                .color(k.c.text_faint);
        }
        Diff::Ready(v) => v,
    };
    let files = v["changes"].as_array().cloned().unwrap_or_default();
    if files.is_empty() {
        return text(format!(
            "No change found between {} and {}. Is the branch in this checkout?",
            match it.field("base") {
                "" => "the base",
                b => b,
            },
            it.field("head")
        ))
        .wrap()
        .font(k.ty.small)
        .color(k.c.text_faint);
    }
    let root = v["root"].as_str().unwrap_or("").to_string();
    let mut list = col().w_full().gap(2.0);
    for (i, f) in files.iter().enumerate() {
        let open = it.file == Some(i);
        let file = f["file"].as_str().unwrap_or("");
        let shown = file
            .strip_prefix(&format!("{root}/"))
            .unwrap_or(f["name"].as_str().unwrap_or(file))
            .to_string();
        let badge = f["badge"].as_str().unwrap_or("").to_string();
        list = list.child(
            k.interactive(
                row()
                    .key(format!("file-{i}"))
                    .w_full()
                    .px(6.0)
                    .py(4.0)
                    .gap(8.0)
                    .radius(k.radius.sm)
                    .cursor(Cursor::Pointer)
                    .fill(if open {
                        k.c.layer_02
                    } else {
                        Color::TRANSPARENT
                    })
                    .child(
                        text(if open { "▾" } else { "▸" })
                            .font(k.ty.small)
                            .color(k.c.text_faint)
                            .w(10.0),
                    )
                    .child(
                        text(badge)
                            .font(mono(k.ty.text_xsmall))
                            .color(k.c.text_faint),
                    )
                    .child(
                        text(shown)
                            .font(mono(k.ty.small))
                            .color(k.c.text_base)
                            .truncate()
                            .grow(1.0)
                            .shrink(),
                    ),
            )
            .on_press(move |s: &mut PrWin| {
                if let Some(it) = s.cur() {
                    it.file = if it.file == Some(i) { None } else { Some(i) };
                }
            }),
        );
        if open {
            list = list.child(if f["binary"] == true {
                text("Binary file").font(k.ty.small).color(k.c.text_faint)
            } else {
                col()
                    .key(format!("diff-{i}"))
                    .w_full()
                    .py(4.0)
                    .child(crate::view::session::inline_diff(k, f, false))
            });
        }
    }
    list
}

fn detail(s: &PrWin, it: &Item, k: &Kit) -> El {
    let tabs = row()
        .key("tabs")
        .gap(4.0)
        .child(tab_button(
            k,
            "Description".into(),
            s.tab == Tab::Description,
            Tab::Description,
        ))
        .child(tab_button(
            k,
            changes_label(it),
            s.tab == Tab::Changes,
            Tab::Changes,
        ));
    let content = match s.tab {
        Tab::Description => description(it, k),
        Tab::Changes => changes(it, k),
    };
    let note = TextInput::new(&it.note)
        .placeholder("Note for the agent (optional)")
        .label("Note for the agent")
        .width(None)
        .on_edit(|s: &mut PrWin| s.edit(|it| &mut it.note))
        .build(k)
        .key(format!("note-{}", it.id()));
    let mut actions = row()
        .key("actions")
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            Button::new("Deny")
                .variant(ButtonVariant::Danger)
                .on_press(|s: &mut PrWin| s.decide("denied"))
                .build(k)
                .key("deny"),
        )
        .child(el().grow(1.0));
    if !it.err.is_empty() {
        actions = actions.child(
            text(it.err.clone())
                .font(k.ty.small)
                .color(k.c.danger.fg)
                .truncate()
                .shrink(),
        );
    }
    actions = actions
        .child(
            Button::new("Draft")
                .shortcut("⌘D")
                .on_press(|s: &mut PrWin| s.decide("draft"))
                .build(k)
                .key("draft"),
        )
        .child(
            Button::new("Open PR")
                .variant(ButtonVariant::Submit)
                .shortcut("⌘↩")
                .on_press(|s: &mut PrWin| s.decide("open"))
                .build(k)
                .key("open"),
        );
    col()
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .gap(8.0)
        .child(card(it, k))
        .child(tabs)
        .child(
            col()
                .key(format!("pane-{}", it.id()))
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(content),
        )
        .child(note)
        .child(actions.pt(4.0))
}

fn view(s: &PrWin, cx: &mut Cx<PrWin>) -> El {
    // Once per change of what the window shows, not per frame: a window whose queue changed
    // but that never logs the new state here is a window that stopped rebuilding its view.
    if crate::prlog::enabled() {
        use std::sync::Mutex;
        static LAST: Mutex<String> = Mutex::new(String::new());
        let now = format!("[{}] sel {}", s.ids(), s.sel);
        let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
        if *last != now {
            log(|| format!("view: {now}"));
            *last = now;
        }
    }
    let k = crate::theme::kit(cx.system_dark());
    let content = match s.items.get(s.sel) {
        Some(it) => detail(s, it, &k),
        None => col().w_full().grow(1.0).center().child(
            text("No pull request waiting")
                .font(k.ty.ui)
                .color(k.c.text_muted),
        ),
    };
    let base = col()
        .key("prwin-root")
        .w_full()
        .h_full()
        .padding(PAD)
        .gap(10.0)
        .fill(k.c.bg_base)
        .child(header(s, &k, cx.titlebar_inset()))
        .child(content);
    rune_kit::root(base, Vec::new())
}

fn on_key(s: &mut PrWin, ev: &KeyEvent, _tx: &mut Tx) -> bool {
    if matches!(ev.key, Key::Enter | Key::Command(_)) {
        log(|| format!("key {:?} cmd={}", ev.key, ev.mods.cmd));
    }
    match ev.key {
        Key::Enter if ev.mods.cmd => s.decide("open"),
        Key::Command('d') => s.decide("draft"),
        Key::Command('[') => s.step(-1),
        Key::Command(']') => s.step(1),
        _ => return false,
    }
    true
}

/// A `{"prApproval": …}` payload of the event stream: opens or closes a request.
pub fn on_event(v: &Value) {
    let Some(h) = PRWIN.get() else { return };
    let a = v["prApproval"].clone();
    let Some(id) = a["id"].as_str().map(String::from) else {
        return;
    };
    if a["closed"] == true {
        log(|| format!("event closed {id}"));
        h.update(move |s: &mut PrWin, _| s.remove(&id));
        return;
    }
    log(|| {
        format!(
            "event opened {id} (session {}): AppHandle::open() + focus()",
            a["session"].as_str().unwrap_or("-")
        )
    });
    let title = a["title"].as_str().unwrap_or("").to_string();
    let session = a["session"].as_str().map(String::from);
    h.update(move |s: &mut PrWin, _| s.add(a));
    h.open();
    h.focus();
    if let Some(session) = session {
        crate::tray::notify(&session, "Pull request to approve", &title);
    }
}

/// The requests already pending when the event stream (re)connects.
pub fn sync() {
    let Some(h) = PRWIN.get() else { return };
    let v = match api::get("/api/pr-approval") {
        Ok(v) => v,
        Err(e) => {
            log(|| format!("sync: GET failed: {e}"));
            return;
        }
    };
    let list = v["approvals"].as_array().cloned().unwrap_or_default();
    let any = !list.is_empty();
    h.update(move |s: &mut PrWin, _| s.sync(list));
    if any {
        log(|| "sync: AppHandle::open()".into());
        h.open();
    }
}

pub fn app() -> rune::App<PrWin> {
    let spec = AppSpec {
        on_key: Some(on_key),
        min_size: Some(MIN),
        ..AppSpec::new(TITLE, SIZE, || unreachable!(), view)
    };
    let app = rune::App::new(spec)
        .windowless()
        .on_close(|s: &mut PrWin, _| {
            log(|| format!("on_close: the window closed, queue [{}]", s.ids()))
        })
        .on_focus(|s: &mut PrWin, focused, _| {
            log(|| format!("on_focus {focused}, queue [{}]", s.ids()))
        })
        .chrome(Chrome {
            traffic_lights: Some((PAD, PAD + (HEADER_H - Chrome::TRAFFIC_LIGHT) / 2.0)),
            ..Chrome::DEFAULT
        })
        .window_options(WindowOptions {
            always_on_top: true,
            visible: false,
            min_size: Some(MIN),
            ..Default::default()
        });
    let me = app.handle();
    let _ = PRWIN.set(me.clone());
    app.init(move || PrWin::new(me))
}
