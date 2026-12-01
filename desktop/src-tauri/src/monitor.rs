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
        let app = app.clone();
        std::thread::spawn(move || refit(&app, &window));
    }
}

/// Leaves fullscreen, moves onto the chosen screen and fills it again. In
/// steps: leaving fullscreen, moving and filling the new screen each finish
/// later on X11, and a move while still fullscreen is lost.
fn refit(app: &AppHandle, window: &Window) {
    let _ = window.set_fullscreen(false);
    settle(|| !window.is_fullscreen().unwrap_or(true));
    place(window);
    let target = target(app).map(|m| *m.position());
    settle(|| {
        let at = window
            .current_monitor()
            .ok()
            .flatten()
            .map(|m| *m.position());
        target.is_none() || at == target
    });
    let _ = window.set_fullscreen(true);
    settle(|| window.is_fullscreen().unwrap_or(false));
    crate::zoom::apply(app);
}

/// Does a window at `at` of `size` cover the screen at `screen` of
/// `screen_size`? All in physical pixels; a pixel or two either way is a
/// frame, not a gap.
pub(crate) fn covers(
    at: (i32, i32),
    size: (u32, u32),
    screen: (i32, i32),
    screen_size: (u32, u32),
) -> bool {
    const SLACK: i64 = 2;
    let (ax, ay, aw, ah) = (
        i64::from(at.0),
        i64::from(at.1),
        i64::from(size.0),
        i64::from(size.1),
    );
    let (sx, sy, sw, sh) = (
        i64::from(screen.0),
        i64::from(screen.1),
        i64::from(screen_size.0),
        i64::from(screen_size.1),
    );
    ax <= sx + SLACK && ay <= sy + SLACK && ax + aw >= sx + sw - SLACK && ay + ah >= sy + sh - SLACK
}

/// Does the wall screen's window still fill the screen it is on?
fn fills(window: &Window) -> bool {
    let Some(monitor) = window.current_monitor().ok().flatten() else {
        return true;
    };
    let (Ok(at), Ok(size)) = (window.outer_position(), window.outer_size()) else {
        return true;
    };
    covers(
        (at.x, at.y),
        (size.width, size.height),
        (monitor.position().x, monitor.position().y),
        (monitor.size().width, monitor.size().height),
    )
}

/// A wall screen that comes up at logon is made fullscreen before Windows
/// has finished setting up the panel (a portrait screen, a new name, the
/// final scale), and keeps the old screen's rectangle: the desktop shows
/// along two edges. The same happens when a screen is switched or replugged
/// while the app runs. So every few seconds: a wall screen that does not
/// cover its screen is fitted again, at most once in half a minute; after
/// three fits in a row that did not hold, once in ten minutes, so a window
/// manager that will not let it fill the screen gets no endless flicker.
pub(crate) fn start(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let mut last: Option<std::time::Instant> = None;
        let mut in_a_row = 0u32;
        loop {
            std::thread::sleep(std::time::Duration::from_secs(5));
            if !shell::is_kiosk(&app) {
                continue;
            }
            let Some(window) = app.get_window(shell::MAIN) else {
                continue;
            };
            if !window.is_visible().unwrap_or(false) {
                continue;
            }
            if fills(&window) {
                in_a_row = 0;
                continue;
            }
            if last.is_some_and(|t| t.elapsed() < pause(in_a_row)) {
                continue;
            }
            in_a_row += 1;
            last = Some(std::time::Instant::now());
            let (at, size) = (window.outer_position().ok(), window.outer_size().ok());
            shell::trace(
                "refit",
                json!({
                    "attempt": in_a_row,
                    "at": at.map(|p| [p.x, p.y]),
                    "size": size.map(|s| [s.width, s.height]),
                    "screen": window.current_monitor().ok().flatten().map(|m| [m.position().x, m.position().y, m.size().width as i32, m.size().height as i32]),
                }),
            );
            refit(&app, &window);
        }
    });
}

/// How long to wait before fitting again, after `in_a_row` fits that did
/// not hold.
fn pause(in_a_row: u32) -> std::time::Duration {
    std::time::Duration::from_secs(if in_a_row >= 3 { 600 } else { 30 })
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

    #[test]
    fn a_window_covers_its_screen_or_needs_fitting() {
        let panel = ((0, 0), (1080, 1920));
        // Fullscreen exactly, and with a pixel of frame.
        assert!(covers((0, 0), (1080, 1920), panel.0, panel.1));
        assert!(covers((-1, -1), (1082, 1922), panel.0, panel.1));
        // What the kitchen showed after a boot: the old rectangle, shifted.
        assert!(!covers((88, 40), (1080, 1920), panel.0, panel.1));
        // Filled before the panel turned portrait.
        assert!(!covers((0, 0), (1920, 1080), panel.0, panel.1));
        // The window the app starts with.
        assert!(!covers((50, 50), (1280, 800), panel.0, panel.1));
        // Backing off after three fits that did not hold.
        assert_eq!(pause(0).as_secs(), 30);
        assert_eq!(pause(2).as_secs(), 30);
        assert_eq!(pause(3).as_secs(), 600);
        // A second screen to the right.
        assert!(covers((1920, 0), (1080, 1920), (1920, 0), (1080, 1920)));
        assert!(!covers((0, 0), (1080, 1920), (1920, 0), (1080, 1920)));
    }
}
