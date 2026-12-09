//! The browser side of the web build: what the native app gets from `ureq`, threads and libc.
//!
//! Requests made from task work (`rune::task::spawn`) wait on `fetch` without blocking the page
//! when the browser has JS Promise Integration (Chromium) and the app started through
//! `start_jspi`; elsewhere they fall back to a synchronous `XMLHttpRequest`, which holds the page
//! for the length of the request. Event streams never block: they read a `fetch` body as it comes.

use js_sys::{Date, Reflect, Uint8Array};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use web_sys::{RequestInit, Response, XmlHttpRequest};

/// A finished request: the status and the whole body.
pub struct Reply {
    pub status: u16,
    pub body: String,
    /// The `X-Hooked-Auth` header of a refusal (`crate::server::auth_refusal`).
    pub auth: Option<String>,
}

fn window() -> web_sys::Window {
    web_sys::window().expect("the web build runs in a page")
}

/// The page's own origin: the hooked service serves the app and the API on the same one.
pub fn origin() -> String {
    window().location().origin().unwrap_or_default()
}

fn js_error(e: JsValue) -> String {
    e.as_string()
        .or_else(|| {
            e.dyn_ref::<js_sys::Error>()
                .map(|e| String::from(e.message()))
        })
        .unwrap_or_else(|| format!("{e:?}"))
}

fn init(method: &str, body: Option<&str>) -> RequestInit {
    let init = RequestInit::new();
    init.set_method(method);
    if let Some(body) = body {
        init.set_body(&JsValue::from_str(body));
        let headers = js_sys::Object::new();
        let _ = Reflect::set(&headers, &"Content-Type".into(), &"application/json".into());
        init.set_headers(&headers);
    }
    init
}

/// GET `url`, or POST `body` as JSON to it.
pub fn request(url: &str, body: Option<&str>) -> Result<Reply, String> {
    request_with(if body.is_some() { "POST" } else { "GET" }, url, body)
}

/// `method` on `url`, with `body` as JSON when given.
pub fn request_with(method: &str, url: &str, body: Option<&str>) -> Result<Reply, String> {
    if rune::task::can_wait() {
        let resp = wait_response(method, url, body)?;
        let auth = resp.headers().get("x-hooked-auth").ok().flatten();
        let text = rune::task::wait(&resp.text().map_err(js_error)?)
            .ok_or("could not wait")?
            .map_err(js_error)?;
        return Ok(Reply {
            status: resp.status(),
            body: text.as_string().unwrap_or_default(),
            auth,
        });
    }
    let xhr = blocking_xhr(method, url, body)?;
    Ok(Reply {
        status: xhr.status().map_err(js_error)?,
        body: xhr.response_text().map_err(js_error)?.unwrap_or_default(),
        auth: xhr.get_response_header("x-hooked-auth").ok().flatten(),
    })
}

/// Reloads the page: after signing in or out, the app starts again with the new cookie.
pub fn reload() {
    let _ = window().location().reload();
}

/// The raw bytes at `url`, for images and media.
pub fn bytes(url: &str) -> Result<(u16, Vec<u8>), String> {
    if rune::task::can_wait() {
        let resp = wait_response("GET", url, None)?;
        let buf = rune::task::wait(&resp.array_buffer().map_err(js_error)?)
            .ok_or("could not wait")?
            .map_err(js_error)?;
        return Ok((resp.status(), Uint8Array::new(&buf).to_vec()));
    }
    // A synchronous request can't ask for an ArrayBuffer; this charset hands each byte back
    // as one UTF-16 unit instead.
    let xhr = XmlHttpRequest::new().map_err(js_error)?;
    xhr.open_with_async("GET", url, false).map_err(js_error)?;
    xhr.override_mime_type("text/plain; charset=x-user-defined")
        .map_err(js_error)?;
    xhr.send().map_err(js_error)?;
    let text = xhr.response_text().map_err(js_error)?.unwrap_or_default();
    let bytes = text.encode_utf16().map(|u| u as u8).collect();
    Ok((xhr.status().map_err(js_error)?, bytes))
}

fn wait_response(method: &str, url: &str, body: Option<&str>) -> Result<Response, String> {
    let promise = window().fetch_with_str_and_init(url, &init(method, body));
    rune::task::wait(&promise)
        .ok_or("could not wait")?
        .map_err(js_error)?
        .dyn_into::<Response>()
        .map_err(js_error)
}

fn blocking_xhr(method: &str, url: &str, body: Option<&str>) -> Result<XmlHttpRequest, String> {
    let xhr = XmlHttpRequest::new().map_err(js_error)?;
    xhr.open_with_async(method, url, false)
        .map_err(js_error)?;
    if body.is_some() {
        xhr.set_request_header("Content-Type", "application/json")
            .map_err(js_error)?;
    }
    xhr.send_with_opt_str(body).map_err(js_error)?;
    Ok(xhr)
}

/// Follows a server-sent event stream: `on_data` gets each `data:` payload, whatever its event
/// name (`EventSource` would only hand over the unnamed ones), until it returns false. `on_end`
/// runs once the stream is over: `Err` when it failed or the server closed it.
pub fn follow(
    url: String,
    on_data: impl FnMut(&str) -> bool + 'static,
    on_end: impl FnOnce(Result<(), String>) + 'static,
) {
    wasm_bindgen_futures::spawn_local(async move {
        let r = read_stream(&url, on_data).await;
        on_end(r);
    });
}

async fn read_stream(url: &str, mut on_data: impl FnMut(&str) -> bool) -> Result<(), String> {
    let init = RequestInit::new();
    let headers = js_sys::Object::new();
    let _ = Reflect::set(&headers, &"Accept".into(), &"text/event-stream".into());
    init.set_headers(&headers);
    let resp: Response = JsFuture::from(window().fetch_with_str_and_init(url, &init))
        .await
        .map_err(js_error)?
        .dyn_into()
        .map_err(js_error)?;
    if resp.status() >= 400 {
        return Err(format!("HTTP {}", resp.status()));
    }
    let reader: web_sys::ReadableStreamDefaultReader = resp
        .body()
        .ok_or("no body")?
        .get_reader()
        .dyn_into()
        .map_err(|e| js_error(e.into()))?;
    let mut pending = Vec::new();
    loop {
        let chunk = JsFuture::from(reader.read()).await.map_err(js_error)?;
        if Reflect::get(&chunk, &"done".into())
            .ok()
            .and_then(|d| d.as_bool())
            == Some(true)
        {
            return Err("stream closed".into());
        }
        let value = Reflect::get(&chunk, &"value".into()).map_err(js_error)?;
        pending.extend(Uint8Array::new(&value).to_vec());
        while let Some(end) = pending.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = pending.drain(..=end).collect();
            let line = String::from_utf8_lossy(&line);
            if let Some(d) = line.trim_end().strip_prefix("data:")
                && !on_data(d.trim())
            {
                let _ = reader.cancel();
                return Ok(());
            }
        }
    }
}

/// Runs `step` every `period` until it returns false: the web's stand-in for a thread that
/// sleeps in a loop, which would hold the page.
pub fn every(
    name: &'static str,
    period: std::time::Duration,
    mut step: impl FnMut() -> bool + Send + 'static,
) {
    let _ = rune::task::spawn_after(name, period, move || {
        if step() {
            every(name, period, step);
        }
    });
}

/// libc's broken-down time, the fields this app reads, filled from the browser's `Date`.
#[derive(Clone, Copy, Default)]
pub struct Tm {
    pub tm_sec: i32,
    pub tm_min: i32,
    pub tm_hour: i32,
    pub tm_mday: i32,
    pub tm_mon: i32,
    pub tm_year: i32,
    pub tm_wday: i32,
    pub tm_isdst: i32,
}

pub fn local_tm(secs: i64) -> Tm {
    let d = Date::new(&JsValue::from_f64(secs as f64 * 1000.0));
    Tm {
        tm_sec: d.get_seconds() as i32,
        tm_min: d.get_minutes() as i32,
        tm_hour: d.get_hours() as i32,
        tm_mday: d.get_date() as i32,
        tm_mon: d.get_month() as i32,
        tm_year: d.get_full_year() as i32 - 1900,
        tm_wday: d.get_day() as i32,
        tm_isdst: -1,
    }
}

/// Like libc's `mktime`: out-of-range fields (a 32nd day, hour 25) roll over.
pub fn mktime(tm: &mut Tm) -> i64 {
    let d = Date::new_with_year_month_day_hr_min_sec(
        (tm.tm_year + 1900) as u32,
        tm.tm_mon,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec,
    );
    *tm = local_tm((d.get_time() / 1000.0) as i64);
    (d.get_time() / 1000.0) as i64
}

pub fn now_ms() -> i64 {
    Date::now() as i64
}
