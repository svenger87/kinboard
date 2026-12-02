// No console window beside the app on Windows (debug builds keep it, for logs).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod applog;
mod autostart;
mod awake;
mod bridge;
mod discovery;
mod display;
mod wall;
mod watchdog;
mod links;
mod keyhook;
mod lock;
mod monitor;
mod notify;
mod radar;
mod server;
mod shell;
mod updates;
mod zoom;

use tauri::{AppHandle, Manager, WebviewWindow};

#[tauri::command]
fn saved_server(app: AppHandle) -> Option<String> {
    server::read(&app, server::SERVER_FILE)
}

/// For Connect when it loads: the saved server, and whether the dashboard
/// was just closed because that server's key changed (then it asks instead
/// of reconnecting by itself).
#[tauri::command]
fn connect_state(app: AppHandle) -> serde_json::Value {
    let crashed = watchdog::crashed_start();
    if crashed {
        shell::trace("crash-waiting", serde_json::json!({}));
    }
    serde_json::json!({
        "saved": server::read(&app, server::SERVER_FILE),
        "identityProblem": shell::state(&app).identity_problem.lock().unwrap().clone(),
        "crashed": crashed,
    })
}

/// Connect screen: check the address, then open the dashboard.
///
/// The server's identity key (RFC-025 §4): kept from the first connection,
/// checked on every later one. `trust_new` comes only from Connect's "Trust
/// the new key", i.e. from someone at this PC.
#[tauri::command]
async fn connect_server(
    window: WebviewWindow,
    address: String,
    trust_new: Option<bool>,
) -> Result<String, String> {
    if window.label() != shell::SETUP {
        return Err("denied".to_owned());
    }
    let app = window.app_handle().clone();
    let result = connect(&app, &address, trust_new).await;
    if let Err(error) = &result {
        shell::trace("connect-failed", serde_json::json!({ "error": error }));
    }
    result
}

async fn connect(app: &AppHandle, address: &str, trust_new: Option<bool>) -> Result<String, String> {
    let app = app.clone();
    let url = server::normalize(address)?;
    let version = server::probe(&url).await?;
    let key = server::identity(&url).await?;
    match server::pin_state(&app, &url, &key) {
        server::Pin::Same => {}
        server::Pin::New if server::pinned_key(&app).as_deref() == Some(key.as_str()) => {
            server::moved(&app, &url, &key)?;
            shell::trace("identity-moved", serde_json::json!({}));
        }
        server::Pin::New => {
            server::pin(&app, &url, &key)?;
            shell::trace("identity-pinned", serde_json::json!({}));
        }
        server::Pin::Changed if trust_new == Some(true) => {
            server::pin(&app, &url, &key)?;
            shell::trace("identity-trusted", serde_json::json!({}));
        }
        server::Pin::Changed => return Err("identity-changed".to_owned()),
    }
    *shell::state(&app).identity_problem.lock().unwrap() = None;
    shell::open_dashboard(&app, url)?;
    Ok(version)
}

/// Connect: the servers announcing themselves on the home network. What
/// they announce is a claim: a tap connects as if the address were typed.
#[tauri::command]
async fn discover_servers(window: WebviewWindow) -> Result<Vec<serde_json::Value>, String> {
    if window.label() != shell::SETUP {
        return Err("denied".to_owned());
    }
    let found = tauri::async_runtime::spawn_blocking(|| discovery::search(std::time::Duration::from_millis(1500)))
        .await
        .unwrap_or_default();
    shell::trace("discovered", serde_json::json!({ "count": found.len() }));
    Ok(found
        .into_iter()
        .map(|f| serde_json::json!({ "name": f.name, "url": f.url }))
        .collect())
}

/// Connect, waiting for the saved server: the same server (its pinned key,
/// proven) at another address, or nothing. Never pins anything new.
#[tauri::command]
async fn follow_server(window: WebviewWindow, address: String) -> Result<Option<String>, String> {
    if window.label() != shell::SETUP {
        return Err("denied".to_owned());
    }
    let old = server::normalize(&address)?;
    let moved = discovery::follow(window.app_handle(), &old).await;
    if let Some(url) = &moved {
        shell::trace("followed", serde_json::json!({ "url": url.as_str(), "from": "connect" }));
    }
    Ok(moved.map(String::from))
}

/// The "it keeps crashing" message's Restart (watchdog.rs).
#[tauri::command]
fn restart_app(window: WebviewWindow) -> Result<(), String> {
    if window.label() != shell::SETUP {
        return Err("denied".to_owned());
    }
    watchdog::restart(window.app_handle());
    Ok(())
}

#[tauri::command]
fn forget_server(window: WebviewWindow) -> Result<(), String> {
    if window.label() != shell::SETUP {
        return Err("denied".to_owned());
    }
    server::remove(window.app_handle(), server::SERVER_FILE);
    Ok(())
}

/// WebKitGTK takes `navigator.onLine` from GLib's network monitor, which picks
/// NetworkManager whenever it runs. Where NetworkManager doesn't manage the
/// network card (netplan/networkd, common on small boxes), it reports
/// "disconnected" and the dashboard shows Offline while everything works.
/// The kernel's routing table (the netlink monitor) is the honest answer for
/// a LAN server. A value set by the user wins.
#[cfg(target_os = "linux")]
fn use_kernel_network_monitor() {
    if std::env::var_os("GIO_USE_NETWORK_MONITOR").is_none() {
        // Before any thread or GTK starts, so nothing else reads the environment.
        std::env::set_var("GIO_USE_NETWORK_MONITOR", "netlink");
    }
}

/// The app's version: the one the updater compares (tauri.conf.json, which
/// a build can override), not necessarily the crate's.
static APP_VERSION: std::sync::OnceLock<String> = std::sync::OnceLock::new();

pub(crate) fn version() -> &'static str {
    APP_VERSION.get().map_or(env!("CARGO_PKG_VERSION"), String::as_str)
}

fn main() {
    watchdog::supervise_or_continue();
    #[cfg(target_os = "linux")]
    use_kernel_network_monitor();
    tauri::Builder::default()
        // No raw keyboard and mouse input for the whole process: nothing here
        // reads device events, and with it registered Windows stopped calling
        // the wall screen's keyboard hook (keyhook.rs).
        .device_event_filter(tauri::DeviceEventFilter::Always)
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if app.get_window(shell::MAIN).is_some() {
                // Also out of the notification area or a minimised window.
                notify::bring_back(app);
            } else if let Some(window) = app.get_webview_window(shell::SETUP) {
                let _ = window.show();
                let _ = window.set_focus();
            }
            // A clicked Windows toast's page (notify.rs).
            notify::from_launch(app, &args, true);
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .manage(shell::Shell::default())
        .manage(bridge::BridgeState::default())
        .manage(notify::NotifyState::default())
        .setup(|app| {
            let _ = APP_VERSION.set(app.package_info().version.to_string());
            applog::init(app.handle());
            shell::trace("started", serde_json::json!({ "version": version(), "os": std::env::consts::OS }));
            if let Some(status) = watchdog::after_crash() {
                shell::trace("started-after-crash", serde_json::json!({ "status": status }));
            }
            autostart::setup(app.handle())?;
            // An enabled login entry may still point at a former test
            // build's binary. A release launch refreshes it to this executable.
            #[cfg(not(debug_assertions))]
            if autostart::is_enabled(app.handle()) {
                let _ = autostart::enable(app.handle());
            }
            display::start(app.handle());
            radar::start(app.handle());
            watchdog::start(app.handle());
            notify::start(app.handle());
            // Started by a clicked Windows toast: its page, once the
            // dashboard has loaded (notify.rs).
            notify::from_launch(app.handle(), std::env::args_os().map(|a| a.to_string_lossy().into_owned()), false);
            monitor::start(app.handle());
            shell::setup_window(app.handle())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            saved_server,
            connect_state,
            connect_server,
            discover_servers,
            follow_server,
            restart_app,
            bridge::desktop_heartbeat,
            forget_server,
            shell::overlay_action,
            bridge::desktop_hello,
            bridge::desktop_set_mode,
            bridge::desktop_set_zoom,
            bridge::desktop_reload,
            bridge::desktop_shortcut,
            bridge::desktop_open_link,
            bridge::desktop_display_policy,
            bridge::desktop_match_layout,
            bridge::desktop_exit_app,
            bridge::desktop_leave_fullscreen,
            bridge::desktop_activity,
            bridge::desktop_notifications,
        ])
        .build(tauri::generate_context!())
        .expect("Tiedenwerk desktop failed")
        .run(|app, event| {
            // The last window closing quits, except while the dashboard is
            // being reopened at its server's new address (shell::reopen).
            if let tauri::RunEvent::ExitRequested { code: None, api, .. } = &event {
                if shell::state(app).reopening.load(std::sync::atomic::Ordering::SeqCst) {
                    api.prevent_exit();
                }
            }
            // The Dock icon brings back a window closed for notifications.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                notify::bring_back(app);
            }
        });
}
