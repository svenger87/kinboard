//! Windows wall screen: the keys that lead out of the app (RFC-025 §6.1).
//! A low-level keyboard hook swallows the Windows key (and so every Win+…
//! shortcut but Win+L), Alt+Tab, Alt+Esc, Alt+F4 and Ctrl+Esc while this is
//! a wall screen. The app's own keys (Ctrl+Shift+Q, Ctrl+,) pass, and so
//! does Ctrl+Alt+Del, which no program can stop: that is the way out
//! for the family, behind the Windows account.
//!
//! Windows doesn't call a low-level hook in a process registered for raw
//! keyboard input, which tao does by default: main.rs turns that off.

#[cfg(windows)]
mod imp {
    use crate::shell;
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::{channel, Sender};
    use std::sync::Mutex;
    use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_CONTROL, VK_ESCAPE, VK_F24, VK_F4, VK_LWIN, VK_RWIN, VK_TAB,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, GetMessageW, SetTimer, SetWindowsHookExW, UnhookWindowsHookEx, HC_ACTION,
        KBDLLHOOKSTRUCT, LLKHF_ALTDOWN, MSG, WH_KEYBOARD_LL, WM_KEYDOWN, WM_SYSKEYDOWN, WM_TIMER,
    };

    static ON: AtomicBool = AtomicBool::new(false);
    static STARTED: AtomicBool = AtomicBool::new(false);
    /// What the hook saw, for the trace: written by another thread, since
    /// Windows silently removes a low-level hook that keeps it waiting
    /// (LowLevelHooksTimeout, a few hundred ms).
    static SEEN: Mutex<Option<Sender<&'static str>>> = Mutex::new(None);

    /// What a key does on a wall screen: `Some(name)` when it is swallowed.
    pub(crate) fn blocked(vk: u32, alt: bool, ctrl: bool) -> Option<&'static str> {
        let vk = vk as u16;
        match vk {
            VK_LWIN | VK_RWIN => Some("win"),
            VK_TAB if alt => Some("alt+tab"),
            VK_ESCAPE if alt => Some("alt+esc"),
            VK_ESCAPE if ctrl => Some("ctrl+esc"),
            VK_F4 if alt => Some("alt+f4"),
            _ => None,
        }
    }

    fn tell(what: &'static str) {
        if let Ok(seen) = SEEN.try_lock() {
            if let Some(sender) = seen.as_ref() {
                let _ = sender.send(what);
            }
        }
    }

    unsafe extern "system" fn hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code == HC_ACTION as i32 {
            let key = unsafe { &*(lparam as *const KBDLLHOOKSTRUCT) };
            let down = matches!(wparam as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
            // F24, which nothing uses: the tests' proof that keys arrive.
            if key.vkCode == u32::from(VK_F24) && down {
                tell("probe");
            }
            if ON.load(Ordering::Relaxed) {
                let alt = key.flags & LLKHF_ALTDOWN != 0;
                let ctrl = unsafe { GetAsyncKeyState(i32::from(VK_CONTROL)) } as u16 & 0x8000 != 0;
                if let Some(name) = blocked(key.vkCode, alt, ctrl) {
                    if down {
                        tell(name);
                    }
                    // Swallowed both ways, so Windows never sees a lone Win
                    // press (which opens Start on the release).
                    return 1;
                }
            }
        }
        unsafe { CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam) }
    }

    pub(crate) fn set(on: bool) {
        ON.store(on, Ordering::Relaxed);
        if on {
            start();
        }
    }

    fn start() {
        if STARTED.swap(true, Ordering::SeqCst) {
            return;
        }
        let (sender, seen) = channel();
        *SEEN.lock().unwrap_or_else(|e| e.into_inner()) = Some(sender);
        let _ = std::thread::Builder::new().name("keyhook-trace".into()).spawn(move || {
            for what in seen {
                if what == "probe" {
                    shell::trace("key-probe", json!({}));
                } else {
                    shell::trace("key-blocked", json!({ "key": what }));
                }
            }
        });
        // The hook lives on a thread with its own message loop: Windows calls
        // it there. It is put in again every ten seconds, in case Windows
        // dropped it after a slow moment.
        let _ = std::thread::Builder::new().name("keyhook".into()).spawn(|| unsafe {
            let module = windows_sys::Win32::System::LibraryLoader::GetModuleHandleW(std::ptr::null());
            let install = || SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook), module, 0);
            let mut handle = install();
            if handle.is_null() {
                shell::trace("keyhook-failed", json!({}));
                STARTED.store(false, Ordering::SeqCst);
                return;
            }
            shell::trace("keyhook", json!({}));
            SetTimer(std::ptr::null_mut(), 0, 10_000, None);
            let mut msg: MSG = std::mem::zeroed();
            while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                if msg.message == WM_TIMER {
                    let fresh = install();
                    if !fresh.is_null() {
                        UnhookWindowsHookEx(handle);
                        handle = fresh;
                    }
                }
            }
        });
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn only_the_ways_out() {
            assert_eq!(blocked(u32::from(VK_LWIN), false, false), Some("win"));
            assert_eq!(blocked(u32::from(VK_TAB), true, false), Some("alt+tab"));
            assert_eq!(blocked(u32::from(VK_TAB), false, false), None);
            assert_eq!(blocked(u32::from(VK_F4), true, false), Some("alt+f4"));
            assert_eq!(blocked(u32::from(VK_ESCAPE), false, true), Some("ctrl+esc"));
            // Escape alone closes the app's own overlays and sheets.
            assert_eq!(blocked(u32::from(VK_ESCAPE), false, false), None);
            // Q with Ctrl+Shift is the app's quit (behind the PIN).
            assert_eq!(blocked(u32::from(b'Q'), false, true), None);
        }
    }
}

#[cfg(windows)]
pub(crate) use imp::set;

/// Elsewhere the compositor (Cage) or the session decides.
#[cfg(not(windows))]
pub(crate) fn set(_on: bool) {}
