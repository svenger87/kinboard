//! The watchdog (RFC-025 §7.5).
//!
//! - **Crashes.** The process that starts is a small supervisor; the app runs
//!   as its child. A child that dies (any exit but a clean one) is started
//!   again within a second. Three deaths in five minutes: the next start
//!   shows a plain message with "Restart" instead of looping.
//! - **A hung page.** The injected script beats every ten seconds; thirty
//!   seconds without a beat while the server is reachable, the page reloads.
//!   A page whose script never yields doesn't reload (the engine waits for
//!   it): thirty seconds later still no beat, the app ends itself and the
//!   supervisor starts it again, with a fresh renderer.
//! - **A frozen app** (wall screen only): the event loop is asked to answer
//!   every ten seconds; thirty seconds without, the app ends itself and the
//!   supervisor starts it again. In a window a native dialog (a file
//!   chooser) holds the loop legitimately, and someone is there anyway.
//!
//! `TIEDENWERK_NO_SUPERVISOR=1` runs the app without the supervisor.

use crate::shell;
use serde_json::json;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

/// Set on the child: it is the app, not the supervisor.
const CHILD: &str = "TIEDENWERK_WATCHDOG_CHILD";
/// Set on the child after three deaths in five minutes.
const CRASHED: &str = "TIEDENWERK_CRASHED";
/// How the previous child ended, for the next one's log.
const LAST_CRASH: &str = "TIEDENWERK_LAST_CRASH";
static AFTER_CRASH: Mutex<Option<String>> = Mutex::new(None);
/// The supervisor's process id, for the child to end with it.
const PARENT: &str = "TIEDENWERK_SUPERVISOR_PID";
const CRASH_WINDOW: Duration = Duration::from_secs(300);
const CRASH_LIMIT: usize = 3;
const HANG: Duration = Duration::from_secs(30);

static BEAT: AtomicU64 = AtomicU64::new(0);
static PONG: AtomicU64 = AtomicU64::new(0);
/// The dashboard's window is on screen: not hidden (closed to the
/// background for notifications) and not minimised. Read on the event loop.
static SHOWN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);
static CRASHED_START: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// Whether too many crashes in a row: decides the next start.
pub(crate) fn too_many(deaths: &[Instant], at: Instant) -> bool {
    deaths.iter().filter(|d| at.duration_since(**d) < CRASH_WINDOW).count() >= CRASH_LIMIT
}

/// Called first in `main`. In the supervisor it never returns: it runs the
/// app as a child until that ends cleanly. In the child it returns.
pub(crate) fn supervise_or_continue() {
    if std::env::var_os(CHILD).is_some() {
        // Not inherited by a process the app starts itself (an update's
        // restart): that one is a supervisor again.
        std::env::remove_var(CHILD);
        let parent = std::env::var(PARENT).ok().and_then(|p| p.parse().ok());
        std::env::remove_var(PARENT);
        if let Ok(status) = std::env::var(LAST_CRASH) {
            std::env::remove_var(LAST_CRASH);
            *AFTER_CRASH.lock().unwrap_or_else(|e| e.into_inner()) = Some(status);
        }
        end_with_parent(parent);
        if std::env::var_os(CRASHED).is_some() {
            std::env::remove_var(CRASHED);
            CRASHED_START.store(true, Ordering::SeqCst);
        }
        return;
    }
    if std::env::var_os("TIEDENWERK_NO_SUPERVISOR").is_some() {
        return;
    }
    let Ok(exe) = std::env::current_exe() else { return };
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let mut deaths: Vec<Instant> = Vec::new();
    let mut last_crash: Option<String> = None;
    loop {
        let crashed = too_many(&deaths, Instant::now());
        let mut command = std::process::Command::new(&exe);
        command.args(&args).env(CHILD, "1").env(PARENT, std::process::id().to_string());
        if crashed {
            command.env(CRASHED, "1");
        }
        if let Some(status) = &last_crash {
            command.env(LAST_CRASH, status);
        }
        let Ok(mut child) = command.spawn() else {
            // The app can't start at all: nothing to supervise.
            std::process::exit(1);
        };
        let status = child.wait();
        if status.as_ref().is_ok_and(|s| s.success()) || crashed {
            // Quit on purpose, or the "it keeps crashing" start ended
            // (Restart there starts a fresh supervisor).
            std::process::exit(status.ok().and_then(|s| s.code()).unwrap_or(0));
        }
        let status = status.map_or_else(|e| e.to_string(), |s| s.to_string());
        // The supervisor has no log of its own: the next child writes it.
        shell::trace("crashed", json!({ "status": status }));
        last_crash = Some(status);
        deaths.push(Instant::now());
        deaths.retain(|d| d.elapsed() < CRASH_WINDOW);
        std::thread::sleep(Duration::from_millis(300));
    }
}

/// A supervisor that is stopped (a `kill`, an installer, a logout) takes
/// the app with it, instead of leaving it running unsupervised.
#[cfg(target_os = "linux")]
fn end_with_parent(parent: Option<u32>) {
    unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) };
    // It may have ended already, before the line above.
    if parent.is_some_and(|p| std::os::unix::process::parent_id() != p) {
        std::process::exit(0);
    }
}

#[cfg(windows)]
fn end_with_parent(parent: Option<u32>) {
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE};
    let Some(parent) = parent else { return };
    let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, parent) };
    if handle.is_null() {
        std::process::exit(0);
    }
    let handle = handle as usize;
    let _ = std::thread::Builder::new().name("supervisor".into()).spawn(move || {
        unsafe { WaitForSingleObject(handle as _, INFINITE) };
        std::process::exit(0);
    });
}

#[cfg(not(any(target_os = "linux", windows)))]
fn end_with_parent(_parent: Option<u32>) {}

/// How the previous run ended, when this start follows a crash.
pub(crate) fn after_crash() -> Option<String> {
    AFTER_CRASH.lock().unwrap_or_else(|e| e.into_inner()).take()
}

/// This start follows three crashes in five minutes: Connect shows the
/// message instead of connecting.
pub(crate) fn crashed_start() -> bool {
    CRASHED_START.load(Ordering::SeqCst)
}

/// The message's "Restart": a fresh start under a fresh supervisor.
pub(crate) fn restart(app: &AppHandle) {
    CRASHED_START.store(false, Ordering::SeqCst);
    shell::trace("restart", json!({}));
    app.restart();
}

/// The page's heartbeat (bridge.js).
pub(crate) fn beat() {
    BEAT.store(now(), Ordering::SeqCst);
}

/// A new dashboard page: it has thirty seconds for its first beat.
pub(crate) fn page_loaded() {
    beat();
}

pub(crate) fn start(app: &AppHandle) {
    PONG.store(now(), Ordering::SeqCst);
    let app = app.clone();
    let mut reloaded_at: Option<u64> = None;
    let _ = std::thread::Builder::new().name("watchdog".into()).spawn(move || loop {
        std::thread::sleep(Duration::from_secs(5));
        let t = now();
        let looking = app.clone();
        let _ = app.run_on_main_thread(move || {
            PONG.store(t, Ordering::SeqCst);
            let shown = looking.get_window(shell::MAIN).is_none_or(|w| {
                w.is_visible().unwrap_or(true) && !w.is_minimized().unwrap_or(false)
            });
            SHOWN.store(shown, Ordering::SeqCst);
        });
        let dashboard = app.get_webview(shell::PAGE);
        let last = BEAT.load(Ordering::SeqCst);
        if reloaded_at.is_some_and(|r| last >= r) {
            reloaded_at = None;
        }
        let offline = shell::state(&app).offline.load(Ordering::SeqCst);
        // A window in the background is not watched: the engine slows a
        // hidden page's timers down to a beat a minute or less, which would
        // read as a hang and reload it (or restart the app) behind the
        // user's back. It counts as alive until it is shown again.
        if dashboard.is_some() && !SHOWN.load(Ordering::SeqCst) {
            beat();
            reloaded_at = None;
        }
        let last = BEAT.load(Ordering::SeqCst);
        let quiet = t.saturating_sub(last);
        match dashboard {
            Some(page) if !offline && quiet > HANG.as_secs() => match reloaded_at {
                None => {
                    shell::trace("page-hung", json!({ "quiet": quiet }));
                    reloaded_at = Some(t);
                    let _ = page.reload();
                }
                Some(r) if t.saturating_sub(r) > HANG.as_secs() => {
                    shell::trace("page-still-hung", json!({ "quiet": quiet }));
                    end_now();
                }
                Some(_) => {}
            },
            Some(_) => {}
            None => {
                beat();
                reloaded_at = None;
            }
        }
        let frozen = t.saturating_sub(PONG.load(Ordering::SeqCst));
        if shell::is_kiosk(&app) && frozen > HANG.as_secs() {
            shell::trace("app-frozen", json!({ "frozen": frozen }));
            end_now();
        }
    });
}

/// Ends the process at once for the supervisor to start it again. Not
/// `abort`: on Windows that can bring up a crash report dialog on the wall.
fn end_now() -> ! {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};
        TerminateProcess(GetCurrentProcess(), 101);
    }
    std::process::exit(101)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn three_deaths_in_five_minutes() {
        let at = Instant::now() + Duration::from_secs(1000);
        let ago = |s: u64| at - Duration::from_secs(s);
        assert!(!too_many(&[ago(10), ago(20)], at));
        assert!(too_many(&[ago(10), ago(20), ago(290)], at));
        // Spread over more than five minutes: keep restarting.
        assert!(!too_many(&[ago(10), ago(20), ago(400)], at));
    }
}
