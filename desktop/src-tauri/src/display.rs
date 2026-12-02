//! The display on a wall screen, by day and at night (RFC-025 §7.2).
//!
//! The rules come from the server per device (`displayPolicy`, sent by the
//! page and kept here, so they hold while the page doesn't): at night the
//! display is off (a touch wakes it for the device's delay), stays on for the dim
//! night clock, or follows the day's rules; by day it goes off after the
//! device's delay without anyone there, if a radar is plugged in, and is
//! on otherwise. Presence wakes it by day only, so a hallway screen doesn't
//! light up at 3 am. In a window none of this happens.

use crate::{awake, server, shell};
use chrono::{NaiveTime, Utc};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::AppHandle;

const POLICY_FILE: &str = "display-policy.json";
/// A touch at night keeps the display on for the device's own delay, or
/// this long when it has none.
const NIGHT_WAKE: Duration = Duration::from_secs(60);
const TICK: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Night {
    Off,
    Clock,
    Normal,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Policy {
    pub night: Night,
    pub from: String,
    pub to: String,
    pub time_zone: String,
    pub day_off_after: Option<u64>,
}

struct State {
    policy: Option<Policy>,
    last_activity: Instant,
    last_presence: Option<Instant>,
    /// A radar is plugged in and reading (radar.rs).
    radar: bool,
    /// What was applied last: (wall screen, display on).
    applied: Option<(bool, bool)>,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);

fn with<T>(f: impl FnOnce(&mut State) -> T) -> T {
    let mut guard = STATE.lock().unwrap();
    let state = guard.get_or_insert_with(|| State {
        policy: None,
        last_activity: Instant::now(),
        last_presence: None,
        radar: false,
        applied: None,
    });
    f(state)
}

fn parse_time(raw: &str) -> Option<NaiveTime> {
    NaiveTime::parse_from_str(raw, "%H:%M").ok()
}

impl Policy {
    fn valid(&self) -> Result<(), String> {
        if parse_time(&self.from).is_none() || parse_time(&self.to).is_none() {
            return Err("bad-time".to_owned());
        }
        if self.time_zone.parse::<Tz>().is_err() {
            return Err("bad-time-zone".to_owned());
        }
        if self.day_off_after.is_some_and(|s| !(5..=86_400).contains(&s)) {
            return Err("bad-delay".to_owned());
        }
        Ok(())
    }
}

/// From `from` up to (not including) `to`, across midnight when `to` is
/// earlier; an empty window when they are equal.
fn in_window(from: NaiveTime, to: NaiveTime, t: NaiveTime) -> bool {
    if from <= to {
        from <= t && t < to
    } else {
        t >= from || t < to
    }
}

/// Whether the display should be on, and why. Pure: the tests drive it.
fn desired(
    policy: Option<&Policy>,
    local: NaiveTime,
    idle: Duration,
    presence_age: Option<Duration>,
    radar: bool,
) -> (bool, &'static str) {
    let Some(policy) = policy else {
        return (true, "no-policy");
    };
    let night = match (parse_time(&policy.from), parse_time(&policy.to)) {
        (Some(from), Some(to)) => in_window(from, to, local),
        _ => false,
    };
    if night {
        match policy.night {
            Night::Off => {
                let wake = policy.day_off_after.map_or(NIGHT_WAKE, Duration::from_secs);
                return if idle < wake { (true, "night-touch") } else { (false, "night") };
            }
            Night::Clock => return (true, "night-clock"),
            Night::Normal => {}
        }
    }
    match policy.day_off_after {
        // Without a radar nobody can be seen: always on.
        Some(after) if radar => {
            let after = Duration::from_secs(after);
            if idle < after {
                (true, "touch")
            } else if presence_age.is_some_and(|age| age < after) {
                (true, "presence")
            } else {
                (false, "nobody")
            }
        }
        _ => (true, "day"),
    }
}

/// The page's rules (bridge `displayPolicy`).
pub(crate) fn set_policy(app: &AppHandle, policy: Policy) -> Result<(), String> {
    policy.valid()?;
    let changed = with(|s| {
        let changed = s.policy.as_ref() != Some(&policy);
        s.policy = Some(policy.clone());
        changed
    });
    if changed {
        if let Ok(text) = serde_json::to_string(&policy) {
            let _ = server::write(app, POLICY_FILE, &text);
        }
        shell::trace("display-policy", serde_json::to_value(&policy).unwrap_or_default());
    }
    tick(app);
    Ok(())
}

/// Someone touched or typed (the page reports it; Windows also counts
/// its own last input).
pub(crate) fn activity(app: &AppHandle) {
    let was_off = with(|s| {
        s.last_activity = Instant::now();
        s.applied.is_some_and(|(_, on)| !on)
    });
    if was_off {
        tick(app);
    }
}

pub(crate) fn presence(app: &AppHandle, detected: bool) {
    with(|s| {
        if detected {
            s.last_presence = Some(Instant::now());
        }
    });
    if detected {
        tick(app);
    }
}

pub(crate) fn set_radar(present: bool) {
    with(|s| s.radar = present);
}

/// Loads the kept rules and checks every two seconds.
pub(crate) fn start(app: &AppHandle) {
    if let Some(policy) = server::read(app, POLICY_FILE)
        .and_then(|text| serde_json::from_str::<Policy>(&text).ok())
        .filter(|p| p.valid().is_ok())
    {
        with(|s| s.policy = Some(policy));
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tick(&app);
            tokio::time::sleep(TICK).await;
        }
    });
}

fn local_now(policy: Option<&Policy>) -> NaiveTime {
    let zone = policy.and_then(|p| p.time_zone.parse::<Tz>().ok());
    match zone {
        Some(zone) => Utc::now().with_timezone(&zone).time(),
        None => chrono::Local::now().time(),
    }
}

/// Whether a wall screen may install an update now (RFC-025 §9): in the
/// family's night window (their quiet time, whatever the display does
/// then), else 03:00–05:00, and nobody has touched it for ten minutes.
pub(crate) fn quiet_for_update() -> bool {
    let (policy, idle) = with(|s| (s.policy.clone(), s.last_activity.elapsed()));
    let idle = platform::idle().map_or(idle, |system| idle.min(system));
    update_allowed(policy.as_ref(), local_now(policy.as_ref()), idle)
}

fn update_allowed(policy: Option<&Policy>, local: NaiveTime, idle: Duration) -> bool {
    if idle < Duration::from_secs(600) {
        return false;
    }
    let window = policy.and_then(|p| Some((parse_time(&p.from)?, parse_time(&p.to)?)));
    let (from, to) = window.unwrap_or((NaiveTime::from_hms_opt(3, 0, 0).unwrap(), NaiveTime::from_hms_opt(5, 0, 0).unwrap()));
    in_window(from, to, local)
}

/// Whether the app has switched a wall screen's display off. While it is,
/// Windows may drop the panel and offer a 1024x768 stand-in every few
/// seconds; zoom.rs leaves the page alone until the display is back on.
pub(crate) fn is_off() -> bool {
    with(|s| switched_off(s.applied))
}

fn switched_off(applied: Option<(bool, bool)>) -> bool {
    applied == Some((true, false))
}

/// Decides and applies, only on a change.
pub(crate) fn tick(app: &AppHandle) {
    let kiosk = shell::is_kiosk(app);
    let system_idle = platform::idle();
    let (wanted, why, applied, idle) = with(|s| {
        let mut idle = s.last_activity.elapsed();
        if let Some(system) = system_idle {
            idle = idle.min(system);
        }
        let local = local_now(s.policy.as_ref());
        let presence_age = s.last_presence.map(|at| at.elapsed());
        let (on, why) = if kiosk {
            desired(s.policy.as_ref(), local, idle, presence_age, s.radar)
        } else {
            (true, "window")
        };
        (on, why, s.applied, idle)
    });
    // A site left open in the sheet goes, on a wall screen and in a window.
    let page_idle = with(|s| s.last_activity.elapsed());
    crate::links::close_sheet_when_idle(app, page_idle, system_idle);
    if !kiosk {
        // A wall screen left in a window goes back once nobody uses it.
        if shell::return_when_idle(app, idle) {
            return;
        }
    }
    if applied == Some((kiosk, wanted)) {
        return;
    }
    with(|s| s.applied = Some((kiosk, wanted)));
    if !kiosk {
        awake::set(awake::Level::Nothing);
        if applied.is_some_and(|(_, on)| !on) {
            platform::power(app, true);
        }
        return;
    }
    shell::trace("display", json!({ "on": wanted, "why": why }));
    if wanted {
        // Hold the display request first: the wake message alone lights it
        // for two seconds when the idle timer has run out (trial, Task 7).
        awake::set(awake::Level::SystemAndDisplay);
        if applied.is_some() {
            platform::power(app, true);
        }
        // The resizes while it was off were ignored; fit the layout now.
        crate::zoom::apply(app);
    } else {
        awake::set(awake::Level::System);
        platform::power(app, false);
    }
}

#[cfg(windows)]
mod platform {
    use std::time::Duration;
    use tauri::{AppHandle, Manager};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetLastInputInfo, SendInput, INPUT, INPUT_0, INPUT_MOUSE, LASTINPUTINFO, MOUSEEVENTF_MOVE,
        MOUSEINPUT,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{PostMessageW, SC_MONITORPOWER, WM_SYSCOMMAND};

    /// Time since the last input to the system: a touch while the display
    /// is off counts even if the page doesn't see it.
    pub(super) fn idle() -> Option<Duration> {
        let mut info = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
        // SAFETY: a struct of the right size, filled by the call.
        if unsafe { GetLastInputInfo(&mut info) } == 0 {
            return None;
        }
        // SAFETY: no arguments.
        let now = unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount() };
        Some(Duration::from_millis(u64::from(now.wrapping_sub(info.dwTime))))
    }

    fn nudge(dx: i32) -> INPUT {
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT { dx, dy: 0, mouseData: 0, dwFlags: MOUSEEVENTF_MOVE, time: 0, dwExtraInfo: 0 },
            },
        }
    }

    pub(super) fn power(app: &AppHandle, on: bool) {
        let Some(window) = app.get_window(crate::shell::MAIN) else { return };
        let Ok(hwnd) = window.hwnd() else { return };
        let state: isize = if on { -1 } else { 2 };
        // SAFETY: posting a system command to our own window.
        unsafe { PostMessageW(hwnd.0 as _, WM_SYSCOMMAND, SC_MONITORPOWER as usize, state) };
        if on {
            // And a pixel there and back: the message alone doesn't keep it on.
            let inputs = [nudge(1), nudge(-1)];
            // SAFETY: two well-formed inputs.
            unsafe { SendInput(2, inputs.as_ptr(), std::mem::size_of::<INPUT>() as i32) };
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use std::process::{Command, Stdio};
    use std::time::Duration;
    use tauri::AppHandle;

    pub(super) fn idle() -> Option<Duration> {
        None
    }

    fn run(program: &str, args: &[&str]) -> bool {
        Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }

    /// Wayland (Cage): output power management through `wlopm`; X11: DPMS;
    /// macOS: `pmset`/`caffeinate`.
    pub(super) fn power(_app: &AppHandle, on: bool) {
        let done = if cfg!(target_os = "macos") {
            if on { run("caffeinate", &["-u", "-t", "2"]) } else { run("pmset", &["displaysleepnow"]) }
        } else if std::env::var_os("WAYLAND_DISPLAY").is_some() {
            run("wlopm", &[if on { "--on" } else { "--off" }, "*"])
        } else if on {
            run("xset", &["dpms", "force", "on"]) && run("xset", &["s", "reset"])
        } else {
            run("xset", &["dpms", "force", "off"])
        };
        if !done {
            crate::shell::trace("display-power-failed", serde_json::json!({ "on": on }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_wall_screen_the_app_switched_off_counts_as_off() {
        assert!(switched_off(Some((true, false))));
        assert!(!switched_off(Some((true, true))));
        // A window never switches the display off; nothing applied yet either.
        assert!(!switched_off(Some((false, false))));
        assert!(!switched_off(None));
    }

    fn at(h: u32, m: u32) -> NaiveTime {
        NaiveTime::from_hms_opt(h, m, 0).unwrap()
    }
    fn policy(night: Night, day_off_after: Option<u64>) -> Policy {
        Policy {
            night,
            from: "20:00".into(),
            to: "06:30".into(),
            time_zone: "Europe/Berlin".into(),
            day_off_after,
        }
    }
    const LONG: Duration = Duration::from_secs(3600);

    #[test]
    fn the_night_crosses_midnight() {
        assert!(in_window(at(20, 0), at(6, 30), at(23, 0)));
        assert!(in_window(at(20, 0), at(6, 30), at(3, 0)));
        assert!(!in_window(at(20, 0), at(6, 30), at(6, 30)));
        assert!(!in_window(at(20, 0), at(6, 30), at(12, 0)));
        assert!(in_window(at(13, 0), at(14, 0), at(13, 30)));
        assert!(!in_window(at(9, 0), at(9, 0), at(9, 0)));
    }

    #[test]
    fn at_night_off_wakes_only_on_touch() {
        let p = policy(Night::Off, Some(30));
        assert_eq!(desired(Some(&p), at(23, 0), LONG, Some(Duration::ZERO), true), (false, "night"));
        assert_eq!(desired(Some(&p), at(23, 0), Duration::from_secs(5), None, true), (true, "night-touch"));
        assert_eq!(desired(Some(&p), at(23, 0), Duration::from_secs(61), None, true), (false, "night"));
    }

    #[test]
    fn the_night_clock_stays_on_and_normal_follows_the_day() {
        assert_eq!(desired(Some(&policy(Night::Clock, Some(30))), at(2, 0), LONG, None, true), (true, "night-clock"));
        assert_eq!(desired(Some(&policy(Night::Normal, Some(30))), at(2, 0), LONG, None, true), (false, "nobody"));
    }

    #[test]
    fn by_day_presence_or_touch_keep_it_on_only_with_a_radar() {
        let p = policy(Night::Off, Some(30));
        assert_eq!(desired(Some(&p), at(12, 0), LONG, Some(Duration::from_secs(10)), true), (true, "presence"));
        assert_eq!(desired(Some(&p), at(12, 0), Duration::from_secs(10), None, true), (true, "touch"));
        assert_eq!(desired(Some(&p), at(12, 0), LONG, Some(Duration::from_secs(40)), true), (false, "nobody"));
        // No radar: nobody can be seen, so always on.
        assert_eq!(desired(Some(&p), at(12, 0), LONG, None, false), (true, "day"));
        assert_eq!(desired(Some(&policy(Night::Off, None)), at(12, 0), LONG, None, true), (true, "day"));
        assert_eq!(desired(None, at(23, 0), LONG, None, true), (true, "no-policy"));
    }

    #[test]
    fn updates_install_in_the_quiet_time_with_nobody_there() {
        let p = policy(Night::Clock, None);
        let quiet = Duration::from_secs(900);
        // The policy's night (20:00–06:30 in these tests), across midnight.
        assert!(update_allowed(Some(&p), at(2, 0), quiet));
        assert!(update_allowed(Some(&p), at(23, 30), quiet));
        assert!(!update_allowed(Some(&p), at(12, 0), quiet));
        // Someone at the screen a minute ago: not now.
        assert!(!update_allowed(Some(&p), at(2, 0), Duration::from_secs(60)));
        // No policy: 03:00–05:00.
        assert!(update_allowed(None, at(4, 0), quiet));
        assert!(!update_allowed(None, at(2, 0), quiet));
    }

    #[test]
    fn a_policy_is_checked() {
        let mut p = policy(Night::Off, Some(30));
        assert!(p.valid().is_ok());
        p.from = "25:00".into();
        assert!(p.valid().is_err());
        let mut p = policy(Night::Off, Some(1));
        assert!(p.valid().is_err());
        p.day_off_after = None;
        p.time_zone = "Mars/Olympus".into();
        assert!(p.valid().is_err());
    }
}
