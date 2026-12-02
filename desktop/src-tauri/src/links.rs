//! Links (RFC-025 §6.2). The server's own pages stay in the dashboard; other
//! sites open in a sheet inside the window, under a bar with the site's name
//! and a large ✕, and without the bridge. Never a new window.

use crate::{server, shell};
use serde_json::json;
use tauri::{
    webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder},
    AppHandle, LogicalPosition, LogicalSize, Manager, Webview, WebviewUrl,
};
use tauri_plugin_opener::OpenerExt;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use url::{Origin, Url};

pub(crate) fn strict(app: &AppHandle) -> bool {
    server::read(app, server::STRICT_LINKS_FILE).as_deref() == Some("on")
}

/// What a link to another site does on this screen, for the webapp: the
/// sheet, or nothing at all (a wall screen with strict links, `open_sheet_now`).
pub(crate) fn other_sites(app: &AppHandle) -> &'static str {
    if shell::is_kiosk(app) && strict(app) {
        "blocked"
    } else {
        "sheet"
    }
}

pub(crate) fn set_strict(app: &AppHandle, on: bool) {
    if on {
        let _ = server::write(app, server::STRICT_LINKS_FILE, "on");
    } else {
        server::remove(app, server::STRICT_LINKS_FILE);
    }
}

fn web(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

/// Schemes a frame may load without leaving the page (srcdoc, blobs, …).
fn inert(url: &Url) -> bool {
    matches!(url.scheme(), "about" | "data" | "blob")
}

/// `mailto:`, `tel:` and the like: the system's in a window, nothing on a
/// wall screen.
/// Only these go to the system. Everything else (`file:`, `smb:`,
/// `search-ms:`, `ms-*`, app-registered schemes) would let a page or an
/// iframe start programs or open folders, and is dropped.
const SYSTEM_SCHEMES: [&str; 3] = ["mailto", "tel", "sms"];

/// At most one hand-off to the system per this many seconds: WebKitGTK asks
/// about iframes too, so a foreign frame could otherwise start the mail
/// program in a loop.
const SYSTEM_HANDOFF_GAP: Duration = Duration::from_secs(3);
static LAST_HANDOFF: Mutex<Option<Instant>> = Mutex::new(None);

/// `mailto:` keeps only the fields a message needs: some mail programs have
/// honoured `attach=` and similar, which would let a page attach local files.
fn sanitized(url: &Url) -> Url {
    let mut clean = url.clone();
    if url.scheme() == "mailto" {
        const KEEP: [&str; 5] = ["to", "cc", "bcc", "subject", "body"];
        let kept: Vec<(String, String)> = url
            .query_pairs()
            .filter(|(key, _)| KEEP.contains(&key.to_ascii_lowercase().as_str()))
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        clean.set_query(None);
        if !kept.is_empty() {
            clean.query_pairs_mut().extend_pairs(kept);
        }
    }
    clean
}

fn hand_to_system(app: &AppHandle, url: &Url) {
    if !SYSTEM_SCHEMES.contains(&url.scheme()) {
        shell::trace("link-dropped", json!({ "url": url.as_str() }));
        return;
    }
    if shell::is_kiosk(app) {
        shell::trace("link-ignored", json!({ "url": url.as_str() }));
        return;
    }
    {
        let mut last = LAST_HANDOFF.lock().unwrap();
        if last.is_some_and(|at| at.elapsed() < SYSTEM_HANDOFF_GAP) {
            shell::trace("link-throttled", json!({ "url": url.as_str() }));
            return;
        }
        *last = Some(Instant::now());
    }
    let url = sanitized(url);
    shell::trace("link-system", json!({ "url": url.as_str() }));
    let _ = app.opener().open_url(url.as_str(), None::<&str>);
}

pub(crate) fn page_navigation(app: &AppHandle, origin: &Origin, candidate: &Url) -> bool {
    if candidate.origin() == *origin || inert(candidate) {
        return true;
    }
    if !web(candidate) {
        hand_to_system(app, candidate);
        return false;
    }
    // WebView2 asks only for the top frame, so a foreign address here is the
    // page leaving the server. WebKit also asks for every iframe (a Home
    // Assistant dashboard, say): those are allowed, and a top-level move is
    // caught when it starts loading (`page_left_server`).
    if cfg!(windows) {
        open_sheet(app, candidate.clone());
        return false;
    }
    true
}

pub(crate) fn page_new_window(app: &AppHandle, origin: &Origin, candidate: Url) {
    shell::trace("new-window", json!({ "url": candidate.as_str() }));
    if candidate.origin() == *origin {
        // `target=_blank` and `window.open` to the server stay in the window.
        if let Some(page) = app.get_webview(shell::PAGE) {
            let _ = page.navigate(candidate);
        }
    } else if web(&candidate) {
        open_sheet(app, candidate);
    } else if !inert(&candidate) {
        hand_to_system(app, &candidate);
    }
}

/// The top frame started loading another site: bring the dashboard back and
/// show that site in the sheet instead.
pub(crate) fn page_left_server(app: &AppHandle, page: &Webview, url: Url) {
    // Only the top frame reports page loads, so `about:`, `data:` and `blob:`
    // here are not an iframe's content but the whole dashboard replaced by a
    // page someone else made: it goes home too.
    let home = app.state::<shell::Shell>().server.lock().unwrap().clone();
    if let Some(home) = home {
        let _ = page.navigate(home);
    }
    if web(&url) {
        open_sheet(app, url);
    }
}

/// How long the sheet may sit untouched, with nothing playing in it, before
/// the board comes back: a streaming service left on its menu, or a page
/// nobody closed, would otherwise stay on a wall screen indefinitely.
pub(crate) const SHEET_RETURN_IDLE: Duration = Duration::from_secs(10 * 60);

/// The last input the app saw inside the sheet (its opening counts). Windows
/// measures all input itself; WebKitGTK reports the sheet's own events here
/// (`watch_input`), which the dashboard's activity reports never include.
static SHEET_INPUT: Mutex<Option<Instant>> = Mutex::new(None);

fn sheet_input() {
    *SHEET_INPUT.lock().unwrap() = Some(Instant::now());
}

/// Whether an idle sheet goes: only when both are known, how long nobody
/// has touched it and that nothing is playing in it. Where either can't be
/// told (macOS), the sheet stays until its ✕.
fn sheet_should_close(untouched: Option<Duration>, playing: Option<bool>) -> bool {
    matches!((untouched, playing), (Some(idle), Some(false)) if idle >= SHEET_RETURN_IDLE)
}

/// How long nobody has touched the sheet, as far as this platform can tell.
#[cfg_attr(not(windows), allow(unused_variables))]
fn sheet_untouched(system_idle: Option<Duration>) -> Option<Duration> {
    let since_input = SHEET_INPUT.lock().unwrap().map(|at| at.elapsed())?;
    #[cfg(windows)]
    {
        // The system's own last input covers taps in the sheet as well.
        system_idle.map(|system| system.min(since_input))
    }
    #[cfg(target_os = "linux")]
    {
        Some(since_input)
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        None
    }
}

/// Called with the display tick: closes a sheet nobody has touched for
/// `SHEET_RETURN_IDLE` while nothing plays in it, bringing the board back.
/// `page_idle` is the dashboard's own activity, which a tap on the board
/// itself (the sheet's bar, say) refreshes.
pub(crate) fn close_sheet_when_idle(app: &AppHandle, page_idle: Duration, system_idle: Option<Duration>) -> bool {
    let Some(sheet) = app.get_webview(shell::SHEET) else {
        return false;
    };
    let untouched = sheet_untouched(system_idle).map(|idle| idle.min(page_idle));
    // Asking the webview costs a round trip to the event loop: only once
    // the time is up.
    if !untouched.is_some_and(|idle| idle >= SHEET_RETURN_IDLE) {
        return false;
    }
    if !sheet_should_close(untouched, playing(&sheet)) {
        return false;
    }
    shell::trace("sheet-idle", json!({}));
    close_sheet(app);
    true
}

/// Whether the sheet's page is playing sound; None when that can't be told.
#[cfg(windows)]
fn playing(sheet: &Webview) -> Option<bool> {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_8;
    use windows::core::{Interface, BOOL};
    let (tx, rx) = std::sync::mpsc::channel();
    sheet
        .with_webview(move |platform| {
            let answer = unsafe {
                platform
                    .controller()
                    .CoreWebView2()
                    .ok()
                    .and_then(|core| core.cast::<ICoreWebView2_8>().ok())
                    .and_then(|core| {
                        let mut value = BOOL::default();
                        core.IsDocumentPlayingAudio(&mut value).ok().map(|_| value.as_bool())
                    })
            };
            let _ = tx.send(answer);
        })
        .ok()?;
    rx.recv_timeout(Duration::from_secs(2)).ok().flatten()
}

#[cfg(target_os = "linux")]
fn playing(sheet: &Webview) -> Option<bool> {
    use webkit2gtk::WebViewExt;
    let (tx, rx) = std::sync::mpsc::channel();
    sheet
        .with_webview(move |platform| {
            let _ = tx.send(platform.inner().is_playing_audio());
        })
        .ok()?;
    rx.recv_timeout(Duration::from_secs(2)).ok()
}

#[cfg(not(any(windows, target_os = "linux")))]
fn playing(_sheet: &Webview) -> Option<bool> {
    None
}

/// WebKitGTK: every event the sheet's widget receives (a tap, a key, the
/// pointer moving) is use of the sheet.
#[cfg(target_os = "linux")]
fn watch_input(sheet: &Webview) {
    use gtk::prelude::WidgetExt;
    let _ = sheet.with_webview(|platform| {
        platform.inner().connect_event(|_, _| {
            sheet_input();
            gtk::glib::Propagation::Proceed
        });
    });
}

#[cfg(not(target_os = "linux"))]
fn watch_input(_sheet: &Webview) {}

/// Opens a site in the sheet. Called from synchronous commands and from the
/// webview's own navigation callbacks, which run on the event loop. Building a
/// webview waits for the event loop to answer, so on Windows doing it there
/// deadlocks (WebKitGTK doesn't mind); the work goes to a worker thread, as an
/// async command would.
pub(crate) fn open_sheet(app: &AppHandle, url: Url) {
    let later = app.clone();
    tauri::async_runtime::spawn(async move { open_sheet_now(&later, url) });
}

fn open_sheet_now(app: &AppHandle, url: Url) {
    if shell::is_kiosk(app) && strict(app) {
        shell::trace("link-blocked", json!({ "url": url.as_str() }));
        return;
    }
    let Some(window) = app.get_window(shell::MAIN) else {
        shell::trace("sheet-failed", json!({ "why": "no window" }));
        return;
    };
    close_sheet_view(app);
    let host = url.host_str().unwrap_or_default().to_owned();
    let (load_app, popup_app, download_app) = (app.clone(), app.clone(), app.clone());
    let builder = crate::wall::guard(
        WebviewBuilder::new(shell::SHEET, WebviewUrl::External(url.clone())),
        shell::is_kiosk(app),
    )
        .on_navigation(|candidate| web(candidate) || inert(candidate))
        .on_new_window(move |candidate, _| {
            // A site in the sheet that opens a window: the sheet follows it.
            if web(&candidate) {
                if let Some(sheet) = popup_app.get_webview(shell::SHEET) {
                    let _ = sheet.navigate(candidate);
                }
            }
            NewWindowResponse::Deny
        })
        .on_download(move |_, event| match event {
            DownloadEvent::Requested { .. } => !shell::is_kiosk(&download_app),
            _ => true,
        })
        .on_page_load(move |_, payload| {
            // The bar always names the site the sheet is really on.
            if payload.event() == PageLoadEvent::Started {
                let host = payload.url().host_str().unwrap_or_default().to_owned();
                shell::set_overlay(&load_app, shell::Overlay::Sheet { host });
            }
        });
    let scale = window.scale_factor().unwrap_or(1.0);
    let size = window
        .inner_size()
        .map(|s| s.to_logical::<f64>(scale))
        .unwrap_or(LogicalSize::new(1280.0, 800.0));
    let sheet = match window.add_child(
        builder,
        LogicalPosition::new(0.0, 64.0),
        LogicalSize::new(size.width, (size.height - 64.0).max(1.0)),
    ) {
        Ok(sheet) => sheet,
        Err(error) => {
            shell::trace("sheet-failed", json!({ "why": error.to_string() }));
            return;
        }
    };
    crate::wall::native(app, &sheet);
    sheet_input();
    watch_input(&sheet);
    shell::trace("sheet", json!({ "url": url.as_str() }));
    shell::set_overlay(app, shell::Overlay::Sheet { host });
}

fn close_sheet_view(app: &AppHandle) -> bool {
    match app.get_webview(shell::SHEET) {
        Some(sheet) => {
            let _ = sheet.close();
            true
        }
        None => false,
    }
}

pub(crate) fn close_sheet(app: &AppHandle) {
    if close_sheet_view(app) {
        shell::trace("sheet-closed", json!({}));
        shell::settle_overlay(app);
    }
}

/// Window mode: the sheet's site in the system browser, then close the sheet.
pub(crate) fn sheet_in_browser(app: &AppHandle) {
    if shell::is_kiosk(app) {
        return;
    }
    if let Some(url) = app
        .get_webview(shell::SHEET)
        .and_then(|sheet| sheet.url().ok())
    {
        if web(&url) {
            let _ = app.opener().open_url(url.as_str(), None::<&str>);
        }
    }
    close_sheet(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_idle_sheet_closes_only_when_untouched_and_silent() {
        let long = SHEET_RETURN_IDLE;
        let short = SHEET_RETURN_IDLE - Duration::from_secs(1);
        assert!(sheet_should_close(Some(long), Some(false)));
        // Something playing: a film keeps the sheet however long nobody touches it.
        assert!(!sheet_should_close(Some(long * 20), Some(true)));
        // Touched recently.
        assert!(!sheet_should_close(Some(short), Some(false)));
        // Either one unknown (macOS): the sheet stays until its X.
        assert!(!sheet_should_close(None, Some(false)));
        assert!(!sheet_should_close(Some(long), None));
    }

    #[test]
    fn mailto_keeps_only_message_fields() {
        let url = Url::parse("mailto:a@b.example?subject=Hi&attach=/etc/passwd&Body=x&X-Foo=1").unwrap();
        assert_eq!(sanitized(&url).as_str(), "mailto:a@b.example?subject=Hi&Body=x");
        let plain = Url::parse("mailto:a@b.example").unwrap();
        assert_eq!(sanitized(&plain).as_str(), "mailto:a@b.example");
        let tel = Url::parse("tel:+49123").unwrap();
        assert_eq!(sanitized(&tel).as_str(), "tel:+49123");
    }
}
