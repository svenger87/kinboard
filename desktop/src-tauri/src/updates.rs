//! Signed updates from GitHub Releases (RFC-025 §9): the release workflow
//! (.github/workflows/desktop.yml) attaches the packages and `latest.json`
//! to each version's release. None for 0.x builds (local and private ones,
//! §2a.5), and none for a Linux package install (.deb): it is updated
//! through its package, and `latest.json` names only the AppImage and the
//! Windows installer.

use std::sync::atomic::{AtomicBool, Ordering};

/// A wall screen is already waiting for its quiet time with an update.
static WAITING: AtomicBool = AtomicBool::new(false);
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::UpdaterExt;

pub(crate) fn enabled() -> bool {
    !crate::version().starts_with("0.") && !package_install()
}

/// Linux, not running as an AppImage: installed from a package.
fn package_install() -> bool {
    cfg!(target_os = "linux") && std::env::var_os("APPIMAGE").is_none()
}

/// From the app menu.
pub(crate) fn check_now(app: AppHandle) {
    // The menu hides the button then; this is for a stray call.
    if !enabled() {
        crate::shell::tell(&app, "updates-manual", "");
        return;
    }
    check(app, true);
}

fn check(app: AppHandle, report_status: bool) {
    tauri::async_runtime::spawn(async move {
        let result = match app.updater() {
            Ok(updater) => updater.check().await,
            Err(error) => {
                if report_status {
                    crate::shell::tell(&app, "update-failed", &error.to_string());
                }
                return;
            }
        };
        match result {
            Ok(None) => {
                if report_status {
                    crate::shell::tell(&app, "up-to-date", "");
                }
            }
            Ok(Some(update)) => {
                if crate::shell::is_kiosk(&app) && !report_status {
                    // A wall screen doesn't ask: it waits for its quiet time.
                    install_when_quiet(app, update).await;
                    return;
                }
                // A window asks.
                if !crate::shell::ask(&app, "update-available", &update.version).await {
                    return;
                }
                if let Err(error) = update.download_and_install(|_, _| {}, || {}).await {
                    crate::shell::tell(&app, "update-failed", &error.to_string());
                    return;
                }
                #[cfg(not(windows))]
                app.restart();
            }
            Err(error) => {
                if report_status {
                    crate::shell::tell(&app, "update-failed", &error.to_string());
                }
            }
        }
    });
}

/// A wall screen: installs in the family's night window (else 03:00–05:00)
/// with nobody at the screen (display.rs), then starts again. Checked every
/// five minutes; a failure keeps the old version and waits for the next
/// check.
async fn install_when_quiet(app: AppHandle, update: tauri_plugin_updater::Update) {
    if WAITING.swap(true, Ordering::SeqCst) {
        return;
    }
    wait_and_install(&app, update).await;
    WAITING.store(false, Ordering::SeqCst);
}

async fn wait_and_install(app: &AppHandle, update: tauri_plugin_updater::Update) {
    crate::shell::trace("update-waiting", serde_json::json!({ "version": update.version }));
    loop {
        if crate::display::quiet_for_update() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_secs(300)).await;
        if !crate::shell::is_kiosk(app) {
            // No longer a wall screen: the next check asks.
            return;
        }
    }
    crate::shell::trace("update-installing", serde_json::json!({ "version": update.version }));
    match update.download_and_install(|_, _| {}, || {}).await {
        // Windows: the installer has ended the app and starts it again.
        Ok(()) => app.restart(),
        Err(error) => crate::shell::trace("update-failed", serde_json::json!({ "why": error.to_string() })),
    }
}

pub(crate) fn check_after_connect(app: AppHandle, generation: u64) {
    if !enabled() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let mut delay = std::time::Duration::from_secs(30);
        loop {
            tokio::time::sleep(delay).await;
            if app.get_window(crate::shell::MAIN).is_none()
                || app
                    .state::<crate::shell::Shell>()
                    .generation
                    .load(Ordering::SeqCst)
                    != generation
            {
                break;
            }
            check(app.clone(), false);
            // A wall screen looks more often: it installs only at night.
            delay = std::time::Duration::from_secs(if crate::shell::is_kiosk(&app) { 6 } else { 24 } * 60 * 60);
        }
    });
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::package_install;

    // The only test that touches APPIMAGE, so the env change can't race.
    #[test]
    fn only_an_appimage_updates_itself_on_linux() {
        std::env::remove_var("APPIMAGE");
        assert!(package_install(), "a .deb install");
        std::env::set_var("APPIMAGE", "/opt/Tiedenwerk.AppImage");
        assert!(!package_install(), "an AppImage");
        std::env::remove_var("APPIMAGE");
    }
}
