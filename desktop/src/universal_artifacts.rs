//! The Universal Artifacts lens (the `universal-artifacts` extension): the artifacts a session
//! named through the universal artifacts server (artifacts_create / update / open / get), shown in
//! place in a native web view (`webview.rs`) at their artifacts-app URL. A new artifact opens the
//! tab by itself; a menu picks among several.
use crate::api::{self, UniversalArtifact};
use crate::app::{Hooked, Lens, Page};

#[derive(Default)]
pub struct UniversalArtifacts {
    /// The session `list` belongs to.
    pub session: Option<String>,
    pub list: Vec<UniversalArtifact>,
    sig: Option<String>,
    loading: bool,
    pub selected: Option<String>,
    /// Where the lens's page sits, in window points: the web view is laid over it.
    pub frame: Option<[f32; 4]>,
}

/// The last artifact of `new` that `old` did not have: the one to open.
pub fn newest_new(old: &[UniversalArtifact], new: &[UniversalArtifact]) -> Option<String> {
    new.iter()
        .rev()
        .find(|a| old.iter().all(|o| o.slug != a.slug))
        .map(|a| a.slug.clone())
}

impl Hooked {
    /// The open session's universal artifacts, oldest first; empty while they belong to another session.
    pub fn session_universal_artifacts(&self) -> &[UniversalArtifact] {
        let u = &self.universal;
        match (u.session.as_deref(), self.open_session_id()) {
            (Some(s), Some(open)) if s == open => &u.list,
            _ => &[],
        }
    }

    pub fn selected_universal_artifact(&self) -> Option<&UniversalArtifact> {
        let slug = self.universal.selected.as_deref()?;
        self.session_universal_artifacts()
            .iter()
            .find(|a| a.slug == slug)
    }

    /// Asks the open session's universal artifacts again each time it moves.
    pub fn poll_universal_artifacts(&mut self) {
        if !self.lens_on(Lens::UniversalArtifacts) || self.universal.loading {
            return;
        }
        let Some(d) = self.detail.as_ref().filter(|_| self.page == Page::Session) else {
            return;
        };
        let id = d.session.id.clone();
        let sig = format!("{id}|{}", d.session.last_activity.as_deref().unwrap_or(""));
        if self.universal.sig.as_deref() == Some(sig.as_str()) {
            return;
        }
        self.universal.loading = true;
        let ask = id.clone();
        self.spawn(
            move || api::universal_artifacts(&ask),
            move |s, r, _| {
                s.universal.loading = false;
                s.universal.sig = Some(sig);
                // A service without the extension answers 404: no list, no tab, nothing to say.
                if let Ok(list) = r {
                    s.universal_loaded(id, list);
                }
            },
        );
    }

    fn universal_loaded(&mut self, session: String, list: Vec<UniversalArtifact>) {
        let u = &mut self.universal;
        // Only an artifact that appears while the session is open opens the tab: opening a
        // session that already has some just shows the tab.
        let fresh = if u.session.as_deref() == Some(session.as_str()) {
            newest_new(&u.list, &list)
        } else {
            u.selected = None;
            None
        };
        if fresh.is_some() {
            u.selected = fresh.clone();
        } else if !u
            .selected
            .as_ref()
            .is_some_and(|s| list.iter().any(|x| &x.slug == s))
        {
            u.selected = list.last().map(|x| x.slug.clone());
        }
        u.session = Some(session);
        u.list = list;
        if self.open_session_id() != self.universal.session.as_deref() {
            return;
        }
        if fresh.is_some() {
            self.lens = Lens::UniversalArtifacts;
        } else if self.lens == Lens::UniversalArtifacts && self.universal.list.is_empty() {
            // The tab stayed open on a session that has none: there is no tab to show.
            self.lens = Lens::Converse;
        }
    }

    pub fn select_universal_artifact(&mut self, slug: String) {
        self.popup = None;
        self.universal.selected = Some(slug);
    }

    /// The web view's target for this lens: the selected artifact's page over the lens's frame.
    pub(crate) fn universal_webview_target(&self) -> Option<(&str, [f32; 4])> {
        let shown = self.page == Page::Session
            && self.lens == Lens::UniversalArtifacts
            && self.lens_on(Lens::UniversalArtifacts)
            && !self.overlay_open();
        shown
            .then(|| Some((self.selected_universal_artifact()?.url.as_str(), self.universal.frame?)))
            .flatten()
    }

    pub fn universal_artifact_frame(&mut self, frame: [f32; 4]) {
        if self.universal.frame != Some(frame) {
            self.universal.frame = Some(frame);
            self.sync_webview();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn artifact(slug: &str) -> UniversalArtifact {
        UniversalArtifact {
            slug: slug.into(),
            kind: "html".into(),
            name: slug.into(),
            at: None,
            url: format!("http://127.0.0.1:4123/api/universal-artifacts/content?slug={slug}"),
        }
    }

    #[test]
    fn the_artifact_to_open_is_the_newest_unseen_one() {
        let old = [artifact("a"), artifact("b")];
        assert_eq!(newest_new(&old, &[artifact("a"), artifact("b")]), None);
        let new = [artifact("a"), artifact("b"), artifact("c")];
        assert_eq!(newest_new(&old, &new).as_deref(), Some("c"));
        assert_eq!(newest_new(&[], &[artifact("a")]).as_deref(), Some("a"));
    }
}
