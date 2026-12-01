//! Staying awake on a wall screen (RFC-025 §7.3): by day the system and the
//! display don't sleep; when the display policy lets the display go (the
//! night, nobody there), the system stays awake so the morning wake works.
//! Nothing of this in a window. `display.rs` decides the level.
//!
//! - Windows: the execution state, held by a thread of its own (it belongs
//!   to the thread that set it). The trial measured it: it holds the display
//!   on where the page's Screen Wake Lock is missing (plain http).
//! - Linux: a logind inhibitor for idle and sleep (`systemd-inhibit`).
//! - macOS: `caffeinate` for the display and the system.

use crate::shell;
use serde_json::json;
use std::sync::Mutex;

/// What is held awake.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum Level {
    Nothing,
    /// The system, not the display (the display may sleep).
    System,
    SystemAndDisplay,
}

static HELD: Mutex<Option<(Level, Holder)>> = Mutex::new(None);

/// Repeated calls with the same level do nothing.
pub(crate) fn set(level: Level) {
    let mut held = HELD.lock().unwrap();
    let current = held.as_ref().map_or(Level::Nothing, |(l, _)| *l);
    if current == level {
        return;
    }
    if let Some((_, holder)) = held.take() {
        holder.stop();
    }
    if level == Level::Nothing {
        shell::trace("keep-awake", json!({ "on": false }));
        return;
    }
    match Holder::start(level == Level::SystemAndDisplay) {
        Ok(holder) => {
            *held = Some((level, holder));
            shell::trace(
                "keep-awake",
                json!({ "on": true, "display": level == Level::SystemAndDisplay }),
            );
            #[cfg(not(windows))]
            watch_refusal();
        }
        Err(why) => shell::trace("keep-awake-failed", json!({ "why": why })),
    }
}

#[cfg(windows)]
struct Holder {
    stop: std::sync::mpsc::Sender<()>,
}

#[cfg(windows)]
impl Holder {
    fn start(display: bool) -> Result<Self, String> {
        use windows_sys::Win32::System::Power::{
            SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED,
        };
        let (stop, stopped) = std::sync::mpsc::channel::<()>();
        let (ready, started) = std::sync::mpsc::channel::<bool>();
        std::thread::Builder::new()
            .name("keep-awake".into())
            .spawn(move || {
                // SAFETY: a plain Win32 call with flags; no pointers.
                let flags = ES_CONTINUOUS
                    | ES_SYSTEM_REQUIRED
                    | if display { ES_DISPLAY_REQUIRED } else { 0 };
                let set = unsafe { SetThreadExecutionState(flags) };
                let _ = ready.send(set != 0);
                let _ = stopped.recv();
                // SAFETY: as above; clears what this thread set.
                unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
            })
            .map_err(|e| e.to_string())?;
        match started.recv() {
            Ok(true) => Ok(Self { stop }),
            _ => Err("SetThreadExecutionState refused".to_owned()),
        }
    }

    fn stop(self) {
        let _ = self.stop.send(());
    }
}

#[cfg(not(windows))]
struct Holder {
    child: std::process::Child,
}

#[cfg(not(windows))]
impl Holder {
    fn start(display: bool) -> Result<Self, String> {
        use std::process::{Command, Stdio};
        let pid = std::process::id().to_string();
        let mut command = if cfg!(target_os = "macos") {
            // Ends by itself with the app (-w).
            let mut c = Command::new("caffeinate");
            c.args(if display { vec!["-d", "-i", "-w", &pid] } else { vec!["-i", "-w", &pid] });
            c
        } else {
            let mut c = Command::new("systemd-inhibit");
            // idle: the display may not blank; sleep: the system stays up.
            c.args([
                if display { "--what=idle:sleep" } else { "--what=sleep" },
                "--who=Tiedenwerk",
                "--why=Wall screen",
                "--mode=block",
                // Ends with the app however it ends, a crash included.
                "tail",
                &format!("--pid={pid}"),
                "-f",
                "/dev/null",
            ]);
            c
        };
        let child = command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(Self { child })
    }

    fn stop(mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// `systemd-inhibit` starts and then quits when logind refuses (a session
/// that isn't on the active seat): noticed off the caller's thread, so a
/// mode switch never waits for it.
#[cfg(not(windows))]
fn watch_refusal() {
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_millis(800));
        let mut held = HELD.lock().unwrap();
        let Some((_, holder)) = held.as_mut() else { return };
        if let Ok(Some(status)) = holder.child.try_wait() {
            let mut why = String::new();
            if let Some(mut err) = holder.child.stderr.take() {
                use std::io::Read;
                let _ = err.read_to_string(&mut why);
            }
            *held = None;
            shell::trace(
                "keep-awake-failed",
                json!({ "why": why.trim(), "status": status.code() }),
            );
        }
    });
}
