//! Settings → Access: who may use the hooked service this app talks to (`server/auth.js`). The
//! authentication mode (off, login, tokens), the owner's password, device tokens and one-time
//! pairing codes, through `/api/auth/*`. The card shows while the service has the `accessControl`
//! feature flag on, or authentication on whatever the flag.
//!
//! The web build signs in here too: a service in `login` mode answers the API with 401 and
//! `X-Hooked-Auth: login` until the browser holds a session cookie, and the app then shows the
//! sign-in screen (`view::signin`) instead of the dashboard. Signing in or out reloads the page.

use rune::TextEdit;
use serde_json::{Value, json};

use crate::api;
use crate::app::Hooked;

/// The state of the card and of the sign-in screen.
pub struct Access {
    /// `GET /api/auth/session`: `{ auth, hasPassword, principal, canManage }`.
    pub info: Option<Value>,
    pub tokens: Vec<Value>,
    pub codes: Vec<Value>,
    pub pw_current: TextEdit,
    pub pw_new: TextEdit,
    pub tok_name: TextEdit,
    pub tok_drive: bool,
    /// The token just created, in clear: (name, token). Shown until dismissed, never again.
    pub tok_fresh: Option<(String, String)>,
    pub pair_name: TextEdit,
    pub pair_drive: bool,
    /// The pairing code just created: `{ name, code, link, expiresAt }`.
    pub pair_fresh: Option<Value>,
    /// What the last action said ("✓ …" or "✗ …").
    pub msg: String,
    /// A two-step action waiting for its second click: `mode:tokens`, `revoke:<id>`.
    pub armed: Option<String>,
    pub busy: bool,
    /// The sign-in screen's password and what it said.
    pub signin: TextEdit,
    pub signin_msg: String,
}

impl Default for Access {
    fn default() -> Self {
        Access {
            info: None,
            tokens: Vec::new(),
            codes: Vec::new(),
            pw_current: TextEdit::new("").secure(),
            pw_new: TextEdit::new("").secure(),
            tok_name: TextEdit::new(""),
            tok_drive: false,
            tok_fresh: None,
            pair_name: TextEdit::new(""),
            pair_drive: true,
            pair_fresh: None,
            msg: String::new(),
            armed: None,
            busy: false,
            signin: TextEdit::new("").secure(),
            signin_msg: String::new(),
        }
    }
}

/// Whether the service shows Settings → Access: the flag, or authentication already on.
pub fn access_on(settings: &Value) -> bool {
    settings["featureFlags"]["accessControl"].as_bool() == Some(true)
        || settings["auth"].as_str().is_some_and(|m| m != "off")
}

/// Why a mode cannot be picked yet, or `None`. The server refuses the same switches: `login`
/// without a password, `tokens` without a token, since both would lock the owner out.
pub fn mode_blocked(mode: &str, has_password: bool, tokens: usize) -> Option<&'static str> {
    match mode {
        "login" if !has_password => Some("Set a password first"),
        "tokens" if tokens == 0 => Some("Create a device token first"),
        _ => None,
    }
}

/// The error a refused call explains in its body, else a generic one.
fn said(v: &Value) -> String {
    v["error"].as_str().unwrap_or("failed").to_string()
}

fn ok(v: &Value) -> bool {
    v["ok"] == true
}

/// "read, drive" from a `scopes` array.
pub fn scopes(v: &Value) -> String {
    v["scopes"]
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "))
        .unwrap_or_default()
}

impl Hooked {
    pub fn load_access(&mut self) {
        self.spawn(
            || {
                let info = api::get("/api/auth/session").ok();
                let manage = info.as_ref().is_some_and(|i| i["canManage"] == true);
                let list = |path: &str, key: &str| -> Vec<Value> {
                    api::get(path)
                        .ok()
                        .and_then(|v| v[key].as_array().cloned())
                        .unwrap_or_default()
                };
                let tokens = if manage { list("/api/auth/tokens", "tokens") } else { Vec::new() };
                let codes = if manage { list("/api/auth/pair-codes", "codes") } else { Vec::new() };
                (info, tokens, codes)
            },
            |s, (info, tokens, codes), _| {
                let a = &mut s.pages.access;
                a.info = info;
                a.tokens = tokens;
                a.codes = codes;
            },
        );
    }

    fn access_done(&mut self, r: Result<Value, String>, ok_msg: &str) -> Option<Value> {
        let a = &mut self.pages.access;
        a.busy = false;
        match r {
            Ok(v) if ok(&v) => {
                a.msg = ok_msg.to_string();
                Some(v)
            }
            Ok(v) => {
                a.msg = format!("✗ {}", said(&v));
                None
            }
            Err(e) => {
                a.msg = format!("✗ {e}");
                None
            }
        }
    }

    pub fn access_set_mode(&mut self, mode: &'static str) {
        let current = self.setting("auth").as_str().unwrap_or("off").to_string();
        if mode == current {
            return;
        }
        // Tokens mode shuts the browser out, and this app too unless it holds a token: ask twice.
        let key = format!("mode:{mode}");
        if mode == "tokens" && self.pages.access.armed.as_deref() != Some(key.as_str()) {
            self.pages.access.armed = Some(key);
            self.pages.access.msg = if cfg!(target_arch = "wasm32") {
                "In tokens mode the API only accepts device tokens: this browser loses access to the dashboard. Click Tokens again to switch.".into()
            } else {
                "In tokens mode the API only accepts device tokens: this app keeps access only with one (Settings → This app → Server). Click Tokens again to switch.".into()
            };
            return;
        }
        self.pages.access.armed = None;
        self.spawn(
            move || api::post_any("/api/settings", json!({ "auth": mode })),
            move |s, r, _| {
                if s.access_done(r, "").is_some() {
                    if let Some(v) = s.pages.settings.as_mut() {
                        v["auth"] = json!(mode);
                    }
                    #[cfg(target_arch = "wasm32")]
                    if mode == "tokens" {
                        crate::web::reload();
                    }
                }
                s.load_access();
            },
        );
    }

    pub fn access_save_password(&mut self) {
        let a = &mut self.pages.access;
        let password = a.pw_new.text.clone();
        let current = Some(a.pw_current.text.clone()).filter(|c| !c.is_empty());
        let had = a.info.as_ref().is_some_and(|i| i["hasPassword"] == true);
        a.busy = true;
        self.spawn(
            move || {
                api::post_any(
                    "/api/auth/password",
                    json!({ "password": password, "current": current }),
                )
            },
            move |s, r, _| {
                let msg = if had {
                    "✓ Password saved: other browsers are signed out"
                } else {
                    "✓ Password saved"
                };
                if s.access_done(r, msg).is_some() {
                    s.pages.access.pw_new = TextEdit::new("").secure();
                    s.pages.access.pw_current = TextEdit::new("").secure();
                }
                s.load_access();
            },
        );
    }

    pub fn access_add_token(&mut self) {
        let a = &mut self.pages.access;
        let name = a.tok_name.text.trim().to_string();
        let scopes = if a.tok_drive { json!(["read", "drive"]) } else { json!(["read"]) };
        self.spawn(
            move || api::post_any("/api/auth/tokens", json!({ "name": name, "scopes": scopes })),
            |s, r, _| {
                if let Some(v) = s.access_done(r, "") {
                    let a = &mut s.pages.access;
                    a.tok_fresh = Some((
                        v["name"].as_str().unwrap_or("").to_string(),
                        v["token"].as_str().unwrap_or("").to_string(),
                    ));
                    a.tok_name = TextEdit::new("");
                    a.tok_drive = false;
                }
                s.load_access();
            },
        );
    }

    pub fn access_revoke_token(&mut self, id: String) {
        let key = format!("revoke:{id}");
        if self.pages.access.armed.as_deref() != Some(key.as_str()) {
            self.pages.access.armed = Some(key);
            return;
        }
        self.pages.access.armed = None;
        self.spawn(
            move || api::delete_any(&format!("/api/auth/tokens?id={}", api::enc(&id))),
            |s, r, _| {
                s.access_done(r, "✓ Token revoked");
                s.load_access();
            },
        );
    }

    pub fn access_add_pair_code(&mut self) {
        let a = &mut self.pages.access;
        let name = a.pair_name.text.trim().to_string();
        let scopes = if a.pair_drive { json!(["read", "drive"]) } else { json!(["read"]) };
        self.spawn(
            move || api::post_any("/api/auth/pair-codes", json!({ "name": name, "scopes": scopes })),
            |s, r, _| {
                if let Some(v) = s.access_done(r, "") {
                    s.pages.access.pair_fresh = Some(v);
                    s.pages.access.pair_name = TextEdit::new("");
                }
                s.load_access();
            },
        );
    }

    pub fn access_cancel_pair_code(&mut self, id: String) {
        self.spawn(
            move || api::delete_any(&format!("/api/auth/pair-codes?id={}", api::enc(&id))),
            move |s, r, _| {
                if s.access_done(r, "").is_some() {
                    s.pages.access.pair_fresh = None;
                }
                s.load_access();
            },
        );
    }

    /// Signs this browser out (its cookie): the page starts again on the sign-in screen.
    pub fn access_sign_out(&mut self) {
        self.spawn(
            || api::post_any("/api/auth/logout", json!({})),
            |_s, _r, _| {
                #[cfg(target_arch = "wasm32")]
                crate::web::reload();
                #[cfg(not(target_arch = "wasm32"))]
                _s.load_access();
            },
        );
    }

    /// The web sign-in: the password for a session cookie, then the page again.
    pub fn sign_in(&mut self) {
        let password = self.pages.access.signin.text.clone();
        if password.is_empty() {
            return;
        }
        self.pages.access.busy = true;
        self.pages.access.signin_msg.clear();
        self.spawn(
            move || api::post_any("/api/auth/login", json!({ "password": password })),
            |s, r, _| {
                let a = &mut s.pages.access;
                a.busy = false;
                match r {
                    Ok(v) if ok(&v) => {
                        a.signin = TextEdit::new("").secure();
                        #[cfg(target_arch = "wasm32")]
                        crate::web::reload();
                    }
                    Ok(v) => a.signin_msg = said(&v),
                    Err(e) => a.signin_msg = e,
                }
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_card_shows_with_the_flag_or_once_auth_is_on() {
        assert!(!access_on(&json!({})));
        assert!(!access_on(&json!({ "auth": "off" })));
        assert!(access_on(&json!({ "featureFlags": { "accessControl": true } })));
        assert!(access_on(&json!({ "auth": "login" })));
    }

    #[test]
    fn a_mode_that_would_lock_the_owner_out_is_blocked() {
        assert_eq!(mode_blocked("login", false, 3), Some("Set a password first"));
        assert_eq!(mode_blocked("login", true, 0), None);
        assert_eq!(mode_blocked("tokens", true, 0), Some("Create a device token first"));
        assert_eq!(mode_blocked("off", false, 0), None);
        assert_eq!(scopes(&json!({ "scopes": ["read", "drive"] })), "read, drive");
    }
}
