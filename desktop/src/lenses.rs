use std::collections::HashMap;

use rune::TextEdit;
use rune_kit::diff::{Annotation, DiffMode, DiffState, FileDiff, LineRange, LineRef, Side};
use serde_json::{Value, json};

use crate::api::{self, Change, ChangeTurn, McpLogin, McpServer, TraceTurn};
use crate::app::{Hooked, Lens, Page};
use crate::fmt;
use crate::review_filter::{self, FilterHit};

#[derive(Clone, Copy, PartialEq, Eq, Debug, Hash)]
pub enum ReviewSource {
    Claude,
    Worktree,
    Tree,
    Branch,
}

impl ReviewSource {
    /// The scope of a session whose review was never left anywhere: the whole worktree for a
    /// session in one, Claude's own edits otherwise.
    pub fn default_for(in_worktree: bool) -> Self {
        if in_worktree {
            Self::Worktree
        } else {
            Self::Claude
        }
    }
}

/// What a branch diff says about its pair, beside the changes.
#[derive(Clone, Debug, Default, serde::Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct BranchInfo {
    /// `git` or `jj`.
    pub vcs: Option<String>,
    /// Where the branch forked from its base.
    pub merge_base: Option<String>,
    /// The branch is already in its base: the diff, when there is one, was recovered from the
    /// merge commit.
    pub merged: bool,
    /// The commits the diff is narrowed to, when some are picked.
    pub range: Option<BranchSlice>,
}

/// A contiguous slice of a branch's commits: the diff runs from `parent` to `to`.
#[derive(Clone, Debug, Default, serde::Deserialize, PartialEq)]
#[serde(default)]
pub struct BranchSlice {
    pub from: String,
    pub to: String,
    pub parent: String,
}

impl BranchInfo {
    /// The revision a side of the branch diff comes from, for blame and definitions: the fork
    /// point (else the base branch) to the branch head, or the ends of the reviewed commits.
    /// None under jj, whose revisions git cannot read.
    pub fn rev<'a>(
        &'a self,
        side: Side,
        branch: Option<&'a str>,
        base: Option<&'a str>,
    ) -> Option<&'a str> {
        if self.vcs.as_deref() == Some("jj") {
            return None;
        }
        let rev = match (side, self.range.as_ref()) {
            (Side::Old, Some(r)) => r.parent.as_str(),
            (Side::New, Some(r)) => r.to.as_str(),
            (Side::Old, None) => self.merge_base.as_deref().or(base)?,
            (Side::New, None) => branch?,
        };
        (!rev.is_empty()).then_some(rev)
    }
}

impl ReviewSource {
    fn key(self) -> &'static str {
        match self {
            ReviewSource::Claude => "claude",
            ReviewSource::Worktree => "worktree",
            ReviewSource::Tree => "tree",
            ReviewSource::Branch => "branch",
        }
    }

    fn from_key(key: &str) -> Option<ReviewSource> {
        [
            ReviewSource::Claude,
            ReviewSource::Worktree,
            ReviewSource::Tree,
            ReviewSource::Branch,
        ]
        .into_iter()
        .find(|s| s.key() == key)
    }
}

/// Where a session's review was left: its scope and what narrows it. Opening the session
/// again brings the lens back there, as the web lens does.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct ReviewPlace {
    pub source: String,
    pub turns: Vec<usize>,
    pub root: Option<String>,
    pub branch: Option<String>,
    pub base: Option<String>,
    pub picked: Vec<String>,
    /// The attached worktree the Worktree scope shows; none for the session's own.
    pub worktree: Option<String>,
    /// The file at the top of the diff.
    pub file: Option<String>,
    /// Write order: past [`PLACES_MAX`] the least recently written place is forgotten.
    pub seq: u64,
}

/// How many sessions keep their place: a profile should not pile up every review ever started.
pub const PLACES_MAX: usize = 20;

/// Records `place` for `session`; false when that is already where it was. Until a branch
/// pair is known (the branches are still being read), the one remembered is kept: empty
/// fields would erase it.
pub fn remember_place(
    places: &mut HashMap<String, ReviewPlace>,
    session: &str,
    mut place: ReviewPlace,
) -> bool {
    let old = places.get(session);
    if let Some(old) = old.filter(|_| place.branch.is_none() || place.base.is_none()) {
        place.root = old.root.clone();
        place.branch = old.branch.clone();
        place.base = old.base.clone();
        place.picked = old.picked.clone();
    }
    // Likewise the file, while the diff is not in yet.
    if place.file.is_none() {
        place.file = old.and_then(|p| p.file.clone());
    }
    place.seq = old.map_or(0, |p| p.seq);
    if old == Some(&place) {
        return false;
    }
    place.seq = places.values().map(|p| p.seq).max().unwrap_or(0) + 1;
    places.insert(session.to_string(), place);
    while places.len() > PLACES_MAX {
        let Some(oldest) = places
            .iter()
            .min_by_key(|(_, p)| p.seq)
            .map(|(id, _)| id.clone())
        else {
            break;
        };
        places.remove(&oldest);
    }
    true
}

/// Edit form of a pi MCP server (add/edit): it edits the mcp.json of the chosen scope.
#[derive(Clone)]
pub struct McpEditor {
    pub name: TextEdit,
    /// 0 = project (.pi/mcp.json), 1 = user (~/.pi/agent/mcp.json).
    pub scope: usize,
    pub json: TextEdit,
    /// Original name when renaming: the old entry is removed after the save.
    pub original_name: Option<String>,
    pub error: Option<String>,
}

pub struct LensData {
    pub review_source: ReviewSource,
    pub diff: DiffState,
    pub diff_sig: Option<String>,
    pub diff_loading: bool,
    /// `diff_sig` without the session's last activity, and when that diff was asked for (ms).
    pub diff_stable: Option<String>,
    pub diff_at: i64,
    /// Why the last load failed; shown in place of the diff when there is none on screen.
    pub diff_error: Option<String>,
    /// The working-tree diff found no repository under the session's directory.
    pub no_vcs: bool,
    /// The working-tree diff hit the file limit, so some files are not listed.
    pub tree_truncated: bool,
    pub diff_count: usize,
    /// The review filters with files to hide in this diff, and the files they took out of it.
    pub filter_hits: Vec<FilterHit>,
    pub hidden_files: Vec<String>,
    /// The scope's diff as last read, before the review filters: a filter switched on or off
    /// filters it again, with nothing read again.
    pub unfiltered: Sections,
    pub asking: bool,
    pub turns: std::collections::BTreeSet<usize>,
    pub full: HashMap<String, Option<Change>>,
    pub blame: HashMap<(String, String), Option<Value>>,
    pub blame_at: Option<(usize, Side, u32)>,
    pub def: Option<crate::defs::DefPeek>,
    /// The text selected in the diff whose occurrences it paints (see `echo.rs`).
    pub echo: Option<String>,
    pub rendered: bool,
    pub branches: Option<Value>,
    pub branches_loading: bool,
    pub branch: Option<String>,
    pub base: Option<String>,
    pub branch_root: Option<String>,
    /// The repos the Branch scope can pick from, when the session's directory holds several.
    pub repos: Vec<api::Repo>,
    /// Parallel to the diff's files in the Working tree scope; see `Sections::repos`.
    pub file_repos: Vec<String>,
    pub worktree: Option<api::BaseDiff>,
    /// The attached worktree `worktree` was read from; none for the session's own. Threads are
    /// keyed after the diff on screen, which lags a pick until it is read.
    pub worktree_root: Option<String>,
    /// The attached worktree picked for the Worktree scope; none for the session's own. Kept
    /// while it is not offered (see [`chosen_worktree`]).
    pub worktree_pick: Option<String>,
    /// The Worktree scope has nothing to show: the session runs in no worktree and none is
    /// attached to it.
    pub no_worktree: bool,
    pub worktree_open: bool,
    /// What the worktree picker's filter holds.
    pub worktree_filter: TextEdit,
    /// The worktrees hooked knows of, to attach; None until the picker has read them.
    pub known_worktrees: Option<Vec<api::KnownWorktree>>,
    pub commits: Vec<Value>,
    pub picked: Vec<String>,
    pub branch_info: BranchInfo,
    /// What the branch picker's filter holds.
    pub branch_filter: TextEdit,
    pub branch_open: bool,
    pub turns_open: bool,
    pub anchors: Vec<(String, String)>,
    /// What a reviewed tick signs off for each file of the diff; see `Sections::fps`.
    pub fps: Vec<String>,
    /// Parallel to the diff's files; see `Sections::badges`.
    pub badges: Vec<&'static str>,
    pub threads: Vec<Value>,
    /// When the threads were last asked for (ms).
    pub threads_at: i64,
    /// Where each live thread shows in the diff on screen, by thread id.
    pub placed: HashMap<String, Placed>,
    /// The thread to reveal once the scope it was written on is back on screen.
    pub jump: Option<String>,
    /// The file to scroll back to once the diff of a review taken up again is in.
    pub goto: Option<String>,
    /// The thread a jump just landed on, lit until that time (ms).
    pub flash: Option<(String, i64)>,
    /// The threads folded to one line, by id: a long thread done with is put away by hand, and
    /// comes back open at the next launch.
    pub folded: std::collections::HashSet<String>,
    pub draft: Option<(LineRange, TextEdit)>,
    /// The file edited right in the diff, and files left with a save still to make.
    pub in_place: Option<crate::diff_edit::InPlace>,
    pub in_place_closing: Vec<crate::diff_edit::InPlace>,
    /// The `(file, opIndex)` section the comment being written was started on.
    pub draft_at: Option<(String, String)>,
    pub replies: HashMap<String, TextEdit>,
    pub editing: Option<(String, TextEdit)>,
    pub threads_open: bool,
    /// The pending comments are on their way to Claude: a second click must not send them twice.
    pub sending_review: bool,
    pub delete_armed: Option<String>,

    pub mcp_cwd: Option<String>,
    /// The hub machine the session runs on: its servers are read there, and never edited from here.
    pub mcp_node: Option<String>,
    pub mcp_provider: Option<String>,
    /// The account of the open session's connection profile: its own MCP servers and connectors.
    pub mcp_profile: Option<String>,
    pub mcp: Vec<McpServer>,
    pub mcp_loading: bool,
    pub mcp_open: Option<String>,
    pub mcp_detail: HashMap<String, String>,
    pub mcp_login: Option<McpLogin>,
    pub mcp_login_polled: i64,
    pub mcp_redirect: TextEdit,
    pub mcp_notice: Option<String>,
    /// Add/edit form of the pi servers (mcp.json); None = closed.
    pub mcp_editor: Option<McpEditor>,
    /// Name of the pi server whose removal waits for a second click ("Delete?").
    pub mcp_delete_armed: Option<String>,

    pub trace_sig: Option<String>,
    pub trace: Vec<TraceTurn>,
    pub trace_loading: bool,
    pub trace_open: Option<String>,
    pub trace_tool: HashMap<String, (String, String)>,
}

impl Default for LensData {
    fn default() -> Self {
        LensData {
            review_source: ReviewSource::Claude,
            diff: DiffState::new(Vec::new()),
            diff_sig: None,
            diff_loading: false,
            diff_stable: None,
            diff_at: 0,
            diff_error: None,
            no_vcs: false,
            tree_truncated: false,
            diff_count: 0,
            filter_hits: Vec::new(),
            hidden_files: Vec::new(),
            unfiltered: Sections::default(),
            asking: false,
            turns: Default::default(),
            full: HashMap::new(),
            blame: HashMap::new(),
            blame_at: None,
            def: None,
            echo: None,
            rendered: false,
            branches: None,
            branches_loading: false,
            branch: None,
            base: None,
            branch_root: None,
            repos: Vec::new(),
            file_repos: Vec::new(),
            worktree: None,
            worktree_root: None,
            worktree_pick: None,
            no_worktree: false,
            worktree_open: false,
            worktree_filter: TextEdit::new(""),
            known_worktrees: None,
            commits: Vec::new(),
            picked: Vec::new(),
            branch_info: BranchInfo::default(),
            branch_filter: TextEdit::new(""),
            branch_open: false,
            turns_open: false,
            anchors: Vec::new(),
            fps: Vec::new(),
            badges: Vec::new(),
            threads: Vec::new(),
            threads_at: 0,
            placed: HashMap::new(),
            jump: None,
            goto: None,
            draft_at: None,
            flash: None,
            folded: Default::default(),
            draft: None,
            in_place: None,
            in_place_closing: Vec::new(),
            replies: HashMap::new(),
            editing: None,
            threads_open: false,
            sending_review: false,
            delete_armed: None,
            mcp_cwd: None,
            mcp_node: None,
            mcp_provider: None,
            mcp_profile: None,
            mcp: Vec::new(),
            mcp_loading: false,
            mcp_open: None,
            mcp_detail: HashMap::new(),
            mcp_login: None,
            mcp_login_polled: 0,
            mcp_redirect: TextEdit::new(""),
            mcp_notice: None,
            mcp_editor: None,
            mcp_delete_armed: None,
            trace_sig: None,
            trace: Vec::new(),
            trace_loading: false,
            trace_open: None,
            trace_tool: HashMap::new(),
        }
    }
}

impl LensData {
    pub fn place(&self) -> ReviewPlace {
        ReviewPlace {
            source: self.review_source.key().into(),
            turns: self.turns.iter().copied().collect(),
            root: self.branch_root.clone(),
            branch: self.branch.clone(),
            base: self.base.clone(),
            picked: self.picked.clone(),
            worktree: self.worktree_pick.clone(),
            file: self
                .anchors
                .get(self.diff.visible_file())
                .map(|(f, _)| f.clone()),
            seq: 0,
        }
    }

    /// Goes back to where a review was left. The diff itself is read again by `ensure_lens`.
    pub fn restore(&mut self, place: &ReviewPlace) {
        if let Some(source) = ReviewSource::from_key(&place.source) {
            self.review_source = source;
        }
        self.turns = place.turns.iter().copied().collect();
        self.branch_root = place.root.clone();
        self.branch = place.branch.clone();
        self.base = place.base.clone();
        self.picked = place.picked.clone();
        self.worktree_pick = place.worktree.clone();
        self.goto = place.file.clone();
    }

    /// Takes the diff off screen, with what belongs to it: a comment being written, an open
    /// definition.
    fn clear_diff(&mut self) {
        self.diff_error = None;
        self.draft = None;
        self.draft_at = None;
        self.def = None;
        self.show(Sections::default());
        // What the filters hid was in the diff left.
        self.unfiltered = Sections::default();
        self.filter_hits.clear();
        self.hidden_files.clear();
    }

    /// Puts the scope's diff on screen less the files of the review filters switched on (`on`).
    /// → whether the diff on screen was replaced; see [`LensData::show`].
    fn filter(
        &mut self,
        filters: &[review_filter::ReviewFilter],
        on: &std::collections::BTreeSet<String>,
        root: Option<&str>,
    ) -> bool {
        let mut s = self.unfiltered.clone();
        let (hits, hidden) = review_filter::apply(&mut s, filters, on, root);
        self.filter_hits = hits;
        self.hidden_files = hidden;
        self.show(s)
    }

    /// Puts a scope's diff on screen. The diff is read again each time the session moves, and
    /// most of the time it has not changed: it is then left as it is, since replacing it
    /// folds every opened range again and drops the line selection. True when it replaced it.
    fn show(&mut self, s: Sections) -> bool {
        let shown = self.diff.files();
        let same = s.files.len() == shown.len()
            && s.files.iter().zip(shown).all(|(a, b)| {
                a.path() == b.path()
                    && a.hunks == b.hunks
                    && a.text(Side::Old) == b.text(Side::Old)
                    && a.text(Side::New) == b.text(Side::New)
            });
        // A file edited in place shows what is typed: the diff waits until editing ends.
        if !same && self.diff.editing().is_some() {
            return false;
        }
        if !same {
            self.diff.set_files(s.files);
            // The definition card is placed by section index, which no longer means the same.
            self.def = None;
        }
        self.anchors = s.anchors;
        self.fps = s.fps;
        self.badges = s.badges;
        self.file_repos = s.repos;
        !same
    }
}

fn relative(path: &str, root: Option<&str>) -> String {
    root.and_then(|r| path.strip_prefix(r))
        .map(|p| p.trim_start_matches('/').to_string())
        .unwrap_or_else(|| path.to_string())
}

pub fn apply_op(text: &str, o: &Value) -> String {
    let s = |k: &str| o[k].as_str().unwrap_or("");
    match o["kind"].as_str() {
        Some("write") => s("content").to_string(),
        Some("notebook") => text.to_string(),
        _ => {
            let (old, new) = (s("old"), s("new"));
            if old.is_empty() {
                return if text.is_empty() {
                    new.to_string()
                } else {
                    text.to_string()
                };
            }
            if o["all"].as_bool() == Some(true) {
                text.replace(old, new)
            } else {
                text.replacen(old, new, 1)
            }
        }
    }
}

/// The prompt an op belongs to: the last one sent before it.
pub fn op_turn(turns: &[ChangeTurn], o: &Value) -> usize {
    let ts = o["ts"].as_str().unwrap_or("");
    let mut idx = turns.first().map_or(0, |t| t.turn);
    for t in turns {
        if t.ts.as_str() <= ts {
            idx = t.turn;
        } else {
            break;
        }
    }
    idx
}

/// The web keys a filtered section as `sel:` plus the turns sorted the way JavaScript sorts
/// numbers by default, as strings; threads left there must land on the same key here.
pub fn turns_key(selected: &std::collections::BTreeSet<usize>) -> String {
    let mut t: Vec<String> = selected.iter().map(usize::to_string).collect();
    t.sort();
    format!("sel:{}", t.join(","))
}

/// A scope's diff, ready for the lens: one entry per section, in the rail's order.
#[derive(Default, Clone)]
pub struct Sections {
    pub files: Vec<FileDiff>,
    /// The `(file, opIndex)` the web lens files each section's threads under.
    pub anchors: Vec<(String, String)>,
    /// What a reviewed tick signs off for each section; see [`fingerprint`].
    pub fps: Vec<String>,
    /// How each section's file was changed, when not by an edit tool of the session itself:
    /// `cmd` (a shell command), `agent` (a subagent), else empty.
    pub badges: Vec<&'static str>,
    /// The repo of each section, for the rail's headers; empty when there is only one repo.
    pub repos: Vec<String>,
}

/// The web's rail badge: a file a shell command changed, or one only subagents touched.
fn badge(c: &Change) -> &'static str {
    if c.tool.as_deref() == Some("Bash") {
        "cmd"
    } else if !c.raw_ops.is_empty() && c.raw_ops.iter().all(|o| !o["agent"].is_null()) {
        "agent"
    } else {
        ""
    }
}

impl Sections {
    /// The files of the diff, each once and in order: a file's sections follow each other.
    pub fn changed_files(&self) -> Vec<String> {
        let mut files: Vec<String> = self.anchors.iter().map(|(f, _)| f.clone()).collect();
        files.dedup();
        files
    }

    /// Takes out the sections of the files `hide` picks. → those files, each once.
    pub fn take_out(&mut self, hide: impl Fn(&str) -> bool) -> Vec<String> {
        let keep: Vec<bool> = self.anchors.iter().map(|(f, _)| !hide(f)).collect();
        let mut out: Vec<String> = self
            .anchors
            .iter()
            .zip(&keep)
            .filter(|(_, k)| !**k)
            .map(|((f, _), _)| f.clone())
            .collect();
        out.dedup();
        fn keep_marked<T>(v: &mut Vec<T>, keep: &[bool]) {
            let mut k = keep.iter();
            v.retain(|_| k.next().copied().unwrap_or(true));
        }
        keep_marked(&mut self.files, &keep);
        keep_marked(&mut self.anchors, &keep);
        keep_marked(&mut self.fps, &keep);
        keep_marked(&mut self.badges, &keep);
        if !self.repos.is_empty() {
            keep_marked(&mut self.repos, &keep);
        }
        out
    }

    /// A section of `c`'s diff, filed under `key`. `compact` leaves out the unchanged lines
    /// around each change; they stay one click away, in the folded ranges. The fingerprint is
    /// taken on the usual diff either way, so a reviewed tick holds whichever way the file was
    /// shown.
    fn push(
        &mut self,
        c: &Change,
        key: String,
        label: String,
        old: &str,
        new: &str,
        compact: bool,
    ) {
        let mut full = FileDiff::from_texts(label.clone(), old, new);
        self.fps.push(fingerprint(&full));
        // A binary file comes with empty texts: say so rather than "no changes".
        full.binary = c.binary;
        self.files.push(if compact && !c.binary {
            FileDiff::from_texts_with_context(label, old, new, 0)
        } else {
            full
        });
        self.anchors.push((c.file.clone(), key));
        self.badges.push(badge(c));
    }
}

/// Claude's edits restricted to the selected prompts: one section replayed from the original
/// when the server could rebuild it, else each selected op on its own.
pub fn filtered_diffs(
    changes: &[Change],
    turns: &[ChangeTurn],
    selected: &std::collections::BTreeSet<usize>,
    root: Option<&str>,
    compact: bool,
) -> Sections {
    let key = turns_key(selected);
    let mut out = Sections::default();
    for c in changes {
        let path = relative(&c.file, root);
        let picked: Vec<usize> = c
            .raw_ops
            .iter()
            .enumerate()
            .filter(|(_, o)| selected.contains(&op_turn(turns, o)))
            .map(|(j, _)| j)
            .collect();
        let (Some(&first), Some(&last)) = (picked.first(), picked.last()) else {
            continue;
        };
        if let Some(orig) = c.original.as_ref() {
            let mut text = orig.clone();
            let (mut before, mut after) = (String::new(), String::new());
            for (j, o) in c.raw_ops.iter().enumerate() {
                if j == first {
                    before = text.clone();
                }
                text = apply_op(&text, o);
                if j == last {
                    after = text.clone();
                }
            }
            out.push(c, key.clone(), path.clone(), &before, &after, compact);
        } else {
            for j in picked {
                let o = &c.raw_ops[j];
                let old = o["old"].as_str().unwrap_or("");
                let new = o["new"].as_str().or(o["content"].as_str()).unwrap_or("");
                out.push(
                    c,
                    format!("{key}:{j}"),
                    format!("{path} · edit {}", j + 1),
                    old,
                    new,
                    compact,
                );
            }
        }
    }
    out
}

/// One diff per op, with the `(file, opIndex)` anchor the web lens files review threads under.
pub fn file_diffs(changes: &[Change], root: Option<&str>, key: &str, compact: bool) -> Sections {
    let mut out = Sections::default();
    for c in changes {
        let path = relative(&c.file, root);
        let n = c.ops.len();
        for (i, op) in c.ops.iter().enumerate() {
            let old = op.get("old").and_then(|v| v.as_str()).unwrap_or("");
            let new = op
                .get("new")
                .or_else(|| op.get("content"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let label = if n > 1 {
                format!("{path} · edit {}/{n}", i + 1)
            } else {
                path.clone()
            };
            out.push(c, format!("{key}:{i}"), label, old, new, compact);
        }
    }
    out
}

/// The uncommitted changes of every detected repo, one repo after the other, as the web lens
/// flattens them.
pub fn tree_diffs(repos: &[api::Repo], root: Option<&str>, compact: bool) -> Sections {
    let several = repos.len() > 1;
    let mut out = Sections::default();
    for r in repos {
        let s = file_diffs(&r.changes, root, "vcs:wt", compact);
        if several {
            out.repos
                .extend(std::iter::repeat_n(r.name().to_string(), s.files.len()));
        }
        out.files.extend(s.files);
        out.anchors.extend(s.anchors);
        out.fps.extend(s.fps);
        out.badges.extend(s.badges);
    }
    out
}

/// The web's `wtKey`, so threads land on the same sections from either client: `wtb:<base>` for
/// the session's own worktree, `wta:<root>:<base>` for `root`, an attached one.
fn worktree_key(root: Option<&str>, wt: Option<&api::BaseDiff>) -> String {
    let base = wt.and_then(|w| w.base.as_deref()).unwrap_or_default();
    match root {
        Some(root) => format!("wta:{root}:{base}"),
        None => format!("wtb:{base}"),
    }
}

/// The ETag of the Worktree diff kept in `ld`, when it is the diff of `root` (none: the
/// session's own worktree): what a read of that same worktree may send back.
fn kept_etag(ld: &LensData, root: Option<&String>) -> Option<String> {
    if ld.worktree_root.as_ref() != root {
        return None;
    }
    ld.worktree.as_ref().and_then(|w| w.etag.clone())
}

/// The kept diff a 304 vouches for, taken out of `ld` (the caller stores it back, as it does a
/// fresh one). Only the diff the request named: same worktree, same ETag. Anything else (it was
/// dropped or replaced while the request ran) is left in place, and None asks for a full read.
fn unchanged_diff(
    ld: &mut LensData,
    root: Option<&String>,
    sent: Option<&str>,
) -> Option<api::BaseDiff> {
    let tag = kept_etag(ld, root)?;
    if Some(tag.as_str()) != sent {
        return None;
    }
    ld.worktree.take()
}

/// The worktrees the Worktree scope offers, in the picker's order: the session's own checkout
/// `own` when it runs in a linked worktree (as `None`: the server diffs the session's
/// directory), then those attached to it.
pub fn offered_worktrees(own: Option<&str>, attached: &[String]) -> Vec<Option<String>> {
    let attached = attached
        .iter()
        .filter(|p| Some(p.as_str()) != own)
        .map(|p| Some(p.clone()));
    own.map(|_| None).into_iter().chain(attached).collect()
}

/// The worktree on screen: `pick` while it is offered, else the first one offered. `None` when
/// none is; `Some(None)` for the session's own.
pub fn chosen_worktree(offered: &[Option<String>], pick: Option<&str>) -> Option<Option<String>> {
    offered
        .iter()
        .find(|w| w.as_deref() == pick)
        .or(offered.first())
        .cloned()
}

/// What a reviewed tick signs off: the file's diff as shown, so a later edit clears it.
pub fn fingerprint(f: &FileDiff) -> String {
    let mut h: u32 = 0x811c_9dc5;
    let mut len = 0usize;
    for l in f.hunks.iter().flat_map(|h| &h.lines) {
        for b in [l.kind as u8].iter().chain(l.text.as_bytes()).chain(b"\0") {
            h ^= u32::from(*b);
            h = h.wrapping_mul(0x0100_0193);
            len += 1;
        }
    }
    format!("{h:x}-{len:x}")
}

const REVIEWED_PER_FILE: usize = 12;

/// Where a review thread shows in the diff on screen.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Placed {
    pub file: usize,
    pub side: Side,
    pub start: u32,
    pub end: u32,
    /// Its code changed or is gone, so no line can be trusted: the thread shows at the head of
    /// the file instead of under a wrong line.
    pub outdated: bool,
    /// Its file is no longer in the diff at all: it shows at the head of the first file.
    pub lost: bool,
}

impl Placed {
    pub fn label(&self) -> String {
        range_label(self.side == Side::Old, self.start.into(), self.end.into())
    }
}

/// The lines of a side as threads number them, without the `\r` of a CRLF file.
fn side_lines(text: &str) -> Vec<&str> {
    text.split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect()
}

/// The web's `reanchor`: a thread's anchor is trusted only while the snippet it was written on
/// is still there. A snippet found once elsewhere takes its thread along; one that is gone, or
/// found several times, makes the thread outdated. Returns `(start, end, outdated)`.
pub fn reanchor(start: u32, end: u32, snippet: &str, lines: &[&str]) -> (u32, u32, bool) {
    if snippet.is_empty() {
        return (start, end, false);
    }
    let snip = side_lines(snippet);
    let n = snip.len();
    let matches_at = |i: usize| i + n <= lines.len() && lines[i..i + n] == snip[..];
    if start >= 1 && matches_at(start as usize - 1) {
        return (start, start - 1 + n as u32, false);
    }
    let mut hits = (0..lines.len().saturating_sub(n - 1)).filter(|&i| matches_at(i));
    match (hits.next(), hits.next()) {
        (Some(i), None) => (i as u32 + 1, (i + n) as u32, false),
        _ => (start, end, true),
    }
}

/// The section of the diff a thread belongs to and its lines there, re-anchored on its snippet.
/// A thread Claude opened is keyed to the whole scope (`…:*`): it goes to the section of its
/// file whose new side holds its snippet, else to the first.
/// The link an editor opens a file with, as `fileUrl` in src/lib/editors.js. Rune opens web
/// links only, so these go to the system directly: the scheme and host are fixed here, and the
/// path is the only part that comes from the diff.
pub fn editor_file_url(editor: &str, file: &str) -> Option<String> {
    if !file.starts_with('/') {
        return None;
    }
    let path = || file.split('/').map(api::enc).collect::<Vec<_>>().join("/");
    Some(match editor {
        "zed" => format!("zed://file{}", path()),
        "cursor" => format!("cursor://file{}", path()),
        "windsurf" => format!("windsurf://file{}", path()),
        "sublime" => format!("subl://open?url=file://{}", api::enc(file)),
        "jetbrains" => format!("idea://open?file={}", api::enc(file)),
        _ => format!("vscode://file{}", path()),
    })
}

pub fn place_thread(t: &Value, anchors: &[(String, String)], files: &[FileDiff]) -> Option<Placed> {
    let (file, key) = (t["file"].as_str()?, t["opIndex"].as_str()?);
    let scoped = key.strip_suffix(":*");
    let snippet = t["snippet"].as_str().unwrap_or("");
    let mut sections = anchors
        .iter()
        .enumerate()
        .filter(|(_, (f, k))| {
            f == file
                && match scoped {
                    Some(base) => k.starts_with(&format!("{base}:")),
                    None => k == key,
                }
        })
        .map(|(i, _)| i);
    let first = sections.next()?;
    let holds = |i: &usize| {
        files
            .get(*i)
            .and_then(|f| f.text(Side::New))
            .is_some_and(|text| text.contains(snippet))
    };
    let i = if scoped.is_some() && !snippet.is_empty() && !holds(&first) {
        sections.find(holds).unwrap_or(first)
    } else {
        first
    };
    let side = if t["side"] == "old" {
        Side::Old
    } else {
        Side::New
    };
    let start = t["start"].as_u64().unwrap_or(1) as u32;
    let end = t["end"].as_u64().map_or(start, |e| e as u32);
    let (start, end, outdated) = match files.get(i)?.text(side) {
        Some(text) => reanchor(start, end, snippet, &side_lines(text)),
        None => (start, end, false),
    };
    Some(Placed {
        file: i,
        side,
        start,
        end,
        outdated,
        lost: false,
    })
}

/// A thread of the scope on screen (`key_base`) whose file left its diff, typically because it
/// was committed since. It would show nowhere, so it goes to the head of the first file, where
/// it can still be read, archived or deleted. It is never re-anchored: its snippet belongs to
/// another file, and a match here would be a coincidence.
pub fn lost_thread(t: &Value, anchors: &[(String, String)], key_base: &str) -> Option<Placed> {
    let (file, key) = (t["file"].as_str()?, t["opIndex"].as_str()?);
    let here = key == key_base
        || key
            .strip_prefix(key_base)
            .is_some_and(|rest| rest.starts_with(':'));
    if !here || anchors.is_empty() || anchors.iter().any(|(f, _)| f == file) {
        return None;
    }
    let start = t["start"].as_u64().unwrap_or(1) as u32;
    Some(Placed {
        file: 0,
        side: if t["side"] == "old" {
            Side::Old
        } else {
            Side::New
        },
        start,
        end: t["end"].as_u64().map_or(start, |e| e as u32),
        outdated: true,
        lost: true,
    })
}

/// Lines `a..=b` of a side of `f`: the snippet a new thread is anchored on. Read from the whole
/// text, so lines shown by opening a folded range count too.
pub fn snippet_of(f: &FileDiff, side: Side, a: u32, b: u32) -> String {
    let Some(text) = f.text(side) else {
        return f
            .hunks
            .iter()
            .flat_map(|h| h.lines.iter())
            .filter(|l| l.number(side).is_some_and(|n| n >= a && n <= b))
            .map(|l| l.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");
    };
    let lines = side_lines(text);
    let from = (a.saturating_sub(1) as usize).min(lines.len());
    let to = (b.max(a) as usize).min(lines.len());
    lines[from..to].join("\n")
}

/// What the lens says in place of a diff: that it is loading, why it could not be read, or why
/// there is nothing to show.
pub fn empty_message(ld: &LensData) -> String {
    const NO_VCS: &str = "This project is not in a git or jj repository.";
    const BRANCHES: &str = "Loading the branches…";
    let branch = ld.review_source == ReviewSource::Branch;
    if ld.diff_loading {
        return match ld.review_source {
            ReviewSource::Branch => "Loading the branch diff…",
            ReviewSource::Worktree => "Loading the worktree diff…",
            _ => "Loading the working-tree diff…",
        }
        .into();
    }
    if branch && ld.branches_loading {
        return BRANCHES.into();
    }
    if let Some(e) = &ld.diff_error {
        return e.clone();
    }
    if !ld.hidden_files.is_empty() {
        let n = ld.hidden_files.len();
        return format!(
            "{n} file{} of this diff {} hidden by a filter of the toolbar.",
            if n == 1 { "" } else { "s" },
            if n == 1 { "is" } else { "are" }
        );
    }
    match ld.review_source {
        ReviewSource::Branch => match ld.branches.as_ref() {
            None => BRANCHES,
            Some(v) if v["vcs"].is_null() => NO_VCS,
            Some(v) if v["branches"].as_array().is_none_or(Vec::is_empty) => {
                "No local branches in this repository."
            }
            Some(_) => {
                let (b, base) = (
                    ld.branch.as_deref().unwrap_or_default(),
                    ld.base.as_deref().unwrap_or_default(),
                );
                return if b == base {
                    "The branch and the base are the same: pick another base to compare against."
                        .into()
                } else if !ld.picked.is_empty() {
                    format!(
                        "The selected {} no file: pick another slice of {b}.",
                        if ld.picked.len() == 1 {
                            "commit changes"
                        } else {
                            "commits change"
                        }
                    )
                } else if ld.branch_info.merged {
                    format!(
                        "Branch {b} is already merged into {base} (squash or fast-forward: no historical diff to recover)."
                    )
                } else {
                    format!(
                        "No difference between {b} and {base}: the branch has no commits of its own yet."
                    )
                };
            }
        },
        ReviewSource::Tree if ld.no_vcs => NO_VCS,
        ReviewSource::Tree => "No uncommitted changes in the working tree.",
        ReviewSource::Worktree if ld.no_worktree => {
            "This session does not run in a git worktree. Attach one from the worktree picker to review it here."
        }
        ReviewSource::Worktree => match ld.worktree.as_ref() {
            None => "Loading the worktree diff…",
            Some(w) if w.base.is_none() => "No base recorded for this worktree.",
            Some(w) if w.merge_base.is_none() => {
                "No common history with the base to compare against."
            }
            Some(_) => "Nothing changed since this worktree forked from its base.",
        },
        ReviewSource::Claude => "No file changes in this session yet.",
    }
    .into()
}

/// The least time between two reloads of a VCS diff while the session works, as on the web.
const RELOAD_EVERY_MS: i64 = 5000;

/// How often the lens reads its threads again while it is open.
const THREADS_EVERY_MS: i64 = 4000;

/// How long the thread a jump landed on stays lit.
const FLASH_MS: i64 = 2000;

const GONE_FROM_DIFF: &str = "That comment's file is no longer in this diff";
pub const UNREACHABLE: &str = "Written on a diff no scope can show any more: archive or delete it";

/// The scope a thread was written on. Its `opIndex` is the key of a diff section, so it also
/// records which scope (and prompt filter, or branch pair and commit slice) produced it:
/// `full:<j>`, `sel:<turns>[:<j>]`, `vcs:wt:<j>`, `wtb:<base>:<j>` (the session's own worktree),
/// `wta:<root>:<base>:<j>` (a worktree attached to the session),
/// `br:<repo>:<base>:<branch>[:@from..to]:<j>`, with `*` for `<j>` on a thread Claude opened.
#[derive(Clone, Debug, PartialEq)]
pub enum ThreadContext {
    Claude {
        turns: Vec<usize>,
    },
    Tree,
    /// `root` is the attached worktree; none for the session's own.
    Worktree {
        root: Option<String>,
    },
    Branch {
        root: String,
        base: String,
        branch: String,
        range: Option<(String, String)>,
    },
}

/// The last segment of a thread key: a section index, or `*` for a thread Claude opened.
fn is_section(s: &str) -> bool {
    s == "*" || (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
}

/// The web's `threadContext`. `None` for a key no scope produces any more.
pub fn thread_context(op: &str) -> Option<ThreadContext> {
    if let Some(rest) = op.strip_prefix("br:") {
        // Read from the right: a repo path may hold a colon, a branch name may not, and the
        // commit slice is known by the '@' no branch name can carry.
        let mut parts: Vec<&str> = rest.split(':').collect();
        if !is_section(parts.pop()?) {
            return None;
        }
        let range = match parts.last().and_then(|p| p.strip_prefix('@')) {
            Some(slice) => {
                parts.pop();
                let (from, to) = slice.split_once("..")?;
                if from.is_empty() || to.is_empty() {
                    return None;
                }
                Some((from.to_string(), to.to_string()))
            }
            None => None,
        };
        let (branch, base) = (parts.pop()?, parts.pop()?);
        let root = parts.join(":");
        if root.is_empty() || base.is_empty() || branch.is_empty() {
            return None;
        }
        return Some(ThreadContext::Branch {
            root,
            base: base.to_string(),
            branch: branch.to_string(),
            range,
        });
    }
    if op == "vcs:wt" || op.starts_with("vcs:wt:") {
        return Some(ThreadContext::Tree);
    }
    if op.starts_with("wtb:") {
        return Some(ThreadContext::Worktree { root: None });
    }
    if let Some(rest) = op.strip_prefix("wta:") {
        // Read from the right, like `br:`: the worktree path may hold a colon, a base may not.
        let mut parts: Vec<&str> = rest.split(':').collect();
        if !is_section(parts.pop()?) {
            return None;
        }
        parts.pop()?;
        let root = parts.join(":");
        return (!root.is_empty()).then_some(ThreadContext::Worktree { root: Some(root) });
    }
    if op.starts_with("full:") {
        return Some(ThreadContext::Claude { turns: Vec::new() });
    }
    let turns = op.strip_prefix("sel:")?.split(':').next()?;
    Some(ThreadContext::Claude {
        turns: turns.split(',').filter_map(|t| t.parse().ok()).collect(),
    })
}

/// The first line a file's diff shows, where its outdated threads go.
fn head_line(f: &FileDiff) -> Option<LineRef> {
    let l = f.hunks.first()?.lines.first()?;
    match (l.new, l.old) {
        (Some(n), _) => Some(LineRef::new(Side::New, n)),
        (None, Some(n)) => Some(LineRef::new(Side::Old, n)),
        (None, None) => None,
    }
}

pub struct ReviewBrief {
    pub file: String,
    pub anchor: String,
    pub text: String,
}

fn brief_list(threads: &[ReviewBrief]) -> String {
    threads
        .iter()
        .map(|t| {
            let first: String = t
                .text
                .lines()
                .next()
                .unwrap_or("")
                .chars()
                .take(160)
                .collect();
            format!("- {} ({}): {first}", t.file, t.anchor)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// A line range as both lenses label it: `+L12`, `−L3–7`.
fn range_label(old: bool, a: u64, b: u64) -> String {
    let side = if old { "−L" } else { "+L" };
    if a == b || b == 0 {
        format!("{side}{a}")
    } else {
        format!("{side}{a}–{b}")
    }
}

/// The title of the comment being written: the lines it covers, as the web's editor names them.
pub fn draft_label(range: &LineRange) -> String {
    let (a, b) = (
        range.start.line.min(range.end.line),
        range.start.line.max(range.end.line),
    );
    let label = range_label(range.end.side == Side::Old, a.into(), b.into());
    if a == b {
        format!("Comment on {label}")
    } else {
        format!("Comment on {label} · {} lines", b - a + 1)
    }
}

/// Where a thread was anchored when it was written.
pub fn anchor_label(t: &Value) -> String {
    range_label(
        t["side"] == "old",
        t["start"].as_u64().unwrap_or(0),
        t["end"].as_u64().unwrap_or(0),
    )
}

/// The web's `threadInstructions`, word for word: how Claude answers in a review thread.
pub fn thread_instructions(session: &str) -> String {
    let api = format!("{}/api/review", api::base());
    format!(
        "Reply in the thread with the hooked MCP tool mcp__hooked__reply_review_comment \
         (id: \"{session}\", thread_id above). Do NOT close the thread — closing is the reviewer's \
         call, and there is no tool for it. If that MCP tool is unavailable, POST the same reply to \
         the local hooked API instead: curl -sS -X POST {api} -H 'content-type: application/json' \
         -d '{{\"id\":\"{session}\",\"action\":\"reply\",\"threadId\":\"<thread_id>\",\"text\":\"<your reply>\",\"author\":\"claude\"}}'. \
         Keep your chat answer to a one-line summary — the details belong in the thread."
    )
}

/// What the session is told when the reviewer answers in a thread, as the web lens words it.
pub fn follow_up_prompt(session: &str, thread: &Value, text: &str) -> String {
    format!(
        "Follow-up on review thread {} — {} ({}):\n> {}\n{}",
        thread["id"].as_str().unwrap_or(""),
        thread["file"].as_str().unwrap_or(""),
        anchor_label(thread),
        text.replace('\n', "\n> "),
        thread_instructions(session)
    )
}

/// The web's `reviewRequestPrompt`, word for word, so Claude gets the same brief from either client.
/// What "Ask Claude to open the PR" sends, word for word the web's.
pub const PR_PROMPT: &str = "Open a pull request for the current branch:\n\
1. push the branch;\n\
2. write a concise PR description — WHAT it does and HOW to test, not the code details;\n\
3. add exactly one label: \":bookmark::bug: FIX\" (bugfix), \":hammer: Technical\" (technical only), or \":bookmark::sparkles: Feature\" (new feature);\n\
4. give me the PR URL when done.";

pub fn review_request_prompt(
    session: &str,
    scope: &str,
    rev: Option<&str>,
    files: &[String],
    open: &[ReviewBrief],
    dismissed: &[ReviewBrief],
) -> String {
    let api = format!("{}/api/review", api::base());
    let list = files
        .iter()
        .map(|f| format!("- {f}"))
        .collect::<Vec<_>>()
        .join("\n");
    let lines = match rev {
        Some(r) => format!(
            "1-based lines of the file at revision {r} (git show {r}:<path>), i.e. the new side of the diff"
        ),
        None => "1-based lines of the file as it is on disk now, i.e. the new side of the diff"
            .to_string(),
    };
    let mut out = format!(
        "Review {scope}. Files under review:\n{list}\n\n\
         Look for real problems — bugs, wrong behaviour, unhandled cases, risky changes — and for \
         simplifications worth making. Check each finding against the code before reporting it; skip \
         style nits. Do NOT change any code: this is a review, fixes come once I answer in the threads.\n\n\
         Report EACH finding as its own inline thread with the hooked MCP tool \
         mcp__hooked__add_review_comment (id: \"{session}\", file: absolute path, line / end_line: \
         {lines}; text: what is wrong, why it matters and the fix you suggest, in Markdown). If that MCP \
         tool is unavailable, POST each finding to the local hooked API instead: curl -sS -X POST {api} \
         -H 'content-type: application/json' -d '{{\"id\":\"{session}\",\"action\":\"claude-comment\",\
         \"file\":\"<path>\",\"start\":<line>,\"end\":<end_line>,\"text\":\"<finding>\"}}'. \
         Keep your chat answer to a one-line summary (how many threads you opened) — the findings \
         belong in the threads."
    );
    if !open.is_empty() {
        out.push_str("\n\nThese threads are already open, do not raise them again:\n");
        out.push_str(&brief_list(open));
    }
    if !dismissed.is_empty() {
        out.push_str("\n\nThese were dismissed by the reviewer, do not raise them again:\n");
        out.push_str(&brief_list(dismissed));
    }
    out
}

/// Under this width the lens is in a split pane or a small window: the web's narrow mode.
pub const NARROW_W: f32 = 760.0;
/// Under this one there is no room left for the files rail.
pub const NO_RAIL_W: f32 = 560.0;

impl Hooked {
    pub fn review_narrow(&self) -> bool {
        self.review_w < NARROW_W
    }

    /// Run on every poll while the lens is open: remembers where this session's review is.
    pub fn stash_review_place(&mut self) {
        if self.page != Page::Session || self.lens != Lens::Review {
            return;
        }
        let Some(id) = self.selected.clone() else {
            return;
        };
        // Between two sessions the lens still holds the previous one's state.
        if self.detail.as_ref().is_none_or(|d| d.session.id != id) {
            return;
        }
        // Not before the lens is back on the file it was left on: the top of the diff would
        // be remembered in its place.
        if self.lens_data.goto.is_some() {
            return;
        }
        let place = self.lens_data.place();
        if remember_place(&mut self.review_places, &id, place) {
            self.places_dirty = true;
        }
        // The file at the top changes all along a scroll: written once a second at most.
        let now = fmt::now_ms();
        if self.places_dirty && now - self.places_saved_at >= 1000 {
            self.places_dirty = false;
            self.places_saved_at = now;
            let all = self.review_places.clone();
            self.save_pref("reviewPlaces", &all);
        }
    }

    /// Run on every poll: once the diff of a review taken up again is in, scrolls back to the
    /// file it was left on.
    pub fn resolve_goto(&mut self, tx: &mut rune::Tx) -> bool {
        let ld = &mut self.lens_data;
        if ld.goto.is_none() || self.page != Page::Session || self.lens != Lens::Review {
            return false;
        }
        if ld.diff_loading || ld.branches_loading || ld.diff_sig.is_none() {
            return false;
        }
        let file = ld.goto.take().unwrap_or_default();
        match ld.anchors.iter().position(|(f, _)| *f == file) {
            Some(i) if i > 0 => {
                ld.diff.scroll_to_file(i, tx);
                true
            }
            _ => false,
        }
    }

    /// Run on every poll. A side-by-side diff in a narrow lens wraps every token onto its own
    /// line, so it is shown unified there, whichever way the layout was asked for; the split
    /// layout comes back once there is room. True when it changed the layout.
    pub fn pick_review_mode(&mut self, split: bool) {
        self.review_forced_unified = false;
        self.lens_data.diff.set_mode(if split {
            DiffMode::Split
        } else {
            DiffMode::Unified
        });
        self.save_pref("diffLastSplit", &split);
    }

    /// The Settings default: the layout of a lens where none was picked yet.
    pub fn set_review_default(&mut self, split: bool) {
        self.save_pref("diffSplit", &split);
        if self.prefs.get::<bool>("diffLastSplit").is_none() {
            self.review_forced_unified = false;
            self.lens_data.diff.set_mode(if split {
                DiffMode::Split
            } else {
                DiffMode::Unified
            });
        }
    }

    pub fn fit_review(&mut self) -> bool {
        if self.page != Page::Session || self.lens != Lens::Review {
            return false;
        }
        let diff = &mut self.lens_data.diff;
        if self.review_w < NARROW_W {
            if diff.mode() == DiffMode::Split {
                diff.set_mode(DiffMode::Unified);
                self.review_forced_unified = true;
                return true;
            }
        } else if self.review_forced_unified {
            self.review_forced_unified = false;
            diff.set_mode(DiffMode::Split);
            return true;
        }
        false
    }

    pub fn review_key_base(&self) -> String {
        match self.lens_data.review_source {
            ReviewSource::Claude if self.lens_data.turns.is_empty() => "full".into(),
            ReviewSource::Claude => turns_key(&self.lens_data.turns),
            ReviewSource::Worktree => worktree_key(
                self.lens_data.worktree_root.as_deref(),
                self.lens_data.worktree.as_ref(),
            ),
            ReviewSource::Tree => "vcs:wt".into(),
            ReviewSource::Branch => format!("br:{}", self.branch_key().unwrap_or_default()),
        }
    }

    /// The picked commits as the range the server diffs, oldest first (`commits` is newest first).
    /// Until the commit list is in (a comment's scope being restored), the picks are trusted as
    /// given, so the first fetch is already the narrowed one.
    pub fn branch_range(&self) -> Option<(String, String)> {
        let ld = &self.lens_data;
        if ld.commits.is_empty() {
            return Some((ld.picked.first()?.clone(), ld.picked.last()?.clone()));
        }
        let (lo, hi) = self.branch_span()?;
        Some((
            ld.commits[hi]["rev"].as_str()?.to_string(),
            ld.commits[lo]["rev"].as_str()?.to_string(),
        ))
    }

    /// The picked commits as a span of `commits`, newest first: everything between the newest
    /// and the oldest pick is under review, picked or not.
    pub fn branch_span(&self) -> Option<(usize, usize)> {
        let ld = &self.lens_data;
        let at: Vec<usize> = ld
            .picked
            .iter()
            .filter_map(|r| {
                ld.commits
                    .iter()
                    .position(|c| c["rev"].as_str() == Some(r.as_str()))
            })
            .collect();
        Some((*at.iter().min()?, *at.iter().max()?))
    }

    /// The web's `diffKey`: `root:base:branch`, plus `:@from..to` for a commit range.
    pub fn branch_key(&self) -> Option<String> {
        let ld = &self.lens_data;
        let pair = format!(
            "{}:{}:{}",
            ld.branch_root.as_deref()?,
            ld.base.as_deref()?,
            ld.branch.as_deref()?
        );
        Some(match self.branch_range() {
            Some((from, to)) => format!("{pair}:@{from}..{to}"),
            None => pair,
        })
    }

    /// What "Review" names in prompts, and the revision the new side's lines come from.
    pub fn review_scope(&self) -> (String, Option<String>) {
        let ld = &self.lens_data;
        match ld.review_source {
            ReviewSource::Branch => {
                let (b, base) = (
                    ld.branch.clone().unwrap_or_default(),
                    ld.base.clone().unwrap_or_default(),
                );
                // Claude reads the new side with `git show <rev>:<path>`, which a jj revision
                // is not: there it reviews the file on disk.
                let git = ld.branch_info.vcs.as_deref() != Some("jj");
                match self.branch_range() {
                    Some((from, to)) => (
                        format!(
                            "commits `{}`…`{}` of branch `{b}` (based on `{base}`)",
                            &from[..from.len().min(7)],
                            &to[..to.len().min(7)]
                        ),
                        git.then_some(to),
                    ),
                    None => (
                        format!("the full diff of branch `{b}` against `{base}`"),
                        git.then_some(b),
                    ),
                }
            }
            ReviewSource::Worktree => (
                format!(
                    "everything {} changed since it forked from `{}` (commits and uncommitted edits)",
                    ld.worktree_root
                        .as_ref()
                        .map_or("this worktree".into(), |r| format!("the worktree `{r}`")),
                    ld.worktree
                        .as_ref()
                        .and_then(|w| w.base.as_deref())
                        .unwrap_or_default()
                ),
                None,
            ),
            ReviewSource::Tree => ("the uncommitted changes in the working tree".into(), None),
            ReviewSource::Claude if !ld.turns.is_empty() => {
                let labels: Vec<String> = ld.turns.iter().map(|t| format!("P{}", t + 1)).collect();
                (
                    format!(
                        "your changes for prompt{} {}",
                        if labels.len() > 1 { "s" } else { "" },
                        labels.join(", ")
                    ),
                    None,
                )
            }
            ReviewSource::Claude => ("your changes".into(), None),
        }
    }

    /// `root` picks one of the detected repos; none means the server's default, the primary one.
    fn load_branches(&mut self, id: String, root: Option<String>) {
        self.lens_data.branches_loading = true;
        self.spawn(
            move || {
                let mut path = format!("/api/session/vcs-branches?id={}", api::enc(&id));
                if let Some(root) = &root {
                    path.push_str(&format!("&root={}", api::enc(root)));
                }
                api::get(&path)
            },
            |s, r, _| {
                if let Err(e) = &r {
                    s.load_failed("the branches", e);
                }
                let ld = &mut s.lens_data;
                ld.branches_loading = false;
                let v = r.unwrap_or_default();
                let names: Vec<String> = v["branches"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|b| b["name"].as_str().map(str::to_string))
                    .collect();
                let current = v["branches"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|b| b["current"] == true)
                    .and_then(|b| b["name"].as_str())
                    .map(str::to_string);
                let default = v["default"].as_str().map(str::to_string);
                if ld.branch.as_ref().is_none_or(|b| !names.contains(b)) {
                    ld.branch = current
                        .or_else(|| default.clone())
                        .or(names.first().cloned());
                }
                if ld.base.as_ref().is_none_or(|b| !names.contains(b)) {
                    ld.base = default;
                }
                ld.branch_root = v["root"].as_str().map(str::to_string);
                ld.repos = serde_json::from_value(v["repos"].clone()).unwrap_or_default();
                ld.branches = Some(v);
            },
        );
    }

    /// Branches are listed per repo, so the pair under review starts over in the new one.
    pub fn select_repo(&mut self, root: String) {
        let ld = &mut self.lens_data;
        if ld.branch_root.as_deref() == Some(root.as_str()) {
            return;
        }
        ld.branch_root = Some(root);
        ld.branches = None;
        ld.branch = None;
        ld.base = None;
        ld.picked.clear();
        ld.commits.clear();
        ld.branch_info = BranchInfo::default();
        ld.diff_sig = None;
        ld.clear_diff();
    }

    fn load_branch_diff(&mut self, id: String, sig: String) {
        let ld = &self.lens_data;
        let (Some(branch), Some(base), Some(root)) =
            (ld.branch.clone(), ld.base.clone(), ld.branch_root.clone())
        else {
            return;
        };
        let range = self.branch_range();
        let key = self.branch_key().unwrap_or_default();
        let compact = self.review_compact;
        self.lens_data.diff_loading = true;
        self.spawn(
            move || {
                let mut path = format!(
                    "/api/session/vcs-branch?id={}&branch={}&base={}&root={}",
                    api::enc(&id),
                    api::enc(&branch),
                    api::enc(&base),
                    api::enc(&root)
                );
                if let Some((from, to)) = &range {
                    path.push_str(&format!("&from={}&to={}", api::enc(from), api::enc(to)));
                }
                api::get(&path)
            },
            move |s, r, _| {
                s.lens_data.diff_loading = false;
                s.lens_data.diff_sig = Some(sig);
                match r {
                    Ok(v) => {
                        let ld = &mut s.lens_data;
                        ld.diff_error = None;
                        ld.branch_info = serde_json::from_value(v.clone()).unwrap_or_default();
                        // The list is the branch's, whatever slice was asked for: every answer
                        // refreshes it, and a pick the branch no longer has (rewritten since)
                        // is dropped.
                        if let Some(c) = v["commits"].as_array() {
                            ld.commits = c.clone();
                            ld.picked.retain(|p| {
                                c.iter().any(|x| x["rev"].as_str() == Some(p.as_str()))
                            });
                        }
                        let changes: Vec<Change> =
                            serde_json::from_value(v["changes"].clone()).unwrap_or_default();
                        s.lens_data.diff_count = changes.len();
                        let root = v["root"].as_str().map(str::to_string);
                        s.show_diff(file_diffs(
                            &changes,
                            root.as_deref(),
                            &format!("br:{key}"),
                            compact,
                        ));
                        s.annotate();
                        s.load_threads();
                    }
                    Err(e) => s.load_failed("the branch diff", &e),
                }
            },
        );
    }

    pub fn pick_commit(&mut self, rev: Option<String>) {
        let ld = &mut self.lens_data;
        match rev {
            None => ld.picked.clear(),
            Some(r) => {
                if let Some(i) = ld.picked.iter().position(|p| *p == r) {
                    ld.picked.remove(i);
                } else {
                    ld.picked.push(r);
                }
                // Kept oldest first whatever the order of the clicks (`commits` is newest
                // first): a place taken up later reads its slice from the first and last pick.
                let at = |rev: &String| {
                    ld.commits
                        .iter()
                        .position(|c| c["rev"].as_str() == Some(rev.as_str()))
                };
                ld.picked.retain(|p| at(p).is_some());
                ld.picked.sort_by_key(|p| std::cmp::Reverse(at(p)));
            }
        }
    }

    pub fn set_branch(&mut self, branch: Option<String>, base: Option<String>) {
        let ld = &mut self.lens_data;
        if branch.is_some() {
            ld.branch = branch;
        }
        if base.is_some() {
            ld.base = base;
        }
        ld.picked.clear();
        ld.commits.clear();
        // What was known belongs to the pair being left; a reload of the same pair keeps it,
        // so the merged banner and the blame revisions hold while the diff is read again.
        ld.branch_info = BranchInfo::default();
    }

    pub fn truncated_at(&self, file: usize) -> Option<String> {
        if self.lens_data.review_source != ReviewSource::Claude {
            return None;
        }
        let (path, _) = self.lens_data.anchors.get(file)?;
        let change = self
            .detail
            .as_ref()?
            .changes
            .iter()
            .find(|c| c.file == *path)?;
        (change.truncated && !matches!(self.lens_data.full.get(path), Some(Some(_))))
            .then(|| path.clone())
    }

    pub fn load_full_change(&mut self, path: String) {
        let Some(id) = self.selected.clone() else {
            return;
        };
        if self.lens_data.full.contains_key(&path) {
            return;
        }
        self.lens_data.full.insert(path.clone(), None);
        self.spawn(
            {
                let path = path.clone();
                move || {
                    api::get(&format!(
                        "/api/session/file-changes?id={}&path={}",
                        api::enc(&id),
                        api::enc(&path)
                    ))
                }
            },
            move |s, r, _| {
                let change = r
                    .ok()
                    .and_then(|v| serde_json::from_value::<Change>(v["change"].clone()).ok());
                match change {
                    Some(c) => {
                        s.lens_data.full.insert(path, Some(c));
                    }
                    None => {
                        s.lens_data.full.remove(&path);
                        s.flash("✗ Could not load the full diff", true);
                    }
                }
            },
        );
    }

    /// Which revision a side of diff `file` comes from, when its line numbers are the file's.
    pub(crate) fn blame_rev(&self, file: usize, side: Side) -> Option<(String, String)> {
        let ld = &self.lens_data;
        let (path, key) = ld.anchors.get(file)?;
        let rev = match (ld.review_source, side) {
            (ReviewSource::Tree, Side::Old) => "HEAD",
            (ReviewSource::Tree | ReviewSource::Worktree, Side::New) => "",
            (ReviewSource::Worktree, Side::Old) => ld.worktree.as_ref()?.merge_base.as_deref()?,
            (ReviewSource::Branch, side) => {
                ld.branch_info
                    .rev(side, ld.branch.as_deref(), ld.base.as_deref())?
            }
            (ReviewSource::Claude, Side::Old) => return None,
            (ReviewSource::Claude, Side::New) => {
                // A prompt filter replayed from the original shows the whole file (its key has
                // no op index); otherwise only a `write` does.
                if key.strip_prefix("sel:").is_some_and(|k| !k.contains(':')) {
                    ""
                } else {
                    let j: usize = key.strip_prefix("full:")?.parse().ok()?;
                    let c = self
                        .detail
                        .as_ref()?
                        .changes
                        .iter()
                        .find(|c| c.file == *path)?;
                    (c.ops.get(j)?["kind"] == "write").then_some("")?
                }
            }
        };
        Some((path.clone(), rev.to_string()))
    }

    /// A click on a block of the rendered Markdown: select its source lines in the diff and
    /// scroll to them, as a click on their numbers would.
    pub fn show_md_source(
        &mut self,
        file: usize,
        side: Side,
        lines: std::ops::RangeInclusive<u32>,
        tx: &mut rune::Tx,
    ) {
        let start = LineRef::new(side, *lines.start());
        let sel = LineRange {
            file,
            start,
            end: LineRef::new(side, *lines.end()),
        };
        self.lens_data.diff.set_selection(Some(sel));
        self.lens_data.diff.scroll_to_line(file, start, tx);
        self.blame_line(Some(sel));
    }

    /// A click on a line number of the diff: when the rendered Markdown shows that file, centre
    /// the block the line belongs to.
    pub fn reveal_md_block(&self, sel: Option<LineRange>, tx: &mut rune::Tx) {
        let ld = &self.lens_data;
        let Some(sel) = sel.filter(|sel| ld.rendered && sel.file == ld.diff.visible_file()) else {
            return;
        };
        let Some(f) = ld
            .diff
            .files()
            .get(sel.file)
            .filter(|f| crate::mddiff::is_markdown(f.path()))
        else {
            return;
        };
        let pieces = crate::mddiff::file_pieces(f);
        if let Some(i) = crate::mddiff::piece_at(&pieces, sel.start.side, sel.start.line) {
            tx.scroll_center_in("review-rendered", format!("mdd-{i}"));
        }
    }

    pub fn blame_line(&mut self, sel: Option<LineRange>) {
        let Some(r) = sel else {
            self.lens_data.blame_at = None;
            return;
        };
        self.lens_data.blame_at = Some((r.file, r.start.side, r.start.line));
        let Some(key) = self.blame_rev(r.file, r.start.side) else {
            return;
        };
        let Some(id) = self.selected.clone() else {
            return;
        };
        if self.lens_data.blame.contains_key(&key) {
            return;
        }
        self.lens_data.blame.insert(key.clone(), None);
        let (file, rev) = key.clone();
        self.spawn(
            move || {
                api::get(&format!(
                    "/api/session/vcs-blame?id={}&file={}&rev={}",
                    api::enc(&id),
                    api::enc(&file),
                    api::enc(&rev)
                ))
            },
            move |s, r, _| {
                s.lens_data.blame.insert(key, r.ok());
            },
        );
    }

    /// The blame line for the clicked diff line: `None` while nothing applies, else the text.
    pub fn blame_text(&self) -> Option<String> {
        let (file, side, line) = self.lens_data.blame_at?;
        let Some(key) = self.blame_rev(file, side) else {
            return Some(format!(
                "L{line}: no blame here, these line numbers are not the file's"
            ));
        };
        let Some(Some(b)) = self.lens_data.blame.get(&key) else {
            return Some(format!("L{line}: reading git blame…"));
        };
        if b["supported"] != true {
            return Some(format!("L{line}: not in a git repository"));
        }
        let entry = &b["lines"][(line as usize).saturating_sub(1)];
        let shown = self.lens_data.diff.files().get(file).and_then(|f| {
            f.hunks
                .iter()
                .flat_map(|h| &h.lines)
                .find(|l| l.number(side) == Some(line))
                .map(|l| l.text.clone())
        });
        // The blame is by line number: when the line shown is not the one blamed (the file
        // moved on since), it says nothing rather than name the wrong commit.
        if entry.is_null() || shown.is_some_and(|t| entry["t"].as_str() != Some(t.as_str())) {
            return None;
        }
        let c = &b["commits"][entry["c"].as_u64().unwrap_or(0) as usize];
        if c["uncommitted"] == true {
            return Some(format!("L{line}: not committed yet"));
        }
        let when = c["time"]
            .as_i64()
            .map(|t| fmt::span(fmt::now_ms() - t * 1000, "") + " ago")
            .unwrap_or_default();
        Some(format!(
            "L{line} · {} · {} · {when} · {}",
            c["rev"].as_str().unwrap_or(""),
            c["author"].as_str().unwrap_or(""),
            c["summary"].as_str().unwrap_or("")
        ))
    }

    pub fn toggle_turn(&mut self, turn: Option<usize>) {
        let t = &mut self.lens_data.turns;
        match turn {
            None => t.clear(),
            Some(n) => {
                if !t.remove(&n) {
                    t.insert(n);
                }
            }
        }
    }

    pub fn review_with_claude(&mut self) {
        let Some(d) = self.detail.as_ref() else {
            return;
        };
        let id = d.session.id.clone();
        let base = self.review_key_base();
        let scope_key = format!("{base}:*");
        // A filter only narrows what is on screen: Claude reviews the whole diff.
        let mut files: Vec<String> = Vec::new();
        let ld = &self.lens_data;
        for f in ld.anchors.iter().map(|(f, _)| f).chain(&ld.hidden_files) {
            if !files.contains(f) {
                files.push(f.clone());
            }
        }
        if files.is_empty() {
            return;
        }
        let in_key = |op: &str| op == base || op.starts_with(&format!("{base}:"));
        let brief = |t: &Value| ReviewBrief {
            file: t["file"].as_str().unwrap_or("").to_string(),
            anchor: anchor_label(t),
            text: t["messages"][0]["text"].as_str().unwrap_or("").to_string(),
        };
        let here: Vec<&Value> = self
            .lens_data
            .threads
            .iter()
            .filter(|t| in_key(t["opIndex"].as_str().unwrap_or("")))
            .collect();
        let open: Vec<ReviewBrief> = here
            .iter()
            .filter(|t| t["status"] != "archived")
            .map(|t| brief(t))
            .collect();
        let dismissed: Vec<ReviewBrief> = here
            .iter()
            .filter(|t| t["status"] == "archived")
            .map(|t| brief(t))
            .collect();
        let (scope, rev) = self.review_scope();
        let prompt = review_request_prompt(&id, &scope, rev.as_deref(), &files, &open, &dismissed);
        self.lens_data.asking = true;
        self.spawn(
            move || {
                api::post(
                    "/api/review",
                    json!({ "id": id, "action": "start", "scope": scope_key, "rev": rev }),
                )
            },
            move |s, r, _| {
                s.lens_data.asking = false;
                match r {
                    Ok(_) => {
                        s.send_prompt(prompt);
                        s.flash(
                            "✓ Claude is reviewing: its findings land here as threads",
                            false,
                        );
                    }
                    Err(e) => s.flash(format!("✗ Review: {e}"), true),
                }
            },
        );
    }

    fn review_key(&self, file: usize) -> Option<(String, String)> {
        let ld = &self.lens_data;
        let f = ld.diff.files().get(file)?;
        let id = self.selected.as_deref()?;
        Some((format!("{id}|{}", f.path()), ld.fps.get(file)?.clone()))
    }

    pub fn is_reviewed(&self, file: usize) -> bool {
        self.review_key(file)
            .is_some_and(|(k, fp)| self.reviewed.get(&k).is_some_and(|v| v.contains(&fp)))
    }

    pub fn reviewed_count(&self) -> usize {
        (0..self.lens_data.diff.files().len())
            .filter(|&i| self.is_reviewed(i))
            .count()
    }

    /// The review filters the active extensions offer.
    fn review_filter_keys(&self) -> String {
        self.ext
            .review_filters
            .iter()
            .map(|f| f.key.as_str())
            .collect::<Vec<_>>()
            .join(",")
    }

    /// Switches a review filter, for every session.
    pub fn toggle_review_filter(&mut self, key: &str) {
        if !self.review_hidden.remove(key) {
            self.review_hidden.insert(key.to_string());
        }
        self.review_filters_changed();
    }

    /// Saves which filters are on and filters the diff on screen again, from the copy kept at
    /// its last read: a switch reads nothing, however large the diff.
    fn review_filters_changed(&mut self) {
        let on = self.review_hidden.clone();
        self.save_pref("reviewHidden", &on);
        // The diff on screen is replaced: what is typed in a file edited in place is saved first,
        // as when the scope changes.
        self.close_in_place();
        self.filter_diff();
        self.annotate();
    }

    /// Where the filters match paths from: the checkout the diff was read in. A worktree attached
    /// to the session is not its project.
    fn filter_root(&self) -> Option<String> {
        let ld = &self.lens_data;
        (ld.review_source == ReviewSource::Worktree)
            .then(|| ld.worktree.as_ref().and_then(|w| w.root.clone()))
            .flatten()
            .or_else(|| self.detail.as_ref().and_then(|d| d.session.project.clone()))
    }

    /// Brings back the files of thread `tid` when a filter hid them from this scope's diff, at
    /// once; false when it did not.
    fn show_hidden_thread(&mut self, tid: &str) -> bool {
        let base = self.review_key_base();
        let Some(t) = self
            .lens_data
            .threads
            .iter()
            .find(|t| t["id"].as_str() == Some(tid))
        else {
            return false;
        };
        let (Some(file), Some(op)) = (t["file"].as_str(), t["opIndex"].as_str()) else {
            return false;
        };
        let here = op == base || op.starts_with(&format!("{base}:"));
        if !here || !self.lens_data.hidden_files.iter().any(|f| f == file) {
            return false;
        }
        let root = self.filter_root();
        let hiding: Vec<String> = self
            .ext
            .review_filters
            .iter()
            .filter(|f| self.review_hidden.contains(&f.key) && f.hides(file, root.as_deref()))
            .map(|f| f.key.clone())
            .collect();
        if hiding.is_empty() {
            return false;
        }
        for key in &hiding {
            self.review_hidden.remove(key);
        }
        self.review_filters_changed();
        true
    }

    /// Puts a scope's diff on screen, less the files of the review filters switched on, with
    /// the files already reviewed folded, as ticking them left them. A diff read again unchanged
    /// is left alone, so a reviewed file opened by hand stays open.
    fn show_diff(&mut self, sections: Sections) {
        self.lens_data.unfiltered = sections;
        self.filter_diff();
    }

    /// Filters the scope's diff as last read and puts it on screen; see [`Hooked::show_diff`].
    fn filter_diff(&mut self) {
        let root = self.filter_root();
        let replaced = self.lens_data.filter(
            &self.ext.review_filters,
            &self.review_hidden,
            root.as_deref(),
        );
        if replaced {
            for i in 0..self.lens_data.diff.files().len() {
                if self.is_reviewed(i) {
                    self.lens_data.diff.set_collapsed(i, true);
                }
            }
        }
    }

    /// Ticking a file folds it, as on GitHub, and moves on to the next one still to review, as
    /// the web lens does. Un-ticking it opens it again.
    pub fn toggle_reviewed(&mut self, file: usize, tx: Option<&mut rune::Tx>) {
        let Some((key, fp)) = self.review_key(file) else {
            return;
        };
        let seen = self.reviewed.entry(key.clone()).or_default();
        let marking = !seen.contains(&fp);
        if marking {
            seen.push(fp);
            let n = seen.len();
            if n > REVIEWED_PER_FILE {
                seen.drain(..n - REVIEWED_PER_FILE);
            }
        } else {
            seen.retain(|h| *h != fp);
            if seen.is_empty() {
                self.reviewed.remove(&key);
            }
        }
        let all = self.reviewed.clone();
        self.save_pref("reviewed", &all);
        let was_folded = self.lens_data.diff.collapsed(file);
        self.lens_data.diff.set_collapsed(file, marking);
        let Some(tx) = tx else {
            return;
        };
        if marking {
            let n = self.lens_data.diff.files().len();
            let next = (1..n)
                .map(|d| (file + d) % n)
                .find(|&i| !self.is_reviewed(i));
            // With nothing left to review, the file just folded stays in view.
            self.lens_data.diff.scroll_to_file(next.unwrap_or(file), tx);
        } else if was_folded {
            self.lens_data.diff.scroll_to_file(file, tx);
        }
    }

    /// Starts whatever the open lens is missing; true when state changed synchronously.
    pub fn ensure_lens(&mut self) -> bool {
        if self.page != Page::Session {
            return false;
        }
        if !self.lens_on(self.lens) {
            self.lens = Lens::Converse;
        }
        let Some(d) = self.detail.as_ref() else {
            return false;
        };
        let id = d.session.id.clone();
        let activity = d.session.last_activity.clone().unwrap_or_default();
        let project = d.session.project.clone();
        match self.lens {
            // The artifacts are polled whatever lens is open: a new one opens the tab.
            Lens::Converse | Lens::Artifacts | Lens::UniversalArtifacts | Lens::Ext(_) => false,
            Lens::Review => {
                let ld = &self.lens_data;
                let compact = self.review_compact;
                let sig = match ld.review_source {
                    ReviewSource::Claude => {
                        format!(
                            "{id}|claude|{}|{activity}|{:?}|{}|{compact}",
                            d.changes.len(),
                            ld.turns,
                            ld.full.values().filter(|c| c.is_some()).count()
                        )
                    }
                    ReviewSource::Worktree => match self.review_worktree() {
                        Some(root) => format!(
                            "{id}|worktree|{}|{activity}|{compact}",
                            root.unwrap_or_default()
                        ),
                        // Nothing to diff: the lens offers to attach a worktree instead.
                        None if self.lens_data.no_worktree => return false,
                        None => {
                            let ld = &mut self.lens_data;
                            ld.no_worktree = true;
                            ld.worktree = None;
                            ld.worktree_root = None;
                            ld.diff_count = 0;
                            ld.diff_sig = None;
                            ld.clear_diff();
                            return true;
                        }
                    },
                    ReviewSource::Tree => format!("{id}|tree|{activity}|{compact}"),
                    ReviewSource::Branch => {
                        // The list comes first even when the pair is already known (a review
                        // taken up where it was left): the picker needs it.
                        if ld.branches.is_none() && !ld.branches_loading {
                            let root = ld.branch_root.clone();
                            self.load_branches(id, root);
                            return true;
                        }
                        match self.branch_key() {
                            Some(key) => format!("{id}|branch|{key}|{activity}|{compact}"),
                            None => return false,
                        }
                    }
                };
                // An extension switched on or off brings or takes filters: the diff is read
                // again. A filter switched on or off is not: see `toggle_review_filter`.
                let sig = format!("{sig}|{}", self.review_filter_keys());
                if ld.diff_sig.as_deref() == Some(sig.as_str()) || ld.diff_loading {
                    return false;
                }
                // What is asked for, apart from the session having moved. While Claude works
                // the session moves several times a second: the working tree, the worktree and
                // the branch are then read again every few seconds at most, and once more when
                // the turn ends. That is also when the branch list is read again, for a branch
                // created or checked out during the turn.
                let now = fmt::now_ms();
                let stable = sig.replace(activity.as_str(), "");
                let moved_only = ld.diff_stable.as_deref() == Some(stable.as_str());
                let working = self.working_since.is_some();
                let source = ld.review_source;
                if source != ReviewSource::Claude
                    && moved_only
                    && working
                    && now - ld.diff_at < RELOAD_EVERY_MS
                {
                    return false;
                }
                let relist = moved_only && !working && !ld.branches_loading;
                self.lens_data.diff_stable = Some(stable);
                self.lens_data.diff_at = now;
                let ld = &self.lens_data;
                match source {
                    ReviewSource::Claude => {
                        let changes: Vec<Change> = d
                            .changes
                            .iter()
                            .map(|c| match ld.full.get(&c.file) {
                                Some(Some(full)) => full.clone(),
                                _ => c.clone(),
                            })
                            .collect();
                        let sections = if ld.turns.is_empty() {
                            file_diffs(&changes, project.as_deref(), "full", compact)
                        } else {
                            filtered_diffs(
                                &changes,
                                &d.change_turns,
                                &ld.turns,
                                project.as_deref(),
                                compact,
                            )
                        };
                        // Files, not sections, and only those the prompt filter keeps.
                        let mut shown: Vec<&str> =
                            sections.anchors.iter().map(|(f, _)| f.as_str()).collect();
                        shown.dedup();
                        self.lens_data.diff_count = shown.len();
                        self.show_diff(sections);
                        self.annotate();
                        self.lens_data.diff_sig = Some(sig);
                        self.load_threads();
                        true
                    }
                    ReviewSource::Branch => {
                        if relist {
                            let root = ld.branch_root.clone();
                            self.load_branches(id.clone(), root);
                        }
                        self.load_branch_diff(id, sig);
                        true
                    }
                    ReviewSource::Tree => {
                        self.lens_data.diff_loading = true;
                        self.spawn(
                            move || api::vcs_changes(&id),
                            move |s, r, _| {
                                s.lens_data.diff_loading = false;
                                s.lens_data.diff_sig = Some(sig);
                                match r {
                                    Ok(found) => {
                                        let ld = &mut s.lens_data;
                                        ld.diff_error = None;
                                        ld.no_vcs = found.repos.is_empty();
                                        ld.tree_truncated = found.truncated;
                                        ld.diff_count =
                                            found.repos.iter().map(|r| r.changes.len()).sum();
                                        s.show_diff(tree_diffs(
                                            &found.repos,
                                            project.as_deref(),
                                            compact,
                                        ));
                                        s.annotate();
                                        s.load_threads();
                                    }
                                    Err(e) => s.load_failed("the working-tree diff", &e),
                                }
                            },
                        );
                        true
                    }
                    ReviewSource::Worktree => {
                        let root = self.review_worktree().flatten();
                        self.lens_data.diff_loading = true;
                        self.lens_data.no_worktree = false;
                        let asked = root.clone();
                        // The diff in hand, if it is this worktree's: the service answers 304
                        // while the checkout still is in the state it was built from.
                        let etag = kept_etag(&self.lens_data, root.as_ref());
                        let sent = etag.clone();
                        self.spawn(
                            move || api::vcs_base_diff(&id, asked.as_deref(), etag.as_deref()),
                            move |s, r, _| {
                                s.lens_data.diff_loading = false;
                                // Another worktree was picked meanwhile: the next pass reads it.
                                if s.review_worktree() != Some(root.clone()) {
                                    return;
                                }
                                let r = match r {
                                    Ok(api::BaseDiffRead::Fresh(wt)) => Ok(wt),
                                    // Unchanged: the kept diff goes through the same path as a
                                    // 200 with that body would, and `show_diff` leaves an
                                    // identical screen alone. Only transfer and parsing go.
                                    Ok(api::BaseDiffRead::Unchanged) => {
                                        let ld = &mut s.lens_data;
                                        match unchanged_diff(ld, root.as_ref(), sent.as_deref()) {
                                            Some(wt) => Ok(wt),
                                            // The kept diff went meanwhile: read it in full.
                                            None => {
                                                ld.diff_sig = None;
                                                return;
                                            }
                                        }
                                    }
                                    Err(e) => Err(e),
                                };
                                s.lens_data.diff_sig = Some(sig);
                                match r {
                                    Ok(wt) => {
                                        s.lens_data.diff_error = None;
                                        s.lens_data.diff_count = wt.changes.len();
                                        let sections = file_diffs(
                                            &wt.changes,
                                            wt.root.as_deref(),
                                            &worktree_key(root.as_deref(), Some(&wt)),
                                            compact,
                                        );
                                        s.lens_data.worktree = Some(wt);
                                        s.lens_data.worktree_root = root;
                                        s.show_diff(sections);
                                        s.annotate();
                                        s.load_threads();
                                    }
                                    Err(e) => s.load_failed("the worktree diff", &e),
                                }
                            },
                        );
                        true
                    }
                }
            }
            Lens::Mcp => {
                let Some(cwd) = project else { return false };
                let mut changed = false;
                let provider = crate::api::mcp_param(
                    self.selected.as_deref().and_then(|id| self.provider_of(id)),
                );
                // Moving a session to another account changes the servers it sees: same folder, other list.
                let profile = self
                    .selected
                    .as_deref()
                    .and_then(|id| self.profile_of(id))
                    .map(|p| p.id);
                let node = self
                    .selected
                    .as_deref()
                    .and_then(|id| self.session(id))
                    .and_then(|x| x.node.clone());
                if (self.lens_data.mcp_cwd.as_deref() != Some(cwd.as_str())
                    || self.lens_data.mcp_profile != profile
                    || self.lens_data.mcp_node != node)
                    && !self.lens_data.mcp_loading
                {
                    self.lens_data.mcp_cwd = Some(cwd.clone());
                    self.lens_data.mcp_node = node;
                    self.lens_data.mcp_provider = provider;
                    self.lens_data.mcp_profile = profile;
                    self.lens_data.mcp.clear();
                    self.lens_data.mcp_detail.clear();
                    self.lens_data.mcp_editor = None;
                    self.lens_data.mcp_delete_armed = None;
                    self.load_mcp(true);
                    changed = true;
                }
                let now = fmt::now_ms();
                let polling = self
                    .lens_data
                    .mcp_login
                    .as_ref()
                    .is_some_and(|l| !l.done && l.id.is_some());
                if polling && now - self.lens_data.mcp_login_polled > 1500 {
                    self.lens_data.mcp_login_polled = now;
                    let lid = self
                        .lens_data
                        .mcp_login
                        .as_ref()
                        .and_then(|l| l.id.clone())
                        .unwrap_or_default();
                    self.spawn(
                        move || api::mcp_login(json!({ "action": "login-status", "id": lid })),
                        |s, r, _| {
                            if let Ok(l) = r {
                                let done = l.done;
                                s.lens_data.mcp_login = Some(l);
                                if done {
                                    s.load_mcp(false);
                                }
                            }
                        },
                    );
                }
                changed
            }
            Lens::Trace => {
                let sig = format!("{id}|{activity}");
                if self.lens_data.trace_sig.as_deref() == Some(sig.as_str())
                    || self.lens_data.trace_loading
                {
                    return false;
                }
                self.lens_data.trace_loading = true;
                self.spawn(
                    move || api::trace(&id),
                    move |s, r, _| {
                        s.lens_data.trace_loading = false;
                        s.lens_data.trace_sig = Some(sig);
                        match r {
                            Ok(t) => s.lens_data.trace = t,
                            Err(e) => s.flash(format!("✗ Trace: {e}"), true),
                        }
                    },
                );
                true
            }
        }
    }

    /// The cached list answers at once; the full one health-checks every server, which takes seconds.
    pub fn load_mcp(&mut self, cached_first: bool) {
        let Some(cwd) = self.lens_data.mcp_cwd.clone() else {
            return;
        };
        let provider = self.lens_data.mcp_provider.clone();
        let profile = self.lens_data.mcp_profile.clone();
        let node = self.lens_data.mcp_node.clone();
        self.lens_data.mcp_loading = true;
        self.spawn(
            move || {
                let quick = if cached_first {
                    api::mcp_list(
                        &cwd,
                        true,
                        provider.as_deref(),
                        profile.as_deref(),
                        node.as_deref(),
                    )
                    .ok()
                } else {
                    None
                };
                (quick, cwd, provider, profile, node)
            },
            |s, (quick, cwd, provider, profile, node), _| {
                if let Some(list) = quick.filter(|l| !l.is_empty()) {
                    s.lens_data.mcp = list;
                }
                s.spawn(
                    move || {
                        api::mcp_list(
                            &cwd,
                            false,
                            provider.as_deref(),
                            profile.as_deref(),
                            node.as_deref(),
                        )
                    },
                    |s, r, _| {
                        s.lens_data.mcp_loading = false;
                        match r {
                            Ok(list) => s.lens_data.mcp = list,
                            Err(e) => {
                                s.lens_data.mcp_notice =
                                    Some(format!("Could not list MCP servers: {e}"))
                            }
                        }
                    },
                );
            },
        );
    }

    pub fn load_threads(&mut self) {
        let Some(id) = self.selected.clone() else {
            return;
        };
        self.lens_data.threads_at = fmt::now_ms();
        self.spawn(
            {
                let id = id.clone();
                move || api::get(&format!("/api/review?id={id}"))
            },
            move |s, r, _| {
                // An answer for the session just left must not land on the one opened since.
                if s.selected.as_deref() != Some(id.as_str()) {
                    return;
                }
                if let Ok(v) = r {
                    let threads = v["threads"].as_array().cloned().unwrap_or_default();
                    if threads != s.lens_data.threads {
                        s.lens_data.threads = threads;
                        s.annotate();
                    }
                }
            },
        );
    }

    /// Run on every poll. Threads change from elsewhere (Claude answering through its tool,
    /// the web lens, another window), also while the session itself is quiet: they are read
    /// again every few seconds while the lens is open.
    pub fn poll_threads(&mut self, now: i64, tx: &mut rune::Tx) {
        if self.page != Page::Session || self.lens != Lens::Review || self.detail.is_none() {
            return;
        }
        if now - self.lens_data.threads_at < THREADS_EVERY_MS {
            return;
        }
        tx.wake_after(std::time::Duration::from_millis(THREADS_EVERY_MS as u64));
        self.load_threads();
    }

    /// Puts each thread, and the comment being written, under the diff line it points at.
    /// Archived threads are out of the diff: they live in the comments panel, restorable.
    pub fn annotate(&mut self) {
        let key_base = self.review_key_base();
        let ld = &mut self.lens_data;
        let mut notes = Vec::new();
        ld.placed.clear();
        for t in ld.threads.iter().filter(|t| t["status"] != "archived") {
            let files = ld.diff.files();
            // A filter took its file out: it waits in the comments panel, whose jump shows the
            // file again, rather than pass for a thread whose file left the diff.
            let hidden = t["file"]
                .as_str()
                .is_some_and(|f| ld.hidden_files.iter().any(|h| h == f));
            let Some(p) = place_thread(t, &ld.anchors, files).or_else(|| {
                if hidden {
                    None
                } else {
                    lost_thread(t, &ld.anchors, &key_base)
                }
            }) else {
                continue;
            };
            let at = if p.outdated {
                head_line(&files[p.file])
            } else {
                Some(LineRef::new(p.side, p.end))
            };
            let (Some(at), Some(id)) = (at, t["id"].as_str()) else {
                continue;
            };
            notes.push(Annotation::new(p.file, at, id));
            ld.placed.insert(id.to_string(), p);
        }
        // The comment being written follows its section when a refresh moves it in the list
        // (a file added above it), and waits out of sight while that section is not shown.
        let section = ld
            .draft_at
            .as_ref()
            .and_then(|at| ld.anchors.iter().position(|a| a == at));
        if let (Some((range, _)), Some(file)) = (ld.draft.as_mut(), section) {
            range.file = file;
            let end = if range.end.line >= range.start.line {
                range.end
            } else {
                range.start
            };
            notes.push(Annotation::new(file, end, "draft"));
        }
        if let Some(d) = ld.def.as_ref() {
            notes.push(Annotation::new(d.file, LineRef::new(d.side, d.line), "def"));
        }
        ld.diff.set_annotations(notes);
    }

    pub fn start_comment(&mut self, range: LineRange) {
        let mut edit = TextEdit::new("");
        edit.focused = true;
        self.lens_data.draft_at = self.lens_data.anchors.get(range.file).cloned();
        self.lens_data.draft = Some((range, edit));
        self.annotate();
    }

    pub fn cancel_comment(&mut self) {
        self.lens_data.draft_at = None;
        self.lens_data.draft = None;
        self.annotate();
    }

    pub fn save_comment(&mut self) {
        let Some(id) = self.selected.clone() else {
            return;
        };
        let Some((range, edit)) = self.lens_data.draft.take() else {
            return;
        };
        let text = edit.text.trim().to_string();
        // The section it was started on, not whatever sits at that place in the list now.
        let at = self.lens_data.draft_at.take();
        let Some((file, key)) = at.filter(|a| self.lens_data.anchors.get(range.file) == Some(a))
        else {
            self.flash(
                "✗ The lines this comment was on are no longer in the diff",
                true,
            );
            self.annotate();
            return;
        };
        if text.is_empty() {
            self.annotate();
            return;
        }
        let (a, b) = (
            range.start.line.min(range.end.line),
            range.start.line.max(range.end.line),
        );
        let side = range.end.side;
        let snippet = self
            .lens_data
            .diff
            .files()
            .get(range.file)
            .map(|f| snippet_of(f, side, a, b))
            .unwrap_or_default();
        let thread = json!({
            "file": file,
            "name": file.rsplit('/').next().unwrap_or(&file),
            "opIndex": key,
            "side": if side == Side::Old { "old" } else { "new" },
            "start": a,
            "end": b,
            "snippet": snippet,
            "text": text,
        });
        self.review_op(json!({ "id": id, "action": "comment", "thread": thread }));
    }

    /// Whether the diff's new side is the file on disk, the only one a hand edit may write to:
    /// the Claude scope replays the transcript and the Branch scope shows a commit.
    pub fn can_edit_lines(&self) -> bool {
        matches!(
            self.lens_data.review_source,
            ReviewSource::Tree | ReviewSource::Worktree
        )
    }

    fn review_op(&mut self, body: Value) {
        self.annotate();
        self.spawn(
            move || api::post("/api/review", body),
            |s, r, _| {
                if let Err(e) = r {
                    s.flash(format!("✗ Review: {e}"), true);
                }
                s.load_threads();
            },
        );
    }

    /// A reply is stored in its thread, then goes to the session at once with the thread's id,
    /// so Claude answers back into the same thread.
    pub fn reply_thread(&mut self, tid: String) {
        let Some(d) = self.detail.as_ref() else {
            return;
        };
        let (id, live, effort) = (
            d.session.id.clone(),
            d.session.live,
            d.session.effort.clone(),
        );
        let text = self
            .lens_data
            .replies
            .remove(&tid)
            .map(|e| e.text.trim().to_string())
            .unwrap_or_default();
        if text.is_empty() {
            return;
        }
        let prompt = self
            .lens_data
            .threads
            .iter()
            .find(|t| t["id"].as_str() == Some(tid.as_str()))
            .map(|t| follow_up_prompt(&id, t, &text));
        self.spawn(
            move || {
                api::post(
                    "/api/review",
                    json!({ "id": id, "action": "reply", "threadId": tid, "text": text, "author": "user" }),
                )?;
                match prompt {
                    Some(p) if live => api::reply(&id, &p),
                    Some(p) => api::resume(&id, &p, effort.as_deref()),
                    None => Ok(()),
                }
            },
            |s, r, _| {
                if let Err(e) = r {
                    s.flash(format!("✗ Reply: {e}"), true);
                }
                s.load_threads();
                s.refresh_detail();
            },
        );
    }

    pub fn archive_thread(&mut self, tid: String, archived: bool) {
        let Some(id) = self.selected.clone() else {
            return;
        };
        self.review_op(
            json!({ "id": id, "action": "archive", "threadId": tid, "archived": archived }),
        );
    }

    pub fn delete_thread(&mut self, tid: String) {
        let Some(id) = self.selected.clone() else {
            return;
        };
        self.review_op(json!({ "id": id, "action": "delete", "threadId": tid }));
    }

    pub fn pending_threads(&self) -> Vec<&Value> {
        self.lens_data
            .threads
            .iter()
            .filter(|t| t["sent"].as_bool() != Some(true) && t["status"] != "archived")
            .collect()
    }

    pub fn start_edit_thread(&mut self, tid: String) {
        let text = self
            .lens_data
            .threads
            .iter()
            .find(|t| t["id"].as_str() == Some(tid.as_str()))
            .and_then(|t| t["messages"][0]["text"].as_str())
            .unwrap_or("")
            .to_string();
        let mut e = TextEdit::new(text);
        e.focused = true;
        self.lens_data.editing = Some((tid, e));
    }

    pub fn save_edit_thread(&mut self) {
        let (Some((tid, edit)), Some(id)) = (self.lens_data.editing.take(), self.selected.clone())
        else {
            return;
        };
        let text = edit.text.trim().to_string();
        if text.is_empty() {
            return;
        }
        self.review_op(json!({ "id": id, "action": "edit", "threadId": tid, "text": text }));
    }

    /// Opens a file of the diff in the editor chosen in Settings.
    pub fn open_in_editor(&mut self, file: usize) {
        let editor = self
            .setting("editor")
            .as_str()
            .unwrap_or("vscode")
            .to_string();
        let Some(url) = self
            .lens_data
            .anchors
            .get(file)
            .and_then(|(path, _)| editor_file_url(&editor, path))
        else {
            return;
        };
        self.spawn(
            move || crate::incidents::system_open(&url),
            |s, opened, _| {
                if !opened {
                    s.flash("✗ Could not open the editor", true);
                }
            },
        );
    }

    pub fn toggle_fold(&mut self, tid: &str) {
        let folded = &mut self.lens_data.folded;
        if !folded.remove(tid) {
            folded.insert(tid.to_string());
        }
    }

    /// Scrolls to a thread of the diff on screen; false when it is not in it.
    fn reveal_thread(&mut self, tid: &str, tx: &mut rune::Tx) -> bool {
        let ld = &mut self.lens_data;
        let Some(p) = ld.placed.get(tid).copied() else {
            return false;
        };
        // A folded thread is one line: jumping to it is asking to read it.
        ld.folded.remove(tid);
        let at = if p.outdated {
            ld.diff.files().get(p.file).and_then(head_line)
        } else {
            Some(LineRef::new(p.side, p.start))
        };
        if let Some(at) = at {
            ld.diff.scroll_to_line(p.file, at, tx);
        }
        // The scroll alone leaves you looking for the card you were sent to: it is lit for a
        // moment.
        ld.flash = Some((tid.to_string(), fmt::now_ms() + FLASH_MS));
        tx.wake_after(std::time::Duration::from_millis(FLASH_MS as u64 + 50));
        true
    }

    /// A click on a row of the comments panel. A thread written on another scope (or prompt
    /// filter, or branch pair) is reached by putting that scope back first; `resolve_jump`
    /// scrolls to it once its diff is on screen.
    pub fn jump_to_thread(&mut self, tid: &str, tx: &mut rune::Tx) {
        if self.reveal_thread(tid, tx) {
            return;
        }
        // A filter hid its file: the file is back at once.
        if self.show_hidden_thread(tid) {
            if !self.reveal_thread(tid, tx) {
                self.flash(GONE_FROM_DIFF, true);
            }
            return;
        }
        let Some(op) = self
            .lens_data
            .threads
            .iter()
            .find(|t| t["id"].as_str() == Some(tid))
            .and_then(|t| t["opIndex"].as_str())
            .map(str::to_string)
        else {
            return;
        };
        let base = self.review_key_base();
        if op == base || op.starts_with(&format!("{base}:")) {
            // A capped file is cut into other sections than its full diff: a thread written
            // on the full one is found again once the whole file is loaded.
            let capped = self
                .lens_data
                .threads
                .iter()
                .find(|t| t["id"].as_str() == Some(tid))
                .and_then(|t| t["file"].as_str())
                .filter(|f| {
                    let cut = |c: &Change| c.file == *f && c.truncated;
                    self.lens_data.review_source == ReviewSource::Claude
                        && !self.lens_data.full.contains_key(*f)
                        && self
                            .detail
                            .as_ref()
                            .is_some_and(|d| d.changes.iter().any(cut))
                })
                .map(str::to_string);
            match capped {
                Some(file) => {
                    self.load_full_change(file);
                    self.lens_data.jump = Some(tid.to_string());
                }
                None => self.flash(GONE_FROM_DIFF, true),
            }
            return;
        }
        if thread_context(&op).is_some_and(|ctx| self.restore_context(ctx)) {
            self.lens_data.jump = Some(tid.to_string());
        } else {
            self.flash(UNREACHABLE, true);
        }
    }

    /// Puts back the scope a thread was written on; false when this session cannot show it.
    fn restore_context(&mut self, ctx: ThreadContext) -> bool {
        let Some(d) = self.detail.as_ref() else {
            return false;
        };
        let id = d.session.id.clone();
        match ctx {
            ThreadContext::Claude { turns } => {
                self.set_review_source(ReviewSource::Claude);
                self.lens_data.turns = turns.into_iter().collect();
            }
            ThreadContext::Tree => self.set_review_source(ReviewSource::Tree),
            ThreadContext::Worktree { root } => {
                if !self.review_worktrees().contains(&root) {
                    return false;
                }
                self.set_review_source(ReviewSource::Worktree);
                self.pick_worktree(root);
            }
            ThreadContext::Branch {
                root,
                base,
                branch,
                range,
            } => {
                self.set_review_source(ReviewSource::Branch);
                let ld = &mut self.lens_data;
                // The branch list is per repo: another repo, or a scope never opened, reads it.
                let list =
                    ld.branches.is_none() || ld.branch_root.as_deref() != Some(root.as_str());
                ld.branch_root = Some(root.clone());
                ld.branch = Some(branch);
                ld.base = Some(base);
                ld.picked = match range {
                    Some((from, to)) if from == to => vec![from],
                    Some((from, to)) => vec![from, to],
                    None => Vec::new(),
                };
                ld.commits.clear();
                ld.branch_info = BranchInfo::default();
                if list {
                    self.load_branches(id, Some(root));
                }
            }
        }
        self.lens_data.diff_sig = None;
        true
    }

    /// Run on every poll: reveals the thread a jump is waiting on once its scope's diff is in.
    pub fn resolve_jump(&mut self, tx: &mut rune::Tx) -> bool {
        let ld = &mut self.lens_data;
        if ld
            .flash
            .as_ref()
            .is_some_and(|(_, until)| *until <= fmt::now_ms())
        {
            ld.flash = None;
            return true;
        }
        if ld.jump.is_none() {
            return false;
        }
        if self.page != Page::Session || self.lens != Lens::Review {
            ld.jump = None;
            return false;
        }
        let loading_full = ld.full.values().any(Option::is_none);
        if ld.diff_loading || ld.branches_loading || loading_full || ld.diff_sig.is_none() {
            return false;
        }
        let tid = ld.jump.take().unwrap_or_default();
        // The scope a jump put back may have the thread's file hidden too.
        self.show_hidden_thread(&tid);
        if !self.reveal_thread(&tid, tx) {
            self.flash(GONE_FROM_DIFF, true);
        }
        true
    }

    /// Sends the unsent comments as one prompt, in the shape the web lens uses. The lens stays
    /// open: Claude's answers land in the threads on screen.
    pub fn send_review(&mut self) {
        let Some(d) = self.detail.as_ref() else {
            return;
        };
        let id = d.session.id.clone();
        let mut pending: Vec<Value> = self.pending_threads().into_iter().cloned().collect();
        if pending.is_empty() || self.lens_data.sending_review {
            return;
        }
        // In the diff's order, as the web lists them: file by file, then down each file.
        let anchors = &self.lens_data.anchors;
        pending.sort_by_key(|t| {
            let file = t["file"].as_str().unwrap_or("");
            (
                anchors
                    .iter()
                    .position(|(f, _)| f == file)
                    .unwrap_or(usize::MAX),
                t["opIndex"].as_str().unwrap_or("").to_string(),
                t["start"].as_u64().unwrap_or(0),
            )
        });
        let (scope, _) = self.review_scope();
        let items: Vec<String> = pending
            .iter()
            .enumerate()
            .map(|(n, t)| {
                let anchor = anchor_label(t);
                let body = t["messages"][0]["text"]
                    .as_str()
                    .unwrap_or("")
                    .replace('\n', "\n   > ");
                let snip: Vec<String> = t["snippet"]
                    .as_str()
                    .unwrap_or("")
                    .lines()
                    .map(|l| format!("   | {l}"))
                    .collect();
                format!(
                    "{}) {} ({anchor}) [thread_id: {}]\n   > {body}\n   Relevant code:\n{}",
                    n + 1,
                    t["file"].as_str().unwrap_or(""),
                    t["id"].as_str().unwrap_or(""),
                    snip.join("\n")
                )
            })
            .collect();
        let prompt = format!(
            "I reviewed {scope} and left the following inline comments. Address each one, then, for each: {}\n\n{}",
            thread_instructions(&id),
            items.join("\n\n")
        );
        let ids: Vec<String> = pending
            .iter()
            .filter_map(|t| t["id"].as_str().map(str::to_string))
            .collect();
        let live = d.session.live;
        let effort = d.session.effort.clone();
        self.lens_data.sending_review = true;
        self.spawn(
            move || {
                if live {
                    api::reply(&id, &prompt)
                } else {
                    api::resume(&id, &prompt, effort.as_deref())
                }?;
                api::post(
                    "/api/review",
                    json!({ "id": id, "action": "sent", "ids": ids }),
                )
                .map(|_| ())
            },
            |s, r, _| {
                s.lens_data.sending_review = false;
                match r {
                    Ok(()) => s.flash("✓ Comments sent to Claude", false),
                    Err(e) => s.flash(format!("✗ Send: {e}"), true),
                }
                s.load_threads();
                s.refresh_detail();
            },
        );
    }

    pub fn ask_open_pr(&mut self) {
        if self.sending || self.detail.is_none() {
            return;
        }
        self.send_prompt(PR_PROMPT.to_string());
        self.flash("✓ Asked Claude to open the PR", false);
    }

    /// Reads the diff on screen again. The working tree, the worktree and the branches are
    /// snapshots that only follow the session: an edit by hand or a commit from a terminal
    /// leaves them stale.
    pub fn reload_review(&mut self) {
        let Some(id) = self.selected.clone() else {
            return;
        };
        let ld = &mut self.lens_data;
        ld.diff_sig = None;
        ld.diff_stable = None;
        ld.diff_error = None;
        if ld.review_source == ReviewSource::Branch && !ld.branches_loading {
            let root = ld.branch_root.clone();
            self.load_branches(id, root);
        }
    }

    /// A diff (or the branch list) could not be read. With nothing on screen the lens says so
    /// in place of the diff; a diff already there stays, the failure is only flashed.
    fn load_failed(&mut self, what: &str, e: &str) {
        let msg = format!("Could not load {what}: {e}");
        if !self.lens_data.diff.files().is_empty() {
            self.flash(format!("✗ {msg}"), true);
        }
        self.lens_data.diff_error = Some(msg);
        self.lens_data.jump = None;
    }

    pub fn set_review_source(&mut self, src: ReviewSource) {
        if self.lens_data.review_source != src {
            self.close_in_place();
            let ld = &mut self.lens_data;
            ld.review_source = src;
            ld.diff_sig = None;
            ld.no_vcs = false;
            ld.no_worktree = false;
            ld.tree_truncated = false;
            ld.clear_diff();
        }
    }

    /// The worktrees the open session's Worktree scope offers; see [`offered_worktrees`].
    pub fn review_worktrees(&self) -> Vec<Option<String>> {
        let Some(d) = self.detail.as_ref() else {
            return Vec::new();
        };
        let session = &d.session;
        let own = session.worktree_of.as_ref().and(session.project.as_deref());
        let attached = self
            .meta
            .get(&session.id)
            .map_or(&[][..], |m| &m.worktrees[..]);
        offered_worktrees(own, attached)
    }

    /// The worktree the Worktree scope shows; see [`chosen_worktree`].
    pub fn review_worktree(&self) -> Option<Option<String>> {
        chosen_worktree(
            &self.review_worktrees(),
            self.lens_data.worktree_pick.as_deref(),
        )
    }

    /// Puts `root` (none: the session's own worktree) under review in the Worktree scope.
    pub fn pick_worktree(&mut self, root: Option<String>) {
        self.move_worktree(|s| s.lens_data.worktree_pick = root);
    }

    /// Applies `change` to the pick or to the attached list. When that moves the Worktree scope
    /// to another worktree, the diff of the one left goes at once, not when the next one is in.
    fn move_worktree(&mut self, change: impl FnOnce(&mut Self)) {
        let before = self.review_worktree();
        change(self);
        if self.review_worktree() != before {
            // A file edited in place belongs to the worktree left: what is typed is saved there.
            self.close_in_place();
            let ld = &mut self.lens_data;
            ld.worktree = None;
            ld.worktree_root = None;
            ld.clear_diff();
        }
    }

    /// Attaches the worktree at `path` to the open session and puts it under review. It is
    /// stored with the session (session-meta), so every client offers it.
    pub fn attach_worktree(&mut self, path: String) {
        let Some(id) = self.selected.clone() else {
            return;
        };
        let (sid, asked) = (id.clone(), path.clone());
        self.spawn(
            move || api::meta_op("attach-worktree", &sid, json!({ "path": asked })),
            move |s, r, _| {
                match r {
                    // Shown at once: the session list and its meta are read again behind.
                    Ok(()) => s.move_worktree(move |s| {
                        let m = s.meta.entry(id).or_default();
                        if !m.worktrees.contains(&path) {
                            m.worktrees.push(path.clone());
                        }
                        s.lens_data.worktree_pick = Some(path);
                    }),
                    Err(e) => s.flash(format!("✗ Could not attach the worktree: {e}"), true),
                }
                s.refresh_sessions();
            },
        );
    }

    /// Takes `path` off the open session's review. The worktree stays on disk.
    pub fn detach_worktree(&mut self, path: String) {
        let Some(id) = self.selected.clone() else {
            return;
        };
        let (sid, asked) = (id.clone(), path.clone());
        self.spawn(
            move || api::meta_op("detach-worktree", &sid, json!({ "path": asked })),
            move |s, r, _| {
                match r {
                    Ok(()) => s.move_worktree(move |s| {
                        if let Some(m) = s.meta.get_mut(&id) {
                            m.worktrees.retain(|w| *w != path);
                        }
                        if s.lens_data.worktree_pick.as_deref() == Some(path.as_str()) {
                            s.lens_data.worktree_pick = None;
                        }
                    }),
                    Err(e) => s.flash(format!("✗ Could not detach the worktree: {e}"), true),
                }
                s.refresh_sessions();
            },
        );
    }

    /// Opens or closes the worktree picker. Opening it reads the worktrees there are to attach.
    pub fn toggle_worktree_picker(&mut self) {
        let ld = &mut self.lens_data;
        ld.worktree_open = !ld.worktree_open;
        if !ld.worktree_open {
            return;
        }
        ld.known_worktrees = None;
        let Some(id) = self.selected.clone() else {
            return;
        };
        self.spawn(
            move || api::worktrees(&id),
            // Unreadable, the list is empty: the picker still offers the attached ones.
            |s, r, _| s.lens_data.known_worktrees = Some(r.unwrap_or_default()),
        );
    }

    pub fn mcp_toggle_detail(&mut self, name: String) {
        if self.lens_data.mcp_open.as_deref() == Some(name.as_str()) {
            self.lens_data.mcp_open = None;
            return;
        }
        self.lens_data.mcp_open = Some(name.clone());
        if self.lens_data.mcp_detail.contains_key(&name) {
            return;
        }
        let cwd = self.lens_data.mcp_cwd.clone().unwrap_or_default();
        let provider = self.lens_data.mcp_provider.clone();
        let profile = self.lens_data.mcp_profile.clone();
        let node = self.lens_data.mcp_node.clone();
        self.spawn(
            {
                let name = name.clone();
                move || {
                    api::mcp_read_on(node.as_deref(), json!({
                        "action": "get", "cwd": cwd, "name": name,
                        "provider": provider.as_deref().unwrap_or("claude"),
                        "profile": profile,
                    }))
                }
            },
            move |s, r, _| {
                let raw = match r {
                    // Claude: the CLI returns its raw text. Pi: the `raw` config pretty-printed, else
                    // the flattened fields without the wrappers.
                    Ok(v) => match &v["raw"] {
                        Value::String(t) => t.clone(),
                        Value::Null => v
                            .as_object()
                            .map(|o| {
                                serde_json::to_string_pretty(&Value::Object(
                                    o.iter()
                                        .filter(|(k, _)| {
                                            !["ok", "target", "scopeLabel", "authable"]
                                                .contains(&k.as_str())
                                        })
                                        .map(|(k, v)| (k.clone(), v.clone()))
                                        .collect(),
                                ))
                                .unwrap_or_default()
                            })
                            .unwrap_or_default(),
                        other => serde_json::to_string_pretty(other).unwrap_or_default(),
                    },
                    Err(e) => format!("✗ {e}"),
                };
                s.lens_data.mcp_detail.insert(name, raw);
            },
        );
    }

    // ---------- pi server management (mcp.json) ----------

    fn is_pi(&self) -> bool {
        self.lens_data.mcp_provider.as_deref() == Some("pi")
    }

    /// Opens the add (None) or edit (Some(name)) form for a pi server.
    pub fn mcp_open_editor(&mut self, name: Option<String>) {
        let editor = match name {
            Some(n) => {
                let srv = self.lens_data.mcp.iter().find(|x| x.name == n).cloned();
                let (json, scope) = match srv {
                    Some(x) => (
                        serde_json::to_string_pretty(&x.pi_config_json()).unwrap_or_default(),
                        if x.scope.as_deref() == Some("user") {
                            1
                        } else {
                            0
                        },
                    ),
                    None => (String::new(), 0),
                };
                McpEditor {
                    name: TextEdit::new(&n),
                    scope,
                    json: TextEdit::new(&json),
                    original_name: Some(n),
                    error: None,
                }
            }
            None => McpEditor {
                name: TextEdit::new(""),
                scope: 0,
                json: TextEdit::new("{\n  \"command\": \"…\",\n  \"args\": []\n}"),
                original_name: None,
                error: None,
            },
        };
        self.lens_data.mcp_editor = Some(editor);
        self.lens_data.mcp_delete_armed = None;
    }

    pub fn mcp_close_editor(&mut self) {
        self.lens_data.mcp_editor = None;
    }

    pub fn mcp_save_editor(&mut self) {
        if !self.is_pi() {
            return;
        }
        let Some(mut ed) = self.lens_data.mcp_editor.take() else {
            return;
        };
        let name = ed.name.text.trim().to_string();
        if name.is_empty() {
            ed.error = Some("Name required".into());
            self.lens_data.mcp_editor = Some(ed);
            return;
        }
        let config: Value = match serde_json::from_str(ed.json.text.trim()) {
            Ok(v) => v,
            Err(e) => {
                ed.error = Some(format!("Invalid JSON: {e}"));
                self.lens_data.mcp_editor = Some(ed);
                return;
            }
        };
        let scope: &'static str = if ed.scope == 1 { "user" } else { "project" };
        let cwd = self.lens_data.mcp_cwd.clone().unwrap_or_default();
        let cwd2 = cwd.clone();
        let original = ed.original_name.clone();
        let ed_back = ed.clone();
        self.spawn(
            {
                let name = name.clone();
                move || {
                    api::mcp_action(json!({
                        "action": "save", "provider": "pi", "cwd": cwd,
                        "name": name, "scope": scope, "config": config,
                    }))
                }
            },
            move |s, r, _| match r {
                Ok(v) if v["ok"] == true => {
                    // Rename: the old name is removed from the same scope.
                    if let Some(old) = &original {
                        if old != &name {
                            let (old, scope, cwd) = (old.clone(), scope.to_string(), cwd2.clone());
                            s.spawn(
                                move || {
                                    api::mcp_action(json!({
                                        "action": "remove", "provider": "pi", "cwd": cwd,
                                        "name": old, "scope": scope,
                                    }))
                                },
                                |_, _, _| {},
                            );
                        }
                    }
                    s.lens_data.mcp_editor = None;
                    s.lens_data.mcp_notice = Some(format!(
                        "Saved {name} in {scope} scope ({}).",
                        v["file"].as_str().unwrap_or("mcp.json")
                    ));
                    s.load_mcp(false);
                }
                Ok(v) => {
                    // The server refused: the form opens again with the error.
                    let mut ed = ed_back;
                    ed.error = Some(v["error"].as_str().unwrap_or("Save failed").to_string());
                    s.lens_data.mcp_editor = Some(ed);
                }
                Err(e) => {
                    s.lens_data.mcp_notice = Some(format!("Save failed for {name}: {e}"));
                    s.lens_data.mcp_editor = None;
                }
            },
        );
    }

    /// Two-click removal ("Delete?"), like review threads.
    pub fn mcp_remove_server(&mut self, name: String) {
        if !self.is_pi() {
            return;
        }
        if self.lens_data.mcp_delete_armed.as_deref() != Some(name.as_str()) {
            self.lens_data.mcp_delete_armed = Some(name.clone());
            return;
        }
        self.lens_data.mcp_delete_armed = None;
        let Some(srv) = self.lens_data.mcp.iter().find(|x| x.name == name).cloned() else {
            return;
        };
        let scope = srv.scope.clone().unwrap_or_else(|| "project".into());
        let cwd = self.lens_data.mcp_cwd.clone().unwrap_or_default();
        self.spawn(
            move || {
                api::mcp_action(json!({
                    "action": "remove", "provider": "pi", "cwd": cwd,
                    "name": name, "scope": scope,
                }))
            },
            move |s, r, _| {
                s.lens_data.mcp_notice = Some(match r {
                    Ok(v) if v["ok"] == true => format!(
                        "Removed {} ({}).",
                        v["name"],
                        v["file"].as_str().unwrap_or("mcp.json")
                    ),
                    Ok(v) => v["error"].as_str().unwrap_or("Remove failed").to_string(),
                    Err(e) => format!("Remove failed: {e}"),
                });
                s.load_mcp(false);
            },
        );
    }

    /// Migrates the [[mcp.servers]] of the old ~/.pi/config.toml to ~/.pi/agent/mcp.json.
    pub fn mcp_migrate_legacy(&mut self) {
        if !self.is_pi() {
            return;
        }
        let cwd = self.lens_data.mcp_cwd.clone().unwrap_or_default();
        self.spawn(
            move || {
                api::mcp_action(json!({
                    "action": "migrate-legacy", "provider": "pi", "cwd": cwd,
                }))
            },
            move |s, r, _| {
                s.lens_data.mcp_notice = Some(match r {
                    Ok(v) if v["ok"] == true => {
                        let n = v["migrated"].as_array().map(|a| a.len()).unwrap_or(0);
                        if n > 0 {
                            format!(
                                "Migrated {n} server(s) to {}.",
                                v["file"].as_str().unwrap_or("mcp.json")
                            )
                        } else {
                            "Nothing to migrate.".to_string()
                        }
                    }
                    Ok(v) => v["error"]
                        .as_str()
                        .unwrap_or("Migration failed")
                        .to_string(),
                    Err(e) => format!("Migration failed: {e}"),
                });
                s.load_mcp(false);
            },
        );
    }

    /// Enable/disable: rewrites the server's config with `enabled` flipped.
    pub fn mcp_toggle_enabled(&mut self, name: String) {
        if !self.is_pi() {
            return;
        }
        let Some(srv) = self.lens_data.mcp.iter().find(|x| x.name == name).cloned() else {
            return;
        };
        let mut config = srv.pi_config_json();
        let disable = srv.enabled != Some(false);
        if disable {
            config["enabled"] = Value::Bool(false);
        } else if let Some(o) = config.as_object_mut() {
            o.remove("enabled");
        }
        let scope = srv.scope.clone().unwrap_or_else(|| "project".into());
        let cwd = self.lens_data.mcp_cwd.clone().unwrap_or_default();
        self.spawn(
            move || {
                api::mcp_action(json!({
                    "action": "save", "provider": "pi", "cwd": cwd,
                    "name": name, "scope": scope, "config": config,
                }))
            },
            move |s, r, _| {
                s.lens_data.mcp_notice = Some(match r {
                    Ok(v) if v["ok"] == true => format!(
                        "{} {}.",
                        v["name"],
                        if disable { "disabled" } else { "enabled" }
                    ),
                    Ok(v) => v["error"].as_str().unwrap_or("Toggle failed").to_string(),
                    Err(e) => format!("Toggle failed: {e}"),
                });
                s.load_mcp(false);
            },
        );
    }

    pub fn mcp_logout(&mut self, name: String) {
        let cwd = self.lens_data.mcp_cwd.clone().unwrap_or_default();
        let profile = self.lens_data.mcp_profile.clone();
        self.spawn(
            {
                let name = name.clone();
                move || {
                    api::mcp_action(json!({
                        "action": "logout", "cwd": cwd, "name": name, "profile": profile,
                    }))
                }
            },
            move |s, r, _| {
                s.lens_data.mcp_notice = Some(match r {
                    Ok(_) => format!("Cleared credentials for {name}."),
                    Err(e) => format!("Logout failed for {name}: {e}"),
                });
                s.load_mcp(false);
            },
        );
    }

    pub fn mcp_reauth(&mut self, name: String) {
        let cwd = self.lens_data.mcp_cwd.clone().unwrap_or_default();
        let profile = self.lens_data.mcp_profile.clone();
        self.lens_data.mcp_notice = None;
        self.lens_data.mcp_redirect = TextEdit::new("");
        self.lens_data.mcp_login = Some(McpLogin {
            name: name.clone(),
            ..Default::default()
        });
        self.spawn(
            move || {
                api::mcp_login(json!({
                    "action": "login", "cwd": cwd, "name": name, "profile": profile,
                }))
            },
            |s, r, _| match r {
                Ok(l) => {
                    s.lens_data.mcp_login = Some(l);
                    s.lens_data.mcp_login_polled = fmt::now_ms();
                }
                Err(e) => {
                    s.lens_data.mcp_login = None;
                    s.lens_data.mcp_notice = Some(format!("Could not start the login: {e}"));
                }
            },
        );
    }

    pub fn mcp_send_redirect(&mut self) {
        let text = self.lens_data.mcp_redirect.text.trim().to_string();
        let Some(lid) = self.lens_data.mcp_login.as_ref().and_then(|l| l.id.clone()) else {
            return;
        };
        if text.is_empty() {
            return;
        }
        self.lens_data.mcp_redirect = TextEdit::new("");
        self.spawn(
            move || api::mcp_login(json!({ "action": "login-input", "id": lid, "text": text })),
            |s, r, _| {
                if let Ok(l) = r {
                    s.lens_data.mcp_login = Some(l);
                }
            },
        );
    }

    pub fn mcp_cancel_login(&mut self) {
        let lid = self.lens_data.mcp_login.take().and_then(|l| l.id);
        if let Some(lid) = lid {
            self.spawn(
                move || api::mcp_action(json!({ "action": "login-cancel", "id": lid })),
                |s, _, _| s.load_mcp(false),
            );
        }
    }

    pub fn trace_toggle(&mut self, tool: String) {
        if self.lens_data.trace_open.as_deref() == Some(tool.as_str()) {
            self.lens_data.trace_open = None;
            return;
        }
        self.lens_data.trace_open = Some(tool.clone());
        if self.lens_data.trace_tool.contains_key(&tool) {
            return;
        }
        let Some(id) = self.selected.clone() else {
            return;
        };
        self.spawn(
            {
                let tool = tool.clone();
                move || api::trace_tool(&id, &tool)
            },
            move |s, r, _| {
                let v = r.unwrap_or_else(|e| (String::new(), format!("✗ {e}")));
                s.lens_data.trace_tool.insert(tool, v);
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edits_become_one_diff_per_op_with_relative_paths() {
        let c: Change = serde_json::from_value(json!({
            "file": "/repo/src/a.rs",
            "ops": [{ "old": "a\n", "new": "b\n" }, { "old": "", "new": "c\n" }]
        }))
        .unwrap();
        let Sections { files, anchors, .. } = file_diffs(&[c], Some("/repo"), "full", false);
        assert_eq!(
            anchors[1],
            ("/repo/src/a.rs".to_string(), "full:1".to_string())
        );
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].path(), "src/a.rs · edit 1/2");
        assert_eq!(files[0].additions(), 1);
        assert_eq!(files[0].deletions(), 1);
    }

    fn repo(root: &str, label: &str, files: &[&str]) -> api::Repo {
        serde_json::from_value(json!({
            "root": root,
            "label": label,
            "changes": files.iter().map(|f| json!({ "file": f, "ops": [{ "old": "", "new": "x\n" }] })).collect::<Vec<_>>(),
        }))
        .unwrap()
    }

    #[test]
    fn working_tree_spans_every_repo_and_names_them_when_several() {
        let repos = [
            repo("/ws/api", "api", &["/ws/api/a.rs"]),
            repo("/ws/empty", "empty", &[]),
            repo("/ws/web", "web", &["/ws/web/b.ts", "/ws/web/c.ts"]),
        ];
        let tree = tree_diffs(&repos, Some("/ws"), false);
        let paths: Vec<&str> = tree.files.iter().map(|f| f.path()).collect();
        assert_eq!(paths, ["api/a.rs", "web/b.ts", "web/c.ts"]);
        assert_eq!(tree.repos, ["api", "web", "web"]);
        assert_eq!(
            tree.anchors[1],
            ("/ws/web/b.ts".to_string(), "vcs:wt:0".to_string())
        );
    }

    #[test]
    fn working_tree_of_a_single_repo_has_no_repo_headers() {
        let tree = tree_diffs(&[repo("/r", "", &["/r/a.rs"])], Some("/r"), false);
        assert_eq!(tree.files.len(), 1);
        assert!(tree.repos.is_empty());
    }

    #[test]
    fn a_review_comes_back_where_it_was_left() {
        let mut ld = LensData {
            review_source: ReviewSource::Branch,
            branch_root: Some("/repo".into()),
            branch: Some("feat/a".into()),
            base: Some("main".into()),
            picked: vec!["c1".into(), "c3".into()],
            ..Default::default()
        };
        ld.turns.insert(2);
        let mut places = HashMap::new();
        assert!(remember_place(&mut places, "s1", ld.place()));
        // nothing moved: nothing to write
        assert!(!remember_place(&mut places, "s1", ld.place()));

        let mut back = LensData::default();
        back.restore(&places["s1"]);
        assert_eq!(back.place(), ld.place());
        assert_eq!(back.review_source, ReviewSource::Branch);

        // while the branches are read again the pair is unknown: the one remembered stays
        let loading = LensData {
            review_source: ReviewSource::Tree,
            ..Default::default()
        };
        assert!(remember_place(&mut places, "s1", loading.place()));
        assert_eq!(places["s1"].source, "tree");
        assert_eq!(places["s1"].branch.as_deref(), Some("feat/a"));
        assert_eq!(places["s1"].picked, ["c1", "c3"]);
        // and so does the file, until a diff is on screen to name another
        places.get_mut("s1").unwrap().file = Some("/repo/a.rs".into());
        assert!(!remember_place(&mut places, "s1", loading.place()));
        assert_eq!(places["s1"].file.as_deref(), Some("/repo/a.rs"));

        // the least recently written places are forgotten first
        for i in 0..PLACES_MAX {
            remember_place(
                &mut places,
                &format!("other-{i}"),
                LensData::default().place(),
            );
        }
        assert_eq!(places.len(), PLACES_MAX);
        assert!(!places.contains_key("s1") && places.contains_key("other-0"));
    }

    #[test]
    fn a_binary_file_and_who_changed_a_file_are_told() {
        let changes: Vec<Change> = serde_json::from_value(json!([
            { "file": "/r/logo.png", "binary": true, "ops": [{ "old": "", "new": "" }] },
            { "file": "/r/gen.rs", "tool": "Bash", "ops": [{ "old": "", "new": "x\n" }] },
            { "file": "/r/sub.rs", "tool": "Edit", "ops": [{ "old": "", "new": "x\n" }],
              "rawOps": [{ "kind": "edit", "agent": "a1" }, { "kind": "edit", "agent": "a2" }] },
            { "file": "/r/mine.rs", "tool": "Edit", "ops": [{ "old": "", "new": "x\n" }],
              "rawOps": [{ "kind": "edit", "agent": "a1" }, { "kind": "edit" }] },
        ]))
        .unwrap();
        // compact or not, a binary file says it is one instead of "no changes"
        for compact in [false, true] {
            let s = file_diffs(&changes, Some("/r"), "full", compact);
            assert!(s.files[0].binary && !s.files[1].binary);
            assert_eq!(s.badges, ["", "cmd", "agent", ""]);
        }
    }

    #[test]
    fn compact_drops_the_context_and_keeps_the_reviewed_tick() {
        let old = "a\nb\nc\nd\ne\nf\ng\nh\n";
        let new = "a\nb\nc\nd\nE\nf\ng\nh\n";
        let c: Change = serde_json::from_value(json!({
            "file": "/r/a.rs", "ops": [{ "old": old, "new": new }]
        }))
        .unwrap();
        let lines = |s: &Sections| {
            s.files[0]
                .hunks
                .iter()
                .map(|h| h.lines.len())
                .sum::<usize>()
        };
        let usual = file_diffs(std::slice::from_ref(&c), Some("/r"), "full", false);
        let compact = file_diffs(std::slice::from_ref(&c), Some("/r"), "full", true);
        // three lines of context each side of the change, or none
        assert_eq!((lines(&usual), lines(&compact)), (8, 2));
        // the folded lines can still be opened, and the tick signs off the same change
        assert!(compact.files[0].expandable());
        assert_eq!(usual.fps, compact.fps);
        assert_eq!(usual.anchors, compact.anchors);
    }

    #[test]
    fn a_refresh_that_changes_nothing_keeps_the_selection() {
        let change = |new: &str| -> Change {
            serde_json::from_value(json!({
                "file": "/r/a.rs", "ops": [{ "old": "a\nb\n", "new": new }]
            }))
            .unwrap()
        };
        let sections = |new: &str, compact| file_diffs(&[change(new)], Some("/r"), "full", compact);
        let at = LineRef::new(Side::New, 2);
        let mut ld = LensData::default();
        assert!(ld.show(sections("a\nB\n", false)));
        ld.diff.set_selection(Some(LineRange::line(0, at)));
        // the same diff read again
        assert!(!ld.show(sections("a\nB\n", false)));
        assert!(ld.diff.selection().is_some());
        // an edit, or another way to show it, replaces it
        assert!(ld.show(sections("a\nB\nc\n", false)));
        assert!(ld.diff.selection().is_none());
        ld.diff.set_selection(Some(LineRange::line(0, at)));
        assert!(ld.show(sections("a\nB\nc\n", true)));
        assert!(ld.diff.selection().is_none());
        assert_eq!(ld.fps.len(), 1);
    }

    #[test]
    fn a_filter_switch_filters_the_diff_as_read_again() {
        let changes: Vec<Change> = ["/r/src/a.rs", "/r/src/a_test.go", "/r/src/b.rs"]
            .iter()
            .map(|f| {
                serde_json::from_value(json!({ "file": f, "ops": [{ "old": "", "new": "x\n" }] }))
                    .unwrap()
            })
            .collect();
        let ext = crate::extensions::ExtInfo {
            id: "hide-tests".into(),
            active: true,
            review_filter: vec![
                json!({ "id": "tests", "label": "Hide tests", "match": "_test\\." }),
            ],
            ..Default::default()
        };
        let filters = review_filter::ReviewFilter::of(&[ext]);
        let mut on = std::collections::BTreeSet::new();
        let shown = |ld: &LensData| -> Vec<String> {
            ld.diff
                .files()
                .iter()
                .map(|f| f.path().to_string())
                .collect()
        };

        let mut ld = LensData {
            unfiltered: file_diffs(&changes, Some("/r"), "full", false),
            ..Default::default()
        };
        assert!(ld.filter(&filters, &on, Some("/r")));
        assert_eq!(shown(&ld).len(), 3);
        assert_eq!(ld.filter_hits[0].files, 1);

        on.insert("hide-tests:tests".to_string());
        assert!(ld.filter(&filters, &on, Some("/r")));
        assert_eq!(shown(&ld), ["src/a.rs", "src/b.rs"]);
        assert_eq!(ld.hidden_files, ["/r/src/a_test.go"]);
        assert_eq!(ld.anchors.len(), 2);
        // The copy as read stays whole: switching the filter off brings the file back.
        assert_eq!(ld.unfiltered.files.len(), 3);
        on.clear();
        assert!(ld.filter(&filters, &on, Some("/r")));
        assert_eq!(shown(&ld).len(), 3);
        assert!(ld.hidden_files.is_empty());

        // Leaving the diff leaves nothing to filter again.
        ld.clear_diff();
        assert!(!ld.filter(&filters, &on, Some("/r")));
        assert!(ld.diff.files().is_empty());
        assert!(ld.filter_hits.is_empty());
    }

    #[test]
    fn a_thread_follows_its_snippet_or_turns_outdated() {
        let lines = ["a", "b", "c", "b", "d"];
        // still where it was written
        assert_eq!(reanchor(3, 3, "c", &lines), (3, 3, false));
        // moved: found once elsewhere, a two-line snippet keeps its length
        assert_eq!(reanchor(1, 2, "c\nb", &lines), (3, 4, false));
        // gone, or found several times: no line can be trusted
        assert_eq!(reanchor(1, 1, "zz", &lines), (1, 1, true));
        assert_eq!(reanchor(5, 5, "b", &lines), (5, 5, true));
        // no snippet to check against: the stored anchor stands
        assert_eq!(reanchor(9, 9, "", &lines), (9, 9, false));
        // a snippet longer than the side
        assert_eq!(reanchor(1, 1, "a\nb\nc\nb\nd\ne", &lines), (1, 1, true));
    }

    #[test]
    fn threads_are_placed_on_the_section_and_lines_they_belong_to() {
        let anchors = vec![
            ("/r/a.rs".to_string(), "full:0".to_string()),
            ("/r/a.rs".to_string(), "full:1".to_string()),
            ("/r/b.rs".to_string(), "full:0".to_string()),
        ];
        let files = vec![
            FileDiff::from_texts("a.rs · edit 1/2", "one\n", "one\ntwo\n"),
            FileDiff::from_texts("a.rs · edit 2/2", "x\r\ny\r\n", "x\r\nnew\r\ny\r\n"),
            FileDiff::from_texts("b.rs", "", "b\n"),
        ];
        let thread = |key: &str, start: u32, snippet: &str| json!({ "file": "/r/a.rs", "opIndex": key, "side": "new", "start": start, "end": start, "snippet": snippet });
        let at =
            |t: &Value| place_thread(t, &anchors, &files).map(|p| (p.file, p.start, p.outdated));
        // its own section, and the line its code moved to (a CRLF file reads the same)
        assert_eq!(at(&thread("full:1", 2, "y")), Some((1, 3, false)));
        // a thread Claude opened goes to the section whose new side holds its code
        assert_eq!(at(&thread("full:*", 2, "new")), Some((1, 2, false)));
        assert_eq!(at(&thread("full:*", 2, "two")), Some((0, 2, false)));
        // code that is gone
        assert_eq!(at(&thread("full:0", 1, "gone")), Some((0, 1, true)));
        // another scope's thread is not in this diff
        assert_eq!(at(&thread("vcs:wt:0", 1, "one")), None);
        // a thread of this scope whose file left the diff goes to the head of the first file
        let gone = json!({ "file": "/r/gone.rs", "opIndex": "full:0", "side": "old", "start": 4, "end": 6 });
        assert_eq!(place_thread(&gone, &anchors, &files), None);
        let lost = lost_thread(&gone, &anchors, "full").expect("lost");
        assert_eq!((lost.file, lost.lost, lost.outdated), (0, true, true));
        assert_eq!(lost.label(), "−L4–6");
        // not one of another scope, nor one whose file is still there
        assert_eq!(lost_thread(&gone, &anchors, "vcs:wt"), None);
        assert_eq!(
            lost_thread(&thread("full:0", 1, "x"), &anchors, "full"),
            None
        );
        assert_eq!(lost_thread(&gone, &[], "full"), None);
        assert_eq!(snippet_of(&files[1], Side::New, 2, 3), "new\ny");
        assert_eq!(head_line(&files[2]), Some(LineRef::new(Side::New, 1)));
    }

    #[test]
    fn an_empty_diff_says_why() {
        let mut ld = LensData {
            review_source: ReviewSource::Tree,
            ..Default::default()
        };
        assert_eq!(
            empty_message(&ld),
            "No uncommitted changes in the working tree."
        );
        ld.no_vcs = true;
        assert_eq!(
            empty_message(&ld),
            "This project is not in a git or jj repository."
        );
        // a failed load is not a clean tree, and a load in flight comes first
        ld.diff_error = Some("Could not load the working-tree diff: timeout".into());
        assert_eq!(
            empty_message(&ld),
            "Could not load the working-tree diff: timeout"
        );
        ld.diff_loading = true;
        assert_eq!(empty_message(&ld), "Loading the working-tree diff…");

        let ld = LensData {
            review_source: ReviewSource::Worktree,
            no_worktree: true,
            ..Default::default()
        };
        assert!(empty_message(&ld).starts_with("This session does not run in a git worktree"));

        // Every file hidden by a filter is not a clean tree either.
        let ld = LensData {
            review_source: ReviewSource::Tree,
            hidden_files: vec!["/r/a_test.go".into(), "/r/b_test.go".into()],
            ..Default::default()
        };
        assert_eq!(
            empty_message(&ld),
            "2 files of this diff are hidden by a filter of the toolbar."
        );

        let mut ld = LensData {
            review_source: ReviewSource::Branch,
            ..Default::default()
        };
        assert_eq!(empty_message(&ld), "Loading the branches…");
        ld.branches = Some(json!({ "vcs": null, "branches": [] }));
        assert_eq!(
            empty_message(&ld),
            "This project is not in a git or jj repository."
        );
        ld.branches = Some(json!({ "vcs": "git", "branches": [] }));
        assert_eq!(empty_message(&ld), "No local branches in this repository.");

        ld.branches = Some(json!({ "vcs": "git", "branches": [{ "name": "main" }] }));
        (ld.branch, ld.base) = (Some("feat/a".into()), Some("main".into()));
        assert_eq!(
            empty_message(&ld),
            "No difference between feat/a and main: the branch has no commits of its own yet."
        );
        ld.branch_info = serde_json::from_value(json!({
            "vcs": "git", "mergeBase": null, "merged": true, "range": null, "changes": []
        }))
        .unwrap();
        assert!(empty_message(&ld).starts_with("Branch feat/a is already merged into main"));
        ld.picked = vec!["abc".into()];
        assert_eq!(
            empty_message(&ld),
            "The selected commit changes no file: pick another slice of feat/a."
        );
        ld.base = Some("feat/a".into());
        assert!(empty_message(&ld).starts_with("The branch and the base are the same"));
    }

    #[test]
    fn a_branch_diff_names_the_revision_of_each_side() {
        let info = |v: Value| serde_json::from_value::<BranchInfo>(v).unwrap();
        let (branch, base) = (Some("feat/a"), Some("main"));
        // the whole branch: fork point → branch head
        let whole = info(json!({ "vcs": "git", "mergeBase": "f0", "range": null }));
        assert_eq!(whole.rev(Side::Old, branch, base), Some("f0"));
        assert_eq!(whole.rev(Side::New, branch, base), Some("feat/a"));
        // histories with nothing in common: the base branch itself
        let unrelated = info(json!({ "vcs": "git", "mergeBase": null }));
        assert_eq!(unrelated.rev(Side::Old, branch, base), Some("main"));
        // some commits: the parent of the oldest → the newest
        let slice = info(json!({
            "vcs": "git", "mergeBase": "f0", "range": { "from": "c1", "to": "c3", "parent": "c0" }
        }));
        assert_eq!(slice.rev(Side::Old, branch, base), Some("c0"));
        assert_eq!(slice.rev(Side::New, branch, base), Some("c3"));
        // a jj revision is not one git can blame
        let jj = info(json!({ "vcs": "jj", "mergeBase": null }));
        assert_eq!(jj.rev(Side::New, branch, base), None);
    }

    #[test]
    fn a_thread_key_names_the_scope_it_was_written_on() {
        use ThreadContext::*;
        let claude = |turns: &[usize]| {
            Some(Claude {
                turns: turns.to_vec(),
            })
        };
        assert_eq!(thread_context("full:2"), claude(&[]));
        assert_eq!(thread_context("full:*"), claude(&[]));
        assert_eq!(thread_context("sel:10,2"), claude(&[10, 2]));
        assert_eq!(thread_context("sel:3:1"), claude(&[3]));
        assert_eq!(thread_context("vcs:wt:0"), Some(Tree));
        assert_eq!(
            thread_context("wtb:origin/main:4"),
            Some(Worktree { root: None })
        );
        // an attached worktree, read from the right too: its path may hold a colon
        assert_eq!(
            thread_context("wta:/w:x/wt:origin/main:3"),
            Some(Worktree {
                root: Some("/w:x/wt".into())
            })
        );
        assert_eq!(
            thread_context("wta:/wt:main:*"),
            Some(Worktree {
                root: Some("/wt".into())
            })
        );
        assert_eq!(thread_context("wta:main:0"), None);
        assert_eq!(thread_context("wta:/wt:main"), None);
        // read from the right: the repo path may hold a colon
        assert_eq!(
            thread_context("br:/r:x/repo:main:feat/a:0"),
            Some(Branch {
                root: "/r:x/repo".into(),
                base: "main".into(),
                branch: "feat/a".into(),
                range: None,
            })
        );
        assert_eq!(
            thread_context("br:/repo:main:feat/a:@abc..def:*"),
            Some(Branch {
                root: "/repo".into(),
                base: "main".into(),
                branch: "feat/a".into(),
                range: Some(("abc".into(), "def".into())),
            })
        );
        // the retired per-commit view, and keys cut short
        assert_eq!(thread_context("vcs:/repo:abc123:0"), None);
        assert_eq!(thread_context("br:/repo:main:feat/a"), None);
        assert_eq!(thread_context("br:main:feat/a:0"), None);
        assert_eq!(thread_context("br:/repo:main:feat/a:@abc:0"), None);
    }

    #[test]
    fn the_worktree_scope_offers_the_sessions_own_then_the_attached_ones() {
        let attached = vec!["/wt/a".to_string(), "/wt/own".to_string()];
        // the server diffs the session's own checkout from its directory: offered once, first
        let offered = offered_worktrees(Some("/wt/own"), &attached);
        assert_eq!(offered, [None, Some("/wt/a".to_string())]);
        assert_eq!(
            chosen_worktree(&offered, Some("/wt/a")),
            Some(Some("/wt/a".into()))
        );
        // a pick no longer offered (detached from another client) falls back on the first
        assert_eq!(chosen_worktree(&offered, Some("/wt/gone")), Some(None));
        let outside = offered_worktrees(None, &attached);
        assert_eq!(chosen_worktree(&outside, None), Some(Some("/wt/a".into())));
        assert_eq!(chosen_worktree(&offered_worktrees(None, &[]), None), None);
    }

    #[test]
    fn a_304_only_vouches_for_the_diff_it_was_asked_with() {
        let kept = |root: Option<&str>, etag: Option<&str>| LensData {
            worktree_root: root.map(str::to_string),
            worktree: Some(api::BaseDiff {
                commits: 3,
                etag: etag.map(str::to_string),
                ..Default::default()
            }),
            ..Default::default()
        };
        let wt = Some("/wt/a".to_string());
        // Nothing kept, a diff without ETag, or another worktree's: nothing to send.
        assert_eq!(kept_etag(&LensData::default(), None), None);
        assert_eq!(kept_etag(&kept(None, None), None), None);
        assert_eq!(kept_etag(&kept(None, Some("\"e\"")), wt.as_ref()), None);
        assert_eq!(kept_etag(&kept(Some("/wt/a"), Some("\"e\"")), None), None);
        assert_eq!(
            kept_etag(&kept(Some("/wt/a"), Some("\"e\"")), wt.as_ref()).as_deref(),
            Some("\"e\"")
        );

        // The diff the request named comes out, for the caller to store back.
        let mut ld = kept(Some("/wt/a"), Some("\"e\""));
        let got = unchanged_diff(&mut ld, wt.as_ref(), Some("\"e\"")).unwrap();
        assert_eq!(got.commits, 3);
        assert!(ld.worktree.is_none());
        // Replaced while the request ran (another ETag), dropped, or another worktree's: left
        // alone, and the caller reads again in full.
        let mut ld = kept(Some("/wt/a"), Some("\"new\""));
        assert!(unchanged_diff(&mut ld, wt.as_ref(), Some("\"e\"")).is_none());
        assert_eq!(ld.worktree.as_ref().unwrap().etag.as_deref(), Some("\"new\""));
        let mut ld = LensData::default();
        assert!(unchanged_diff(&mut ld, None, Some("\"e\"")).is_none());
        let mut ld = kept(None, Some("\"e\""));
        assert!(unchanged_diff(&mut ld, wt.as_ref(), Some("\"e\"")).is_none());
        assert!(ld.worktree.is_some());
        assert!(unchanged_diff(&mut ld, None, None).is_none());
    }

    #[test]
    fn an_attached_worktree_keys_its_threads_apart() {
        let wt = api::BaseDiff {
            base: Some("origin/main".into()),
            ..Default::default()
        };
        assert_eq!(worktree_key(None, Some(&wt)), "wtb:origin/main");
        assert_eq!(
            worktree_key(Some("/w:x"), Some(&wt)),
            "wta:/w:x:origin/main"
        );
        // what the key writes, the thread's scope reads back
        assert_eq!(
            thread_context(&format!("{}:0", worktree_key(Some("/w:x"), Some(&wt)))),
            Some(ThreadContext::Worktree {
                root: Some("/w:x".into())
            })
        );
    }

    #[test]
    fn a_review_comes_back_on_the_worktree_it_was_left_on() {
        let ld = LensData {
            review_source: ReviewSource::Worktree,
            worktree_pick: Some("/wt/a".into()),
            ..Default::default()
        };
        let mut back = LensData::default();
        back.restore(&ld.place());
        assert_eq!(back.worktree_pick.as_deref(), Some("/wt/a"));
        // a place saved before worktrees could be attached is the session's own
        let old: ReviewPlace = serde_json::from_value(json!({ "source": "worktree" })).unwrap();
        assert_eq!(old.worktree, None);
    }

    #[test]
    fn primary_repo_is_named_after_its_folder() {
        assert_eq!(repo("/ws/hooked", "", &[]).name(), "hooked");
        assert_eq!(repo("/ws/hooked/sub", "sub", &[]).name(), "sub");
    }
}

#[cfg(test)]
mod editor_tests {
    use super::*;

    #[test]
    fn editor_links_match_the_webs() {
        assert_eq!(
            editor_file_url("vscode", "/repo/a b/é.rs").as_deref(),
            Some("vscode://file/repo/a%20b/%C3%A9.rs")
        );
        assert_eq!(
            editor_file_url("zed", "/repo/x.rs").as_deref(),
            Some("zed://file/repo/x.rs")
        );
        assert_eq!(
            editor_file_url("sublime", "/repo/x.rs").as_deref(),
            Some("subl://open?url=file://%2Frepo%2Fx.rs")
        );
        assert_eq!(
            editor_file_url("jetbrains", "/repo/x.rs").as_deref(),
            Some("idea://open?file=%2Frepo%2Fx.rs")
        );
        // An unknown editor falls back to the default, as the web does.
        assert_eq!(
            editor_file_url("emacs", "/repo/x.rs").as_deref(),
            Some("vscode://file/repo/x.rs")
        );
        assert_eq!(editor_file_url("vscode", "relative/x.rs"), None);
    }
}

#[cfg(test)]
mod prompt_tests {
    use super::*;

    #[test]
    fn prompt_filter_replays_from_the_original() {
        let turns = vec![
            ChangeTurn {
                turn: 0,
                ts: "a".into(),
                prompt: "one".into(),
            },
            ChangeTurn {
                turn: 1,
                ts: "c".into(),
                prompt: "two".into(),
            },
        ];
        let change = Change {
            file: "/r/x".into(),
            raw_ops: vec![
                json!({"kind": "edit", "old": "1", "new": "2", "ts": "b"}),
                json!({"kind": "edit", "old": "2", "new": "3", "ts": "d"}),
            ],
            original: Some("v1\n".replace('v', "")),
            ..Default::default()
        };
        let sel: std::collections::BTreeSet<usize> = [1].into();
        let Sections { files, anchors, .. } =
            filtered_diffs(&[change], &turns, &sel, Some("/r"), false);
        assert_eq!(anchors, [("/r/x".to_string(), "sel:1".to_string())]);
        assert_eq!(files[0].additions(), 1);
        assert_eq!(
            apply_op("aXa", &json!({"old": "a", "new": "b", "all": true})),
            "bXb"
        );
        let ten: std::collections::BTreeSet<usize> = [2, 10].into();
        assert_eq!(turns_key(&ten), "sel:10,2");
    }

    #[test]
    fn review_prompt_matches_the_web_brief() {
        let p = review_request_prompt(
            "abc",
            "your changes",
            None,
            &["/r/a.rs".to_string()],
            &[ReviewBrief {
                file: "/r/a.rs".into(),
                anchor: "+L3".into(),
                text: "off by one\nmore".into(),
            }],
            &[],
        );
        assert!(p.starts_with(
            "Review your changes. Files under review:\n- /r/a.rs\n\nLook for real problems"
        ));
        assert!(p.contains("mcp__hooked__add_review_comment (id: \"abc\", file: absolute path"));
        assert!(
            p.contains("-d '{\"id\":\"abc\",\"action\":\"claude-comment\",\"file\":\"<path>\"")
        );
        assert!(p.ends_with("do not raise them again:\n- /r/a.rs (+L3): off by one"));
    }

    #[test]
    fn a_thread_reply_tells_claude_where_to_answer() {
        let t = json!({ "id": "t9", "file": "/r/a.rs", "side": "old", "start": 3, "end": 5 });
        let p = follow_up_prompt("abc", &t, "why?\nreally");
        assert!(p.starts_with(
            "Follow-up on review thread t9 — /r/a.rs (−L3–5):\n> why?\n> really\nReply in the thread"
        ));
        assert!(p.contains("mcp__hooked__reply_review_comment (id: \"abc\", thread_id above)"));
        assert!(
            p.contains("-d '{\"id\":\"abc\",\"action\":\"reply\",\"threadId\":\"<thread_id>\"")
        );
        assert!(p.ends_with("the details belong in the thread."));
        assert_eq!(
            anchor_label(&json!({ "side": "new", "start": 7, "end": 7 })),
            "+L7"
        );
        // a selection dragged upwards reads the same as one dragged down
        let range = |from, to| LineRange {
            file: 0,
            start: LineRef::new(Side::Old, from),
            end: LineRef::new(Side::Old, to),
        };
        assert_eq!(draft_label(&range(4, 4)), "Comment on −L4");
        assert_eq!(draft_label(&range(9, 6)), "Comment on −L6–9 · 4 lines");
    }
}
