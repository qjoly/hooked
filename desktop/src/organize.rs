use std::collections::{BTreeSet, HashMap, HashSet};

use rune::TextEdit;
use serde_json::json;

use crate::api::{self, Session};
use crate::app::Hooked;
use crate::fmt;

pub enum Picker {
    Tags {
        id: String,
        edit: TextEdit,
    },
    Group {
        id: String,
        query: TextEdit,
    },
    Filter {
        repos: bool,
        query: TextEdit,
    },
    RenameGroup {
        id: String,
        edit: TextEdit,
    },
    /// Names a new folder (`id` none), `session` going into it, or renames one.
    Folder {
        id: Option<String>,
        session: Option<String>,
        edit: TextEdit,
    },
    Trash {
        items: Option<Vec<serde_json::Value>>,
        busy: Option<String>,
    },
    Cost,
    Account(Box<crate::account::AccountWin>),
    Move(Box<crate::profiles::MoveWin>),
    Image {
        paths: Vec<String>,
        index: usize,
    },
    Agent {
        title: String,
        messages: Option<Vec<crate::api::Message>>,
        /// The agent shown, so a running one is followed (`Hooked::follow_agent`).
        agent: String,
        /// The agent file's last write when `messages` was read; `None` once the agent stopped.
        rev: Option<String>,
    },
    Fork {
        uuid: String,
        model: Option<String>,
        effort: Option<String>,
        mode: String,
        prompt: TextEdit,
    },
}

/// A sidebar entry: a session, and the sessions grouped under it when it leads a group.
#[derive(Clone)]
pub struct Unit<'a> {
    pub mother: &'a Session,
    /// Depth-first: each child follows the member it nests under.
    pub children: Vec<&'a Session>,
    /// Nesting level of each child, counting only the ancestors in the list.
    pub depth: HashMap<String, u8>,
    /// Members also listed on their own under Working, greyed out here.
    pub away: HashSet<String>,
}

/// An agent's cut points are its own transcript's; forking the session at one would be wrong.
pub fn agent_messages(v: Option<serde_json::Value>) -> Vec<crate::api::Message> {
    let mut list: Vec<crate::api::Message> = v
        .and_then(|v| serde_json::from_value(v["messages"].clone()).ok())
        .unwrap_or_default();
    for m in &mut list {
        m.fork_uuid = None;
    }
    list
}

pub fn parse_tags(text: &str) -> Vec<String> {
    let mut seen = BTreeSet::new();
    text.split(|c: char| c == ',' || c.is_whitespace())
        .map(|t| t.trim().trim_start_matches('#').to_lowercase())
        .filter(|t| !t.is_empty() && seen.insert(t.clone()))
        .collect()
}

impl Hooked {
    pub fn visible(&self, s: &Session) -> bool {
        (!self.incognito || self.meta.get(&s.id).is_some_and(|m| m.incognito))
            && self
                .provider_filter
                .as_deref()
                .is_none_or(|p| s.provider.as_deref() == Some(p))
    }

    pub fn session_tags(&self, id: &str) -> &[String] {
        self.tags.get(id).map(Vec::as_slice).unwrap_or(&[])
    }

    pub fn known_tags(&self) -> Vec<(String, usize)> {
        let mut counts: std::collections::BTreeMap<String, usize> = Default::default();
        for s in self
            .sessions
            .iter()
            .filter(|s| self.visible(s) && !self.is_archived(s))
        {
            for t in self.session_tags(&s.id) {
                *counts.entry(t.clone()).or_default() += 1;
            }
        }
        counts.into_iter().collect()
    }

    pub fn group_of(&self, id: &str) -> Option<&str> {
        self.meta.get(id).and_then(|m| m.group_of.as_deref())
    }

    /// The member `id` nests under: its `groupParent`, else its mother.
    pub fn parent_of(&self, id: &str) -> Option<&str> {
        let m = self.meta.get(id)?;
        m.group_parent.as_deref().or(m.group_of.as_deref())
    }

    /// Whether nesting `id` under `target` changes anything: not its parent already, and not
    /// into its own sub-tree (the server refuses that cycle).
    pub fn can_nest(&self, id: &str, target: &str) -> bool {
        id != target && self.parent_of(id) != Some(target) && !self.is_under(target, id)
    }

    /// Whether `id` sits somewhere below `ancestor`.
    pub fn is_under(&self, id: &str, ancestor: &str) -> bool {
        let mut p = self.parent_of(id);
        for _ in 0..self.meta.len() {
            match p {
                Some(x) if x == ancestor => return true,
                Some(x) => p = self.parent_of(x),
                None => return false,
            }
        }
        false
    }

    /// The folder holding `id`'s group.
    pub fn folder_of(&self, id: &str) -> Option<&str> {
        let lead = self.group_of(id).unwrap_or(id);
        let folder = self.meta.get(lead)?.folder.as_deref()?;
        self.folders
            .iter()
            .any(|f| f.id == folder)
            .then_some(folder)
    }

    /// The folders above the sidebar's list, with their groups among `live`. By status, a snoozed
    /// group stays in Snoozed. An empty folder stays listed, except while filtering, and in
    /// incognito where its name could leak.
    pub fn folder_units<'a>(&self, live: &[&'a Session]) -> Vec<(api::Folder, Vec<Unit<'a>>)> {
        let filtering = self.incognito
            || !self.tag_filter.is_empty()
            || !self.repo_filter.is_empty()
            || self.provider_filter.is_some();
        self.folders
            .iter()
            .map(|f| {
                let units: Vec<Unit<'a>> = self
                    .units(live)
                    .into_iter()
                    .filter(|u| self.folder_of(&u.mother.id) == Some(f.id.as_str()))
                    .filter(|u| !self.by_status() || !self.all_snoozed(u))
                    .collect();
                (f.clone(), units)
            })
            .filter(|(_, units)| !units.is_empty() || !filtering)
            .collect()
    }

    fn all_snoozed(&self, u: &Unit) -> bool {
        std::iter::once(u.mother)
            .chain(u.children.iter().copied())
            .filter(|x| !self.is_archived(x))
            .all(|x| self.snoozed_until(&x.id).is_some())
    }

    pub fn open_folder_name(&mut self, id: Option<String>, session: Option<String>) {
        let name = self
            .folders
            .iter()
            .find(|f| Some(&f.id) == id.as_ref())
            .map(|f| f.name.clone())
            .unwrap_or_default();
        let mut edit = TextEdit::new(name);
        edit.focused = true;
        self.popup = None;
        self.picker = Some(Picker::Folder { id, session, edit });
    }

    pub fn save_folder(&mut self) {
        let Some(Picker::Folder { id, session, edit }) = self.picker.take() else {
            return;
        };
        let name = edit.text.trim().to_string();
        if name.is_empty() {
            return;
        }
        let body = match &id {
            Some(id) => json!({ "op": "rename", "id": id, "name": name }),
            None => json!({ "op": "create", "name": name }),
        };
        self.folder_op(body, session);
    }

    /// New session, in the folder, with its defaults picked. Each one is skipped when what it names
    /// is gone (a provider turned off, a profile removed).
    pub fn go_new_in_folder(&mut self, id: String) {
        let Some(f) = self.folders.iter().find(|f| f.id == id).cloned() else {
            return;
        };
        self.go_new(f.cwd);
        let d = f.defaults;
        self.new_folder = Some(id);
        if let Some(p) = d
            .provider
            .filter(|p| self.providers.enabled_ids().contains(p))
        {
            self.ensure_opts(&p);
            self.new_provider = p;
        }
        match d.profile.as_deref() {
            Some("default") => self.pick_new_profile(None),
            Some(p) if self.profile(p).is_some() => self.pick_new_profile(Some(p.to_string())),
            _ => {}
        }
        if d.model.is_some() {
            self.new_model = d.model;
        }
        if d.effort.is_some() {
            self.new_effort = d.effort;
        }
        if let Some(m) = d.mode {
            self.new_mode = m;
        }
        if let Some(w) = d.worktree {
            self.new_worktree = w;
        }
    }

    /// The New session picks in force become the defaults of the folder it launches in.
    pub fn save_folder_defaults(&mut self) {
        let Some(id) = self.new_folder.clone() else {
            return;
        };
        let claude = self.providers.info(&self.new_provider).is_claude();
        let project = self.new_project.text.trim().to_string();
        let defaults = api::FolderDefaults {
            worktree: Some(self.new_worktree),
            provider: Some(self.new_provider.clone()),
            profile: claude.then(|| self.new_profile_now().unwrap_or_else(|| "default".into())),
            model: self.new_model.clone(),
            effort: self.new_effort.clone(),
            mode: Some(self.new_mode.clone()),
        };
        let mut defaults = json!(defaults);
        defaults["project"] = json!(project);
        self.folder_op(json!({ "op": "defaults", "id": id, "defaults": defaults }), None);
        self.flash("✓ Folder defaults saved", false);
    }

    /// `session` goes into the folder just created.
    pub fn folder_op(&mut self, body: serde_json::Value, session: Option<String>) {
        self.picker = None;
        self.spawn(
            move || api::folder_op(body),
            move |s, r, _| match r {
                Ok(folders) => {
                    if let (Some(id), Some(made)) = (session, folders.last()) {
                        s.group_op("folder", id, json!({ "folder": made.id }));
                    }
                    s.folders = folders;
                    s.refresh_sessions();
                }
                Err(e) => s.flash(format!("✗ Folder: {e}"), true),
            },
        );
    }

    pub fn group_members(&self, mother: &str) -> Vec<String> {
        let mut out = vec![mother.to_string()];
        out.extend(
            self.sessions
                .iter()
                .filter(|s| self.group_of(&s.id) == Some(mother))
                .map(|s| s.id.clone()),
        );
        out
    }

    pub fn group_label(&self, mother: &Session) -> String {
        self.meta
            .get(&mother.id)
            .and_then(|m| m.group_name.clone())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| self.title_of(mother))
    }

    /// Folds a flat list into groups: a child follows its mother when the mother is in the list.
    pub fn units<'a>(&self, list: &[&'a Session]) -> Vec<Unit<'a>> {
        let ids: std::collections::HashSet<&str> = list.iter().map(|s| s.id.as_str()).collect();
        let mut out: Vec<Unit<'a>> = Vec::new();
        for s in list {
            match self.group_of(&s.id) {
                Some(m) if ids.contains(m) => {}
                _ => out.push(Unit {
                    mother: s,
                    children: Vec::new(),
                    depth: HashMap::new(),
                    away: HashSet::new(),
                }),
            }
        }
        for s in list {
            if let Some(m) = self.group_of(&s.id).filter(|m| ids.contains(m))
                && let Some(u) = out.iter_mut().find(|u| u.mother.id == m)
            {
                u.children.push(s);
            }
        }
        for u in &mut out {
            self.nest(u);
        }
        out
    }

    /// Orders `u`'s children depth-first under the nearest ancestor present in the unit.
    fn nest(&self, u: &mut Unit<'_>) {
        if u.children.is_empty() {
            return;
        }
        let mother = u.mother.id.as_str();
        let present: std::collections::HashSet<&str> =
            u.children.iter().map(|c| c.id.as_str()).collect();
        let shown_parent = |id: &str| {
            let mut p = self.parent_of(id);
            for _ in 0..self.meta.len() {
                match p {
                    Some(x) if x == mother || present.contains(x) => return x.to_string(),
                    Some(x) => p = self.parent_of(x),
                    None => break,
                }
            }
            mother.to_string()
        };
        let parents: Vec<String> = u.children.iter().map(|c| shown_parent(&c.id)).collect();
        let mut ordered = Vec::with_capacity(u.children.len());
        let mut depth = HashMap::new();
        let mut stack: Vec<(usize, u8)> = Vec::new();
        let push_kids = |stack: &mut Vec<(usize, u8)>, parent: &str, d: u8| {
            stack.extend(
                (0..parents.len())
                    .rev()
                    .filter(|&i| parents[i] == parent)
                    .map(|i| (i, d)),
            );
        };
        push_kids(&mut stack, mother, 1);
        while let Some((i, d)) = stack.pop() {
            let c = u.children[i];
            depth.insert(c.id.clone(), d);
            ordered.push(c);
            push_kids(&mut stack, &c.id, d + 1);
        }
        u.children = ordered;
        u.depth = depth;
    }

    /// Whether the sidebar's tag and repo filters keep `x`.
    pub fn passes_filters(&self, x: &Session) -> bool {
        self.tag_filter
            .iter()
            .all(|t| self.session_tags(&x.id).contains(t))
            && (self.repo_filter.is_empty() || self.repo_filter.contains(&x.project_label()))
    }

    /// The live sessions the sidebar lists, sorted and before its window.
    pub fn sidebar_live(&self) -> Vec<&Session> {
        // "Hide old" never hides what you would look for anyway.
        let recent = |x: &Session| {
            x.needs_you()
                || x.state == "working"
                || self.selected.as_deref() == Some(x.id.as_str())
                || fmt::age_ms(x.last_activity.as_deref(), self.now).is_none_or(|a| a < 86_400_000)
        };
        self.sorted(
            self.sessions
                .iter()
                .filter(|x| self.visible(x) && !self.is_archived(x))
                .filter(|x| !self.hide_old || recent(x))
                .filter(|x| self.passes_filters(x))
                .collect(),
        )
    }

    /// The project folders of the "By project" layout, in order: as first met in `list` (dynamic
    /// sort), else A→Z.
    pub fn project_groups<'a>(&self, list: &[&'a Session]) -> Vec<(String, Vec<&'a Session>)> {
        let mut groups: Vec<(String, Vec<&Session>)> = Vec::new();
        for x in list {
            let g = x.project_label();
            match groups.iter_mut().find(|(k, _)| *k == g) {
                Some((_, rows)) => rows.push(x),
                None => groups.push((g, vec![x])),
            }
        }
        if self.sort_mode != "dynamic" {
            groups.sort_by_key(|(g, _)| g.to_lowercase());
        }
        groups
    }

    /// Every live row of the sidebar in its order, folds and the window included: archiving the
    /// open session opens the one listed below it. Snoozed rows are left out.
    pub fn sidebar_order(&self) -> Vec<String> {
        let live = self.sidebar_live();
        let mut units: Vec<Unit> = self
            .folder_units(&live)
            .into_iter()
            .flat_map(|(_, units)| {
                if self.by_status() {
                    self.folder_sections(units)
                        .into_iter()
                        .flat_map(|(_, units)| units)
                        .collect()
                } else {
                    units
                }
            })
            .collect();
        let loose: Vec<&Session> = live
            .iter()
            .copied()
            .filter(|x| self.folder_of(&x.id).is_none())
            .collect();
        units.extend::<Vec<Unit>>(if self.by_status() {
            self.status_sections(&live, &[])
                .into_iter()
                .filter(|(x, _)| !x.docked())
                .flat_map(|(_, units)| units)
                .collect()
        } else if self.layout == "project" {
            self.project_groups(&loose)
                .iter()
                .flat_map(|(_, rows)| self.units(rows))
                .collect()
        } else {
            self.units(&loose)
        });
        units
            .iter()
            .flat_map(|u| {
                std::iter::once(u.mother)
                    .chain(u.children.iter().copied())
                    .filter(|x| !u.away.contains(&x.id))
            })
            .map(|x| x.id.clone())
            .collect()
    }

    pub fn toggle_incognito_mode(&mut self) {
        self.incognito = !self.incognito;
        let v = self.incognito;
        self.save_pref("incognito", &v);
        self.tag_filter.clear();
        self.repo_filter.clear();
        self.tray_dirty = true;
    }

    /// The usage views the header can show: Claude's account rate limits (when the Claude
    /// account is in use), then one per enabled provider that has usage.
    pub fn usage_views(&self) -> Vec<crate::api::UsageView> {
        let mut out = Vec::new();
        if self.providers.claude_account() {
            out.push(crate::api::UsageView::Claude);
        }
        for u in &self.provider_usage {
            if self.providers.is_enabled(&u.provider) {
                out.push(crate::api::UsageView::Provider(u.provider.clone()));
            }
        }
        out
    }

    /// The view actually shown: the persisted choice when it is still available, else the first.
    pub fn current_usage_view(&self) -> Option<crate::api::UsageView> {
        let views = self.usage_views();
        if views.contains(&self.usage_view) {
            Some(self.usage_view.clone())
        } else {
            views.into_iter().next()
        }
    }

    /// A click on the header usage block cycles Claude → each provider → Claude, when there is
    /// more than one view. Choice persisted (pref "usageView").
    pub fn toggle_usage_view(&mut self) {
        let views = self.usage_views();
        if views.len() < 2 {
            return;
        }
        let cur = self.current_usage_view().unwrap_or_default();
        let i = views.iter().position(|v| *v == cur).unwrap_or(0);
        self.usage_view = views[(i + 1) % views.len()].clone();
        let v = self.usage_view.key().to_string();
        self.save_pref("usageView", &v);
    }

    pub fn toggle_incognito(&mut self, id: &str) {
        let on = !self.meta.get(id).is_some_and(|m| m.incognito);
        let ids = if self.group_of(id).is_none() {
            self.group_members(id)
        } else {
            vec![id.to_string()]
        };
        for m in &ids {
            self.meta.entry(m.clone()).or_default().incognito = on;
        }
        self.spawn(
            move || {
                ids.iter()
                    .try_for_each(|m| api::patch_meta(m, json!({ "incognito": on })))
            },
            |s, r, _| {
                if let Err(e) = r {
                    s.flash(format!("✗ Incognito: {e}"), true);
                }
                s.refresh_sessions();
            },
        );
    }

    pub fn open_tags(&mut self, id: String) {
        let mut edit = TextEdit::new(self.session_tags(&id).join(" "));
        edit.focused = true;
        self.popup = None;
        self.picker = Some(Picker::Tags { id, edit });
    }

    pub fn toggle_tag_in_editor(&mut self, tag: &str) {
        if let Some(Picker::Tags { edit, .. }) = self.picker.as_mut() {
            let mut tags = parse_tags(&edit.text);
            if let Some(i) = tags.iter().position(|t| t == tag) {
                tags.remove(i);
            } else {
                tags.push(tag.to_string());
            }
            let mut e = TextEdit::new(tags.join(" "));
            e.focused = true;
            *edit = e;
        }
    }

    pub fn save_tags(&mut self) {
        let Some(Picker::Tags { id, edit }) = self.picker.take() else {
            return;
        };
        let tags = parse_tags(&edit.text);
        self.tags.insert(id.clone(), tags.clone());
        self.spawn(
            move || api::save_tags(&id, &tags),
            |s, r, _| match r {
                Ok(()) => s.flash("✓ Tags saved", false),
                Err(e) => s.flash(format!("✗ Tags: {e}"), true),
            },
        );
    }

    pub fn toggle_tag_filter(&mut self, tag: String) {
        if let Some(i) = self.tag_filter.iter().position(|t| *t == tag) {
            self.tag_filter.remove(i);
        } else {
            self.tag_filter.push(tag);
        }
    }

    pub fn open_filter_picker(&mut self, repos: bool) {
        let mut query = TextEdit::new("");
        query.focused = true;
        self.popup = None;
        self.picker = Some(Picker::Filter { repos, query });
    }

    pub fn filter_options(&self, repos: bool, query: &str) -> Vec<(String, usize)> {
        let picked = if repos {
            &self.repo_filter
        } else {
            &self.tag_filter
        };
        let mut counts: std::collections::BTreeMap<String, usize> =
            picked.iter().map(|k| (k.clone(), 0)).collect();
        for x in self.sessions.iter().filter(|x| {
            self.visible(x)
                && (self.layout == "status" || self.is_archived(x) == self.show_archived)
        }) {
            let keys = if repos {
                vec![x.project_label()]
            } else {
                self.session_tags(&x.id).to_vec()
            };
            for k in keys {
                *counts.entry(k).or_default() += 1;
            }
        }
        let q = query.trim().trim_start_matches('#').to_lowercase();
        let mut out: Vec<(String, usize)> = counts
            .into_iter()
            .filter(|(k, _)| q.is_empty() || k.to_lowercase().contains(&q))
            .collect();
        let rank = |n: usize| if repos { n } else { 0 };
        out.sort_by_key(|(k, n)| {
            (
                !picked.contains(k),
                std::cmp::Reverse(rank(*n)),
                k.to_lowercase(),
            )
        });
        out
    }

    pub fn toggle_filter(&mut self, repos: bool, value: String) {
        if repos {
            self.toggle_repo_filter(value);
        } else {
            self.toggle_tag_filter(value);
        }
    }

    pub fn toggle_repo_filter(&mut self, repo: String) {
        if let Some(i) = self.repo_filter.iter().position(|r| *r == repo) {
            self.repo_filter.remove(i);
        } else {
            self.repo_filter.push(repo);
        }
    }

    pub fn open_group_picker(&mut self, id: String) {
        let mut query = TextEdit::new("");
        query.focused = true;
        self.popup = None;
        self.picker = Some(Picker::Group { id, query });
    }

    pub fn open_rename_group(&mut self, id: String) {
        let name = self
            .meta
            .get(&id)
            .and_then(|m| m.group_name.clone())
            .unwrap_or_default();
        let mut edit = TextEdit::new(name);
        edit.focused = true;
        self.popup = None;
        self.picker = Some(Picker::RenameGroup { id, edit });
    }

    pub fn group_op(&mut self, op: &'static str, id: String, extra: serde_json::Value) {
        self.picker = None;
        self.popup = None;
        self.spawn(
            move || api::meta_op(op, &id, extra),
            move |s, r, _| {
                match r {
                    Ok(()) => s.flash(
                        match op {
                            "join" => "✓ Moved to the group",
                            "leave" => "✓ Left the group",
                            "rename" => "✓ Group renamed",
                            "folder" => "✓ Moved",
                            _ => "✓ Done",
                        },
                        false,
                    ),
                    Err(e) => s.flash(format!("✗ Group: {e}"), true),
                }
                s.refresh_sessions();
            },
        );
    }

    pub fn save_group_name(&mut self) {
        let Some(Picker::RenameGroup { id, edit }) = self.picker.take() else {
            return;
        };
        let name = edit.text.trim().to_string();
        self.group_op("rename", id, json!({ "name": name }));
    }

    pub fn open_image(&mut self, paths: Vec<String>, index: usize) {
        if let Some(p) = paths.get(index) {
            self.want_image(&p.clone());
        }
        self.picker = Some(Picker::Image { paths, index });
    }

    pub fn step_image(&mut self, delta: isize) -> bool {
        let Some(Picker::Image { paths, index }) = self.picker.as_mut() else {
            return false;
        };
        let n = paths.len() as isize;
        *index = ((*index as isize + delta).rem_euclid(n.max(1))) as usize;
        if let Some(p) = paths.get(*index).cloned() {
            self.want_image(&p);
        }
        true
    }

    pub fn open_agent(&mut self, agent: String, title: String) {
        let rev = self.agent_rev(&agent);
        self.picker = Some(Picker::Agent {
            title,
            messages: None,
            agent: agent.clone(),
            rev,
        });
        self.load_agent(agent);
    }

    /// The last write of a running agent's file, from the session detail; `None` when it is not
    /// running (nothing to follow).
    pub fn agent_rev(&self, agent: &str) -> Option<String> {
        let d = self.detail.as_ref()?;
        d.subagents
            .iter()
            .find(|a| a["agentId"].as_str() == Some(agent))
            .filter(|a| a["status"].as_str() == Some("running"))
            .and_then(|a| a["progress"]["updatedAt"].as_str())
            .map(str::to_string)
    }

    fn load_agent(&mut self, agent: String) {
        let Some(session) = self.selected.clone() else {
            return;
        };
        let shown = agent.clone();
        self.spawn(
            move || {
                api::get(&format!(
                    "/api/agent?session={}&agent={}",
                    api::enc(&session),
                    api::enc(&agent)
                ))
            },
            move |s, r, _| {
                let Ok(v) = r else {
                    return;
                };
                let list = agent_messages(Some(v));
                if let Some(Picker::Agent {
                    messages, agent, ..
                }) = s.picker.as_mut()
                    && *agent == shown
                {
                    *messages = Some(list);
                }
            },
        );
    }

    /// A new session detail: the open trace of a running agent reloads when its file moved.
    pub fn follow_agent(&mut self) {
        let Some(Picker::Agent { agent, rev, .. }) = self.picker.as_ref() else {
            return;
        };
        let (agent, was) = (agent.clone(), rev.clone());
        let now = self.agent_rev(&agent);
        if now == was {
            return;
        }
        // Read once more after it stops: its last steps landed with the stop.
        if let Some(Picker::Agent { rev, .. }) = self.picker.as_mut() {
            *rev = now;
        }
        self.load_agent(agent);
    }

    pub fn fork_options(&mut self, uuid: String) {
        let Some(d) = self.detail.as_ref() else {
            return;
        };
        let mut prompt = TextEdit::new("");
        prompt.focused = true;
        self.picker = Some(Picker::Fork {
            uuid,
            model: Some(self.model_of(&d.session)).filter(|m| !m.is_empty()),
            effort: d.session.effort.clone(),
            mode: "default".into(),
            prompt,
        });
    }

    pub fn fork_with_options(&mut self) {
        let Some(Picker::Fork {
            uuid,
            model,
            effort,
            mode,
            prompt,
        }) = self.picker.take()
        else {
            return;
        };
        self.fork_request(api::ForkRequest {
            fork_uuid: uuid,
            prompt: prompt.text.trim().to_string(),
            model,
            effort,
            permission_mode: Some(mode),
        });
    }

    pub fn fork_at(&mut self, fork_uuid: String) {
        let Some(d) = self.detail.as_ref() else {
            return;
        };
        let req = api::ForkRequest {
            fork_uuid,
            prompt: String::new(),
            model: Some(self.model_of(&d.session)).filter(|m| !m.is_empty()),
            effort: d.session.effort.clone(),
            permission_mode: None,
        };
        self.fork_request(req);
    }

    fn fork_request(&mut self, req: api::ForkRequest) {
        let Some(id) = self.detail.as_ref().map(|d| d.session.id.clone()) else {
            return;
        };
        self.flash("⑂ Forking…", false);
        self.spawn(
            move || api::fork(&id, &req),
            |s, r, _| match r {
                Ok(new_id) => {
                    s.flash("✓ Forked into a new session", false);
                    s.refresh_sessions();
                    s.open_session(&new_id);
                }
                Err(e) => s.flash(format!("✗ Fork: {e}"), true),
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_filter_cycles_through_every_enabled_provider() {
        use crate::app::next_provider_filter;
        let one = ["claude".to_string()];
        let three = ["claude".to_string(), "pi".to_string(), "gemini".to_string()];
        // a single provider -> always None
        assert_eq!(next_provider_filter(None, &one), None);
        assert_eq!(next_provider_filter(Some("pi"), &one), None);
        // several -> all → each one → all
        assert_eq!(
            next_provider_filter(None, &three).as_deref(),
            Some("claude")
        );
        assert_eq!(
            next_provider_filter(Some("claude"), &three).as_deref(),
            Some("pi")
        );
        assert_eq!(
            next_provider_filter(Some("pi"), &three).as_deref(),
            Some("gemini")
        );
        assert_eq!(next_provider_filter(Some("gemini"), &three), None);
        // a filter on a provider switched off since → back to all
        assert_eq!(next_provider_filter(Some("gone"), &three), None);
    }

    #[test]
    fn tags_parse_from_free_text() {
        assert_eq!(
            parse_tags("#Infra, p1  p1 azure"),
            vec!["infra", "p1", "azure"]
        );
        assert!(parse_tags("  , ").is_empty());
    }
}
