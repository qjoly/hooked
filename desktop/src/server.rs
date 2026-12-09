//! The device token this app presents to the hooked service, and what a refusal for want of
//! that token reads as. The address itself is `crate::api::base` (`HOOKED_URL`, else Settings →
//! This app → Server, else `localhost:4123`).
//!
//! Kept in the app's prefs (`serverUrl`, `serverToken`), set in Settings → This app → Server or
//! from a pairing link (`hooked://connect?host=…&port=…&https=1&token=…`, or `&code=ABCD-EFGH`: a
//! one-time code [`exchange_code`] trades for a token at `POST /api/auth/pair`). With access
//! control on (`auth: login|tokens` on the service), every `/api` call needs
//! `Authorization: Bearer <device token>` (`hkd_…`, created in that hooked's Settings → Access);
//! the service marks the 401 it answers without one with `X-Hooked-Auth`, which [`auth_refusal`]
//! turns into a message that says where to fix it.
//!
//! The token sits in the prefs file, which [`protect`] keeps at mode 0600 on unix. The OS keychain
//! would be better; no crate the app already builds provides it.

use std::sync::{LazyLock, RwLock};

/// What a 401 of the configured service reads as.
pub const AUTH_REQUIRED: &str = "This hooked requires a token: Settings → This app → Server";
/// The hub's answer to a write on a session of another machine while driving is off.
const READ_ONLY_MARK: &str = "read-only until multiMachineDrive";

#[derive(Default)]
struct Conn {
    token: Option<String>,
    /// The last answer of the service was a 401 asking for a token.
    auth_failed: bool,
    /// Its `X-Hooked-Auth`: `login` (a browser may sign in) or `tokens` (device tokens only).
    auth_mode: Option<String>,
}

static CONN: LazyLock<RwLock<Conn>> = LazyLock::new(Default::default);

fn read() -> std::sync::RwLockReadGuard<'static, Conn> {
    CONN.read().unwrap_or_else(|e| e.into_inner())
}

fn write() -> std::sync::RwLockWriteGuard<'static, Conn> {
    CONN.write().unwrap_or_else(|e| e.into_inner())
}

/// The token the prefs hold. An empty value is no value.
pub fn set_token(token: Option<&str>) {
    let mut c = write();
    c.token = clean_token(token);
    c.auth_failed = false;
}

/// The configured service (`crate::api::base`).
pub fn base() -> String {
    crate::api::base()
}

/// Bumped each time the address or the token changes, so the streams reconnect at once.
pub fn generation() -> u64 {
    crate::api::server_epoch()
}

pub fn token() -> Option<String> {
    read().token.clone()
}

pub fn clean_token(t: Option<&str>) -> Option<String> {
    t.map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string)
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

/// Called with every answer of the configured service: the `X-Hooked-Auth` mode of a refusal
/// for want of a token, `None` for any other answer.
pub fn note_auth(mode: Option<&str>) {
    let failed = mode.is_some();
    let r = read();
    if r.auth_failed == failed && r.auth_mode.as_deref() == mode {
        return;
    }
    drop(r);
    let mut w = write();
    w.auth_failed = failed;
    w.auth_mode = mode.map(str::to_string);
}

/// The mode of the last refusal (`login`, `tokens`), while the service refuses this app.
pub fn auth_mode() -> Option<String> {
    let r = read();
    r.auth_failed.then(|| r.auth_mode.clone()).flatten()
}

/// Why the configured service is out of reach, for the connection dot and the Deck.
pub fn unreachable_reason() -> String {
    if read().auth_failed && cfg!(target_arch = "wasm32") {
        "Sign in to this hooked".to_string()
    } else if read().auth_failed {
        AUTH_REQUIRED.to_string()
    } else {
        format!("hooked is unreachable on {}", crate::api::base_label())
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
    /// A one-time code to exchange for a token ([`exchange_code`]), as the link spells it.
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

/// `hooked://connect?host=…&port=…&https=1&token=…` (token and port optional; `code=…` instead of
/// `token=` for a one-time code). A plain `http(s)://` address is taken as the address alone.
pub fn parse_pairing(link: &str) -> Result<Pairing, String> {
    let link = link.trim();
    if let Some(url) = crate::remote::normalize_url(link) {
        return Ok(Pairing {
            url,
            ..Default::default()
        });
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
        .filter(|h| {
            !h.is_empty() && !h.contains(['/', '?', '#', '@']) && !h.contains(char::is_whitespace)
        })
        .ok_or("The link names no host")?;
    let port = match port.map(|p| p.trim().to_string()).filter(|p| !p.is_empty()) {
        Some(p) => Some(p.parse::<u16>().map_err(|_| format!("Not a port: {p}"))?),
        None => None,
    };
    // An IPv6 literal needs its brackets in a URL.
    let host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host
    };
    let scheme = if https { "https" } else { "http" };
    let url = match port {
        Some(p) => format!("{scheme}://{host}:{p}"),
        None => format!("{scheme}://{host}"),
    };
    Ok(Pairing { url, token, code })
}

/// A pairing code as the service compares it: `XXXX-XXXX`, case and separators ignored. `None`
/// when it is not eight letters or digits.
pub fn normalize_code(code: &str) -> Option<String> {
    let c: String = code
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_uppercase())
        .collect();
    (c.len() == 8).then(|| format!("{}-{}", &c[..4], &c[4..]))
}

#[cfg(unix)]
fn host_name() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: the buffer outlives the call and its length is passed along.
    let ok = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0;
    if !ok {
        return String::new();
    }
    let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    String::from_utf8_lossy(&buf[..end]).trim().to_string()
}

/// Windows has no `gethostname` in libc: the computer name is in the environment.
#[cfg(windows)]
fn host_name() -> String {
    std::env::var("COMPUTERNAME").unwrap_or_default().trim().to_string()
}

/// What this device calls itself when it pairs: the name the service lists its token under.
#[cfg(not(target_arch = "wasm32"))]
pub fn device_name() -> String {
    let host = host_name();
    let host = host.split('.').next().unwrap_or_default();
    if host.is_empty() {
        "hooked desktop".into()
    } else {
        format!("hooked desktop ({host})")
    }
}

/// What a refused exchange reads as, from its status, its body and its `Retry-After`.
pub fn pair_refusal(status: u16, body: &serde_json::Value, retry_after: Option<&str>) -> String {
    let said = body
        .get("error")
        .and_then(serde_json::Value::as_str)
        .filter(|e| !e.trim().is_empty());
    match status {
        401 => format!(
            "{}: create a new code in that hooked's Settings → Access",
            said.unwrap_or("This pairing code is unknown, expired or already used")
        ),
        429 => match retry_after.and_then(|s| s.trim().parse::<u64>().ok()) {
            Some(s) => format!("Too many pairing attempts: try again in {s} s"),
            None => "Too many pairing attempts: try again later".into(),
        },
        404 => "This hooked does not know pairing codes: update it, or paste a link with a token"
            .into(),
        400 => format!(
            "The service refused the code: {}",
            said.unwrap_or("bad request")
        ),
        _ => said.map_or_else(
            || format!("Pairing failed: HTTP {status}"),
            |e| format!("Pairing failed: {e}"),
        ),
    }
}

/// `POST <url>/api/auth/pair` with a one-time code: the device token it gives. Public: no token
/// is sent.
#[cfg(not(target_arch = "wasm32"))]
pub fn exchange_code(url: &str, code: &str, name: &str) -> Result<String, String> {
    use std::time::Duration;
    let code = normalize_code(code).ok_or("A pairing code reads XXXX-XXXX")?;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(5)))
        .timeout_global(Some(Duration::from_secs(15)))
        .proxy(None)
        .http_status_as_error(false)
        .build()
        .into();
    let mut resp = agent
        .post(&format!("{}/api/auth/pair", url.trim_end_matches('/')))
        .send_json(serde_json::json!({ "code": code, "name": name }))
        .map_err(|e| format!("hooked is unreachable on {url}: {e}"))?;
    let status = resp.status().as_u16();
    let retry = resp
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let body: serde_json::Value = resp
        .body_mut()
        .read_json()
        .unwrap_or(serde_json::Value::Null);
    if status != 200 || body.get("ok") == Some(&serde_json::Value::Bool(false)) {
        return Err(pair_refusal(
            if status == 200 { 401 } else { status },
            &body,
            retry.as_deref(),
        ));
    }
    body.get("token")
        .and_then(serde_json::Value::as_str)
        .and_then(|t| clean_token(Some(t)))
        .ok_or_else(|| "The service answered without a token".into())
}

/// The web build is served by the hooked it talks to and signs in there: it trades no code.
#[cfg(target_arch = "wasm32")]
pub fn device_name() -> String {
    "hooked web".into()
}

#[cfg(target_arch = "wasm32")]
pub fn exchange_code(_url: &str, _code: &str, _name: &str) -> Result<String, String> {
    Err("Pairing codes are for the apps: in the browser, sign in to this hooked instead".into())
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
    /// A pairing link, from the paste field or the clipboard. A link with a one-time code is
    /// exchanged for a token first; the server is switched only once that worked.
    pub fn use_pairing_link(&mut self, link: &str) {
        let p = match parse_pairing(link) {
            Ok(p) => p,
            Err(e) => return self.flash(format!("✗ {e}"), true),
        };
        if let (None, Some(code)) = (&p.token, p.code.clone()) {
            self.flash(format!("Pairing with {}…", p.url), false);
            let url = p.url.clone();
            self.spawn(
                move || exchange_code(&url, &code, &device_name()),
                move |s, r, _| match r {
                    Ok(t) => {
                        s.pages.server_link = rune::TextEdit::new("");
                        s.switch_server(Some(p.url.clone()), Some(t));
                        s.flash(format!("✓ Paired with {}", p.url), false);
                    }
                    Err(e) => s.flash(format!("✗ {e}"), true),
                },
            );
            return;
        }
        // Without a token in the link, the one already stored is kept, but only for the server it
        // belongs to: a link naming another address must never receive this machine's token.
        let same_server = p.url.trim_end_matches('/') == crate::api::base().trim_end_matches('/');
        let token = p
            .token
            .clone()
            .or_else(|| if same_server { token() } else { None });
        self.pages.server_link = rune::TextEdit::new("");
        self.switch_server(Some(p.url.clone()), token);
        self.flash(format!("✓ Connected to {}", p.url), false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pairing_link_gives_the_address_and_the_token() {
        let p =
            parse_pairing("hooked://connect?host=hub.lan&port=4123&https=1&token=hkd_abc").unwrap();
        assert_eq!(
            p,
            Pairing {
                url: "https://hub.lan:4123".into(),
                token: Some("hkd_abc".into()),
                code: None
            }
        );
        // the form without a token, and without https
        let p = parse_pairing(" hooked://connect?host=10.0.0.2&port=4123 ").unwrap();
        assert_eq!((p.url.as_str(), p.token), ("http://10.0.0.2:4123", None));
        // no port, encoded values, unknown keys ignored
        let p = parse_pairing("hooked://connect/?host=box&token=hkd_a%2Bb%3D&x=1").unwrap();
        assert_eq!(
            (p.url.as_str(), p.token.as_deref()),
            ("http://box", Some("hkd_a+b="))
        );
        // IPv6
        assert_eq!(
            parse_pairing("hooked://connect?host=fd00::1&port=80")
                .unwrap()
                .url,
            "http://[fd00::1]:80"
        );
        // a one-time code, to exchange
        let p = parse_pairing("hooked://connect?host=hub&port=4123&code=ABCD-EFGH").unwrap();
        assert_eq!((p.token, p.code.as_deref()), (None, Some("ABCD-EFGH")));
        // a plain address
        assert_eq!(
            parse_pairing("http://hub.lan:4123/").unwrap().url,
            "http://hub.lan:4123"
        );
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
        assert_eq!(
            auth_refusal(401, Some("tokens"), None).as_deref(),
            Some(AUTH_REQUIRED)
        );
        assert!(
            auth_refusal(401, Some("login"), Some("mini"))
                .unwrap()
                .contains("“mini”")
        );
        assert_eq!(auth_refusal(401, None, None), None);
        assert_eq!(auth_refusal(403, Some("tokens"), None), None);
        assert_eq!(auth_refusal(200, Some("tokens"), None), None);
    }

    #[test]
    fn the_hub_read_only_refusal_is_recognised() {
        assert!(is_read_only(
            "Sessions of machine \"Laptop\" are read-only until multiMachineDrive is on"
        ));
        assert!(is_read_only(
            "machine laptop is read-only until multiMachineDrive is on"
        ));
        assert!(!is_read_only("HTTP 403"));
    }

    #[test]
    fn percent_decoding_keeps_what_it_cannot_decode() {
        assert_eq!(pct_decode("a%20b"), "a b");
        assert_eq!(pct_decode("100%"), "100%");
        assert_eq!(pct_decode("%zz"), "%zz");
        assert_eq!(pct_decode("%4"), "%4");
    }

    #[test]
    fn a_pairing_code_ignores_case_and_separators() {
        assert_eq!(normalize_code("abcd-efgh").as_deref(), Some("ABCD-EFGH"));
        assert_eq!(normalize_code(" AbCd EfGh ").as_deref(), Some("ABCD-EFGH"));
        assert_eq!(normalize_code("ABCDEFGH").as_deref(), Some("ABCD-EFGH"));
        assert_eq!(normalize_code("ABC-EFGH"), None);
        assert_eq!(normalize_code("ABCD-EFGHI"), None);
        assert!(device_name().starts_with("hooked desktop"));
    }

    #[test]
    fn a_refused_exchange_says_what_to_do() {
        let body = serde_json::json!({ "ok": false, "error": "Code expired" });
        assert!(pair_refusal(401, &body, None).starts_with("Code expired: create a new code"));
        assert!(
            pair_refusal(401, &serde_json::Value::Null, None)
                .contains("unknown, expired or already used")
        );
        assert!(pair_refusal(429, &body, Some("30")).contains("30 s"));
        assert!(pair_refusal(429, &body, None).contains("later"));
        assert!(
            pair_refusal(404, &serde_json::Value::Null, None)
                .contains("update it, or paste a link with a token")
        );
        assert!(pair_refusal(500, &serde_json::Value::Null, None).contains("HTTP 500"));
    }

    /// A one-shot HTTP server on a free port: answers one request with `status`, `headers` and
    /// `body`, and hands back the request it read.
    fn one_answer(
        status: &str,
        headers: &str,
        body: &str,
    ) -> (String, std::thread::JoinHandle<String>) {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let reply = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let h = std::thread::spawn(move || {
            let (mut c, _) = l.accept().unwrap();
            let mut req = Vec::new();
            let mut buf = [0u8; 4096];
            // Headers, then as much body as Content-Length says.
            loop {
                let n = c.read(&mut buf).unwrap();
                req.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&req).to_string();
                if let Some(end) = text.find("\r\n\r\n") {
                    let len = text
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                        })
                        .unwrap_or(0);
                    if req.len() >= end + 4 + len || n == 0 {
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
            }
            c.write_all(reply.as_bytes()).unwrap();
            String::from_utf8_lossy(&req).to_string()
        });
        (url, h)
    }

    #[test]
    fn a_code_is_exchanged_for_a_token() {
        let (url, h) = one_answer(
            "200 OK",
            "",
            r#"{"ok":true,"token":"hkd_new","scopes":["read","drive"],"name":"laptop"}"#,
        );
        assert_eq!(
            exchange_code(&url, "abcd efgh", "laptop").as_deref(),
            Ok("hkd_new")
        );
        let req = h.join().unwrap();
        assert!(req.starts_with("POST /api/auth/pair "), "{req}");
        let body: serde_json::Value =
            serde_json::from_str(req.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(
            body,
            serde_json::json!({ "code": "ABCD-EFGH", "name": "laptop" })
        );
        assert!(
            !req.to_ascii_lowercase().contains("authorization:"),
            "{req}"
        );
    }

    #[test]
    fn a_refused_code_gives_the_reason() {
        let (url, h) = one_answer(
            "401 Unauthorized",
            "",
            r#"{"ok":false,"error":"Unknown code"}"#,
        );
        assert!(
            exchange_code(&url, "ABCD-EFGH", "x")
                .unwrap_err()
                .starts_with("Unknown code")
        );
        h.join().unwrap();
        let (url, h) = one_answer(
            "429 Too Many Requests",
            "Retry-After: 12\r\n",
            r#"{"ok":false}"#,
        );
        assert!(
            exchange_code(&url, "ABCD-EFGH", "x")
                .unwrap_err()
                .contains("12 s")
        );
        h.join().unwrap();
        let (url, h) = one_answer("404 Not Found", "", "{}");
        assert!(
            exchange_code(&url, "ABCD-EFGH", "x")
                .unwrap_err()
                .contains("update it")
        );
        h.join().unwrap();
        // a malformed code never leaves the machine
        assert!(exchange_code("http://127.0.0.1:9", "ABC", "x").is_err());
    }
}
