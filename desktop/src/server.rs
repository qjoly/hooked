//! The hooked service this app talks to: its address, the device token it presents, and what a
//! refusal for want of that token reads as.
//!
//! Kept in the app's prefs (`serverUrl`, `serverToken`), set in Settings → This app → Server or
//! from a pairing link (`hooked://connect?host=…&port=…&https=1&token=…`). `HOOKED_URL` still
//! wins over the stored address. With access control on (`auth: login|tokens` on the service),
//! every `/api` call needs `Authorization: Bearer <device token>` (`hkd_…`, created in that
//! hooked's Settings → Access); the service marks the 401 it answers without one with
//! `X-Hooked-Auth`, which [`auth_refusal`] turns into a message that says where to fix it.
//!
//! The token sits in the prefs file, which [`protect`] keeps at mode 0600 on unix. The OS keychain
//! would be better; no crate the app already builds provides it.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, RwLock};

pub const DEFAULT_URL: &str = "http://localhost:4123";
/// What a 401 of the configured service reads as.
pub const AUTH_REQUIRED: &str = "This hooked requires a token: Settings → This app → Server";
/// The hub's answer to a write on a session of another machine while driving is off.
const READ_ONLY_MARK: &str = "read-only until multiMachineDrive";

#[derive(Default)]
struct Conn {
    url: Option<String>,
    token: Option<String>,
    /// The last answer of the service was a 401 asking for a token.
    auth_failed: bool,
}

static CONN: LazyLock<RwLock<Conn>> = LazyLock::new(Default::default);
/// Bumped by [`configure`], so the event stream reconnects to the new address at once.
static GENERATION: AtomicU64 = AtomicU64::new(0);

fn read() -> std::sync::RwLockReadGuard<'static, Conn> {
    CONN.read().unwrap_or_else(|e| e.into_inner())
}

fn write() -> std::sync::RwLockWriteGuard<'static, Conn> {
    CONN.write().unwrap_or_else(|e| e.into_inner())
}

/// What the prefs say. An empty value is no value.
pub fn configure(url: Option<&str>, token: Option<&str>) {
    let mut c = write();
    c.url = url.and_then(crate::remote::normalize_url);
    c.token = clean_token(token);
    c.auth_failed = false;
    drop(c);
    GENERATION.fetch_add(1, Ordering::Relaxed);
}

pub fn generation() -> u64 {
    GENERATION.load(Ordering::Relaxed)
}

/// `HOOKED_URL`, else the stored address, else `localhost:4123`.
pub fn base() -> String {
    std::env::var("HOOKED_URL")
        .ok()
        .and_then(|u| crate::remote::normalize_url(&u))
        .or_else(|| read().url.clone())
        .unwrap_or_else(|| DEFAULT_URL.into())
}

/// The address as it reads in a message: `localhost:4123`, `hub.lan:4123`.
pub fn host_label() -> String {
    let b = base();
    b.split("://").nth(1).unwrap_or(&b).to_string()
}

pub fn token() -> Option<String> {
    read().token.clone()
}

pub fn clean_token(t: Option<&str>) -> Option<String> {
    t.map(str::trim).filter(|t| !t.is_empty()).map(str::to_string)
}

/// The `Authorization` value for a token, `None` without one.
pub fn bearer(token: Option<&str>) -> Option<String> {
    clean_token(token).map(|t| format!("Bearer {t}"))
}

/// The message for an answer of `status` carrying `X-Hooked-Auth: header`, or `None` when it is
/// not a refusal for want of a token. `remote` names the remote instance that answered.
pub fn auth_refusal(status: u16, header: Option<&str>, remote: Option<&str>) -> Option<String> {
    if status != 401 || header.is_none_or(|h| h.trim().is_empty()) {
        return None;
    }
    Some(match remote {
        None => AUTH_REQUIRED.to_string(),
        Some(name) => format!(
            "The remote hooked “{name}” requires a token: Settings → Feature flags → Remote instances"
        ),
    })
}

/// Called with every answer of the configured service: whether it asked for a token.
pub fn note_auth(failed: bool) {
    if read().auth_failed != failed {
        write().auth_failed = failed;
    }
}

/// Why the configured service is out of reach, for the connection dot and the Deck.
pub fn unreachable_reason() -> String {
    if read().auth_failed {
        AUTH_REQUIRED.to_string()
    } else {
        format!("hooked is unreachable on {}", host_label())
    }
}

pub fn auth_failed() -> bool {
    read().auth_failed
}

/// The hub refused a write on a session of another machine (driving is off).
pub fn is_read_only(err: &str) -> bool {
    err.contains(READ_ONLY_MARK)
}

/// What a pairing link holds.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Pairing {
    /// `http(s)://host:port`.
    pub url: String,
    pub token: Option<String>,
    /// A one-time code to exchange for a token: not supported yet (V3), reported and ignored.
    pub code: Option<String>,
}

fn pct_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
        match b[i] {
            b'%' if i + 2 < b.len() => match (hex(b[i + 1]), hex(b[i + 2])) {
                (Some(h), Some(l)) => {
                    out.push(h << 4 | l);
                    i += 3;
                    continue;
                }
                _ => out.push(b'%'),
            },
            b'+' => out.push(b' '),
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `hooked://connect?host=…&port=…&https=1&token=…` (token and port optional, `code=` reported
/// but unused). A plain `http(s)://` address is taken as the address alone.
pub fn parse_pairing(link: &str) -> Result<Pairing, String> {
    let link = link.trim();
    if let Some(url) = crate::remote::normalize_url(link) {
        return Ok(Pairing { url, ..Default::default() });
    }
    let rest = link
        .strip_prefix("hooked://connect")
        .ok_or("Expected a link such as hooked://connect?host=…&port=4123&token=…")?;
    let query = rest.trim_start_matches('/').strip_prefix('?').unwrap_or("");
    let mut host = None;
    let mut port = None;
    let mut https = false;
    let mut token = None;
    let mut code = None;
    for (k, v) in query.split('&').filter_map(|kv| kv.split_once('=')) {
        let v = pct_decode(v);
        match k {
            "host" => host = Some(v),
            "port" => port = Some(v),
            "https" => https = matches!(v.as_str(), "1" | "true" | "yes"),
            "token" => token = clean_token(Some(&v)),
            "code" => code = clean_token(Some(&v)),
            _ => {}
        }
    }
    let host = host
        .map(|h| h.trim().to_string())
        .filter(|h| !h.is_empty() && !h.contains(['/', '?', '#', '@']) && !h.contains(char::is_whitespace))
        .ok_or("The link names no host")?;
    let port = match port.map(|p| p.trim().to_string()).filter(|p| !p.is_empty()) {
        Some(p) => Some(p.parse::<u16>().map_err(|_| format!("Not a port: {p}"))?),
        None => None,
    };
    // An IPv6 literal needs its brackets in a URL.
    let host = if host.contains(':') && !host.starts_with('[') { format!("[{host}]") } else { host };
    let scheme = if https { "https" } else { "http" };
    let url = match port {
        Some(p) => format!("{scheme}://{host}:{p}"),
        None => format!("{scheme}://{host}"),
    };
    Ok(Pairing { url, token, code })
}

/// The prefs file holds the token: readable by its owner alone. Called after every save, since a
/// save replaces the file (temporary file + rename) with one of the default mode.
#[cfg(unix)]
pub fn protect(path: Option<&std::path::Path>) {
    use std::os::unix::fs::PermissionsExt;
    if let Some(p) = path {
        let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o600));
    }
}

#[cfg(not(unix))]
pub fn protect(_path: Option<&std::path::Path>) {}

impl crate::app::Hooked {
    /// Settings → This app → Server: stores what the two fields hold and reconnects.
    pub fn save_server(&mut self) {
        let raw = self.pages.server_url.text.trim().to_string();
        let url = if raw.is_empty() {
            None
        } else {
            match crate::remote::normalize_url(&raw) {
                Some(u) => Some(u),
                None => {
                    self.flash("✗ Expected an address such as http://host:4123", true);
                    return;
                }
            }
        };
        let token = clean_token(Some(&self.pages.server_token.text));
        self.apply_server(url, token);
        self.flash("✓ Server saved", false);
    }

    fn apply_server(&mut self, url: Option<String>, token: Option<String>) {
        self.pages.server_url = rune::TextEdit::new(url.clone().unwrap_or_default());
        self.pages.server_token = rune::TextEdit::new(token.clone().unwrap_or_default()).secure();
        match &url {
            Some(u) => self.save_pref("serverUrl", u),
            None => {
                let _ = self.prefs.remove("serverUrl");
            }
        }
        match &token {
            Some(t) => self.save_pref("serverToken", t),
            None => {
                let _ = self.prefs.remove("serverToken");
            }
        }
        protect(self.prefs.path());
        configure(url.as_deref(), token.as_deref());
        crate::hub::reset();
        self.pages.settings_stale = true;
        self.refresh_sessions();
    }

    /// A pairing link, from the paste field or the clipboard.
    pub fn use_pairing_link(&mut self, link: &str) {
        match parse_pairing(link) {
            Ok(p) => {
                // Without a token in the link, the one already stored is kept.
                let token = p.token.clone().or_else(token);
                self.pages.server_link = rune::TextEdit::new("");
                self.apply_server(Some(p.url.clone()), token);
                if p.code.is_some() {
                    self.flash(
                        format!("✓ Connected to {} · one-time codes are not supported yet: paste a link with a token, or type the token", p.url),
                        false,
                    );
                } else {
                    self.flash(format!("✓ Connected to {}", p.url), false);
                }
            }
            Err(e) => self.flash(format!("✗ {e}"), true),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pairing_link_gives_the_address_and_the_token() {
        let p = parse_pairing("hooked://connect?host=hub.lan&port=4123&https=1&token=hkd_abc").unwrap();
        assert_eq!(p, Pairing { url: "https://hub.lan:4123".into(), token: Some("hkd_abc".into()), code: None });
        // the form without a token, and without https
        let p = parse_pairing(" hooked://connect?host=10.0.0.2&port=4123 ").unwrap();
        assert_eq!((p.url.as_str(), p.token), ("http://10.0.0.2:4123", None));
        // no port, encoded values, unknown keys ignored
        let p = parse_pairing("hooked://connect/?host=box&token=hkd_a%2Bb%3D&x=1").unwrap();
        assert_eq!((p.url.as_str(), p.token.as_deref()), ("http://box", Some("hkd_a+b=")));
        // IPv6
        assert_eq!(parse_pairing("hooked://connect?host=fd00::1&port=80").unwrap().url, "http://[fd00::1]:80");
        // a one-time code is reported, not used
        let p = parse_pairing("hooked://connect?host=hub&port=4123&code=ABCD-EFGH").unwrap();
        assert_eq!((p.token, p.code.as_deref()), (None, Some("ABCD-EFGH")));
        // a plain address
        assert_eq!(parse_pairing("http://hub.lan:4123/").unwrap().url, "http://hub.lan:4123");
    }

    #[test]
    fn a_bad_pairing_link_says_why() {
        assert!(parse_pairing("").is_err());
        assert!(parse_pairing("hooked://other?host=x").is_err());
        assert!(parse_pairing("hooked://connect?port=4123").is_err());
        assert!(parse_pairing("hooked://connect?host=a/b").is_err());
        assert!(parse_pairing("hooked://connect?host=x&port=99999").is_err());
        assert!(parse_pairing("hooked://connect?host=x&port=abc").is_err());
    }

    #[test]
    fn the_bearer_header_needs_a_token() {
        assert_eq!(bearer(Some(" hkd_x ")).as_deref(), Some("Bearer hkd_x"));
        assert_eq!(bearer(Some("  ")), None);
        assert_eq!(bearer(None), None);
    }

    #[test]
    fn only_a_marked_401_asks_for_a_token() {
        assert_eq!(auth_refusal(401, Some("tokens"), None).as_deref(), Some(AUTH_REQUIRED));
        assert!(auth_refusal(401, Some("login"), Some("mini")).unwrap().contains("“mini”"));
        assert_eq!(auth_refusal(401, None, None), None);
        assert_eq!(auth_refusal(403, Some("tokens"), None), None);
        assert_eq!(auth_refusal(200, Some("tokens"), None), None);
    }

    #[test]
    fn the_hub_read_only_refusal_is_recognised() {
        assert!(is_read_only("Sessions of machine \"Laptop\" are read-only until multiMachineDrive is on"));
        assert!(is_read_only("machine laptop is read-only until multiMachineDrive is on"));
        assert!(!is_read_only("HTTP 403"));
    }

    #[test]
    fn percent_decoding_keeps_what_it_cannot_decode() {
        assert_eq!(pct_decode("a%20b"), "a b");
        assert_eq!(pct_decode("100%"), "100%");
        assert_eq!(pct_decode("%zz"), "%zz");
        assert_eq!(pct_decode("%4"), "%4");
    }
}
