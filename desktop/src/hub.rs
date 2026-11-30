//! The configured hooked as a multi-machine hub (the `hub` extension on the server, routes under
//! `/api/hub/…`; a 404, `extension_off` included, means no hub).
//!
//! A hub lists the sessions of the machines enrolled in it next to its own, each stamped `node` /
//! `nodeLabel`, and routes every request that names one of them to its machine itself: this app
//! sends them to the hub like any local session (nothing goes through `crate::remote`). What
//! changes here:
//!
//!   - such a session is stamped with an [`Instance`] carrying its node, so it gets the badge,
//!     wash and project label of a remote session, and the machine-bound actions (shell panel,
//!     open in editor, MCP lens) stay hidden for it, as they are for a remote instance's;
//!   - `GET /api/hub/nodes` answering 200 is what makes the server a hub: the New session view
//!     then offers a machine picker (Local + the online nodes), and a remote machine's projects
//!     and launch go through `/n/<node>/api/…`.

use std::collections::HashMap;
use std::sync::{LazyLock, RwLock};
use std::time::Duration;

use serde::Deserialize;

use crate::api::Session;
use crate::remote::Instance;

/// One machine of the hub (`GET /api/hub/nodes`).
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Node {
    pub id: String,
    pub label: String,
    pub mode: String,
    /// `online`, `offline` or `incompatible`.
    pub status: String,
}

#[derive(Default)]
struct State {
    hub: bool,
    nodes: Vec<Node>,
    /// Session id → (node id, node label), from the last session list.
    owner: HashMap<String, (String, String)>,
}

static STATE: LazyLock<RwLock<State>> = LazyLock::new(Default::default);

fn read() -> std::sync::RwLockReadGuard<'static, State> {
    STATE.read().unwrap_or_else(|e| e.into_inner())
}

fn write() -> std::sync::RwLockWriteGuard<'static, State> {
    STATE.write().unwrap_or_else(|e| e.into_inner())
}

/// The configured server changed: what was learnt of the old one goes.
pub fn reset() {
    *write() = State::default();
}

pub fn is_hub() -> bool {
    read().hub
}

pub fn nodes() -> Vec<Node> {
    read().nodes.clone()
}

/// The badge identity of a hub machine. Its `url` is the hub's per-machine API, for the badge's
/// tooltip; requests never use it (the hub routes by session id).
pub fn machine(base: &str, node: &str, label: &str) -> Instance {
    Instance {
        name: if label.trim().is_empty() {
            node.to_string()
        } else {
            label.to_string()
        },
        url: format!("{base}/n/{node}"),
        token: None,
        node: Some(node.to_string()),
    }
}

/// Stamps the sessions of the hub's machines and remembers who owns them. A session without
/// `node` is the hub's own and keeps `remote` unset.
pub fn stamp(list: &mut [Session], base: &str) {
    let mut owner = HashMap::new();
    for s in list.iter_mut() {
        let Some(node) = s.node.clone().filter(|n| !n.is_empty()) else {
            continue;
        };
        let label = s.node_label.clone().unwrap_or_default();
        s.remote = Some(machine(base, &node, &label));
        owner.insert(s.id.clone(), (node, label));
    }
    if owner.is_empty() {
        return;
    }
    // Added to, never replaced: a machine that went offline keeps its last known sessions'
    // owner, as the hub does, so an open session of it still reads as that machine's.
    write().owner.extend(owner);
}

/// The machine a session of the hub runs on, `None` for one of its own.
pub fn instance_of(id: &str) -> Option<Instance> {
    let st = read();
    let (node, label) = st.owner.get(id)?;
    Some(machine(&crate::server::base(), node, label))
}

/// One choice of the New session machine picker. `node` is `None` for the hub itself.
#[derive(Clone, Debug, PartialEq)]
pub struct Machine {
    pub node: Option<String>,
    pub label: String,
}

/// Local, then each online machine. Empty when there is nothing to choose (no hub, or no
/// machine online), so the picker is not drawn.
pub fn machines(hub: bool, nodes: &[Node]) -> Vec<Machine> {
    let online: Vec<Machine> = nodes
        .iter()
        .filter(|n| n.status == "online" && !n.id.is_empty())
        .map(|n| Machine {
            node: Some(n.id.clone()),
            label: if n.label.trim().is_empty() {
                n.id.clone()
            } else {
                n.label.clone()
            },
        })
        .collect();
    if !hub || online.is_empty() {
        return Vec::new();
    }
    std::iter::once(Machine {
        node: None,
        label: "Local".into(),
    })
    .chain(online)
    .collect()
}

/// The API path of a call that names no session, on one machine: the hub's own for `None`.
pub fn on_machine(node: Option<&str>, path: &str) -> String {
    match node {
        Some(n) => format!("/n/{}{path}", crate::api::enc(n)),
        None => path.to_string(),
    }
}

/// The projects offered by the New session view for one machine: its favorites, then the
/// folders of its sessions, newest first. A session of another machine (a hub node, a remote
/// instance) names a folder that does not exist on this one.
pub fn machine_projects(
    node: Option<&str>,
    favorites: &[String],
    sessions: &[Session],
    collapse_worktrees: bool,
) -> Vec<(String, bool)> {
    let mut out: Vec<(String, bool)> = favorites.iter().map(|f| (f.clone(), true)).collect();
    let mut recent: Vec<&Session> = sessions
        .iter()
        .filter(|x| match node {
            None => x.remote.is_none(),
            Some(n) => x.remote.as_ref().and_then(|r| r.node.as_deref()) == Some(n),
        })
        .collect();
    recent.sort_by(|a, b| b.last_activity.cmp(&a.last_activity));
    for x in recent {
        let main = x.worktree_of.clone().filter(|_| collapse_worktrees);
        let Some(p) = main.or_else(|| x.project.clone()) else {
            continue;
        };
        if !out.iter().any(|(q, _)| *q == p) {
            out.push((p, false));
        }
    }
    out
}

#[derive(Deserialize)]
struct NodesPayload {
    #[serde(default)]
    nodes: Vec<Node>,
}

/// Asks the server whether it is a hub. → whether that changed anything shown.
pub fn poll() -> bool {
    let (hub, nodes) =
        match crate::api::get("/api/hub/nodes").and_then(crate::api::decode::<NodesPayload>) {
            Ok(p) => (true, p.nodes),
            Err(_) => (false, Vec::new()),
        };
    let mut st = write();
    let changed = st.hub != hub || st.nodes != nodes;
    st.hub = hub;
    st.nodes = nodes;
    if !hub {
        st.owner.clear();
    }
    changed
}

/// The worker: a check every ten seconds, and at once after the server changed.
pub fn run(tick: std::sync::mpsc::Sender<()>) {
    loop {
        let seen = crate::server::generation();
        if poll() && tick.send(()).is_err() {
            return;
        }
        for _ in 0..40 {
            std::thread::sleep(Duration::from_millis(250));
            if crate::server::generation() != seen {
                break;
            }
        }
    }
}

impl crate::app::Hooked {
    /// The machine picked in the New session view, and its favorites fetched from it.
    pub fn pick_machine(&mut self, node: Option<String>) {
        if self.new_machine == node {
            return;
        }
        self.new_machine = node.clone();
        self.new_project = rune::TextEdit::new("");
        self.new_custom = false;
        let Some(node) = node else { return };
        if self.machine_favs.contains_key(&node) {
            return;
        }
        self.machine_favs.insert(node.clone(), Vec::new());
        let n = node.clone();
        self.spawn(
            move || crate::api::get(&on_machine(Some(&n), "/api/settings")),
            move |s, r, _| match r {
                Ok(v) => {
                    let favs = v["favoriteProjects"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|x| x.as_str().map(str::to_string))
                        .collect();
                    s.machine_favs.insert(node.clone(), favs);
                }
                Err(e) => s.flash(format!("✗ Projects of {node}: {e}"), true),
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(id: &str, label: &str, status: &str) -> Node {
        Node {
            id: id.into(),
            label: label.into(),
            status: status.into(),
            ..Default::default()
        }
    }

    #[test]
    fn the_picker_lists_local_then_the_online_machines() {
        let nodes = [
            node("laptop", "My laptop", "online"),
            node("box", "", "online"),
            node("old", "Old", "offline"),
            node("x", "X", "incompatible"),
        ];
        let m = machines(true, &nodes);
        assert_eq!(
            m,
            vec![
                Machine {
                    node: None,
                    label: "Local".into()
                },
                Machine {
                    node: Some("laptop".into()),
                    label: "My laptop".into()
                },
                Machine {
                    node: Some("box".into()),
                    label: "box".into()
                },
            ]
        );
        // nothing to pick: not a hub, or no machine online
        assert!(machines(false, &nodes).is_empty());
        assert!(machines(true, &[node("old", "Old", "offline")]).is_empty());
        assert!(machines(true, &[]).is_empty());
    }

    #[test]
    fn a_call_naming_no_session_goes_through_the_machine_shim() {
        assert_eq!(on_machine(None, "/api/launch"), "/api/launch");
        assert_eq!(
            on_machine(Some("laptop"), "/api/launch"),
            "/n/laptop/api/launch"
        );
        assert_eq!(
            on_machine(Some("a b"), "/api/settings"),
            "/n/a%20b/api/settings"
        );
    }

    fn sess(id: &str, project: &str, at: &str, node: Option<&str>) -> Session {
        Session {
            id: id.into(),
            project: Some(project.into()),
            last_activity: Some(at.into()),
            node: node.map(str::to_string),
            node_label: node.map(|n| n.to_uppercase()),
            ..Default::default()
        }
    }

    #[test]
    fn hub_sessions_get_a_machine_badge_and_each_machine_its_own_projects() {
        let mut list = vec![
            sess("l1", "/srv/a", "2026-01-01", None),
            sess("n1", "/home/me/b", "2026-01-03", Some("laptop")),
            sess("n2", "/home/me/c", "2026-01-02", Some("laptop")),
            sess("o1", "/x/d", "2026-01-04", Some("box")),
        ];
        stamp(&mut list, "http://hub:4123");
        assert_eq!(list[0].remote, None);
        let r = list[1].remote.as_ref().unwrap();
        assert_eq!(
            (r.name.as_str(), r.node.as_deref(), r.url.as_str()),
            ("LAPTOP", Some("laptop"), "http://hub:4123/n/laptop")
        );
        assert_eq!(list[1].project_label(), "? @ LAPTOP");
        // an open session's detail, answered by the machine, is stamped from what the list said
        let opened = instance_of("n1").unwrap();
        assert_eq!(
            (opened.name.as_str(), opened.node.as_deref()),
            ("LAPTOP", Some("laptop"))
        );
        assert_eq!(instance_of("l1"), None);

        let favs = vec!["/fav".to_string()];
        let local = machine_projects(None, &favs, &list, true);
        assert_eq!(local, vec![("/fav".into(), true), ("/srv/a".into(), false)]);
        let laptop = machine_projects(Some("laptop"), &[], &list, true);
        assert_eq!(
            laptop,
            vec![("/home/me/b".into(), false), ("/home/me/c".into(), false)]
        );
    }
}
