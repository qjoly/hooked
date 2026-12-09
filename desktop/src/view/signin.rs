//! The web build's sign-in screen: shown instead of the dashboard while the service refuses this
//! browser (401 with `X-Hooked-Auth`). In `login` mode it takes the owner's password for a session
//! cookie (`Hooked::sign_in`, which reloads the page); in `tokens` mode a browser cannot sign in.

use rune::{El, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, TextInput};

use crate::app::Hooked;

pub fn view(s: &Hooked, k: &Kit, mode: &str) -> El {
    let a = &s.pages.access;
    let mut panel = col()
        .key("signin")
        .w(360.0)
        .padding(28.0)
        .gap(14.0)
        .radius(k.radius.lg)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_weak)
        .child(
            row()
                .gap(10.0)
                .center_y()
                .children(s.logo.as_ref().map(|(_, imgs)| hooked_ui::logo::mark(imgs, k.dark)))
                .child(text("hooked").font(k.ty.ui_medium).color(k.c.text_base)),
        );
    if mode == "tokens" {
        panel = panel.child(
            text("This hooked only accepts device tokens: a browser cannot sign in. Use the desktop or mobile app with a token, or switch authentication back to Login on the server (auth in ~/.claude/hooked/settings.json).")
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .wrap(),
        );
    } else {
        panel = panel
            .child(
                text("Sign in with this hooked's password.")
                    .font(k.ty.text_small)
                    .color(k.c.text_muted)
                    .wrap(),
            )
            .child(
                TextInput::new(&a.signin)
                    .secure()
                    .width(None)
                    .placeholder("Password")
                    .invalid(!a.signin_msg.is_empty())
                    .on_edit(|s: &mut Hooked| &mut s.pages.access.signin)
                    .on_submit(|s: &mut Hooked, _| s.sign_in())
                    .build(k)
                    .key("signin-pw"),
            )
            .children((!a.signin_msg.is_empty()).then(|| {
                text(a.signin_msg.clone())
                    .font(k.ty.text_small)
                    .color(k.c.danger.fg)
                    .wrap()
            }))
            .child(
                row().w_full().child(el().grow(1.0)).child(
                    Button::new(if a.busy { "Signing in…" } else { "Sign in" })
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Regular)
                        .disabled(a.busy || a.signin.text.is_empty())
                        .on_press(|s: &mut Hooked| s.sign_in())
                        .build(k)
                        .key("signin-go"),
                ),
            );
    }
    col()
        .key("signin-screen")
        .w_full()
        .h_full()
        .center()
        .fill(k.c.bg_deep)
        .child(panel)
}
