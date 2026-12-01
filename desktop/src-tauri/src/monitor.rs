//! Which screen a wall screen fills (RFC-025 §5.2). A PC with two screens
//! (a kitchen PC with its own monitor and a wall panel) picks one in the app
//! menu; the choice is kept by the monitor's name and position, so it holds
//! across restarts and a re-plugged cable. A screen no longer there: the
//! primary one. Under Cage the compositor decides (one output), so this only
//! moves the window on Windows, macOS and X11.

use crate::{server, shell};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Manager, Monitor, PhysicalPosition, Window};

const FILE: &str = "wall-monitor.json";

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub(crate) struct Choice {
    pub name: String,
    pub x: i32,
    pub y: i32,
}

fn describe(monitor: &Monitor) -> Choice {
    Choice {
        name: monitor.name().cloned().unwrap_or_default(),
        x: monitor.position().x,
        y: monitor.position().y,
    }
}

/// The kept choice among `screens`: the same name at the same place, else
/// the same name anywhere (moved in the display settings), else none.
pub(crate) fn pick(screens: &[Choice], kept: Option<&Choice>) -> Option<usize> {
    let kept = kept?;
    screens
        .iter()
        .position(|s| s == kept)
        .or_else(|| screens.iter().position(|s| !s.name.is_empty() && s.name == kept.name))
}

fn kept(app: &AppHandle) -> Option<Choice> {
    serde_json::from_str(&server::read(app, FILE)?).ok()
}

fn screens(app: &AppHandle) -> Vec<Monitor> {
    app.available_monitors().unwrap_or_default()
}

/// The screen a wall screen should fill.
fn target(app: &AppHandle) -> Option<Monitor> {
    let all = screens(app);
    let described: Vec<Choice> = all.iter().map(describe).collect();
    match pick(&described, kept(app).as_ref()) {
        Some(i) => all.into_iter().nth(i),
        None => app.primary_monitor().ok().flatten().or_else(|| all.into_iter().next()),
    }
}

/// Before going fullscreen: onto the chosen screen.
pub(crate) fn place(window: &Window) {
    let Some(monitor) = target(window.app_handle()) else { return };
    let position = monitor.position();
    // A window manager doesn't move a maximized window.
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    }
    let _ = window.set_position(PhysicalPosition::new(position.x + 50, position.y + 50));
    shell::trace("monitor", json!({ "name": monitor.name(), "count": screens(window.app_handle()).len() }));
}

/// Where a wall screen's window is created, in logical pixels: inside the
/// chosen screen, which it then fills.
pub(crate) fn start_position(app: &AppHandle) -> Option<(f64, f64)> {
    let monitor = target(app)?;
    let scale = monitor.scale_factor();
    shell::trace("monitor", json!({ "name": monitor.name(), "count": screens(app).len() }));
    Some((
        f64::from(monitor.position().x + 50) / scale,
        f64::from(monitor.position().y + 50) / scale,
    ))
}

/// For the menu: how many screens, and the one the wall screen is on.
pub(crate) fn view(app: &AppHandle) -> serde_json::Value {
    let current = app
        .get_window(shell::MAIN)
        .and_then(|w| w.current_monitor().ok().flatten())
        .and_then(|m| m.name().cloned());
    json!({ "count": screens(app).len(), "current": current })
}

/// The menu's "Next screen": the wall screen moves on and remembers it.
pub(crate) fn next(app: &AppHandle) {
    let Some(window) = app.get_window(shell::MAIN) else { return };
    let all = screens(app);
    if all.len() < 2 {
        return;
    }
    let described: Vec<Choice> = all.iter().map(describe).collect();
    let current = window.current_monitor().ok().flatten().map(|m| describe(&m));
    let at = current.and_then(|c| described.iter().position(|s| *s == c)).unwrap_or(0);
    let choice = described[(at + 1) % described.len()].clone();
    let _ = server::write(app, FILE, &serde_json::to_string(&choice).unwrap_or_default());
    if shell::is_kiosk(app) {
        // In steps: leaving fullscreen, moving and filling the new screen
        // each finish later on X11, and a move while still fullscreen is lost.
        let app = app.clone();
        std::thread::spawn(move || {
            let _ = window.set_fullscreen(false);
            settle(|| !window.is_fullscreen().unwrap_or(true));
            place(&window);
            let target = target(&app).map(|m| *m.position());
            settle(|| {
                let at = window.current_monitor().ok().flatten().map(|m| *m.position());
                target.is_none() || at == target
            });
            let _ = window.set_fullscreen(true);
            settle(|| window.is_fullscreen().unwrap_or(false));
            crate::zoom::apply(&app);
        });
    }
}

/// Waits up to a second for the window manager.
fn settle(done: impl Fn() -> bool) {
    for _ in 0..20 {
        if done() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen(name: &str, x: i32, y: i32) -> Choice {
        Choice { name: name.into(), x, y }
    }

    #[test]
    fn the_kept_screen_by_name_and_place() {
        let screens = [screen("DP-1", 0, 0), screen("HDMI-1", 1920, 0)];
        assert_eq!(pick(&screens, None), None);
        assert_eq!(pick(&screens, Some(&screen("HDMI-1", 1920, 0))), Some(1));
        // Moved to the left of the other in the display settings.
        assert_eq!(pick(&screens, Some(&screen("HDMI-1", -1080, 0))), Some(1));
        // Unplugged: none, so the primary.
        assert_eq!(pick(&screens, Some(&screen("DP-2", 0, 0))), None);
        // A screen without a name is matched only exactly.
        let nameless = [screen("", 0, 0), screen("", 1920, 0)];
        assert_eq!(pick(&nameless, Some(&screen("", 1920, 0))), Some(1));
        assert_eq!(pick(&nameless, Some(&screen("", 3840, 0))), None);
    }
}
