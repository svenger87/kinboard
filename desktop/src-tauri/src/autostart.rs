//! "Start with the computer" (RFC-025 §7.4): the signed-in user's own login
//! entry, never the whole machine's.
//!
//! tauri-plugin-autostart builds auto-launch in its default Windows mode, which
//! tries `HKLM\…\Run` first and falls back to the user's key only when that is
//! refused: an app run elevated once (an installer, "Run as administrator")
//! would start for every user of the PC. So the app builds it itself.

use auto_launch::{AutoLaunch, AutoLaunchBuilder};
use tauri::{AppHandle, Manager};

pub(crate) struct Autostart(AutoLaunch);

pub(crate) fn setup(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let exe = std::env::current_exe()?.display().to_string();
    // An AppImage starts through its own file, not the extracted binary.
    #[cfg(target_os = "linux")]
    let exe = app
        .env()
        .appimage
        .and_then(|path| path.to_str().map(str::to_owned))
        .unwrap_or(exe);
    let mut builder = AutoLaunchBuilder::new();
    builder.set_app_name(&app.package_info().name).set_app_path(&exe);
    #[cfg(windows)]
    builder.set_windows_enable_mode(auto_launch::WindowsEnableMode::CurrentUser);
    #[cfg(target_os = "macos")]
    builder.set_macos_launch_mode(auto_launch::MacOSLaunchMode::LaunchAgent);
    app.manage(Autostart(builder.build()?));
    Ok(())
}

fn manager(app: &AppHandle) -> Option<tauri::State<'_, Autostart>> {
    app.try_state::<Autostart>()
}

pub(crate) fn is_enabled(app: &AppHandle) -> bool {
    manager(app).is_some_and(|m| m.0.is_enabled().unwrap_or(false))
}

pub(crate) fn enable(app: &AppHandle) -> Result<(), String> {
    manager(app)
        .ok_or("autostart-failed")?
        .0
        .enable()
        .map_err(|e| e.to_string())
}

pub(crate) fn disable(app: &AppHandle) -> Result<(), String> {
    manager(app)
        .ok_or("autostart-failed")?
        .0
        .disable()
        .map_err(|e| e.to_string())
}
