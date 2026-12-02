use serde::Serialize;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{ipc::CapabilityBuilder, AppHandle, Manager, Webview};
use url::Url;

#[derive(Clone)]
struct Session {
    origin: String,
    token: String,
    generation: u64,
    /// Page loads of the dashboard so far, and the last one whose server
    /// proved its identity key. The bridge answers only a verified load.
    load: u64,
    verified: u64,
}

#[derive(Default)]
pub(crate) struct BridgeState(Mutex<Option<Session>>);

pub(crate) fn prepare(app: &AppHandle, url: &Url, generation: u64) -> Result<String, String> {
    let origin = url.origin().ascii_serialization();
    let token = uuid::Uuid::new_v4().to_string();
    let capability = CapabilityBuilder::new(format!("server-{generation}"))
        .webview(crate::shell::PAGE)
        .remote(format!("{origin}/*"))
        .local(false)
        .permission("allow-desktop-hello")
        .permission("allow-desktop-set-mode")
        .permission("allow-desktop-set-zoom")
        .permission("allow-desktop-reload")
        .permission("allow-desktop-shortcut")
        .permission("allow-desktop-open-link")
        .permission("allow-desktop-display-policy")
        .permission("allow-desktop-match-layout")
        .permission("allow-desktop-exit-app")
        .permission("allow-desktop-leave-fullscreen")
        .permission("allow-desktop-activity")
        .permission("allow-desktop-heartbeat")
        .permission("allow-desktop-notifications");
    app.add_capability(capability)
        .map_err(|_| "internal".to_owned())?;
    *app.state::<BridgeState>().0.lock().unwrap() = Some(Session {
        origin: origin.clone(),
        token: token.clone(),
        generation,
        load: 0,
        verified: 0,
    });
    let script = include_str!("bridge.js")
        .replace(
            "__TIEDENWERK_ORIGIN_JSON__",
            &serde_json::to_string(&origin).unwrap(),
        )
        .replace(
            "__TIEDENWERK_TOKEN_JSON__",
            &serde_json::to_string(&token).unwrap(),
        );
    Ok(script)
}

pub(crate) fn clear(app: &AppHandle, generation: Option<u64>) {
    let state = app.state::<BridgeState>();
    let mut current = state.0.lock().unwrap();
    if generation.is_none()
        || current
            .as_ref()
            .is_some_and(|s| Some(s.generation) == generation)
    {
        *current = None;
    }
}

/// A page load of the dashboard started: its server is checked before the
/// bridge answers it. Returns the generation and the load's number.
pub(crate) fn page_load_started(app: &AppHandle) -> Option<(u64, u64)> {
    let state = app.state::<BridgeState>();
    let mut current = state.0.lock().unwrap();
    let session = current.as_mut()?;
    session.load += 1;
    Some((session.generation, session.load))
}

pub(crate) fn mark_verified(app: &AppHandle, generation: u64, load: u64) {
    let state = app.state::<BridgeState>();
    let mut current = state.0.lock().unwrap();
    if let Some(session) = current.as_mut().filter(|s| s.generation == generation) {
        session.verified = session.verified.max(load);
    }
}

/// How long a command waits for its page load to be verified.
const VERIFY_WAIT: Duration = Duration::from_secs(10);

/// The caller is the dashboard webview, on the server's origin, with the
/// token, and the page it shows came from the server with the kept key.
/// Waits for that check rather than refusing a page that loaded a moment ago.
async fn authenticate(webview: &Webview, token: &str) -> Result<(), String> {
    let app = webview.app_handle();
    let started = Instant::now();
    loop {
        let current_url = webview.url().map_err(|_| "denied".to_owned())?;
        {
            let state = app.state::<BridgeState>();
            let session = state.0.lock().unwrap();
            let Some(session) = session.as_ref() else {
                return Err("denied".to_owned());
            };
            if webview.label() != crate::shell::PAGE
                || current_url.origin().ascii_serialization() != session.origin
                || token != session.token
            {
                return Err("denied".to_owned());
            }
            if session.load > 0 && session.verified == session.load {
                return Ok(());
            }
        }
        if started.elapsed() > VERIFY_WAIT {
            return Err("not-verified".to_owned());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[derive(Serialize)]
pub(crate) struct DesktopHello {
    version: &'static str,
    capabilities: [&'static str; 8],
    kiosk_supported: bool,
    /// `sheet` or `blocked`: what a link to another site does on this
    /// screen (links.rs), so a page can say so instead of a dead tap.
    other_sites: &'static str,
}

#[tauri::command]
pub(crate) async fn desktop_hello(
    webview: Webview,
    token: String,
) -> Result<DesktopHello, String> {
    authenticate(&webview, &token).await?;
    Ok(DesktopHello {
        version: crate::version(),
        capabilities: ["mode", "zoom", "reload", "display", "layout", "exit", "presence", "notify"],
        kiosk_supported: crate::shell::kiosk_supported(),
        other_sites: crate::links::other_sites(webview.app_handle()),
    })
}

/// `kiosk` or `window`. Errors are keys the webapp translates:
/// `kiosk-needs-cage` (Linux outside Cage, §2.11), `kiosk-unsupported`.
#[tauri::command]
pub(crate) async fn desktop_set_mode(
    webview: Webview,
    token: String,
    mode: String,
) -> Result<(), String> {
    authenticate(&webview, &token).await?;
    let kiosk = match mode.as_str() {
        "kiosk" => true,
        "window" => false,
        _ => return Err("bad-mode".to_owned()),
    };
    crate::shell::set_mode_from_page(webview.app_handle(), kiosk).await
}

#[tauri::command]
pub(crate) async fn desktop_set_zoom(
    webview: Webview,
    token: String,
    factor: f64,
) -> Result<(), String> {
    authenticate(&webview, &token).await?;
    if !factor.is_finite() || !(0.25..=4.0).contains(&factor) {
        return Err("bad-zoom".to_owned());
    }
    webview.set_zoom(factor).map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn desktop_reload(
    webview: Webview,
    token: String,
) -> Result<(), String> {
    authenticate(&webview, &token).await?;
    webview.reload().map_err(|e| e.to_string())
}

/// From the injected script: the page is alive (watchdog.rs).
#[tauri::command]
pub(crate) async fn desktop_heartbeat(webview: Webview, token: String) -> Result<(), String> {
    authenticate(&webview, &token).await?;
    crate::watchdog::beat();
    Ok(())
}

/// From the injected script, not the page's API: the app's own keys.
#[tauri::command]
pub(crate) async fn desktop_shortcut(
    webview: Webview,
    token: String,
    name: String,
) -> Result<(), String> {
    authenticate(&webview, &token).await?;
    crate::shell::shortcut(webview.app_handle(), &name);
    Ok(())
}

/// From the injected script: a tapped link to another site, for the sheet.
#[tauri::command]
pub(crate) async fn desktop_open_link(
    webview: Webview,
    token: String,
    url: String,
) -> Result<(), String> {
    authenticate(&webview, &token).await?;
    let url = url::Url::parse(&url).map_err(|_| "bad-url".to_owned())?;
    let page = webview.url().map_err(|_| "denied".to_owned())?;
    if !matches!(url.scheme(), "http" | "https") || url.origin() == page.origin() {
        return Err("bad-url".to_owned());
    }
    crate::links::open_sheet(webview.app_handle(), url);
    Ok(())
}

/// The device's display rules (RFC-025 §7.2), sent on each load and change.
#[tauri::command]
pub(crate) async fn desktop_display_policy(
    webview: Webview,
    token: String,
    policy: crate::display::Policy,
) -> Result<(), String> {
    authenticate(&webview, &token).await?;
    crate::display::set_policy(webview.app_handle(), policy)
}

/// The running layout's design size, or null (§5.2).
#[tauri::command]
pub(crate) async fn desktop_match_layout(
    webview: Webview,
    token: String,
    size: Option<crate::zoom::Size>,
) -> Result<(), String> {
    authenticate(&webview, &token).await?;
    crate::zoom::set_design(webview.app_handle(), size)
}

/// From the webapp's Settings (§5.4): the app asks for the PIN itself, so a
/// page can't quit a wall screen without it. Answers "asked" at once.
#[tauri::command]
pub(crate) async fn desktop_exit_app(webview: Webview, token: String) -> Result<String, String> {
    authenticate(&webview, &token).await?;
    crate::shell::request(webview.app_handle(), "quit");
    Ok("asked".to_owned())
}

#[tauri::command]
pub(crate) async fn desktop_leave_fullscreen(webview: Webview, token: String) -> Result<String, String> {
    authenticate(&webview, &token).await?;
    crate::shell::request(webview.app_handle(), "leave-fullscreen");
    Ok("asked".to_owned())
}

/// A touch or key in the page, throttled by the injected script: it wakes
/// a display that is off and keeps it on (§7.2).
#[tauri::command]
pub(crate) async fn desktop_activity(webview: Webview, token: String) -> Result<(), String> {
    authenticate(&webview, &token).await?;
    crate::display::activity(webview.app_handle());
    Ok(())
}

/// System notifications (RFC-025 §14): Settings says whether this device has
/// them on, and every page load gives the words for the tray in the family's
/// language. The app fetches the notifications itself (notify.rs). Answers
/// `{ enabled, background, permission }`, where `background` is where the app
/// keeps running with its window closed (`tray`, `dock` or `none`) and
/// `permission`, on switching on, what the system said (macOS: `granted`,
/// `denied`, `unsupported`, `pending`, `error`; `null` elsewhere).
#[tauri::command]
pub(crate) async fn desktop_notifications(
    webview: Webview,
    token: String,
    enabled: Option<bool>,
    texts: Option<crate::notify::Texts>,
) -> Result<serde_json::Value, String> {
    authenticate(&webview, &token).await?;
    let app = webview.app_handle().clone();
    Ok(crate::notify::from_page(&app, enabled, texts).await)
}
