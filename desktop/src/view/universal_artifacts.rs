//! The Universal Artifacts lens (the `universal-artifacts` extension): a bar to pick one of the
//! session's artifacts, over an empty body the native web view (`webview.rs`) is laid on. The web
//! app has no web view: the page opens in the browser instead.
use rune::{El, col, el, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Menu, MenuItem,
};

use super::glyph;
use super::lenses::{bar, empty};
use crate::api::UniversalArtifact;
use crate::app::{Hooked, Popup};
use crate::icons;

fn name(a: &UniversalArtifact) -> String {
    if a.name.is_empty() { a.slug.clone() } else { a.name.clone() }
}

fn short_url(url: &str) -> &str {
    url.strip_prefix("http://").unwrap_or(url)
}

pub fn view(s: &Hooked, k: &Kit, layer: &mut Vec<El>) -> El {
    let Some(current) = s.selected_universal_artifact() else {
        return col().key("universal-artifacts").w_full().h_full().child(empty(
            k,
            "universal-artifacts-empty",
            "No universal artifact in this session yet.",
        ));
    };
    col()
        .key("universal-artifacts")
        .w_full()
        .h_full()
        .child(page_bar(s, current, k, layer))
        .child(
            col()
                .key("universal-artifact-page")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .on_layout_tx(|s: &mut Hooked, r, _| s.universal_artifact_frame(r))
                .child(page_placeholder(current, k)),
        )
}

fn page_bar(s: &Hooked, current: &UniversalArtifact, k: &Kit, layer: &mut Vec<El>) -> El {
    let list = s.session_universal_artifacts();
    let mut b = bar(k, "universal-artifacts-bar").child(glyph(&icons::SPARKLE, 14.0, k.c.icon_muted));
    b = if list.len() > 1 {
        b.child(picker(s, list, current, k, layer))
    } else {
        b.child(
            text(name(current))
                .font(k.ty.ui_medium)
                .color(k.c.text_base)
                .truncate()
                .shrink(),
        )
    };
    b = b.child(el().grow(1.0)).child(
        text(format!("· {}", current.kind))
            .font(k.ty.ui_medium)
            .color(k.c.text_muted),
    );
    b.child(open_in_browser(current, k))
}

/// The pick among the session's universal artifacts, newest first.
fn picker(
    s: &Hooked,
    list: &[UniversalArtifact],
    current: &UniversalArtifact,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let open = s.popup == Some(Popup::UniversalArtifacts);
    let trigger = Button::new(format!("{}  ·  {} artifacts", name(current), list.len()))
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .expanded(open)
        .help("Pick an artifact of this session")
        .on_press(move |s: &mut Hooked| {
            s.popup = if open {
                None
            } else {
                Some(Popup::UniversalArtifacts)
            }
        })
        .build(k)
        .key("universal-artifacts-pick");
    let mut m = Menu::new("universal-artifacts-menu")
        .trigger(trigger)
        .open(open)
        .min_width(320.0)
        .on_close(|s: &mut Hooked| s.popup = None);
    for a in list.iter().rev() {
        let slug = a.slug.clone();
        let item = MenuItem::new(name(a))
            .checked(a.slug == current.slug)
            .description(format!("{} · {}", a.kind, short_url(&a.url)))
            .on_select(move |s: &mut Hooked| s.select_universal_artifact(slug.clone()));
        m = m.item(item);
    }
    m.build(k, layer)
}

fn open_in_browser(current: &UniversalArtifact, k: &Kit) -> El {
    let url = current.url.clone();
    IconButton::new(&icons::GLOBE)
        .variant(IconButtonVariant::GhostMuted)
        .label("Open in the browser")
        .help("Open the artifact in the browser")
        .on_press_tx(move |s: &mut Hooked, tx| crate::app::open_link(s, &url, tx))
        .build(k)
}

/// Under the web view, which covers it. Without one, the page opens in the browser.
fn page_placeholder(current: &UniversalArtifact, k: &Kit) -> El {
    let body = col().w_full().h_full();
    if crate::webview::available() {
        return body;
    }
    body.center()
        .gap(12.0)
        .child(
            text("Pages open in place in the macOS app only.")
                .font(k.ty.body)
                .color(k.c.text_faint),
        )
        .child(open_in_browser(current, k))
}
