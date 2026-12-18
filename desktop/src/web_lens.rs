//! Web lenses (docs/extensions.md, "Web lens"): the session lens of an extension that names an
//! `items` route. This app draws it with no code of the extension's own: the route lists what the
//! session has to show, a new item opens the tab by itself, a menu picks among several, and the
//! item's page sits in the native web view (`webview.rs`) over the lens's body.
use std::collections::HashMap;

use crate::api::{self, WebLensItem};
use crate::app::{Hooked, Lens, Page};
use crate::extensions::WebLensSpec;

/// One extension's lens, for the session `items` belong to.
#[derive(Default)]
pub struct WebLens {
    pub session: Option<String>,
    pub items: Vec<WebLensItem>,
    sig: Option<String>,
    loading: bool,
    pub selected: Option<String>,
    /// Where the lens's page sits, in window points: the web view is laid over it.
    pub frame: Option<[f32; 4]>,
}

/// By extension id.
pub type WebLenses = HashMap<&'static str, WebLens>;

/// The last item of `new` that `old` did not have: the one to open.
pub fn newest_new(old: &[WebLensItem], new: &[WebLensItem]) -> Option<String> {
    new.iter()
        .rev()
        .find(|a| old.iter().all(|o| o.id != a.id))
        .map(|a| a.id.clone())
}

impl Hooked {
    pub fn web_lens_spec(&self, ext: &str) -> Option<WebLensSpec> {
        self.ext.web_lenses().into_iter().find(|l| l.ext == ext)
    }

    /// The open session's items in `ext`'s lens, oldest first; empty while they belong to another
    /// session.
    pub fn web_lens_items(&self, ext: &str) -> &[WebLensItem] {
        match self.web_lenses.get(ext) {
            Some(l) if l.session.is_some() && l.session.as_deref() == self.open_session_id() => {
                &l.items
            }
            _ => &[],
        }
    }

    pub fn selected_web_lens_item(&self, ext: &str) -> Option<&WebLensItem> {
        let id = self.web_lenses.get(ext)?.selected.as_deref()?;
        self.web_lens_items(ext).iter().find(|i| i.id == id)
    }

    /// Asks every web lens again each time the open session moves.
    pub fn poll_web_lenses(&mut self) {
        let Some(d) = self.detail.as_ref().filter(|_| self.page == Page::Session) else {
            return;
        };
        let id = d.session.id.clone();
        let sig = format!("{id}|{}", d.session.last_activity.as_deref().unwrap_or(""));
        for spec in self.ext.web_lenses() {
            let lens = self.web_lenses.entry(spec.ext).or_default();
            if lens.loading || lens.sig.as_deref() == Some(sig.as_str()) {
                continue;
            }
            lens.loading = true;
            let (ext, ask, sig, id) = (spec.ext, id.clone(), sig.clone(), id.clone());
            self.spawn(
                move || api::web_lens_items(ext, &spec.items, &ask),
                move |s, r, _| {
                    let lens = s.web_lenses.entry(ext).or_default();
                    lens.loading = false;
                    lens.sig = Some(sig);
                    // A service whose extension is off answers 404: no list, no tab.
                    if let Ok(items) = r {
                        s.web_lens_loaded(ext, id, items);
                    }
                },
            );
        }
    }

    fn web_lens_loaded(&mut self, ext: &'static str, session: String, items: Vec<WebLensItem>) {
        let open = self.open_session_id() == Some(session.as_str());
        let l = self.web_lenses.entry(ext).or_default();
        // Only an item that appears while the session is open opens the tab: opening a session
        // that already has some just shows the tab.
        let fresh = if l.session.as_deref() == Some(session.as_str()) {
            newest_new(&l.items, &items)
        } else {
            l.selected = None;
            None
        };
        if fresh.is_some() {
            l.selected = fresh.clone();
        } else if !l
            .selected
            .as_ref()
            .is_some_and(|s| items.iter().any(|x| &x.id == s))
        {
            l.selected = items.last().map(|x| x.id.clone());
        }
        let empty = items.is_empty();
        l.session = Some(session);
        l.items = items;
        if !open {
            return;
        }
        if fresh.is_some() {
            self.lens = Lens::Ext(ext);
        } else if self.lens == Lens::Ext(ext) && empty {
            // The tab stayed open on a session that has nothing to show: there is no tab.
            self.lens = Lens::Converse;
        }
    }

    pub fn select_web_lens_item(&mut self, ext: &str, id: String) {
        self.popup = None;
        if let Some(l) = self.web_lenses.get_mut(ext) {
            l.selected = Some(id);
        }
    }

    /// The web view's target for `ext`'s lens: the selected item's page over the lens's frame.
    pub(crate) fn web_lens_target(&self, ext: &str) -> Option<(&str, [f32; 4])> {
        let shown = self.page == Page::Session
            && matches!(self.lens, Lens::Ext(open) if open == ext)
            && self.lens_on(self.lens)
            && !self.overlay_open();
        shown
            .then(|| {
                Some((
                    self.selected_web_lens_item(ext)?.url.as_str(),
                    self.web_lenses.get(ext)?.frame?,
                ))
            })
            .flatten()
    }

    pub fn web_lens_frame(&mut self, ext: &'static str, frame: [f32; 4]) {
        let l = self.web_lenses.entry(ext).or_default();
        if l.frame != Some(frame) {
            l.frame = Some(frame);
            self.sync_webview();
        }
    }

    /// The web lens a digit opens, if one of the active extensions claims it.
    pub fn web_lens_for_kbd(&self, digit: &str) -> Option<Lens> {
        self.ext
            .web_lenses()
            .into_iter()
            .find(|l| l.kbd == digit)
            .map(|l| Lens::Ext(l.ext))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str) -> WebLensItem {
        WebLensItem {
            id: id.into(),
            name: id.into(),
            detail: None,
            url: format!("/api/x/view?i={id}"),
        }
    }

    #[test]
    fn the_item_to_open_is_the_newest_unseen_one() {
        let old = [item("a"), item("b")];
        assert_eq!(newest_new(&old, &[item("a"), item("b")]), None);
        assert_eq!(
            newest_new(&old, &[item("a"), item("b"), item("c")]).as_deref(),
            Some("c")
        );
        assert_eq!(newest_new(&[], &[item("a")]).as_deref(), Some("a"));
    }

    #[test]
    fn a_path_opens_on_the_service_and_only_web_urls_open() {
        let base = "http://localhost:4123/";
        assert_eq!(
            api::web_lens_url(base, "/api/pdf/view?id=1").as_deref(),
            Some("http://localhost:4123/api/pdf/view?id=1")
        );
        assert_eq!(
            api::web_lens_url(base, "https://x.dev/a").as_deref(),
            Some("https://x.dev/a")
        );
        assert_eq!(api::web_lens_url(base, "//evil.dev/a"), None);
        assert_eq!(api::web_lens_url(base, "file:///etc/passwd"), None);
        assert_eq!(api::web_lens_url(base, "javascript:alert(1)"), None);
    }
}
