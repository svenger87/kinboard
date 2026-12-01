//! System notifications (RFC-025 §14).
//!
//! The web view has no Push API, so the server keeps what the notification
//! pipeline decides for this device in an outbox, and the app fetches it
//! itself: `GET /api/desktop/notifications/inbox?wait=25`, with the
//! dashboard's session cookie, after the server proved its identity key (the
//! same as the PIN and presence, lock.rs). The server holds the request until
//! something is queued, so a notification shows within a second or two. Each
//! is handed out once; the server marks it delivered as it hands it out.
//!
//! Which notifications reach this device is the server's choice (the family,
//! the person, the device's switches and quiet hours); the app shows what it
//! gets. A wall screen gets none unless someone turned them on for it: the
//! switch is per device and off until then.
//!
//! The system's own notification service shows them: a toast on Windows (the
//! installer's Start menu shortcut carries the app's AppUserModelID), the
//! desktop's notification daemon over D-Bus on Linux, Notification Center on
//! macOS (UNUserNotificationCenter). A click brings the window back and opens
//! the notification's page.
//!
//! macOS shows nothing until the user allowed it. The app asks when someone
//! switches notifications on here (and at start, for a device that had them
//! on already), and tells Settings what macOS answered: `granted`, `denied`
//! (the user said no, or turned them off in System Settings), `unsupported`
//! (macOS refuses this build outright, `UNErrorDomain` 1), `pending` (no
//! answer yet) or `error`. Settings turns the switch back off on a refusal
//! rather than pretend.
//!
//! In a window with notifications on, closing the window keeps the app
//! running so notifications still arrive: in the notification area on
//! Windows, in the Dock on macOS. On Linux closing quits as before (a tray
//! there needs a library the desktop may not have).

use crate::{lock, server, shell};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::sync::Notify;

/// "1" when this device has notifications on, as the server last said.
const ENABLED_FILE: &str = "notifications-enabled";
/// The words for the tray and the first-close notice, from the page.
const TEXTS_FILE: &str = "notification-texts.json";
/// The first close to the background was explained.
const HINT_FILE: &str = "background-hint-shown";

/// How long the server holds an inbox request, and how long the app waits
/// for its answer.
const WAIT_SECONDS: u64 = 25;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(WAIT_SECONDS + 15);
/// With notifications off, how often the app asks anyway (the page tells it
/// at once when someone switches them on here).
const IDLE_CHECK: Duration = Duration::from_secs(15 * 60);
/// Without a signed-in dashboard (Connect, the reconnect notice).
const NO_SESSION_RETRY: Duration = Duration::from_secs(20);
/// Notifications waiting for a click at once (each holds a small thread on
/// Linux and macOS); past this, new ones show without a click action.
const MAX_WAITING_FOR_CLICK: usize = 16;

#[derive(Default)]
pub(crate) struct NotifyState {
    enabled: AtomicBool,
    wake: Notify,
    waiting_for_click: AtomicUsize,
}

fn state(app: &AppHandle) -> tauri::State<'_, NotifyState> {
    app.state::<NotifyState>()
}

pub(crate) fn enabled(app: &AppHandle) -> bool {
    state(app).enabled.load(Ordering::SeqCst)
}

fn set_enabled(app: &AppHandle, on: bool) {
    let was = state(app).enabled.swap(on, Ordering::SeqCst);
    if was != on {
        let _ = server::write(app, ENABLED_FILE, if on { "1" } else { "0" });
        shell::trace("notifications", json!({ "enabled": on }));
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
pub(crate) struct Texts {
    pub open: String,
    pub quit: String,
    pub background: String,
}

impl Default for Texts {
    fn default() -> Self {
        Texts {
            open: "Open Tiedenwerk".to_owned(),
            quit: "Quit".to_owned(),
            background: "Tiedenwerk keeps running here so your notifications still arrive.".to_owned(),
        }
    }
}

impl Texts {
    /// Short, single-line words only: they end up in a native menu.
    fn sanitized(self) -> Texts {
        let clean = |s: String, fallback: String, max: usize| {
            let s: String = s.chars().filter(|c| !c.is_control()).take(max).collect();
            if s.trim().is_empty() { fallback } else { s }
        };
        let d = Texts::default();
        Texts {
            open: clean(self.open, d.open, 60),
            quit: clean(self.quit, d.quit, 60),
            background: clean(self.background, d.background, 300),
        }
    }
}

fn texts(app: &AppHandle) -> Texts {
    server::read(app, TEXTS_FILE)
        .and_then(|raw| serde_json::from_str::<Texts>(&raw).ok())
        .map(Texts::sanitized)
        .unwrap_or_default()
}

/// Where the app keeps running with its window closed: `tray`, `dock` or
/// `none` (closing quits).
pub(crate) fn background_kind() -> &'static str {
    if cfg!(windows) {
        "tray"
    } else if cfg!(target_os = "macos") {
        "dock"
    } else {
        "none"
    }
}

/// Whether closing the window should leave the app running.
pub(crate) fn keeps_running(kiosk: bool, notifications: bool, background: &str) -> bool {
    !kiosk && notifications && background != "none"
}

/// What the system said when the app asked to show notifications (macOS).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) enum Permission {
    Granted,
    /// The user said no, now or earlier (System Settings → Notifications).
    Denied,
    /// macOS refuses notifications for this build of the app at all.
    Unsupported,
    /// No answer yet: the question is still on screen.
    Pending,
    Error,
}

impl Permission {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Permission::Granted => "granted",
            Permission::Denied => "denied",
            Permission::Unsupported => "unsupported",
            Permission::Pending => "pending",
            Permission::Error => "error",
        }
    }

    /// `requestAuthorization`'s answer: `granted`, and the error's domain and
    /// code if there was one. `UNErrorDomain` 1 is "Notifications are not
    /// allowed for this application", which no click of the user's changes.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub(crate) fn from_answer(granted: bool, error: Option<(&str, isize)>) -> Permission {
        match error {
            Some(("UNErrorDomain", 1)) => Permission::Unsupported,
            Some(_) => Permission::Error,
            None if granted => Permission::Granted,
            None => Permission::Denied,
        }
    }
}

/// Asks the system for permission to show notifications where it needs one
/// (macOS; it asks the user only the first time). `None` elsewhere.
async fn authorize(app: &AppHandle) -> Option<Permission> {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        let permission = native::authorize().await;
        shell::trace("notifications-permission", json!({ "result": permission.as_str() }));
        Some(permission)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        None
    }
}

/// From the page (bridge.rs): notifications switched on or off for this
/// device, and the words in the family's language. Switched on, the answer
/// carries `permission`, what the system said (macOS; `null` elsewhere).
pub(crate) async fn from_page(app: &AppHandle, switch: Option<bool>, new_texts: Option<Texts>) -> serde_json::Value {
    if let Some(t) = new_texts {
        let t = t.sanitized();
        if t != texts(app) {
            if let Ok(raw) = serde_json::to_string(&t) {
                let _ = server::write(app, TEXTS_FILE, &raw);
            }
            #[cfg(windows)]
            tray::relabel(app, &t);
        }
    }
    let mut permission = None;
    if let Some(on) = switch {
        set_enabled(app, on);
        state(app).wake.notify_one();
        if on {
            permission = authorize(app).await;
        }
    }
    json!({
        "enabled": enabled(app),
        "background": background_kind(),
        "permission": permission.map(Permission::as_str),
    })
}

// ------------------------------------------------------------- the inbox

#[derive(Deserialize, Debug, PartialEq)]
pub(crate) struct Inbox {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub notifications: Vec<Incoming>,
}

#[derive(Deserialize, Debug, PartialEq, Clone)]
pub(crate) struct Incoming {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub url: Option<String>,
}

enum Fetched {
    Got(Inbox),
    /// No signed-in dashboard, or the server refuses the session.
    NoSession,
    /// An older server without the inbox.
    Unsupported,
    Failed,
}

async fn fetch(app: &AppHandle, wait: u64) -> Fetched {
    let Some((url, cookie)) = lock::signed_in_server(app).await else {
        return Fetched::NoSession;
    };
    let Ok(mut target) = url.join("api/desktop/notifications/inbox") else {
        return Fetched::Failed;
    };
    target.set_query(Some(&format!("wait={wait}")));
    let Ok(client) = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return Fetched::Failed;
    };
    let response = match client.get(target).header("Cookie", cookie).send().await {
        Ok(r) => r,
        Err(_) => return Fetched::Failed,
    };
    match response.status().as_u16() {
        200 => match response.json::<Inbox>().await {
            Ok(inbox) => Fetched::Got(inbox),
            Err(_) => Fetched::Failed,
        },
        // The request went away during the wait (the server says nothing).
        204 => Fetched::Got(Inbox { enabled: true, notifications: Vec::new() }),
        401 | 403 => Fetched::NoSession,
        404 | 405 => Fetched::Unsupported,
        _ => Fetched::Failed,
    }
}

/// Seconds before the next try after `failures` failures in a row: 5, 10,
/// 20, … at most two minutes.
pub(crate) fn backoff(failures: u32) -> Duration {
    Duration::from_secs((5u64 << failures.min(5)).min(120))
}

async fn pause(app: &AppHandle, how_long: Duration) {
    let _ = tokio::time::timeout(how_long, state(app).wake.notified()).await;
}

pub(crate) fn start(app: &AppHandle) {
    let on = server::read(app, ENABLED_FILE).as_deref() == Some("1");
    state(app).enabled.store(on, Ordering::SeqCst);
    // Clicks and notifications while the window is in front (macOS), set up
    // before anything shows, and the question for a device that had
    // notifications on before the app asked for them (1.50.0 never did).
    #[cfg(target_os = "macos")]
    {
        native::install(app);
        if on {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                authorize(&app).await;
            });
        }
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut failures = 0u32;
        loop {
            let on = enabled(&app);
            // Off: one look now and then, and at once when the page says so.
            if !on {
                pause(&app, IDLE_CHECK).await;
            }
            let on = enabled(&app);
            let asked = std::time::Instant::now();
            match fetch(&app, if on { WAIT_SECONDS } else { 0 }).await {
                Fetched::Got(inbox) => {
                    failures = 0;
                    set_enabled(&app, inbox.enabled);
                    let empty = inbox.notifications.is_empty();
                    for n in inbox.notifications {
                        show(&app, n);
                    }
                    // A server or proxy that answers at once instead of
                    // waiting must not turn this into a busy loop.
                    if empty && asked.elapsed() < Duration::from_secs(2) {
                        pause(&app, Duration::from_secs(5)).await;
                    }
                }
                Fetched::NoSession => pause(&app, NO_SESSION_RETRY).await,
                Fetched::Unsupported => {
                    set_enabled(&app, false);
                }
                Fetched::Failed => {
                    failures = failures.saturating_add(1);
                    if failures == 3 {
                        shell::trace("notifications-unreachable", json!({}));
                    }
                    pause(&app, backoff(failures)).await;
                }
            }
        }
    });
}

// ------------------------------------------------------------- showing

/// The server's own page a click opens. Pushes carry paths ("/todos");
/// anything else opens Home (webapp: lib/notifications/desktop.ts).
pub(crate) fn safe_path(url: Option<&str>) -> String {
    match url {
        Some(p)
            if p.starts_with('/')
                && !p.starts_with("//")
                && !p.contains('\\')
                && !p.chars().any(char::is_control)
                && p.len() <= 2000 =>
        {
            p.to_owned()
        }
        _ => "/".to_owned(),
    }
}

fn clip(text: &str, max: usize) -> String {
    let mut chars = text.chars().filter(|c| *c == '\n' || !c.is_control());
    let kept: String = chars.by_ref().take(max).collect();
    if chars.next().is_some() {
        format!("{kept}…")
    } else {
        kept
    }
}

/// What the page runs on a click: its own router opens the page (no reload),
/// else the app loads the path.
pub(crate) fn open_script(path: &str) -> String {
    let path = serde_json::to_string(path).unwrap_or_else(|_| "\"/\"".to_owned());
    format!(
        "(()=>{{const p={path};if(window.dispatchEvent(new CustomEvent('tiedenwerk-desktop-open',{{detail:p,cancelable:true}})))window.location.assign(p);}})()"
    )
}

/// Brings the dashboard back and opens `path` in it.
pub(crate) fn open(app: &AppHandle, path: String) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        bring_back(&handle);
        let Some(page) = handle.get_webview(shell::PAGE) else { return };
        let server = shell::state(&handle).server.lock().unwrap().clone();
        // Only into the server's own page, never into a site it navigated to.
        let same = match (page.url(), server) {
            (Ok(now), Some(server)) => now.origin() == server.origin(),
            _ => false,
        };
        if same {
            let _ = page.eval(open_script(&path));
        }
    });
}

/// The window back in front: from a click, the tray, the Dock or a second start.
pub(crate) fn bring_back(app: &AppHandle) {
    if let Some(window) = app.get_window(shell::MAIN) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn show(app: &AppHandle, n: Incoming) {
    let title = clip(&n.title, 200);
    let body = clip(&n.body, 1000);
    let path = safe_path(n.url.as_deref());
    let click = state(app).waiting_for_click.load(Ordering::SeqCst) < MAX_WAITING_FOR_CLICK;
    shell::trace("notification", json!({ "path": path }));
    if let Err(error) = native::show(app, &title, &body, path, click) {
        shell::trace("notification-failed", json!({ "error": error }));
    }
}

/// The identifier of a macOS notification request: unique, and with the page
/// a click opens, so that a click still finds it after the app restarted.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn request_id(unique: &str, path: Option<&str>) -> String {
    match path {
        Some(path) => format!("{unique} {path}"),
        None => unique.to_owned(),
    }
}

/// The page a clicked macOS notification opens, if it has one; checked again,
/// the identifier comes back from the system.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn path_from_request_id(id: &str) -> Option<String> {
    id.split_once(' ').map(|(_, path)| safe_path(Some(path)))
}

/// Counts a notification waiting for its click while `f` runs.
#[allow(dead_code)]
fn waiting<T>(app: &AppHandle, f: impl FnOnce() -> T) -> T {
    let s = state(app);
    s.waiting_for_click.fetch_add(1, Ordering::SeqCst);
    let out = f();
    s.waiting_for_click.fetch_sub(1, Ordering::SeqCst);
    out
}

#[cfg(windows)]
mod native {
    use tauri::AppHandle;
    use tauri_winrt_notification::Toast;

    /// The AppUserModelID Windows shows a toast under: the identifier, which
    /// the installer's Start menu shortcut carries (Tauri's NSIS template).
    /// A build run from `target/` has no shortcut; it borrows PowerShell's,
    /// as tauri-plugin-notification does, so toasts show while developing.
    fn app_id(app: &AppHandle) -> String {
        let from_target = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|dir| dir.to_path_buf()))
            .is_some_and(|dir| {
                let dir = dir.to_string_lossy().to_lowercase();
                dir.ends_with("\\target\\debug") || dir.ends_with("\\target\\release")
            });
        if from_target {
            Toast::POWERSHELL_APP_ID.to_owned()
        } else {
            app.config().identifier.clone()
        }
    }

    pub(super) fn show(app: &AppHandle, title: &str, body: &str, path: String, click: bool) -> Result<(), String> {
        let (id, title, body, app) = (app_id(app), title.to_owned(), body.to_owned(), app.clone());
        // Its own thread: WinRT is set up per thread, and a slow
        // notification service must not hold the inbox loop.
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::Builder::new()
            .name("toast".into())
            .spawn(move || {
                let mut toast = Toast::new(&id).title(&title).text1(&body);
                if click {
                    // In-process: a click while the toast is up, or in the
                    // Action Centre while the app runs. A click after the app
                    // ended starts it from the shortcut instead.
                    toast = toast.on_activated(move |_| {
                        super::open(&app, path.clone());
                        Ok(())
                    });
                }
                let _ = sender.send(toast.show().map_err(|e| e.to_string()));
            })
            .map_err(|e| e.to_string())?;
        receiver
            .recv_timeout(std::time::Duration::from_secs(10))
            .map_err(|_| "toast-timeout".to_owned())?
    }
}

#[cfg(target_os = "linux")]
mod native {
    use tauri::AppHandle;

    pub(super) fn show(app: &AppHandle, title: &str, body: &str, path: String, click: bool) -> Result<(), String> {
        let open = super::texts(app).open;
        let mut notification = notify_rust::Notification::new();
        notification
            .appname("Tiedenwerk")
            .summary(title)
            .body(body);
        if click {
            // "default" is a click on the notification itself.
            notification.action("default", &open);
        }
        let handle = notification.show().map_err(|e| e.to_string())?;
        if click {
            let app = app.clone();
            std::thread::Builder::new()
                .name("notification".into())
                .stack_size(256 * 1024)
                .spawn(move || {
                    super::waiting(&app.clone(), || {
                        handle.wait_for_action(|action| {
                            if action == "default" {
                                super::open(&app, path);
                            }
                        })
                    })
                })
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod native {
    //! UNUserNotificationCenter, the framework macOS asks permission for.
    //! (The NSUserNotificationCenter that 1.50.0 used never asks, and current
    //! macOS drops what it posts for an app that isn't notarised.)

    use super::Permission;
    use crate::shell;
    use block2::{DynBlock, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{define_class, msg_send, AnyThread, DefinedClass};
    use objc2_foundation::{NSBundle, NSError, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotification, UNNotificationDefaultActionIdentifier,
        UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse, UNNotificationSound,
        UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };
    use serde_json::json;
    use std::sync::Mutex;
    use std::time::Duration;
    use tauri::AppHandle;

    /// How long Settings waits for the user's answer to macOS's question.
    const ASK_TIMEOUT: Duration = Duration::from_secs(120);

    /// The notification center throws (and the app aborts) in a process that
    /// isn't an app bundle: a binary run from `target/`.
    fn bundled() -> bool {
        let bundle = NSBundle::mainBundle();
        bundle.bundleIdentifier().is_some() && bundle.bundlePath().to_string().ends_with(".app")
    }

    pub(crate) struct Ivars {
        app: AppHandle,
    }

    define_class!(
        // SAFETY: NSObject has no subclassing requirements, and Delegate
        // does not implement Drop.
        #[unsafe(super(NSObject))]
        #[name = "TiedenwerkNotificationDelegate"]
        #[ivars = Ivars]
        pub(crate) struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            // With the window in front, macOS shows nothing unless told to.
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &UNUserNotificationCenter,
                _notification: &UNNotification,
                handler: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                handler.call((UNNotificationPresentationOptions::Banner
                    | UNNotificationPresentationOptions::List
                    | UNNotificationPresentationOptions::Sound,));
            }

            // A click: the window back, and the notification's page.
            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                handler: &DynBlock<dyn Fn()>,
            ) {
                // SAFETY: an immutable string constant of the framework.
                let default = unsafe { UNNotificationDefaultActionIdentifier };
                if response.actionIdentifier().to_string() == default.to_string() {
                    let id = response.notification().request().identifier().to_string();
                    let app = &self.ivars().app;
                    match super::path_from_request_id(&id) {
                        Some(path) => super::open(app, path),
                        None => {
                            let handle = app.clone();
                            let _ = app.run_on_main_thread(move || super::bring_back(&handle));
                        }
                    }
                }
                handler.call(());
            }
        }
    );

    /// The delegate for clicks and for notifications while the window is in
    /// front. The center keeps only a weak reference, so it lives as long as
    /// the app.
    pub(super) fn install(app: &AppHandle) {
        if !bundled() {
            shell::trace("notifications-unavailable", json!({ "reason": "no-app-bundle" }));
            return;
        }
        let delegate = Delegate::alloc().set_ivars(Ivars { app: app.clone() });
        // SAFETY: NSObject's init on a freshly allocated object.
        let delegate: Retained<Delegate> = unsafe { msg_send![super(delegate), init] };
        let center = UNUserNotificationCenter::currentNotificationCenter();
        center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        let _ = Retained::into_raw(delegate);
    }

    fn error_detail(error: *mut NSError) -> Option<(String, isize, String)> {
        // SAFETY: the framework passes a valid NSError or nil.
        let error = unsafe { error.as_ref() }?;
        Some((error.domain().to_string(), error.code(), error.localizedDescription().to_string()))
    }

    /// Asks once; the request's answer comes on another thread.
    fn request(answer: tokio::sync::oneshot::Sender<Permission>) {
        let answer = Mutex::new(Some(answer));
        let block = RcBlock::new(move |granted: Bool, error: *mut NSError| {
            let detail = error_detail(error);
            let permission =
                Permission::from_answer(granted.as_bool(), detail.as_ref().map(|(domain, code, _)| (domain.as_str(), *code)));
            match &detail {
                Some((domain, code, message)) => shell::trace(
                    "notifications-authorization",
                    json!({ "result": permission.as_str(), "domain": domain, "code": code, "error": message }),
                ),
                None => shell::trace("notifications-authorization", json!({ "result": permission.as_str() })),
            }
            if let Some(answer) = answer.lock().unwrap_or_else(|e| e.into_inner()).take() {
                let _ = answer.send(permission);
            }
        });
        let center = UNUserNotificationCenter::currentNotificationCenter();
        center.requestAuthorizationWithOptions_completionHandler(
            UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
            &block,
        );
    }

    /// Permission to show notifications: macOS asks the user the first time,
    /// and answers from the user's choice after that.
    pub(super) async fn authorize() -> Permission {
        if !bundled() {
            shell::trace("notifications-authorization", json!({ "result": "error", "error": "no-app-bundle" }));
            return Permission::Error;
        }
        let (sender, receiver) = tokio::sync::oneshot::channel();
        request(sender);
        match tokio::time::timeout(ASK_TIMEOUT, receiver).await {
            Ok(Ok(permission)) => permission,
            Ok(Err(_)) => Permission::Error,
            Err(_) => {
                shell::trace("notifications-authorization", json!({ "result": "pending" }));
                Permission::Pending
            }
        }
    }

    pub(super) fn show(_app: &AppHandle, title: &str, body: &str, path: String, click: bool) -> Result<(), String> {
        if !bundled() {
            return Err("no-app-bundle".to_owned());
        }
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(title));
        content.setBody(&NSString::from_str(body));
        content.setSound(Some(&*UNNotificationSound::defaultSound()));
        let unique = uuid::Uuid::new_v4().to_string();
        let id = super::request_id(&unique, click.then_some(path.as_str()));
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(&NSString::from_str(&id), &content, None);
        // Not delivered (not allowed, or refused for this build): the log
        // says why, as the toast and D-Bus errors do on the others.
        let done = RcBlock::new(|error: *mut NSError| {
            if let Some((domain, code, message)) = error_detail(error) {
                shell::trace("notification-failed", json!({ "domain": domain, "code": code, "error": message }));
            }
        });
        UNUserNotificationCenter::currentNotificationCenter().addNotificationRequest_withCompletionHandler(&request, Some(&*done));
        Ok(())
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
mod native {
    pub(super) fn show(_: &tauri::AppHandle, _: &str, _: &str, _: String, _: bool) -> Result<(), String> {
        Err("unsupported".to_owned())
    }
}

// ------------------------------------------------------------- closing

/// The window's close button with notifications on: hide instead of quit.
/// Returns whether it did.
pub(crate) fn close_to_background(app: &AppHandle) -> bool {
    if !keeps_running(shell::is_kiosk(app), enabled(app), background_kind()) {
        return false;
    }
    let Some(window) = app.get_window(shell::MAIN) else { return false };
    #[cfg(windows)]
    if tray::ensure(app).is_err() {
        // No icon to come back from: quit as before rather than vanish.
        return false;
    }
    let _ = window.hide();
    shell::trace("to-background", json!({ "where": background_kind() }));
    if server::read(app, HINT_FILE).is_none() {
        let _ = server::write(app, HINT_FILE, "1");
        let words = texts(app).background;
        let _ = native::show(app, "Tiedenwerk", &words, "/".to_owned(), false);
    }
    true
}

#[cfg(windows)]
mod tray {
    use super::Texts;
    use tauri::{
        menu::{Menu, MenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
        AppHandle,
    };

    const ID: &str = "tiedenwerk";

    fn menu(app: &AppHandle, t: &Texts) -> tauri::Result<Menu<tauri::Wry>> {
        let open = MenuItem::with_id(app, "tray-open", &t.open, true, None::<&str>)?;
        let quit = MenuItem::with_id(app, "tray-quit", &t.quit, true, None::<&str>)?;
        Menu::with_items(app, &[&open, &quit])
    }

    /// The notification area icon, made the first time the window closes to it.
    pub(super) fn ensure(app: &AppHandle) -> tauri::Result<()> {
        if app.tray_by_id(ID).is_some() {
            return Ok(());
        }
        let mut builder = TrayIconBuilder::with_id(ID)
            .tooltip("Tiedenwerk")
            .menu(&menu(app, &super::texts(app))?)
            .show_menu_on_left_click(false)
            .on_menu_event(|app, event| match event.id().as_ref() {
                "tray-open" => super::bring_back(app),
                "tray-quit" => crate::shell::quit(app),
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    super::bring_back(tray.app_handle());
                }
            });
        if let Some(icon) = app.default_window_icon() {
            builder = builder.icon(icon.clone());
        }
        builder.build(app).map(|_| ())
    }

    pub(super) fn relabel(app: &AppHandle, t: &Texts) {
        if let (Some(tray), Ok(menu)) = (app.tray_by_id(ID), menu(app, t)) {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_click_opens_only_the_servers_own_pages() {
        assert_eq!(safe_path(Some("/todos")), "/todos");
        assert_eq!(safe_path(Some("/cameras?live=door%201")), "/cameras?live=door%201");
        assert_eq!(safe_path(Some("/settings/creatures#inbox")), "/settings/creatures#inbox");
        for bad in [
            "https://evil.example/",
            "//evil.example/x",
            "/\\evil.example",
            "javascript:alert(1)",
            "todos",
            "/a\nb",
            "",
        ] {
            assert_eq!(safe_path(Some(bad)), "/", "{bad:?}");
        }
        assert_eq!(safe_path(None), "/");
    }

    #[test]
    fn the_click_script_quotes_the_path() {
        let script = open_script("/x');alert(1);('");
        assert!(script.contains(r#"const p="/x');alert(1);('";"#), "{script}");
        let script = open_script("/</script>\"");
        assert!(script.contains(r#"const p="/</script>\"";"#), "{script}");
        assert!(script.contains("'tiedenwerk-desktop-open'"));
    }

    #[test]
    fn the_inbox_answer_reads_with_missing_fields() {
        let inbox: Inbox = serde_json::from_str(
            r#"{"enabled":true,"notifications":[{"id":"1","title":"Milk","body":"2 items","url":"/einkaufen","tag":"shopping-update","created_at":"2026-12-01T10:00:00Z"},{"title":"Only a title"}]}"#,
        )
        .unwrap();
        assert!(inbox.enabled);
        assert_eq!(inbox.notifications.len(), 2);
        assert_eq!(inbox.notifications[0].url.as_deref(), Some("/einkaufen"));
        assert_eq!(inbox.notifications[1].body, "");
        let off: Inbox = serde_json::from_str(r#"{"enabled":false}"#).unwrap();
        assert_eq!(off, Inbox { enabled: false, notifications: vec![] });
    }

    #[test]
    fn long_text_is_cut_and_control_characters_dropped() {
        assert_eq!(clip("a\u{7}b\nc", 10), "ab\nc");
        assert_eq!(clip("abcdef", 3), "abc…");
        assert_eq!(clip("äöü", 3), "äöü");
    }

    #[test]
    fn closing_keeps_the_app_only_for_a_window_with_notifications_on() {
        assert!(keeps_running(false, true, "tray"));
        assert!(keeps_running(false, true, "dock"));
        // A wall screen, notifications off, or Linux: closing quits.
        assert!(!keeps_running(true, true, "tray"));
        assert!(!keeps_running(false, false, "tray"));
        assert!(!keeps_running(false, true, "none"));
    }

    #[test]
    fn retries_slow_down_to_two_minutes() {
        assert_eq!(backoff(1), Duration::from_secs(10));
        assert_eq!(backoff(2), Duration::from_secs(20));
        assert_eq!(backoff(10), Duration::from_secs(120));
    }

    #[test]
    fn the_pages_words_are_kept_short_and_single_line() {
        let t = Texts { open: "Öffnen\r\n".into(), quit: "  ".into(), background: "x".repeat(400) }.sanitized();
        assert_eq!(t.open, "Öffnen");
        assert_eq!(t.quit, "Quit");
        assert_eq!(t.background.chars().count(), 300);
    }

    #[test]
    fn macos_answers_map_to_what_settings_shows() {
        assert_eq!(Permission::from_answer(true, None), Permission::Granted);
        assert_eq!(Permission::from_answer(false, None), Permission::Denied);
        // "Notifications are not allowed for this application".
        assert_eq!(Permission::from_answer(false, Some(("UNErrorDomain", 1))), Permission::Unsupported);
        assert_eq!(Permission::from_answer(false, Some(("UNErrorDomain", 1401))), Permission::Error);
        assert_eq!(Permission::from_answer(false, Some(("NSCocoaErrorDomain", 1))), Permission::Error);
        assert_eq!(Permission::Unsupported.as_str(), "unsupported");
    }

    #[test]
    fn a_macos_click_finds_its_page_in_the_request_id() {
        let id = request_id("6f1c", Some("/cameras?live=door%201"));
        assert_eq!(path_from_request_id(&id).as_deref(), Some("/cameras?live=door%201"));
        assert_eq!(path_from_request_id(&request_id("6f1c", None)), None);
        // What comes back from the system is checked again.
        assert_eq!(path_from_request_id("x https://evil.example/").as_deref(), Some("/"));
    }

    #[test]
    fn background_kind_matches_the_platform() {
        let kind = background_kind();
        if cfg!(target_os = "linux") {
            assert_eq!(kind, "none");
        }
        assert!(["tray", "dock", "none"].contains(&kind));
    }
}
