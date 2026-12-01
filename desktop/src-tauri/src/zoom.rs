//! "Match my layout" (RFC-025 §5.2): on a wall screen the page's viewport is
//! made the size the running layout was designed for, with the engine's own
//! zoom (text stays sharp). The factor fits the layout whole; where the
//! panel's shape differs, the spare side shows bars and the webapp is never
//! asked to rescale. Re-applied on every resize, rotation and scale change.

use crate::{server, shell};
use serde::Deserialize;
use serde_json::json;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

/// "off" when someone switched it off in the app menu (on by default).
const OFF_FILE: &str = "match-layout-off";

#[derive(Clone, Copy, Deserialize, PartialEq, Debug)]
pub(crate) struct Size {
    pub width: f64,
    pub height: f64,
}

static DESIGN: Mutex<Option<Size>> = Mutex::new(None);
static APPLIED: Mutex<Option<f64>> = Mutex::new(None);

pub(crate) fn enabled(app: &AppHandle) -> bool {
    server::read(app, OFF_FILE).is_none()
}

pub(crate) fn toggle(app: &AppHandle) {
    if enabled(app) {
        let _ = server::write(app, OFF_FILE, "off");
    } else {
        server::remove(app, OFF_FILE);
    }
    apply(app);
}

/// The page's layout size (bridge `matchLayout`); `None` when no designed
/// layout runs.
pub(crate) fn set_design(app: &AppHandle, size: Option<Size>) -> Result<(), String> {
    if let Some(s) = size {
        if !(s.width.is_finite() && s.height.is_finite())
            || !(100.0..=10_000.0).contains(&s.width)
            || !(100.0..=10_000.0).contains(&s.height)
        {
            return Err("bad-size".to_owned());
        }
    }
    *DESIGN.lock().unwrap() = size;
    apply(app);
    Ok(())
}

/// The factor that makes the CSS viewport (physical / (scale × zoom)) hold
/// the design size whole, equal on one side.
pub(crate) fn factor(physical: (f64, f64), scale: f64, design: Size) -> f64 {
    let z = (physical.0 / (scale * design.width)).min(physical.1 / (scale * design.height));
    z.clamp(0.25, 4.0)
}

pub(crate) fn apply(app: &AppHandle) {
    // A switched-off panel comes and goes on its own (seen on the household
    // Mele: 750 zoom changes an hour, all night, between the panel and
    // Windows' 1024x768 stand-in). display.rs applies again when it is on.
    if crate::display::is_off() {
        return;
    }
    let (Some(window), Some(page)) = (app.get_window(shell::MAIN), app.get_webview(shell::PAGE)) else {
        return;
    };
    let design = *DESIGN.lock().unwrap();
    let wanted = match design {
        Some(design) if shell::is_kiosk(app) && enabled(app) => {
            let (Ok(size), Ok(scale)) = (window.inner_size(), window.scale_factor()) else { return };
            factor((f64::from(size.width), f64::from(size.height)), scale, design)
        }
        _ if shell::is_kiosk(app) => 1.0,
        // In a window the page's own setZoom stands.
        _ => return,
    };
    let mut applied = APPLIED.lock().unwrap();
    if applied.is_some_and(|z| (z - wanted).abs() < 0.0005) {
        return;
    }
    if page.set_zoom(wanted).is_ok() {
        *applied = Some(wanted);
        shell::trace("zoom", json!({ "factor": (wanted * 1000.0).round() / 1000.0 }));
    }
}

pub(crate) fn forget_applied() {
    *APPLIED.lock().unwrap() = None;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_layout_fits_whole() {
        let fhd = Size { width: 1920.0, height: 1080.0 };
        // RFC-025 §5.2's examples.
        assert!((factor((3840.0, 2160.0), 2.0, fhd) - 1.0).abs() < 1e-9);
        assert!((factor((1920.0, 1080.0), 1.25, fhd) - 0.8).abs() < 1e-9);
        // Portrait 1080x1920 panel at 175 % showing a 1080x1920 layout.
        let portrait = Size { width: 1080.0, height: 1920.0 };
        assert!((factor((1080.0, 1920.0), 1.75, portrait) - 1.0 / 1.75).abs() < 1e-9);
        // A wider panel than the layout: the height decides, bars at the sides.
        let z = factor((2560.0, 1080.0), 1.0, fhd);
        assert!((z - 1.0).abs() < 1e-9);
        assert!(2560.0 / z >= 1920.0);
    }
}
