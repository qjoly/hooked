//! The web view of the Artifacts lens: one WKWebView laid over the main window, where the lens's
//! page sits. Rune draws on a GPU surface and has no web view of its own; a claude.ai artifact needs
//! a real browser, and WebKit's default store keeps its cookies across launches, so signing in to
//! claude.ai there is done once.
//!
//! A native view covers whatever Rune draws at the same place, menus and dialogs included: the
//! caller hides it while one is open. Off macOS there is no view: `sync` and `reload` do nothing,
//! `snapshot` answers `None`, and the lens offers the browser instead (`available`).

/// Whether the lens can show pages in place.
pub fn available() -> bool {
    cfg!(target_os = "macos")
}

#[cfg(target_os = "macos")]
pub use mac::{reload, snapshot, sync};

#[cfg(not(target_os = "macos"))]
pub fn sync(_target: Option<(&str, [f32; 4])>) {}

#[cfg(not(target_os = "macos"))]
pub fn reload() {}

#[cfg(not(target_os = "macos"))]
pub fn snapshot(done: impl FnOnce(Option<Vec<u8>>) + 'static) {
    done(None)
}

#[cfg(target_os = "macos")]
mod mac {
    use std::cell::{Cell, RefCell};

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::{MainThreadMarker, msg_send};
    use objc2_app_kit::{NSApplication, NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{
        NSDictionary, NSError, NSPoint, NSRect, NSSize, NSString, NSURL, NSURLRequest,
    };
    use objc2_web_kit::{WKWebView, WKWebViewConfiguration};

    struct Native {
        view: Retained<WKWebView>,
        url: Option<String>,
        frame: [f32; 4],
    }

    thread_local! {
        // AppKit views live on the main thread, which is where Rune runs `poll` and the handlers.
        static NATIVE: RefCell<Option<Native>> = const { RefCell::new(None) };
    }

    fn create(mtm: MainThreadMarker) -> Option<Native> {
        let app = NSApplication::sharedApplication(mtm);
        let window = app.mainWindow().or_else(|| app.keyWindow())?;
        let content = window.contentView()?;
        // SAFETY: plain WebKit object creation on the main thread; the configuration is copied by
        // the initializer.
        let view = unsafe {
            let config = WKWebViewConfiguration::new(mtm);
            WKWebView::initWithFrame_configuration(mtm.alloc(), NSRect::ZERO, &config)
        };
        view.setHidden(true);
        content.addSubview(&view);
        // Rune lifts its Metal layer to zPosition 1 when the window uses system materials, and
        // siblings composite by zPosition first: the page would be drawn under the app.
        // SAFETY: a CALayer property set on the main thread; a WKWebView is always layer-backed.
        unsafe {
            let layer: *mut AnyObject = msg_send![&*view, layer];
            if let Some(layer) = layer.as_ref() {
                let _: () = msg_send![layer, setZPosition: 10.0f64];
            }
        }
        Some(Native {
            view,
            url: None,
            frame: [0.0; 4],
        })
    }

    fn load(view: &WKWebView, url: &str) {
        let Some(url) = NSURL::URLWithString(&NSString::from_str(url)) else {
            return;
        };
        // SAFETY: a plain navigation request on the main thread.
        unsafe { view.loadRequest(&NSURLRequest::requestWithURL(&url)) };
    }

    fn hide(view: &WKWebView) {
        if view.isHidden() {
            return;
        }
        // A clicked web view keeps the keyboard: hand it back to the window's own view, or the
        // app's shortcuts would stop reaching Rune while the page is out of sight.
        if let Some(window) = view.window()
            && let Some(content) = window.contentView()
        {
            window.makeFirstResponder(Some(&content));
        }
        view.setHidden(true);
    }

    /// Shows `url` over `frame` (window points, from the top left, like Rune's layout and the
    /// window's flipped content view), or hides the view with `None`.
    pub fn sync(target: Option<(&str, [f32; 4])>) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        NATIVE.with_borrow_mut(|slot| {
            // The window it lived in is gone: the next one gets a view of its own.
            if slot.as_ref().is_some_and(|n| n.view.window().is_none()) {
                *slot = None;
            }
            let Some((url, frame)) = target else {
                if let Some(n) = slot.as_ref() {
                    hide(&n.view);
                }
                return;
            };
            if slot.is_none() {
                *slot = create(mtm);
            }
            let Some(n) = slot.as_mut() else {
                return;
            };
            if n.frame != frame {
                let [x, y, w, h] = frame.map(f64::from);
                n.view
                    .setFrame(NSRect::new(NSPoint::new(x, y), NSSize::new(w, h)));
                n.frame = frame;
            }
            if n.url.as_deref() != Some(url) {
                load(&n.view, url);
                n.url = Some(url.to_string());
            }
            if n.view.isHidden() {
                n.view.setHidden(false);
            }
        });
    }

    pub fn reload() {
        NATIVE.with_borrow(|slot| {
            if let Some(n) = slot {
                // SAFETY: reloads the current page on the main thread.
                unsafe { n.view.reload() };
            }
        });
    }

    fn png_of(image: &NSImage) -> Option<Vec<u8>> {
        let tiff = image.TIFFRepresentation()?;
        let rep = NSBitmapImageRep::imageRepWithData(&tiff)?;
        // SAFETY: an empty property dictionary is a valid one.
        let png = unsafe {
            rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new())
        }?;
        Some(png.to_vec())
    }

    /// The visible part of the page as a PNG, handed to `done` on the main thread once WebKit has
    /// drawn it; `None` while no page is shown or when the capture fails.
    pub fn snapshot(done: impl FnOnce(Option<Vec<u8>>) + 'static) {
        let shown = NATIVE.with_borrow(|slot| {
            slot.as_ref()
                .filter(|n| !n.view.isHidden())
                .map(|n| n.view.clone())
        });
        let Some(view) = shown else {
            return done(None);
        };
        // WebKit takes a block it may call once; `done` is consumed on that call.
        let done = Cell::new(Some(done));
        let block = RcBlock::new(move |image: *mut NSImage, _error: *mut NSError| {
            // SAFETY: WebKit passes a valid image, or null along with an error.
            let png = unsafe { image.as_ref() }.and_then(png_of);
            if let Some(done) = done.take() {
                done(png);
            }
        });
        // SAFETY: a nil configuration captures the visible bounds.
        unsafe { view.takeSnapshotWithConfiguration_completionHandler(None, &block) };
    }
}
