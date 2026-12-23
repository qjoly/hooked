use crate::api::{self, Session};
use crate::app::Hooked;
use crate::fmt;
use crate::organize::Unit;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Section {
    Waiting,
    Working,
    Idle,
    Snoozed,
    Archived,
}

impl Section {
    pub const ALL: [Section; 5] = [
        Section::Waiting,
        Section::Working,
        Section::Idle,
        Section::Snoozed,
        Section::Archived,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Section::Waiting => "Waiting",
            Section::Working => "Working",
            Section::Idle => "Idle",
            Section::Snoozed => "Snoozed",
            Section::Archived => "Archived",
        }
    }

    pub fn folded_by_default(self) -> bool {
        self != Section::Waiting
    }

    pub fn docked(self) -> bool {
        matches!(self, Section::Snoozed | Section::Archived)
    }

    pub fn window(self) -> Option<usize> {
        match self {
            Section::Idle => Some(15),
            Section::Archived => Some(25),
            _ => None,
        }
    }
}

fn is_busy(s: &Session) -> bool {
    s.state == "working" || s.state == "background"
}

pub fn section_of(
    members: &[&Session],
    archived: impl Fn(&Session) -> bool,
    snoozed: impl Fn(&Session) -> bool,
) -> Section {
    if members.iter().all(|s| archived(s)) {
        return Section::Archived;
    }
    let awake: Vec<&Session> = members
        .iter()
        .copied()
        .filter(|s| !archived(s) && !snoozed(s))
        .collect();
    // A group with any member still at work is working: a mother waiting on her children's
    // results isn't waiting on you yet.
    if awake.is_empty() {
        Section::Snoozed
    } else if awake.iter().any(|s| is_busy(s)) {
        Section::Working
    } else if awake.iter().any(|s| s.needs_you()) {
        Section::Waiting
    } else {
        Section::Idle
    }
}

/// Empty when no awake member would stay behind: a group busy throughout stays whole.
pub fn busy_away<'a>(
    members: &[&'a Session],
    archived: impl Fn(&Session) -> bool,
    snoozed: impl Fn(&Session) -> bool,
) -> Vec<&'a Session> {
    let awake = |s: &Session| !archived(s) && !snoozed(s);
    if !members.iter().any(|s| awake(s) && !is_busy(s)) {
        return Vec::new();
    }
    members
        .iter()
        .copied()
        .filter(|s| awake(s) && is_busy(s))
        .collect()
}

/// The member whose state a folded group wears, with `section_of`'s precedence: a member at
/// work before a pending decision. Ties go to the earliest member, so the mother by default.
pub fn group_face<'a>(members: &[&'a Session]) -> &'a Session {
    let rank = |s: &Session| match s.state.as_str() {
        "working" => 0,
        "background" => 1,
        _ if s.needs_you() => 2,
        "ended" | "past" => 4,
        _ => 3,
    };
    members
        .iter()
        .copied()
        .min_by_key(|s| rank(s))
        .expect("a group has at least its mother")
}

/// The session to open once `current` leaves the list (`order`: ids as the sidebar lists them):
/// the first one below it that stays, else the nearest one above.
pub fn session_after(order: &[String], current: &str, leaving: &[&str]) -> Option<String> {
    let i = order.iter().position(|x| x == current)?;
    let stays = |x: &&String| !leaving.contains(&x.as_str());
    order[i + 1..]
        .iter()
        .find(stays)
        .or_else(|| order[..i].iter().rev().find(stays))
        .cloned()
}

/// The key of a folder's status section, in `collapsed` and `open_sections`.
pub fn folder_section_key(folder: &str, sec: Section) -> String {
    format!("folder:{folder}:{}", sec.label())
}

fn local(ms: i64) -> fmt::Tm {
    fmt::local_tm(ms / 1000)
}

fn at(base: i64, days: i32, hour: i32) -> i64 {
    let mut tm = local(base);
    tm.tm_mday += days;
    tm.tm_hour = hour;
    tm.tm_min = 0;
    tm.tm_sec = 0;
    tm.tm_isdst = -1;
    fmt::mktime(&mut tm) * 1000
}

pub fn snooze_presets(now: i64) -> Vec<(&'static str, i64)> {
    let to_monday = match (8 - local(now).tm_wday) % 7 {
        0 => 7,
        d => d,
    };
    let mut out = vec![
        ("1 hour", now + 3_600_000),
        ("3 hours", now + 3 * 3_600_000),
    ];
    let evening = at(now, 0, 18);
    if evening - now > 3 * 3_600_000 {
        out.push(("This evening", evening));
    }
    out.push(("Tomorrow", at(now, 1, 9)));
    if to_monday > 1 {
        out.push(("Monday", at(now, to_monday, 9)));
    }
    out
}

pub fn clock(ms: i64) -> String {
    let tm = local(ms);
    format!("{}:{:02}", tm.tm_hour, tm.tm_min)
}

pub fn wake_label(until: i64, now: i64) -> String {
    const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    let days = ((at(until, 0, 0) - at(now, 0, 0)) as f64 / 86_400_000.0).round() as i64;
    let tm = local(until);
    match days {
        ..=0 => clock(until),
        1 => format!("tmrw {}", clock(until)),
        2..=6 => format!("{} {}", WEEKDAYS[tm.tm_wday as usize], clock(until)),
        _ => format!("{}/{}", tm.tm_mday, tm.tm_mon + 1),
    }
}

impl Hooked {
    pub fn snoozed_until(&self, id: &str) -> Option<i64> {
        self.meta
            .get(id)
            .and_then(|m| m.snooze_until)
            .map(|t| t as i64)
            .filter(|t| *t > self.now)
    }

    pub fn by_status(&self) -> bool {
        self.layout == "status"
    }

    pub fn status_sections<'a>(
        &self,
        live: &[&'a Session],
        archived: &[&'a Session],
    ) -> Vec<(Section, Vec<Unit<'a>>)> {
        let mut buckets: Vec<(Section, Vec<Unit<'a>>)> =
            Section::ALL.iter().map(|x| (*x, Vec::new())).collect();
        let mut push = |sec: Section, u: Unit<'a>| {
            if let Some((_, v)) = buckets.iter_mut().find(|(x, _)| *x == sec) {
                v.push(u);
            }
        };
        let is_archived = |x: &Session| self.is_archived(x);
        let is_snoozed = |x: &Session| self.snoozed_until(&x.id).is_some();
        for mut u in self.units(live) {
            let members: Vec<&Session> = std::iter::once(u.mother)
                .chain(u.children.iter().copied())
                .collect();
            let sec = section_of(&members, is_archived, is_snoozed);
            // folder_units lists it instead.
            if sec != Section::Snoozed && self.folder_of(&u.mother.id).is_some() {
                continue;
            }
            let away = busy_away(&members, is_archived, is_snoozed);
            if away.is_empty() {
                push(sec, u);
                continue;
            }
            let rest: Vec<&Session> = members
                .iter()
                .copied()
                .filter(|x| !away.iter().any(|a| a.id == x.id))
                .collect();
            for x in &away {
                push(
                    Section::Working,
                    Unit {
                        mother: x,
                        children: Vec::new(),
                        depth: Default::default(),
                        away: Default::default(),
                    },
                );
            }
            u.away = away.iter().map(|x| x.id.clone()).collect();
            push(section_of(&rest, is_archived, is_snoozed), u);
        }
        for u in self.units(archived) {
            push(Section::Archived, u);
        }
        let wake = |u: &Unit| {
            std::iter::once(u.mother)
                .chain(u.children.iter().copied())
                .filter_map(|x| self.snoozed_until(&x.id))
                .min()
                .unwrap_or(i64::MAX)
        };
        if let Some((_, v)) = buckets.iter_mut().find(|(x, _)| *x == Section::Snoozed) {
            v.sort_by_key(|u| wake(u));
        }
        buckets.retain(|(_, v)| !v.is_empty());
        buckets
    }

    /// A folder's groups split by status, as the sidebar's own Waiting, Working and Idle. Snoozed
    /// groups are not in a folder's list (`folder_units`), and archived ones are not live.
    pub fn folder_sections<'a>(&self, units: Vec<Unit<'a>>) -> Vec<(Section, Vec<Unit<'a>>)> {
        let mut buckets: Vec<(Section, Vec<Unit<'a>>)> = Section::ALL
            .iter()
            .filter(|x| !x.docked())
            .map(|x| (*x, Vec::new()))
            .collect();
        for u in units {
            let members: Vec<&Session> = std::iter::once(u.mother)
                .chain(u.children.iter().copied())
                .collect();
            let sec = section_of(
                &members,
                |x| self.is_archived(x),
                |x| self.snoozed_until(&x.id).is_some(),
            );
            if let Some((_, v)) = buckets.iter_mut().find(|(x, _)| *x == sec) {
                v.push(u);
            }
        }
        buckets.retain(|(_, v)| !v.is_empty());
        buckets
    }

    /// A folder's status section folds like the sidebar's own, until toggled in that folder.
    pub fn folder_section_collapsed(&self, folder: &str, sec: Section) -> bool {
        sec.folded_by_default() != self.collapsed.contains(&folder_section_key(folder, sec))
    }

    pub fn toggle_folder_section(&mut self, folder: &str, sec: Section) {
        let key = folder_section_key(folder, sec);
        if !self.collapsed.remove(&key) {
            self.collapsed.insert(key);
        }
    }

    pub fn section_collapsed(&self, sec: Section) -> bool {
        sec.folded_by_default() != self.flipped_sections.contains(sec.label())
    }

    pub fn toggle_section(&mut self, sec: Section) {
        if !self.flipped_sections.remove(sec.label()) {
            self.flipped_sections.insert(sec.label());
        }
    }

    pub fn snooze_until(&mut self, ids: Vec<String>, until: i64) {
        for id in &ids {
            self.meta.entry(id.clone()).or_default().snooze_until = Some(until as f64);
        }
        self.now = fmt::now_ms();
        let label = wake_label(until, self.now);
        self.spawn(
            move || {
                ids.iter().try_for_each(|id| {
                    api::patch_meta(id, serde_json::json!({ "snoozeUntil": until }))
                })
            },
            move |s, r, _| match r {
                Ok(()) => s.flash(format!("✓ Snoozed until {label}"), false),
                Err(e) => s.flash(format!("✗ Snooze: {e}"), true),
            },
        );
    }

    pub fn wake(&mut self, id: &str) {
        if self.snoozed_until(id).is_none() {
            return;
        }
        if let Some(m) = self.meta.get_mut(id) {
            m.snooze_until = None;
        }
        let id = id.to_string();
        self.spawn(
            move || api::patch_meta(&id, serde_json::json!({ "snoozeUntil": null })),
            |s, r, _| {
                if let Err(e) = r {
                    s.flash(format!("✗ Wake: {e}"), true);
                }
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(id: &str, state: &str) -> Session {
        Session {
            id: id.into(),
            state: state.into(),
            ..Default::default()
        }
    }

    fn sec(members: &[&Session], archived: &[&str], snoozed: &[&str]) -> Section {
        section_of(
            members,
            |x| archived.contains(&x.id.as_str()),
            |x| snoozed.contains(&x.id.as_str()),
        )
    }

    fn local_ms(y: i32, mo: i32, d: i32, h: i32, mi: i32) -> i64 {
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        tm.tm_year = y - 1900;
        tm.tm_mon = mo - 1;
        tm.tm_mday = d;
        tm.tm_hour = h;
        tm.tm_min = mi;
        tm.tm_isdst = -1;
        fmt::mktime(&mut tm) * 1000
    }

    #[test]
    fn archiving_opens_the_row_below_else_the_one_above() {
        let order: Vec<String> = ["a", "b", "c", "d"].map(String::from).to_vec();
        let after = |current: &str, leaving: &[&str]| session_after(&order, current, leaving);
        assert_eq!(after("b", &["b"]).as_deref(), Some("c"));
        assert_eq!(after("d", &["d"]).as_deref(), Some("c"));
        // rows leaving with it, or already on screen, are skipped
        assert_eq!(after("b", &["b", "c"]).as_deref(), Some("d"));
        assert_eq!(after("c", &["b", "c", "d"]).as_deref(), Some("a"));
        // not listed, or nothing else stays
        assert_eq!(after("x", &["x"]), None);
        assert_eq!(session_after(&["a".to_string()], "a", &["a"]), None);
    }

    #[test]
    fn a_lone_session_goes_by_its_state() {
        let q = Session {
            has_question: true,
            ..s("q", "idle")
        };
        assert_eq!(sec(&[&s("a", "attention")], &[], &[]), Section::Waiting);
        assert_eq!(sec(&[&s("a", "waiting")], &[], &[]), Section::Waiting);
        assert_eq!(sec(&[&q], &[], &[]), Section::Waiting);
        assert_eq!(sec(&[&s("a", "working")], &[], &[]), Section::Working);
        assert_eq!(sec(&[&s("a", "background")], &[], &[]), Section::Working);
        assert_eq!(sec(&[&s("a", "idle")], &[], &[]), Section::Idle);
        assert_eq!(sec(&[&s("a", "ended")], &[], &[]), Section::Idle);
    }

    #[test]
    fn archive_beats_snooze_and_snooze_beats_a_decision() {
        let a = s("a", "attention");
        assert_eq!(sec(&[&a], &["a"], &["a"]), Section::Archived);
        assert_eq!(sec(&[&a], &[], &["a"]), Section::Snoozed);
    }

    #[test]
    fn a_group_follows_its_most_pressing_awake_member() {
        let (m, c1, c2) = (s("m", "idle"), s("c1", "idle"), s("c2", "waiting"));
        let g = [&m, &c1, &c2];
        assert_eq!(sec(&g, &[], &[]), Section::Waiting);
        assert_eq!(sec(&g, &[], &["c2"]), Section::Idle);
        assert_eq!(sec(&g, &["c2"], &[]), Section::Idle);
        assert_eq!(sec(&g, &["c1"], &["m", "c2"]), Section::Snoozed);
    }

    #[test]
    fn a_group_stays_working_while_any_awake_member_works_even_if_another_waits() {
        let q = Session {
            has_question: true,
            ..s("m", "idle")
        };
        let (waiting, attention) = (s("m", "waiting"), s("m", "attention"));
        let (working, background) = (s("c", "working"), s("c", "background"));
        assert_eq!(sec(&[&waiting, &working], &[], &[]), Section::Working);
        assert_eq!(sec(&[&attention, &background], &[], &[]), Section::Working);
        assert_eq!(sec(&[&q, &working], &[], &[]), Section::Working);
        let (c1, c2) = (s("c1", "working"), s("c2", "waiting"));
        let g = [&waiting, &c1, &c2];
        assert_eq!(sec(&g, &[], &["c1"]), Section::Waiting);
        assert_eq!(sec(&g, &["c1"], &[]), Section::Waiting);
    }

    #[test]
    fn a_working_member_leaves_its_group_unless_the_whole_group_works() {
        let away = |g: &[&Session], snoozed: &[&str]| -> Vec<String> {
            busy_away(g, |_| false, |x| snoozed.contains(&x.id.as_str()))
                .iter()
                .map(|x| x.id.clone())
                .collect()
        };
        let (m, c1, c2) = (s("m", "idle"), s("c1", "working"), s("c2", "waiting"));
        assert_eq!(away(&[&m, &c1, &c2], &[]), ["c1"]);
        assert_eq!(away(&[&s("m", "background"), &c1, &c2], &[]), ["m", "c1"]);
        assert!(away(&[&s("m", "working"), &c1], &[]).is_empty());
        assert!(away(&[&c1, &c2], &["c2"]).is_empty());
        assert!(away(&[&c1], &[]).is_empty());
    }

    #[test]
    fn a_group_shows_its_busiest_member_before_a_pending_decision() {
        let face = |g: &[&Session]| group_face(g).id.clone();
        let (m, idle, ended) = (s("m", "waiting"), s("i", "idle"), s("e", "ended"));
        let (working, background) = (s("w", "working"), s("b", "background"));
        assert_eq!(face(&[&m, &idle, &working, &background]), "w");
        assert_eq!(face(&[&m, &idle, &background]), "b");
        assert_eq!(face(&[&idle, &ended, &m]), "m");
        assert_eq!(face(&[&ended, &idle]), "i");
        assert_eq!(face(&[&idle, &s("j", "idle")]), "i");
    }

    #[test]
    fn presets_on_a_wednesday_morning() {
        let now = local_ms(2026, 11, 11, 10, 0);
        let p = snooze_presets(now);
        let labels: Vec<_> = p.iter().map(|x| x.0).collect();
        assert_eq!(
            labels,
            ["1 hour", "3 hours", "This evening", "Tomorrow", "Monday"]
        );
        assert_eq!(p[2].1, local_ms(2026, 11, 11, 18, 0));
        assert_eq!(p[3].1, local_ms(2026, 11, 12, 9, 0));
        assert_eq!(p[4].1, local_ms(2026, 11, 16, 9, 0));
    }

    #[test]
    fn presets_drop_a_close_evening_and_a_monday_that_is_tomorrow() {
        let sunday = local_ms(2026, 11, 15, 16, 0);
        let labels: Vec<_> = snooze_presets(sunday).iter().map(|x| x.0).collect();
        assert_eq!(labels, ["1 hour", "3 hours", "Tomorrow"]);
        let monday = local_ms(2026, 11, 16, 8, 0);
        let next = snooze_presets(monday).into_iter().find(|x| x.0 == "Monday");
        assert_eq!(next.map(|x| x.1), Some(local_ms(2026, 11, 23, 9, 0)));
    }

    #[test]
    fn wake_labels_read_as_clock_tomorrow_weekday_then_date() {
        let now = local_ms(2026, 11, 11, 10, 0);
        assert_eq!(wake_label(local_ms(2026, 11, 11, 14, 5), now), "14:05");
        assert_eq!(wake_label(local_ms(2026, 11, 12, 9, 0), now), "tmrw 9:00");
        assert_eq!(wake_label(local_ms(2026, 11, 16, 9, 0), now), "Mon 9:00");
        assert_eq!(wake_label(local_ms(2026, 11, 25, 9, 0), now), "25/11");
    }
}
