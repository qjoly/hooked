//! The Artifacts lens (the `artifacts` extension): the claude.ai artifacts, slides and designs a
//! session produced, shown in place in a native web view (`webview.rs`). A new artifact opens the
//! tab by itself. "Comment a zone" freezes the page into a picture, a drag picks a zone of it, and
//! the zone goes to Claude as a screenshot with the comment typed for it.
use std::sync::Arc;

use rune::{Phase, TextEdit};

use crate::api::{self, ArtifactLink};
use crate::app::{Hooked, Lens, Page};

/// A drag shorter than this, in points, is a click: no zone.
const MIN_ZONE: f32 = 4.0;

#[derive(Default)]
pub struct Artifacts {
    /// The session `list` belongs to.
    pub session: Option<String>,
    pub list: Vec<ArtifactLink>,
    sig: Option<String>,
    loading: bool,
    pub selected: Option<String>,
    /// Where the lens's page sits, in window points: the web view is laid over it.
    pub frame: Option<[f32; 4]>,
    pub zone: Option<Zone>,
}

/// A comment on a zone of the page being written.
pub struct Zone {
    session: String,
    url: String,
    /// The frozen page (PNG) and its picture, once WebKit has drawn it.
    pub shot: Option<(Arc<[u8]>, rune::Image)>,
    /// The page's size when frozen, in points: the picture is shown at that size.
    pub size: [f32; 2],
    /// The zone picked on the picture, in its points.
    pub rect: Option<[f32; 4]>,
    pub comment: TextEdit,
    pub sending: bool,
}

/// The last artifact of `new` that `old` did not have: the one to open.
pub fn newest_new(old: &[ArtifactLink], new: &[ArtifactLink]) -> Option<String> {
    new.iter()
        .rev()
        .find(|a| old.iter().all(|o| o.url != a.url))
        .map(|a| a.url.clone())
}

/// The rectangle a drag from `a` to `b` spans, kept inside an area of `size`.
pub fn zone_between(a: [f32; 2], b: [f32; 2], size: [f32; 2]) -> [f32; 4] {
    let clamp = |p: [f32; 2]| [p[0].clamp(0.0, size[0]), p[1].clamp(0.0, size[1])];
    let (a, b) = (clamp(a), clamp(b));
    let (x, y) = (a[0].min(b[0]), a[1].min(b[1]));
    [x, y, (a[0] - b[0]).abs(), (a[1] - b[1]).abs()]
}

/// The part of `png`, a picture of an area `size` points wide and high, inside `zone` (same
/// points), as a PNG. Its pixels per point are read off its width, Retina or not.
pub fn crop_png(png: &[u8], size: [f32; 2], zone: [f32; 4]) -> Result<Vec<u8>, String> {
    let img = image::load_from_memory_with_format(png, image::ImageFormat::Png)
        .map_err(|e| e.to_string())?;
    let (w, h) = (img.width(), img.height());
    if w == 0 || h == 0 {
        return Err("the capture is empty".into());
    }
    let scale = w as f32 / size[0].max(1.0);
    let px = |v: f32| (v * scale).round().max(0.0) as u32;
    let (x, y) = (px(zone[0]).min(w - 1), px(zone[1]).min(h - 1));
    let (cw, ch) = (px(zone[2]).clamp(1, w - x), px(zone[3]).clamp(1, h - y));
    let mut out = std::io::Cursor::new(Vec::new());
    img.crop_imm(x, y, cw, ch)
        .write_to(&mut out, image::ImageFormat::Png)
        .map_err(|e| e.to_string())?;
    Ok(out.into_inner())
}

/// The reply that carries a zone: the uploaded picture's path first, as the composer sends an
/// attached image, then what it is about and the comment.
pub fn zone_message(image: &str, artifact: &ArtifactLink, comment: &str) -> String {
    let about = match artifact.title.as_deref() {
        Some(t) => format!("“{t}” ({})", artifact.url),
        None => artifact.url.clone(),
    };
    let intro = format!("{image} About this zone of {about}, in the attached screenshot:");
    match comment.trim() {
        "" => intro,
        c => format!("{intro}\n\n{c}"),
    }
}

impl Hooked {
    pub(crate) fn open_session_id(&self) -> Option<&str> {
        (self.page == Page::Session)
            .then_some(self.detail.as_ref())
            .flatten()
            .map(|d| d.session.id.as_str())
    }

    /// The open session's artifacts, oldest first; empty while they belong to another session.
    pub fn session_artifacts(&self) -> &[ArtifactLink] {
        let a = &self.artifacts;
        match (a.session.as_deref(), self.open_session_id()) {
            (Some(s), Some(open)) if s == open => &a.list,
            _ => &[],
        }
    }

    pub fn selected_artifact(&self) -> Option<&ArtifactLink> {
        let url = self.artifacts.selected.as_deref()?;
        self.session_artifacts().iter().find(|a| a.url == url)
    }

    /// Asks the open session's artifacts again each time it moves.
    pub fn poll_artifacts(&mut self) {
        if !self.lens_on(Lens::Artifacts) || self.artifacts.loading {
            return;
        }
        let Some(d) = self.detail.as_ref().filter(|_| self.page == Page::Session) else {
            return;
        };
        let id = d.session.id.clone();
        let sig = format!("{id}|{}", d.session.last_activity.as_deref().unwrap_or(""));
        if self.artifacts.sig.as_deref() == Some(sig.as_str()) {
            return;
        }
        self.artifacts.loading = true;
        let ask = id.clone();
        self.spawn(
            move || api::artifacts(&ask),
            move |s, r, _| {
                s.artifacts.loading = false;
                s.artifacts.sig = Some(sig);
                // A service without the extension answers 404: no list, no tab, nothing to say.
                if let Ok(list) = r {
                    s.artifacts_loaded(id, list);
                }
            },
        );
    }

    fn artifacts_loaded(&mut self, session: String, list: Vec<ArtifactLink>) {
        let a = &mut self.artifacts;
        // Only an artifact that appears while the session is open opens the tab: opening a
        // session that already has some just shows the tab.
        let fresh = if a.session.as_deref() == Some(session.as_str()) {
            newest_new(&a.list, &list)
        } else {
            a.selected = None;
            None
        };
        if fresh.is_some() {
            a.selected = fresh.clone();
        } else if !a
            .selected
            .as_ref()
            .is_some_and(|u| list.iter().any(|x| &x.url == u))
        {
            a.selected = list.last().map(|x| x.url.clone());
        }
        a.session = Some(session);
        a.list = list;
        if self.open_session_id() != self.artifacts.session.as_deref() {
            return;
        }
        if fresh.is_some() {
            self.lens = Lens::Artifacts;
        } else if self.lens == Lens::Artifacts && self.artifacts.list.is_empty() {
            // The tab stayed open on a session that has none: there is no tab to show.
            self.lens = Lens::Converse;
        }
    }

    pub fn select_artifact(&mut self, url: String) {
        self.popup = None;
        self.artifacts.zone = None;
        self.artifacts.selected = Some(url);
    }

    /// Something Rune draws over the window is open: the web view would cover it.
    pub(crate) fn overlay_open(&self) -> bool {
        self.popup.is_some()
            || self.palette_open
            || self.picker.is_some()
            || self.row_menu.is_some()
            || self.folder_menu.is_some()
            || self.snooze_menu.is_some()
            || self.run_win.is_some()
            || self.query_win.is_some()
            || self.panel_win.is_some()
            || self.dnd.is_some()
    }

    /// Lays the web view over the active artifacts lens, or hides it. Called on every poll, since
    /// anything may have hidden the lens since the last one.
    pub fn sync_webview(&self) {
        let target = match self.lens {
            Lens::UniversalArtifacts => self.universal_webview_target(),
            Lens::Ext(ext) => self.web_lens_target(ext),
            _ => {
                let shown = self.page == Page::Session
                    && self.lens == Lens::Artifacts
                    && self.lens_on(Lens::Artifacts)
                    && !self.overlay_open()
                    // Visible until the frozen picture replaces it: WebKit draws the capture from it.
                    && self.artifacts.zone.as_ref().is_none_or(|z| z.shot.is_none());
                shown
                    .then(|| {
                        Some((
                            self.selected_artifact()?.url.as_str(),
                            self.artifacts.frame?,
                        ))
                    })
                    .flatten()
            }
        };
        crate::webview::sync(target);
    }

    pub fn artifact_frame(&mut self, frame: [f32; 4]) {
        if self.artifacts.frame != Some(frame) {
            self.artifacts.frame = Some(frame);
            self.sync_webview();
        }
    }

    /// Freezes the page into a picture to pick a zone on.
    pub fn comment_zone(&mut self) {
        let (Some(session), Some(url), Some(frame), Some(h)) = (
            self.open_session_id().map(str::to_string),
            self.artifacts.selected.clone(),
            self.artifacts.frame,
            self.handle.clone(),
        ) else {
            return;
        };
        self.artifacts.zone = Some(Zone {
            session,
            url,
            shot: None,
            size: [frame[2], frame[3]],
            rect: None,
            comment: TextEdit::new(""),
            sending: false,
        });
        crate::webview::snapshot(move |png| h.update(move |s, _| s.zone_shot(png)));
    }

    fn zone_shot(&mut self, png: Option<Vec<u8>>) {
        if self.artifacts.zone.is_none() {
            return;
        }
        let shot = match (png, self.images.as_ref()) {
            (Some(png), Some(cache)) => {
                let png: Arc<[u8]> = png.into();
                let picture = cache.load(png.clone());
                Some((png, picture))
            }
            _ => None,
        };
        let Some(shot) = shot else {
            self.artifacts.zone = None;
            self.flash("✗ Could not capture the page", true);
            return;
        };
        if let Some(z) = self.artifacts.zone.as_mut() {
            z.shot = Some(shot);
            z.comment.focused = true;
        }
    }

    pub fn drag_zone(&mut self, d: &rune::Drag) {
        let Some(z) = self.artifacts.zone.as_mut().filter(|z| z.shot.is_some()) else {
            return;
        };
        if d.cancelled() {
            z.rect = None;
            return;
        }
        let rect = zone_between([d.start_x, d.start_y], [d.x, d.y], z.size);
        let big_enough = rect[2] >= MIN_ZONE && rect[3] >= MIN_ZONE;
        z.rect = (big_enough || d.phase != Phase::Up).then_some(rect);
    }

    pub fn cancel_zone(&mut self) {
        self.artifacts.zone = None;
    }

    /// Crops the zone, uploads it like a pasted image and sends it with the comment.
    pub fn send_zone(&mut self) {
        let Some(z) = self.artifacts.zone.as_ref().filter(|z| !z.sending) else {
            return;
        };
        let (Some((png, _)), Some(rect)) = (z.shot.as_ref(), z.rect) else {
            self.flash("Drag over the page to pick a zone first", true);
            return;
        };
        let session = z.session.clone();
        if self.open_session_id() != Some(session.as_str()) {
            self.artifacts.zone = None;
            return;
        }
        let artifact = self
            .artifacts
            .list
            .iter()
            .find(|a| a.url == z.url)
            .cloned()
            .unwrap_or_else(|| ArtifactLink {
                url: z.url.clone(),
                title: None,
            });
        let (png, size, comment) = (png.clone(), z.size, z.comment.text.clone());
        // The picture has to land on the machine whose Claude will read it.
        let remote = self
            .detail
            .as_ref()
            .filter(|d| d.session.remote.is_some())
            .map(|d| d.session.id.clone());
        if let Some(z) = self.artifacts.zone.as_mut() {
            z.sending = true;
        }
        self.spawn(
            move || {
                let zone = crop_png(&png, size, rect)?;
                api::upload_image("image/png", &zone, remote.as_deref(), None)
            },
            move |s, r, _| match r {
                Ok(path) if s.open_session_id() == Some(session.as_str()) => {
                    s.artifacts.zone = None;
                    s.send_prompt(zone_message(&path, &artifact, &comment));
                }
                Ok(_) => s.artifacts.zone = None,
                Err(e) => {
                    if let Some(z) = s.artifacts.zone.as_mut() {
                        z.sending = false;
                    }
                    s.flash(format!("✗ Zone not sent: {e}"), true);
                }
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(url: &str, title: Option<&str>) -> ArtifactLink {
        ArtifactLink {
            url: url.into(),
            title: title.map(str::to_string),
        }
    }

    #[test]
    fn the_artifact_to_open_is_the_newest_unseen_one() {
        let old = [link("a", None), link("b", None)];
        assert_eq!(newest_new(&old, &[link("a", None), link("b", None)]), None);
        let new = [
            link("a", None),
            link("b", None),
            link("c", None),
            link("d", None),
        ];
        assert_eq!(newest_new(&old, &new).as_deref(), Some("d"));
        assert_eq!(newest_new(&[], &[link("a", None)]).as_deref(), Some("a"));
    }

    #[test]
    fn a_zone_spans_the_drag_whichever_way_and_stays_on_the_picture() {
        assert_eq!(
            zone_between([10.0, 20.0], [40.0, 60.0], [100.0, 100.0]),
            [10.0, 20.0, 30.0, 40.0]
        );
        assert_eq!(
            zone_between([40.0, 60.0], [10.0, 20.0], [100.0, 100.0]),
            [10.0, 20.0, 30.0, 40.0]
        );
        assert_eq!(
            zone_between([90.0, 90.0], [150.0, -5.0], [100.0, 100.0]),
            [90.0, 0.0, 10.0, 90.0]
        );
    }

    fn png(w: u32, h: u32) -> Vec<u8> {
        let img = image::RgbaImage::from_fn(w, h, |x, y| image::Rgba([x as u8, y as u8, 0, 255]));
        let mut out = std::io::Cursor::new(Vec::new());
        img.write_to(&mut out, image::ImageFormat::Png).unwrap();
        out.into_inner()
    }

    #[test]
    fn a_zone_is_cut_in_the_picture_s_pixels() {
        // A Retina picture: 2 pixels per point.
        let cut = crop_png(&png(200, 100), [100.0, 50.0], [10.0, 5.0, 20.0, 10.0]).unwrap();
        let img = image::load_from_memory(&cut).unwrap().to_rgba8();
        assert_eq!(img.dimensions(), (40, 20));
        assert_eq!(img.get_pixel(0, 0).0, [20, 10, 0, 255]);
    }

    #[test]
    fn a_zone_past_the_edge_is_cut_at_the_edge() {
        let cut = crop_png(&png(100, 50), [100.0, 50.0], [90.0, 40.0, 30.0, 30.0]).unwrap();
        let img = image::load_from_memory(&cut).unwrap();
        assert_eq!((img.width(), img.height()), (10, 10));
    }

    #[test]
    fn the_reply_names_the_artifact_and_carries_the_comment() {
        let deck = link("https://claude.ai/artifact/abc", Some("Deck Q4"));
        assert_eq!(
            zone_message("/tmp/images/z.png", &deck, "  Agrandis ce titre "),
            "/tmp/images/z.png About this zone of “Deck Q4” (https://claude.ai/artifact/abc), in the attached screenshot:\n\nAgrandis ce titre"
        );
        let bare = link("https://claude.ai/artifact/abc", None);
        assert_eq!(
            zone_message("/tmp/images/z.png", &bare, ""),
            "/tmp/images/z.png About this zone of https://claude.ai/artifact/abc, in the attached screenshot:"
        );
    }
}
