//! An extension's web lens (`crate::web_lens`): a bar to pick one of the session's items, over an
//! empty body the native web view (`webview.rs`) is laid on. Without a web view (the web app,
//! Windows, Linux), the page opens in the browser instead.
use rune::{El, col, el, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Menu, MenuItem,
};

use super::glyph;
use super::lenses::{bar, empty};
use crate::api::WebLensItem;
use crate::app::{Hooked, Popup};
use crate::extensions::intern;
use crate::icons;

pub fn view(s: &Hooked, ext: &'static str, k: &Kit, layer: &mut Vec<El>) -> El {
    let key = |part: &str| intern(&format!("web-lens-{ext}-{part}"));
    let Some(current) = s.selected_web_lens_item(ext) else {
        return col().key(key("root")).w_full().h_full().child(empty(
            k,
            key("empty"),
            "Nothing to show in this session yet.",
        ));
    };
    col()
        .key(key("root"))
        .w_full()
        .h_full()
        .child(page_bar(s, ext, current, k, layer))
        .child(
            col()
                .key(key("page"))
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .on_layout_tx(move |s: &mut Hooked, r, _| s.web_lens_frame(ext, r))
                .child(page_placeholder(current, k)),
        )
}

fn page_bar(
    s: &Hooked,
    ext: &'static str,
    current: &WebLensItem,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let spec = s.web_lens_spec(ext);
    let icon = spec.as_ref().map_or(&icons::PLUG, |l| l.icon);
    let items = s.web_lens_items(ext);
    let mut b =
        bar(k, intern(&format!("web-lens-{ext}-bar"))).child(glyph(icon, 14.0, k.c.icon_muted));
    b = if items.len() > 1 {
        b.child(picker(s, ext, items, current, k, layer))
    } else {
        b.child(
            text(current.name.clone())
                .font(k.ty.ui_medium)
                .color(k.c.text_base)
                .truncate()
                .shrink(),
        )
    };
    b = b.child(el().grow(1.0));
    if let Some(detail) = current.detail.as_ref().filter(|d| !d.is_empty()) {
        b = b.child(
            text(detail.clone())
                .font(k.ty.ui_medium)
                .color(k.c.text_muted)
                .truncate()
                .shrink(),
        );
    }
    b.child(open_in_browser(current, k))
}

/// The pick among the session's items, newest first.
fn picker(
    s: &Hooked,
    ext: &'static str,
    items: &[WebLensItem],
    current: &WebLensItem,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let open = s.popup == Some(Popup::WebLens(ext));
    let trigger = Button::new(format!("{}  ·  {}", current.name, items.len()))
        .variant(ButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .expanded(open)
        .help("Pick another one of this session")
        .on_press(move |s: &mut Hooked| {
            s.popup = if open {
                None
            } else {
                Some(Popup::WebLens(ext))
            }
        })
        .build(k)
        .key(intern(&format!("web-lens-{ext}-pick")));
    let mut m = Menu::new(intern(&format!("web-lens-{ext}-menu")))
        .trigger(trigger)
        .open(open)
        .min_width(320.0)
        .on_close(|s: &mut Hooked| s.popup = None);
    for item in items.iter().rev() {
        let id = item.id.clone();
        let mut entry = MenuItem::new(item.name.clone())
            .checked(item.id == current.id)
            .on_select(move |s: &mut Hooked| s.select_web_lens_item(ext, id.clone()));
        if let Some(detail) = item.detail.as_ref().filter(|d| !d.is_empty()) {
            entry = entry.description(detail.clone());
        }
        m = m.item(entry);
    }
    m.build(k, layer)
}

fn open_in_browser(current: &WebLensItem, k: &Kit) -> El {
    let url = current.url.clone();
    IconButton::new(&icons::GLOBE)
        .variant(IconButtonVariant::GhostMuted)
        .label("Open in the browser")
        .help("Open in the browser")
        .on_press_tx(move |s: &mut Hooked, tx| crate::app::open_link(s, &url, tx))
        .build(k)
}

/// Under the web view, which covers it. Without one, the page opens in the browser.
fn page_placeholder(current: &WebLensItem, k: &Kit) -> El {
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
