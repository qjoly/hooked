//! The Artifacts lens: a bar to pick an artifact and act on it, over an empty body the native web
//! view (`webview.rs`) is laid on. While a zone is being commented on, the body shows the frozen
//! page instead, where a drag picks the zone, and the bar takes the comment.
use rune::{Cursor, El, col, el, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Menu, MenuItem,
    Spinner, TextInput,
};

use super::glyph;
use super::lenses::{bar, empty};
use crate::api::ArtifactLink;
use crate::app::{Hooked, Popup};
use crate::artifacts::Zone;
use crate::icons;

fn short_url(url: &str) -> &str {
    url.strip_prefix("https://").unwrap_or(url)
}

fn name(a: &ArtifactLink) -> String {
    a.title
        .clone()
        .unwrap_or_else(|| short_url(&a.url).to_string())
}

pub fn view(s: &Hooked, k: &Kit, layer: &mut Vec<El>) -> El {
    let Some(current) = s.selected_artifact() else {
        return col().key("artifacts").w_full().h_full().child(empty(
            k,
            "artifacts-empty",
            "No artifact in this session yet.",
        ));
    };
    let zone = s.artifacts.zone.as_ref();
    let top = match zone {
        Some(z) => zone_bar(z, k),
        None => page_bar(s, current, k, layer),
    };
    let body = match zone.and_then(|z| Some((z, &z.shot.as_ref()?.1))) {
        Some((z, picture)) => zone_picker(z, picture, k),
        None => page_placeholder(current, k),
    };
    col().key("artifacts").w_full().h_full().child(top).child(
        col()
            .key("artifact-page")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .on_layout_tx(|s: &mut Hooked, r, _| s.artifact_frame(r))
            .child(body),
    )
}

fn page_bar(s: &Hooked, current: &ArtifactLink, k: &Kit, layer: &mut Vec<El>) -> El {
    let list = s.session_artifacts();
    let mut b = bar(k, "artifacts-bar").child(glyph(&icons::IMAGE, 14.0, k.c.icon_muted));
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
    b = b.child(el().grow(1.0));
    if crate::webview::available() {
        b = b
            .child(
                Button::new("Comment a zone")
                    .icon(&icons::PENCIL)
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Small)
                    .help(
                        "Freeze the page, drag over a zone and send it to Claude with your comment",
                    )
                    .on_press(|s: &mut Hooked| s.comment_zone())
                    .build(k),
            )
            .child(
                IconButton::new(&icons::REFRESH)
                    .variant(IconButtonVariant::GhostMuted)
                    .label("Reload")
                    .help("Reload the page")
                    .on_press(|_: &mut Hooked| crate::webview::reload())
                    .build(k),
            );
    }
    b.child(open_in_browser(current, k))
}

/// The pick among the session's artifacts, newest first.
fn picker(
    s: &Hooked,
    list: &[ArtifactLink],
    current: &ArtifactLink,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let open = s.popup == Some(Popup::Artifacts);
    let trigger = Button::new(format!("{}  ·  {} artifacts", name(current), list.len()))
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .expanded(open)
        .help("Pick an artifact of this session")
        .on_press(move |s: &mut Hooked| s.popup = if open { None } else { Some(Popup::Artifacts) })
        .build(k)
        .key("artifacts-pick");
    let mut m = Menu::new("artifacts-menu")
        .trigger(trigger)
        .open(open)
        .min_width(320.0)
        .on_close(|s: &mut Hooked| s.popup = None);
    for a in list.iter().rev() {
        let url = a.url.clone();
        let mut item = MenuItem::new(name(a))
            .checked(a.url == current.url)
            .on_select(move |s: &mut Hooked| s.select_artifact(url.clone()));
        if a.title.is_some() {
            item = item.description(short_url(&a.url).to_string());
        }
        m = m.item(item);
    }
    m.build(k, layer)
}

fn open_in_browser(current: &ArtifactLink, k: &Kit) -> El {
    let url = current.url.clone();
    IconButton::new(&icons::GLOBE)
        .variant(IconButtonVariant::GhostMuted)
        .label("Open in the browser")
        .help("Open in the browser")
        .on_press_tx(move |s: &mut Hooked, tx| crate::app::open_link(s, &url, tx))
        .build(k)
}

/// Under the web view, which covers it. Without one, the page opens in the browser.
fn page_placeholder(current: &ArtifactLink, k: &Kit) -> El {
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

fn zone_bar(z: &Zone, k: &Kit) -> El {
    let b = bar(k, "zone-bar").child(glyph(&icons::PENCIL, 14.0, k.c.icon_muted));
    if z.shot.is_none() {
        return b.child(Spinner::new().build(k)).child(
            text("Freezing the page…")
                .font(k.ty.ui_medium)
                .color(k.c.text_muted),
        );
    }
    let placeholder = if z.rect.is_none() {
        "Drag over the page to pick a zone, then say what to change"
    } else {
        "What should change in this zone? Enter sends"
    };
    let input = TextInput::new(&z.comment)
        .width(None)
        .placeholder(placeholder)
        .on_edit(|s: &mut Hooked| &mut s.artifacts.zone.as_mut().expect("zone").comment)
        .on_submit(|s: &mut Hooked, _| s.send_zone())
        .on_key(|s: &mut Hooked, ev: &rune::KeyEvent, _| {
            if ev.key == rune::Key::Escape {
                s.cancel_zone();
                return true;
            }
            false
        })
        .build(k)
        .key("zone-comment")
        .grow(1.0)
        .min_w(0.0);
    b.child(input)
        .child(
            Button::new("Send")
                .variant(if z.sending {
                    ButtonVariant::Loading
                } else {
                    ButtonVariant::Submit
                })
                .control_size(ControlSize::Small)
                .disabled(z.rect.is_none() || z.sending)
                .help("Send the zone and your comment to Claude")
                .on_press(|s: &mut Hooked| s.send_zone())
                .build(k),
        )
        .child(
            Button::new("Cancel")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut Hooked| s.cancel_zone())
                .build(k),
        )
}

/// The frozen page at the size it had, and the zone dragged on it.
fn zone_picker(z: &Zone, picture: &rune::Image, k: &Kit) -> El {
    let [w, h] = z.size;
    let mut canvas = row()
        .key("zone-picture")
        .size(w, h)
        .pixels(picture.pixels())
        .cursor(Cursor::Crosshair)
        .on_drag(|s: &mut Hooked, d: &mut rune::Drag, _| s.drag_zone(d));
    if let Some([x, y, zw, zh]) = z.rect {
        canvas = canvas.child(
            el().absolute(x, y)
                .size(zw, zh)
                .fill(k.c.text_accent.alpha(0.12))
                .border(2.0, k.c.text_accent),
        );
    }
    canvas
}
