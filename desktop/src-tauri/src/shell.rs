//! The dashboard window: the server's page, and the app's own overlay on top
//! of it (the reconnect notice, the app menu, the link sheet's bar).
//!
//! Everything the app shows over the dashboard is inside the dashboard's
//! window (RFC-025 §5.3, §6.2): a second window could end up behind a wall
//! screen's always-on-top fullscreen, and a child must never get one.

use crate::{bridge, wall, links, lock, server, updates};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{
    webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder},
    window::WindowBuilder,
    AppHandle, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize, Webview,
    WebviewUrl, Window, WindowEvent,
};
use tokio::sync::oneshot;
use url::Url;

pub(crate) const MAIN: &str = "main";
pub(crate) const PAGE: &str = "page";
pub(crate) const OVERLAY: &str = "overlay";
pub(crate) const SHEET: &str = "sheet";
pub(crate) const SETUP: &str = "setup";

const SHEET_BAR: f64 = 64.0;

#[derive(Clone, Serialize, Default, PartialEq, Debug)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub(crate) enum Overlay {
    #[default]
    Hidden,
    Reconnect,
    Menu,
    Sheet {
        host: String,
    },
    Notice {
        key: String,
        detail: String,
        confirm: bool,
    },
    /// The Settings PIN before `then` on a wall screen (§5.4); `confirm` when
    /// the family has no PIN. `error` is the last attempt's (`wrong`, …).
    Lock {
        then: String,
        confirm: bool,
        checking: bool,
        error: Option<String>,
    },
}

#[derive(Default)]
pub(crate) struct Shell {
    pub generation: AtomicU64,
    pub kiosk: AtomicBool,
    /// Wall screen switched to a window from the menu: stays a window,
    /// whatever the page asks, until the next start (§5.4), the menu's
    /// Fullscreen or F11, or half an hour nobody uses it.
    pub left_fullscreen: AtomicBool,
    /// When it was left: the idle return counts from here at the earliest.
    pub left_at: Mutex<Option<std::time::Instant>>,
    /// The server stopped answering; the reconnect notice is due.
    pub offline: AtomicBool,
    pub overlay: Mutex<Overlay>,
    pub server: Mutex<Option<Url>>,
    pub notice_reply: Mutex<Option<oneshot::Sender<bool>>>,
    /// The PIN was given for the menu that is open now; gone when it closes.
    pub unlocked: AtomicBool,
    /// The dashboard is being reopened at another address: no window for a
    /// moment, which must not quit the app.
    pub reopening: AtomicBool,
    /// Why the dashboard was closed for its server's key, for Connect to say
    /// (it may be built after the fact and read it when it loads).
    pub identity_problem: Mutex<Option<String>>,
}

pub(crate) fn state(app: &AppHandle) -> tauri::State<'_, Shell> {
    app.state::<Shell>()
}

pub(crate) fn is_kiosk(app: &AppHandle) -> bool {
    state(app).kiosk.load(Ordering::SeqCst)
}

fn current_generation(app: &AppHandle) -> u64 {
    state(app).generation.load(Ordering::SeqCst)
}

fn next_generation(app: &AppHandle) -> u64 {
    state(app).generation.fetch_add(1, Ordering::SeqCst) + 1
}

// ---------------------------------------------------------------- test log

/// Debug builds only: one JSON line per shell event, for the dev/ tests.
pub(crate) fn trace(event: &str, detail: serde_json::Value) {
    crate::applog::write(event, &detail);
    #[cfg(debug_assertions)]
    if let Ok(path) = std::env::var("TIEDENWERK_TEST_TRACE") {
        use std::io::Write;
        // One line at a time: the radar, display and key threads trace too.
        static WRITING: Mutex<()> = Mutex::new(());
        let _one = WRITING.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let _ = writeln!(file, "{}", json!({ "event": event, "detail": detail }));
        }
    }
    #[cfg(not(debug_assertions))]
    let _ = (event, detail);
}

// ------------------------------------------------------------- the platform

pub(crate) fn kiosk_supported() -> bool {
    #[cfg(target_os = "linux")]
    {
        // §2.11: Linux wall screens run under Cage. Cage starts the app as its
        // child; the session variables are a second chance for wrappers.
        let by_env = [
            "XDG_CURRENT_DESKTOP",
            "XDG_SESSION_DESKTOP",
            "DESKTOP_SESSION",
        ]
        .iter()
        .filter_map(|name| std::env::var(name).ok())
        .any(|value| {
            value
                .to_ascii_lowercase()
                .split(':')
                .any(|part| part == "cage")
        });
        by_env || ancestor_named("cage")
    }
    #[cfg(target_os = "macos")]
    {
        false
    }
    #[cfg(windows)]
    {
        true
    }
}

#[cfg(target_os = "linux")]
fn ancestor_named(name: &str) -> bool {
    let mut pid = std::os::unix::process::parent_id();
    for _ in 0..6 {
        if pid <= 1 {
            return false;
        }
        let comm = std::fs::read_to_string(format!("/proc/{pid}/comm")).unwrap_or_default();
        if comm.trim() == name {
            return true;
        }
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
        // The fields after the parenthesised command: state, ppid, …
        pid = stat
            .rsplit_once(')')
            .and_then(|(_, rest)| rest.split_whitespace().nth(1))
            .and_then(|ppid| ppid.parse().ok())
            .unwrap_or(0);
    }
    false
}

pub(crate) fn last_kiosk_mode(app: &AppHandle) -> bool {
    kiosk_supported() && server::read(app, server::MODE_FILE).as_deref() == Some("kiosk")
}

// ---------------------------------------------------------------- geometry

#[derive(Deserialize, Serialize)]
struct WindowGeometry {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale: f64,
}

impl WindowGeometry {
    fn valid(&self) -> bool {
        (640..=10000).contains(&self.width)
            && (480..=10000).contains(&self.height)
            && (-20000..=20000).contains(&self.x)
            && (-20000..=20000).contains(&self.y)
            && self.scale.is_finite()
            && (0.5..=4.0).contains(&self.scale)
    }
}

fn load_geometry(app: &AppHandle) -> Option<WindowGeometry> {
    let raw = server::read(app, server::GEOMETRY_FILE)?;
    let geometry: WindowGeometry = serde_json::from_str(&raw).ok()?;
    if !geometry.valid() {
        return None;
    }
    let visible = app.available_monitors().ok()?.iter().any(|monitor| {
        let (position, size) = (monitor.position(), monitor.size());
        let overlap_x = (i64::from(geometry.x) + i64::from(geometry.width))
            .min(i64::from(position.x) + i64::from(size.width))
            - i64::from(geometry.x).max(i64::from(position.x));
        let overlap_y = (i64::from(geometry.y) + i64::from(geometry.height))
            .min(i64::from(position.y) + i64::from(size.height))
            - i64::from(geometry.y).max(i64::from(position.y));
        overlap_x >= 100 && overlap_y >= 100
    });
    visible.then_some(geometry)
}

pub(crate) fn save_geometry(window: &Window) {
    if window.is_fullscreen().unwrap_or(true) || is_kiosk(window.app_handle()) {
        return;
    }
    let (Ok(position), Ok(size), Ok(scale)) = (
        window.outer_position(),
        window.inner_size(),
        window.scale_factor(),
    ) else {
        return;
    };
    let geometry = WindowGeometry {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
        scale,
    };
    if geometry.valid() {
        if let Ok(raw) = serde_json::to_string(&geometry) {
            let _ = server::write(window.app_handle(), server::GEOMETRY_FILE, &raw);
        }
    }
}

fn restore_geometry(window: &Window) {
    if let Some(geometry) = load_geometry(window.app_handle()) {
        let _ = window.set_size(PhysicalSize::new(geometry.width, geometry.height));
        let _ = window.set_position(PhysicalPosition::new(geometry.x, geometry.y));
    }
}

// -------------------------------------------------------------- the modes

pub(crate) fn enable_kiosk_autostart(app: &AppHandle) {
    if server::read(app, server::AUTOSTART_CHOICE_FILE).is_some() {
        return;
    }
    match crate::autostart::enable(app) {
        Ok(()) => {
            let _ = server::write(app, server::AUTOSTART_CHOICE_FILE, "automatic");
            trace("autostart", json!({ "enabled": crate::autostart::is_enabled(app) }));
        }
        Err(error) => trace("autostart-failed", json!({ "error": error })),
    }
}

/// Applies a mode to the dashboard window. `kiosk` = the wall screen.
pub(crate) fn apply_mode(app: &AppHandle, kiosk: bool) -> Result<(), String> {
    let Some(window) = app.get_window(MAIN) else {
        return Err("no-window".to_owned());
    };
    if kiosk {
        if !kiosk_supported() {
            return Err(if cfg!(target_os = "linux") {
                "kiosk-needs-cage"
            } else {
                "kiosk-unsupported"
            }
            .to_owned());
        }
        if state(app).left_fullscreen.load(Ordering::SeqCst) {
            return Ok(());
        }
        save_geometry(&window);
        state(app).kiosk.store(true, Ordering::SeqCst);
        window.set_decorations(false).map_err(|e| e.to_string())?;
        crate::monitor::place(&window);
        window.set_fullscreen(true).map_err(|e| e.to_string())?;
        window.set_always_on_top(true).map_err(|e| e.to_string())?;
        wall::follow_mode(app, true);
        crate::display::tick(app);
        crate::zoom::apply(app);
        enable_kiosk_autostart(app);
    } else {
        let was_kiosk = state(app).kiosk.swap(false, Ordering::SeqCst);
        wall::follow_mode(app, false);
        crate::display::tick(app);
        window.set_always_on_top(false).map_err(|e| e.to_string())?;
        window.set_fullscreen(false).map_err(|e| e.to_string())?;
        window.set_decorations(true).map_err(|e| e.to_string())?;
        if let Some(page) = app.get_webview(PAGE) {
            let _ = page.set_zoom(1.0);
            crate::zoom::forget_applied();
        }
        if was_kiosk {
            restore_geometry(&window);
        }
    }
    trace("mode", json!({ "kiosk": kiosk }));
    refresh_overlay(app);
    Ok(())
}

/// Whether someone at this PC said yes to it being a wall screen for this
/// server (decided with the owner, 2026-11-30): the page alone can't make a
/// PC fullscreen, always on top and start with the computer.
pub(crate) fn wall_screen_confirmed(app: &AppHandle, url: &Url) -> bool {
    server::read(app, server::WALL_SCREEN_CONFIRMED_FILE).as_deref()
        == Some(url.origin().ascii_serialization().as_str())
}

/// The page's choice of mode (`setMode`), remembered for the next start. The
/// first switch to a wall screen asks here, in the app's own overlay.
pub(crate) async fn set_mode_from_page(app: &AppHandle, kiosk: bool) -> Result<(), String> {
    if kiosk && !is_kiosk(app) {
        if !kiosk_supported() {
            return Err(if cfg!(target_os = "linux") {
                "kiosk-needs-cage"
            } else {
                "kiosk-unsupported"
            }
            .to_owned());
        }
        let url = state(app).server.lock().unwrap().clone().ok_or("no-window")?;
        if !wall_screen_confirmed(app, &url) {
            let host = url.host_str().unwrap_or_default().to_owned();
            if !ask(app, "wall-screen", &host).await {
                trace("wall-screen-declined", json!({}));
                return Err("declined".to_owned());
            }
            server::write(
                app,
                server::WALL_SCREEN_CONFIRMED_FILE,
                &url.origin().ascii_serialization(),
            )?;
            trace("wall-screen-confirmed", json!({}));
        }
    }
    apply_mode(app, kiosk)?;
    server::write(
        app,
        server::MODE_FILE,
        if kiosk { "kiosk" } else { "window" },
    )
}

/// Whether this PC is a wall screen for `server`, the same test as at start:
/// the page asked for wall-screen mode (kept in the mode file) and someone
/// here said yes to it for this server. Pure: the tests drive it.
fn wall_screen(supported: bool, mode: Option<&str>, confirmed: Option<&str>, server: &str) -> bool {
    supported && mode == Some("kiosk") && confirmed == Some(server)
}

fn wall_screen_for(app: &AppHandle, url: &Url) -> bool {
    wall_screen(
        kiosk_supported(),
        server::read(app, server::MODE_FILE).as_deref(),
        server::read(app, server::WALL_SCREEN_CONFIRMED_FILE).as_deref(),
        &url.origin().ascii_serialization(),
    )
}

fn is_wall_screen(app: &AppHandle) -> bool {
    let url = state(app).server.lock().unwrap().clone();
    url.is_some_and(|url| wall_screen_for(app, &url))
}

#[derive(Debug, PartialEq, Eq)]
enum FullscreenStep {
    /// Already the wall screen: nothing to do.
    Nothing,
    /// A wall screen in a window: back to wall-screen mode, as at start.
    WallScreen,
    /// An ordinary PC: the window's own fullscreen, on or off.
    ToggleWindow,
}

/// What "Fullscreen" (the menu, F11) does. Pure: the tests drive it.
fn fullscreen_step(kiosk: bool, wall_screen: bool) -> FullscreenStep {
    if kiosk {
        FullscreenStep::Nothing
    } else if wall_screen {
        FullscreenStep::WallScreen
    } else {
        FullscreenStep::ToggleWindow
    }
}

/// The menu's "Fullscreen" and F11. On a wall screen that was taken out of
/// fullscreen this is wall-screen mode again (keep-awake, the display's
/// night, always on top), not just a fullscreen window that never sleeps.
fn fullscreen(app: &AppHandle) {
    match fullscreen_step(is_kiosk(app), is_wall_screen(app)) {
        FullscreenStep::Nothing => {}
        FullscreenStep::WallScreen => {
            if let Err(error) = return_to_wall(app, "fullscreen") {
                trace("wall-screen-back-failed", json!({ "error": error }));
            }
        }
        FullscreenStep::ToggleWindow => toggle_window_fullscreen(app),
    }
}

fn return_to_wall(app: &AppHandle, why: &str) -> Result<(), String> {
    state(app).left_fullscreen.store(false, Ordering::SeqCst);
    *state(app).left_at.lock().unwrap() = None;
    trace("wall-screen-back", json!({ "why": why }));
    apply_mode(app, true)
}

/// A wall screen left in a window nobody has touched for this long goes
/// back to being the wall screen, so it still sleeps at night.
const WALL_RETURN_IDLE: Duration = Duration::from_secs(30 * 60);

/// Pure: the tests drive it. Only a wall screen someone left fullscreen on.
fn returns_on_its_own(kiosk: bool, left_fullscreen: bool, wall_screen: bool, idle: Duration) -> bool {
    !kiosk && left_fullscreen && wall_screen && idle >= WALL_RETURN_IDLE
}

/// From the display's tick (every two seconds, `idle` as it counts it);
/// true when the wall screen came back (and the tick that ran in it holds).
pub(crate) fn return_when_idle(app: &AppHandle, idle: Duration) -> bool {
    // Leaving through the PIN is use too, whatever the input counters say.
    let since_left = state(app).left_at.lock().unwrap().map(|at| at.elapsed());
    let idle = since_left.map_or(idle, |left| idle.min(left));
    // Cheap checks first: the files are read only when it could apply.
    let left_fullscreen = state(app).left_fullscreen.load(Ordering::SeqCst);
    if is_kiosk(app) || !left_fullscreen || idle < WALL_RETURN_IDLE {
        return false;
    }
    if !returns_on_its_own(false, left_fullscreen, is_wall_screen(app), idle) {
        return false;
    }
    if let Err(error) = return_to_wall(app, "idle") {
        trace("wall-screen-back-failed", json!({ "error": error }));
        return false;
    }
    // A menu left open in the window closes; its settings need the PIN again.
    let menu_open = matches!(*state(app).overlay.lock().unwrap(), Overlay::Menu);
    if menu_open {
        set_overlay(app, Overlay::Hidden);
    }
    true
}

fn toggle_window_fullscreen(app: &AppHandle) {
    if is_kiosk(app) {
        return;
    }
    if let Some(window) = app.get_window(MAIN) {
        let full = window.is_fullscreen().unwrap_or(false);
        if !full {
            save_geometry(&window);
        }
        let _ = window.set_fullscreen(!full);
    }
}

// ------------------------------------------------------------ the overlay

fn overlay_view(app: &AppHandle) -> serde_json::Value {
    let overlay = state(app).overlay.lock().unwrap().clone();
    let server = state(app)
        .server
        .lock()
        .unwrap()
        .as_ref()
        .map(|url| url.origin().ascii_serialization());
    json!({
        "overlay": overlay,
        "server": server,
        "version": crate::version(),
        "kiosk": is_kiosk(app),
        "autostart": crate::autostart::is_enabled(app),
        "strictLinks": links::strict(app),
        "matchLayout": crate::zoom::enabled(app),
        "monitors": crate::monitor::view(app),
        "updates": updates::enabled(),
        "fullscreen": app.get_window(MAIN).and_then(|w| w.is_fullscreen().ok()).unwrap_or(false),
    })
}

fn window_logical_size(window: &Window) -> (f64, f64) {
    let scale = window.scale_factor().unwrap_or(1.0);
    let size = window.inner_size().unwrap_or(PhysicalSize::new(1280, 800));
    (
        f64::from(size.width) / scale,
        f64::from(size.height) / scale,
    )
}

/// Positions the overlay and the sheet for the current window size.
pub(crate) fn layout(app: &AppHandle) {
    let Some(window) = app.get_window(MAIN) else {
        return;
    };
    let (w, h) = window_logical_size(&window);
    let overlay = state(app).overlay.lock().unwrap().clone();
    if let Some(sheet) = app.get_webview(SHEET) {
        let _ = sheet.set_position(LogicalPosition::new(0.0, SHEET_BAR));
        let _ = sheet.set_size(LogicalSize::new(w, (h - SHEET_BAR).max(1.0)));
    }
    let Some(view) = app.get_webview(OVERLAY) else {
        return;
    };
    let card = |cw: f64, ch: f64| {
        let cw = cw.min(w - 32.0).max(1.0);
        let ch = ch.min(h - 32.0).max(1.0);
        ((w - cw) / 2.0, (h - ch) / 2.0, cw, ch)
    };
    let (x, y, cw, ch) = match overlay {
        Overlay::Hidden => {
            let _ = view.hide();
            return;
        }
        Overlay::Reconnect => {
            let (x, _, cw, ch) = card(560.0, 176.0);
            (x, (h - ch - 32.0).max(0.0), cw, ch)
        }
        // Room for the strict-links row only on a wall screen.
        Overlay::Menu => card(
            520.0,
            match (is_kiosk(app), app.available_monitors().map_or(1, |m| m.len()) > 1) {
                (true, true) => 590.0,
                (true, false) => 540.0,
                _ => 410.0,
            },
        ),
        Overlay::Notice { .. } => card(480.0, 240.0),
        Overlay::Lock { confirm, .. } => card(400.0, if confirm { 250.0 } else { 420.0 }),
        Overlay::Sheet { .. } => (0.0, 0.0, w, SHEET_BAR),
    };
    let _ = view.set_position(LogicalPosition::new(x, y));
    let _ = view.set_size(LogicalSize::new(cw, ch));
    let _ = view.show();
}

/// Sends the overlay its state again (after a mode or setting change).
pub(crate) fn refresh_overlay(app: &AppHandle) {
    if let Some(view) = app.get_webview(OVERLAY) {
        let _ = view.eval(format!("window.tiedenwerkOverlay?.({})", overlay_view(app)));
    }
    layout(app);
}

pub(crate) fn set_overlay(app: &AppHandle, next: Overlay) {
    {
        let shell = state(app);
        let mut current = shell.overlay.lock().unwrap();
        if *current == next {
            return;
        }
        // A notice left unanswered counts as "no".
        if matches!(*current, Overlay::Notice { .. }) {
            if let Some(reply) = shell.notice_reply.lock().unwrap().take() {
                let _ = reply.send(false);
            }
        }
        *current = next.clone();
        // An unlocked menu stays unlocked only while it is open.
        if next != Overlay::Menu {
            shell.unlocked.store(false, Ordering::SeqCst);
        }
    }
    trace("overlay", serde_json::to_value(&next).unwrap_or_default());
    refresh_overlay(app);
    if let Some(view) = app.get_webview(OVERLAY) {
        if matches!(next, Overlay::Menu | Overlay::Notice { .. } | Overlay::Lock { .. }) {
            let _ = view.set_focus();
        } else if next == Overlay::Hidden {
            if let Some(page) = app.get_webview(PAGE) {
                let _ = page.set_focus();
            }
        }
    }
}

/// Back to what the overlay shows when nobody is using it.
pub(crate) fn settle_overlay(app: &AppHandle) {
    let next = if state(app).offline.load(Ordering::SeqCst) {
        Overlay::Reconnect
    } else {
        Overlay::Hidden
    };
    set_overlay(app, next);
}

pub(crate) fn open_menu(app: &AppHandle) {
    if guard(app, "menu") {
        links::close_sheet(app);
        set_overlay(app, Overlay::Menu);
    }
}

// ------------------------------------------------------------------- PIN

/// True when `then` may happen now: in a window, or in the wall screen's
/// unlocked menu. Otherwise the PIN prompt opens for it and this is false.
fn guard(app: &AppHandle, then: &str) -> bool {
    if !is_kiosk(app) || state(app).unlocked.load(Ordering::SeqCst) {
        return true;
    }
    open_lock(app, then);
    false
}

fn current_lock(app: &AppHandle) -> Option<(String, bool)> {
    match &*state(app).overlay.lock().unwrap() {
        Overlay::Lock { then, confirm, .. } => Some((then.clone(), *confirm)),
        _ => None,
    }
}

fn open_lock(app: &AppHandle, then: &str) {
    links::close_sheet(app);
    let confirm = lock::pin_known_absent(app);
    show_lock(app, then, confirm, false, None);
    // What this PC knows may be old: the server decides digits or a confirm.
    let later = app.clone();
    let then = then.to_owned();
    tauri::async_runtime::spawn(async move {
        if let Some(set) = lock::refresh_state(&later).await {
            if current_lock(&later).is_some_and(|(t, c)| t == then && c == set) {
                show_lock(&later, &then, !set, false, None);
            }
        }
    });
}

fn show_lock(app: &AppHandle, then: &str, confirm: bool, checking: bool, error: Option<String>) {
    set_overlay(
        app,
        Overlay::Lock { then: then.to_owned(), confirm, checking, error },
    );
}

/// The page's Settings asked to quit or leave fullscreen (bridge): behind
/// the PIN on a wall screen; in a window, quit at once, and leaving
/// fullscreen ends the window's own fullscreen.
pub(crate) fn request(app: &AppHandle, then: &str) {
    if is_kiosk(app) {
        open_lock(app, then);
        return;
    }
    match then {
        "quit" => quit(app),
        "leave-fullscreen" => {
            if app.get_window(MAIN).and_then(|w| w.is_fullscreen().ok()) == Some(true) {
                toggle_window_fullscreen(app);
            }
        }
        _ => {}
    }
}

/// After the PIN (or the confirm): what was asked for.
fn unlocked(app: &AppHandle, then: &str) {
    trace("unlocked", json!({ "then": then }));
    match then {
        "menu" => {
            links::close_sheet(app);
            set_overlay(app, Overlay::Menu);
            state(app).unlocked.store(true, Ordering::SeqCst);
        }
        "quit" => quit(app),
        "change-server" => disconnect(app),
        "leave-fullscreen" => {
            let _ = leave_fullscreen(app);
        }
        _ => settle_overlay(app),
    }
}

fn submit_pin(app: &AppHandle, pin: String) {
    let Some((then, confirm)) = current_lock(app) else {
        return;
    };
    show_lock(app, &then, confirm, true, None);
    let later = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = lock::check(&later, &pin).await;
        // Someone may have cancelled meanwhile.
        if current_lock(&later).is_none_or(|(t, _)| t != then) {
            return;
        }
        match result {
            Ok(()) => unlocked(&later, &then),
            Err(why) => show_lock(&later, &then, false, false, Some(why)),
        }
    });
}

/// "Continue" for a family without a PIN: asked again first, in case one
/// was set meanwhile.
fn confirm_without_pin(app: &AppHandle) {
    let Some((then, _)) = current_lock(app) else {
        return;
    };
    show_lock(app, &then, true, true, None);
    let later = app.clone();
    tauri::async_runtime::spawn(async move {
        let set = lock::refresh_state(&later).await;
        if current_lock(&later).is_none_or(|(t, _)| t != then) {
            return;
        }
        if set == Some(true) || !lock::pin_known_absent(&later) {
            show_lock(&later, &then, false, false, None);
        } else {
            unlocked(&later, &then);
        }
    });
}

fn leave_fullscreen(app: &AppHandle) -> Result<(), String> {
    // §5.4: a wall screen becomes a window until the next start.
    state(app).left_fullscreen.store(true, Ordering::SeqCst);
    *state(app).left_at.lock().unwrap() = Some(std::time::Instant::now());
    apply_mode(app, false)?;
    set_overlay(app, Overlay::Hidden);
    Ok(())
}

/// A question over the dashboard; resolves to the answer, or false if
/// something else takes the overlay first.
pub(crate) async fn ask(app: &AppHandle, key: &str, detail: &str) -> bool {
    let (sender, receiver) = oneshot::channel();
    links::close_sheet(app);
    set_overlay(
        app,
        Overlay::Notice {
            key: key.to_owned(),
            detail: detail.to_owned(),
            confirm: true,
        },
    );
    *state(app).notice_reply.lock().unwrap() = Some(sender);
    receiver.await.unwrap_or(false)
}

pub(crate) fn tell(app: &AppHandle, key: &str, detail: &str) {
    links::close_sheet(app);
    set_overlay(
        app,
        Overlay::Notice {
            key: key.to_owned(),
            detail: detail.to_owned(),
            confirm: false,
        },
    );
}

/// What the overlay's buttons do. Only the bundled overlay can call this.
#[tauri::command]
pub(crate) fn overlay_action(
    webview: Webview,
    action: String,
    value: Option<String>,
) -> Result<serde_json::Value, String> {
    if webview.label() != OVERLAY {
        return Err("denied".to_owned());
    }
    let app = webview.app_handle().clone();
    trace("action", json!({ "action": action }));
    match action.as_str() {
        "state" => return Ok(overlay_view(&app)),
        "close" => settle_overlay(&app),
        // The menu's "Copy log": fetched when the menu opens, so the copy
        // itself happens inside the tap (a browser's rule for the clipboard).
        "log" => return Ok(json!({ "log": crate::applog::tail() })),
        "close-sheet" => links::close_sheet(&app),
        "sheet-in-browser" => links::sheet_in_browser(&app),
        "reload" => {
            settle_overlay(&app);
            if let Some(page) = app.get_webview(PAGE) {
                page.reload().map_err(|e| e.to_string())?;
            }
        }
        "change-server" => {
            if guard(&app, "change-server") {
                disconnect(&app);
            }
        }
        "quit" => {
            if guard(&app, "quit") {
                quit(&app);
            }
        }
        "pin" => submit_pin(&app, value.unwrap_or_default()),
        "pin-confirm" => confirm_without_pin(&app),
        "pin-cancel" => settle_overlay(&app),
        // The menu's settings: only reachable unlocked on a wall screen.
        "autostart" | "strict-links" | "match-layout" | "monitor-next" | "leave-fullscreen" | "fullscreen"
            if !guard(&app, "menu") => {}
        "match-layout" => crate::zoom::toggle(&app),
        "monitor-next" => crate::monitor::next(&app),
        "autostart" => {
            let result = if crate::autostart::is_enabled(&app) {
                crate::autostart::disable(&app)
            } else {
                crate::autostart::enable(&app)
            };
            result.map_err(|_| "autostart-failed".to_owned())?;
            let _ = server::write(&app, server::AUTOSTART_CHOICE_FILE, "manual");
        }
        "strict-links" => links::set_strict(&app, !links::strict(&app)),
        "leave-fullscreen" => leave_fullscreen(&app)?,
        "fullscreen" => {
            fullscreen(&app);
            set_overlay(&app, Overlay::Hidden);
        }
        "check-updates" => updates::check_now(app.clone()),
        "notice-yes" | "notice-no" => {
            let reply = state(&app).notice_reply.lock().unwrap().take();
            settle_overlay(&app);
            if let Some(reply) = reply {
                let _ = reply.send(action == "notice-yes");
            }
        }
        _ => return Err("unknown-action".to_owned()),
    }
    Ok(overlay_view(&app))
}

/// Keys the injected script catches in the page (§5.1, §5.4).
pub(crate) fn shortcut(app: &AppHandle, name: &str) {
    trace("shortcut", json!({ "name": name }));
    match name {
        "menu" => open_menu(app),
        "fullscreen" => fullscreen(app),
        // On a wall screen the PIN first (§5.4).
        "quit" => {
            if guard(app, "quit") {
                quit(app);
            }
        }
        _ => {}
    }
}

// -------------------------------------------------------------- lifecycle

pub(crate) fn quit(app: &AppHandle) {
    if let Some(window) = app.get_window(MAIN) {
        save_geometry(&window);
    }
    crate::awake::set(crate::awake::Level::Nothing);
    app.exit(0);
}

pub(crate) fn setup_window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
    if let Some(setup) = app.get_webview_window(SETUP) {
        return Ok(setup);
    }
    let kiosk = last_kiosk_mode(app);
    tauri::webview::WebviewWindowBuilder::new(app, SETUP, WebviewUrl::App("index.html".into()))
        .title("Tiedenwerk")
        .inner_size(540.0, 500.0)
        .resizable(false)
        .center()
        .fullscreen(kiosk)
        .always_on_top(kiosk)
        .decorations(!kiosk)
        .build()
        .map_err(|_| "internal".to_owned())
}

/// Forgets the server and returns to Connect. It is called from a synchronous
/// command, where building the Connect window deadlocks on Windows, so it
/// runs on a worker thread (see `links::open_sheet`).
pub(crate) fn disconnect(app: &AppHandle) {
    let later = app.clone();
    tauri::async_runtime::spawn(async move { disconnect_now(&later) });
}

fn disconnect_now(app: &AppHandle) {
    server::remove(app, server::SERVER_FILE);
    close_dashboard(app, "window.tiedenwerkShowConnect?.()");
    trace("disconnected", json!({}));
}

/// The dashboard again, at another address of the same server (the key
/// proven there): no Connect in between, the wall screen stays one.
async fn reopen(app: &AppHandle, url: Url) {
    next_generation(app);
    bridge::clear(app, None);
    *state(app).overlay.lock().unwrap() = Overlay::Hidden;
    state(app).reopening.store(true, Ordering::SeqCst);
    if let Some(window) = app.get_window(MAIN) {
        let _ = window.destroy();
    }
    for _ in 0..50 {
        if app.get_window(MAIN).is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let opened = open_dashboard(app, url);
    if let Err(e) = &opened {
        trace("follow-failed", json!({ "error": e }));
        close_dashboard(app, "window.tiedenwerkShowConnect?.()");
    }
    state(app).reopening.store(false, Ordering::SeqCst);
}

/// Cuts the bridge, closes the dashboard and brings Connect back with `js`.
fn close_dashboard(app: &AppHandle, js: &str) {
    next_generation(app);
    bridge::clear(app, None);
    *state(app).server.lock().unwrap() = None;
    *state(app).overlay.lock().unwrap() = Overlay::Hidden;
    state(app).kiosk.store(false, Ordering::SeqCst);
    crate::display::tick(app);
    if let Ok(setup) = setup_window(app) {
        let _ = setup.eval(js);
        let _ = setup.show();
        let _ = setup.set_focus();
    }
    if let Some(window) = app.get_window(MAIN) {
        save_geometry(&window);
        let _ = window.destroy();
    }
}

/// The server answered with another key, a wrong signature or none at all:
/// another machine is answering at the address. Nothing it serves may keep
/// the bridge; Connect says so and lets someone here decide (RFC-025 §4).
pub(crate) fn identity_lost(app: &AppHandle, why: &str) {
    trace("identity-lost", json!({ "why": why }));
    // Cut the bridge now; the windows change on a worker thread (building
    // Connect from here could be on the event loop, see links::open_sheet).
    bridge::clear(app, None);
    *state(app).identity_problem.lock().unwrap() = Some(why.to_owned());
    let later = app.clone();
    tauri::async_runtime::spawn(async move {
        close_dashboard(&later, "window.tiedenwerkIdentityProblem?.()")
    });
}

/// Checks the server's key against the kept one. `Ok(true)` it matches,
/// `Ok(false)` the server can't be reached now; `Err` is a lost identity.
/// The server's own address list (RFC-025 §3.5) is kept from every answer
/// that proves the pinned key.
pub(crate) async fn verify_identity(app: &AppHandle, url: &Url) -> Result<bool, String> {
    match server::identity_proven(url).await {
        Ok(proven) => match server::pin_state(app, url, &proven.key) {
            server::Pin::Same => {
                if let Some(addresses) = &proven.addresses {
                    server::remember_addresses(app, &proven.key, addresses);
                }
                Ok(true)
            }
            _ => Err("identity-changed".to_owned()),
        },
        Err(e) if e == "unreachable" => Ok(false),
        Err(e) => Err(e),
    }
}

/// Every page load of the dashboard is checked before the bridge answers it:
/// a page from something else answering at the address must not get it.
fn verify_page_load(app: AppHandle, generation: u64, load: u64) {
    tauri::async_runtime::spawn(async move {
        let Some(url) = state(&app).server.lock().unwrap().clone() else {
            return;
        };
        for attempt in 0..5 {
            if current_generation(&app) != generation {
                return;
            }
            match verify_identity(&app, &url).await {
                Ok(true) => {
                    bridge::mark_verified(&app, generation, load);
                crate::watchdog::page_loaded();
                    trace("page-verified", json!({ "load": load }));
                    return;
                }
                // Just loaded from it, so it was there a moment ago: try again.
                Ok(false) => tokio::time::sleep(Duration::from_secs(1 + attempt)).await,
                Err(why) => {
                    if current_generation(&app) == generation {
                        identity_lost(&app, &why);
                    }
                    return;
                }
            }
        }
        trace("page-unverified", json!({ "load": load }));
    });
}

fn monitor_connection(app: AppHandle, url: Url, generation: u64) {
    tauri::async_runtime::spawn(async move {
        let mut failed_checks = 0;
        let mut offline = false;
        loop {
            tokio::time::sleep(Duration::from_secs(10)).await;
            if current_generation(&app) != generation {
                break;
            }
            let mut reachable = server::probe(&url).await.is_ok();
            if reachable {
                match verify_identity(&app, &url).await {
                    Ok(answered) => reachable = answered,
                    Err(why) => {
                        if current_generation(&app) == generation {
                            identity_lost(&app, &why);
                        }
                        break;
                    }
                }
            }
            if current_generation(&app) != generation {
                break;
            }
            if reachable {
                failed_checks = 0;
                if offline {
                    offline = false;
                    state(&app).offline.store(false, Ordering::SeqCst);
                    if let Some(page) = app.get_webview(PAGE) {
                        let _ = page.reload();
                    }
                    if *state(&app).overlay.lock().unwrap() == Overlay::Reconnect {
                        settle_overlay(&app);
                    }
                    trace("online", json!({}));
                }
            } else {
                failed_checks += 1;
                // Every half minute away: has the server moved (a new address
                // from the router)? Followed only with the pinned key.
                if failed_checks % 3 == 0 {
                    if let Some(moved) = crate::discovery::follow(&app, &url).await {
                        if current_generation(&app) != generation {
                            break;
                        }
                        trace("followed", json!({ "to": moved.as_str() }));
                        reopen(&app, moved).await;
                        break;
                    }
                }
                if failed_checks >= 2 && !offline {
                    offline = true;
                    state(&app).offline.store(true, Ordering::SeqCst);
                    trace("offline", json!({}));
                    // The last screen stays; the notice sits over it (§5.3).
                    // Someone using the menu or a sheet sees it afterwards.
                    if *state(&app).overlay.lock().unwrap() == Overlay::Hidden {
                        settle_overlay(&app);
                    }
                }
            }
        }
    });
}

/// The first window (no saved size) is 1280×800; on a smaller screen, such as
/// a portrait 1080-px panel, it would reach past the edge with its close
/// button. It shrinks to 90 % of the work area, keeping its shape, centred.
fn fit_to_screen(window: &Window) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let (Some(monitor), Ok(outer), Ok(inner)) = (monitor, window.outer_size(), window.inner_size()) else {
        return;
    };
    let area = monitor.work_area().size;
    let shrink = (0.9 * f64::from(area.width) / f64::from(outer.width))
        .min(0.9 * f64::from(area.height) / f64::from(outer.height));
    if shrink >= 1.0 {
        return;
    }
    let _ = window.set_size(PhysicalSize::new(
        (f64::from(inner.width) * shrink) as u32,
        (f64::from(inner.height) * shrink) as u32,
    ));
    let _ = window.center();
    trace("fitted", json!({ "area": [area.width, area.height] }));
}

/// Opens the dashboard for a checked server.
pub(crate) fn open_dashboard(app: &AppHandle, url: Url) -> Result<(), String> {
    if app.get_window(MAIN).is_some() {
        return Err("already-connected".to_owned());
    }
    let generation = next_generation(app);
    let bridge_script = bridge::prepare(app, &url, generation)?;
    // A wall screen comes back as one only if it was confirmed for this server.
    let restore_kiosk = wall_screen_for(app, &url);
    state(app).kiosk.store(restore_kiosk, Ordering::SeqCst);
    *state(app).server.lock().unwrap() = Some(url.clone());
    *state(app).overlay.lock().unwrap() = Overlay::Hidden;
    state(app).offline.store(false, Ordering::SeqCst);
    state(app).left_fullscreen.store(false, Ordering::SeqCst);

    let mut builder = WindowBuilder::new(app, MAIN)
        .title("Tiedenwerk")
        .visible(false)
        .inner_size(1280.0, 800.0)
        .decorations(!restore_kiosk)
        .fullscreen(restore_kiosk)
        .always_on_top(restore_kiosk);
    if restore_kiosk {
        if let Some((x, y)) = crate::monitor::start_position(app) {
            builder = builder.position(x, y);
        }
    } else {
        if let Some(g) = load_geometry(app) {
            builder = builder
                .inner_size(f64::from(g.width) / g.scale, f64::from(g.height) / g.scale)
                .position(f64::from(g.x) / g.scale, f64::from(g.y) / g.scale);
        }
    }
    let fail = |app: &AppHandle| {
        next_generation(app);
        bridge::clear(app, Some(generation));
        if let Some(window) = app.get_window(MAIN) {
            let _ = window.destroy();
        }
        "internal".to_owned()
    };
    let window = builder.build().map_err(|_| fail(app))?;
    if !restore_kiosk && load_geometry(app).is_none() {
        fit_to_screen(&window);
    }
    let (w, h) = window_logical_size(&window);

    let origin = url.origin();
    let (nav_app, popup_app, load_app, download_app) =
        (app.clone(), app.clone(), app.clone(), app.clone());
    let (nav_origin, popup_origin, load_origin, download_origin) =
        (origin.clone(), origin.clone(), origin.clone(), origin.clone());
    let page = wall::guard(WebviewBuilder::new(PAGE, WebviewUrl::External(url.clone())), restore_kiosk)
        .auto_resize()
        .initialization_script(bridge_script)
        .on_navigation(move |candidate| links::page_navigation(&nav_app, &nav_origin, candidate))
        .on_new_window(move |candidate, _features| {
            links::page_new_window(&popup_app, &popup_origin, candidate);
            NewWindowResponse::Deny
        })
        .on_download(move |_, event| match event {
            // §6.2: nothing is downloaded on a wall screen; in a window only
            // the server's own files (WebKitGTK saves without asking, so a
            // foreign iframe could otherwise drop files into Downloads).
            DownloadEvent::Requested { url, .. } => {
                !is_kiosk(&download_app) && url.origin() == download_origin
            }
            _ => true,
        })
        .on_page_load(move |page, payload| {
            // Each load starts the file guard from the mode the dashboard
            // opened in; it gets the live one again (files.rs).
            wall::follow_mode(&load_app, is_kiosk(&load_app));
            // The page a clicked notification started the app for.
            if payload.event() == PageLoadEvent::Finished && payload.url().origin() == load_origin {
                crate::notify::open_pending(&load_app);
            }
            if payload.event() != PageLoadEvent::Started {
                return;
            }
            if payload.url().origin() != load_origin {
                links::page_left_server(&load_app, &page, payload.url().clone());
            } else if let Some((generation, load)) = bridge::page_load_started(&load_app) {
                verify_page_load(load_app.clone(), generation, load);
            }
        });
    let page = window
        .add_child(page, LogicalPosition::new(0.0, 0.0), LogicalSize::new(w, h))
        .map_err(|_| fail(app))?;
    wall::native(app, &page);
    let overlay = WebviewBuilder::new(OVERLAY, WebviewUrl::App("overlay.html".into()));
    let overlay = window
        .add_child(
            overlay,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(1.0, 1.0),
        )
        .map_err(|_| fail(app))?;
    let _ = overlay.hide();

    server::write(app, server::SERVER_FILE, url.as_str()).map_err(|error| {
        fail(app);
        error
    })?;

    if let Some(setup) = app.get_webview_window(SETUP) {
        let _ = setup.destroy();
    }
    window.show().map_err(|_| fail(app))?;
    let _ = window.set_focus();
    if restore_kiosk {
        crate::display::tick(app);
        enable_kiosk_autostart(app);
    }

    let events_app = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
            layout(&events_app);
            crate::zoom::apply(&events_app);
        }
        WindowEvent::CloseRequested { api, .. } => {
            if let Some(window) = events_app.get_window(MAIN) {
                save_geometry(&window);
            }
            // With notifications on, a window keeps running in the
            // background instead of quitting (notify.rs).
            if crate::notify::close_to_background(&events_app) {
                api.prevent_close();
            }
        }
        WindowEvent::Destroyed => {
            // Closing the dashboard quits; "Change server" has already moved
            // the generation on, so it returns to Connect instead.
            if current_generation(&events_app) == generation {
                next_generation(&events_app);
                bridge::clear(&events_app, Some(generation));
                events_app.exit(0);
            }
        }
        _ => {}
    });
    trace(
        "connected",
        json!({ "server": url.as_str(), "kiosk": restore_kiosk }),
    );
    updates::check_after_connect(app.clone(), generation);
    monitor_connection(app.clone(), url, generation);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOME: &str = "http://kinboard.local:3000";

    #[test]
    fn a_wall_screen_is_one_the_page_asked_for_and_someone_here_confirmed() {
        assert!(wall_screen(true, Some("kiosk"), Some(HOME), HOME));
        // The page asked for a window, or never asked.
        assert!(!wall_screen(true, Some("window"), Some(HOME), HOME));
        assert!(!wall_screen(true, None, Some(HOME), HOME));
        // Nobody here said yes, or said it for another server.
        assert!(!wall_screen(true, Some("kiosk"), None, HOME));
        assert!(!wall_screen(true, Some("kiosk"), Some("http://other:3000"), HOME));
        // macOS, or Linux outside Cage.
        assert!(!wall_screen(false, Some("kiosk"), Some(HOME), HOME));
    }

    #[test]
    fn fullscreen_on_a_wall_screen_in_a_window_is_wall_screen_mode_again() {
        // 1.50.0-rc.2: leave fullscreen, then the menu's Fullscreen made a
        // fullscreen window that kept the display on all night.
        assert_eq!(fullscreen_step(false, true), FullscreenStep::WallScreen);
        // An ordinary PC keeps the window's own fullscreen toggle.
        assert_eq!(fullscreen_step(false, false), FullscreenStep::ToggleWindow);
        // Already the wall screen: F11 does nothing.
        assert_eq!(fullscreen_step(true, true), FullscreenStep::Nothing);
        assert_eq!(fullscreen_step(true, false), FullscreenStep::Nothing);
    }

    #[test]
    fn a_wall_screen_left_in_a_window_returns_after_half_an_hour_untouched() {
        let half_hour = Duration::from_secs(30 * 60);
        let less = Duration::from_secs(29 * 60);
        assert!(returns_on_its_own(false, true, true, half_hour));
        assert!(!returns_on_its_own(false, true, true, less));
        // Not left from the menu, not a wall screen, or already one.
        assert!(!returns_on_its_own(false, false, true, half_hour));
        assert!(!returns_on_its_own(false, true, false, half_hour));
        assert!(!returns_on_its_own(true, true, true, half_hour));
    }

    #[test]
    fn rejects_invalid_window_geometry() {
        assert!(!WindowGeometry {
            x: 0,
            y: 0,
            width: 200,
            height: 800,
            scale: 1.0
        }
        .valid());
        assert!(!WindowGeometry {
            x: 0,
            y: 0,
            width: 1280,
            height: 800,
            scale: f64::NAN
        }
        .valid());
        assert!(WindowGeometry {
            x: 20,
            y: 30,
            width: 1280,
            height: 800,
            scale: 1.25
        }
        .valid());
    }
}
