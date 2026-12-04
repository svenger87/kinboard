//! The presence radar (RFC-025 §7.1): an HLK-LD2410 on a USB serial
//! adapter, which the kiosk guide's script read until now. The app finds it
//! by its frames (256000 baud, header F4 F3 F2 F1), reads it while this is a
//! wall screen, drives the day's display timeout with it (display.rs) and
//! reports presence to the server with the dashboard's session, for the
//! other screens and automations. No radar plugged in: nothing happens.
//!
//! Only USB serial bridges are probed (ADAPTER_VENDORS), and less often the
//! longer none answers: opening a port sets DTR, which resets an Arduino-style
//! board on it, and the search used to do that to every USB serial device
//! every 30 seconds. `TIEDENWERK_RADAR_PORT` names the port (tests, two
//! adapters, or a bridge not in the list); `TIEDENWERK_NO_RADAR=1` turns the
//! search off.

use crate::{display, shell};
use serde_json::json;
use std::io::Read;
use std::time::{Duration, Instant};
use tauri::AppHandle;

const BAUD: u32 = 256_000;
const HEADER: [u8; 4] = [0xF4, 0xF3, 0xF2, 0xF1];
const FOOTER: [u8; 4] = [0xF8, 0xF7, 0xF6, 0xF5];
/// A port that sends no frame within this is not a radar.
const PROBE: Duration = Duration::from_millis(1500);
/// No frame for this long: the radar is gone (cable, power); search again.
const SILENT: Duration = Duration::from_secs(10);
/// The server hears a change at once and the state again this often.
const REPORT_EVERY: Duration = Duration::from_secs(15);
/// A search that found nothing waits this long before the next, doubling
/// after each one up to SEARCH_MAX; finding a radar starts over.
const SEARCH_FIRST: Duration = Duration::from_secs(30);
const SEARCH_MAX: Duration = Duration::from_secs(300);
/// USB vendors of the serial bridges an LD2410 comes on or is wired to: WCH
/// (CH340, CH341, CH9102), Silicon Labs (CP210x), FTDI and Prolific. A board
/// with USB of its own (an Arduino, an ESP32, a Pico) is not probed.
const ADAPTER_VENDORS: [u16; 4] = [0x1A86, 0x10C4, 0x0403, 0x067B];

pub(crate) fn is_adapter(vid: u16) -> bool {
    ADAPTER_VENDORS.contains(&vid)
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) struct Reading {
    pub presence: bool,
    /// The detection distance in cm, as the script sent it.
    pub distance: u16,
}

/// Takes the next complete target report out of `buffer`, dropping what
/// came before it. Engineering-mode frames (type 1) carry the same basic
/// part first.
pub(crate) fn next_reading(buffer: &mut Vec<u8>) -> Option<Reading> {
    loop {
        let start = buffer.windows(4).position(|w| w == HEADER)?;
        buffer.drain(..start);
        if buffer.len() < 6 {
            return None;
        }
        let len = usize::from(u16::from_le_bytes([buffer[4], buffer[5]]));
        if len > 64 {
            buffer.drain(..4);
            continue;
        }
        let total = 6 + len + 4;
        if buffer.len() < total {
            return None;
        }
        let frame: Vec<u8> = buffer.drain(..total).collect();
        let data = &frame[6..6 + len];
        if frame[6 + len..] != FOOTER || data.len() < 11 || !matches!(data[0], 1 | 2) || data[1] != 0xAA {
            continue;
        }
        let state = data[2];
        let distance = u16::from_le_bytes([data[9], data[10]]);
        return Some(Reading { presence: state != 0, distance });
    }
}

fn open(name: &str) -> Option<Box<dyn serialport::SerialPort>> {
    serialport::new(name, BAUD).timeout(Duration::from_millis(200)).open().ok()
}

/// The first port that speaks LD2410.
fn find() -> Option<(String, Box<dyn serialport::SerialPort>)> {
    if let Ok(name) = std::env::var("TIEDENWERK_RADAR_PORT") {
        return open(&name).map(|port| (name, port));
    }
    let ports = serialport::available_ports().ok()?;
    for info in ports {
        // Only USB serial bridges: a built-in COM port is never the radar,
        // and opening a board's own USB port resets the board.
        let serialport::SerialPortType::UsbPort(usb) = &info.port_type else { continue };
        if !is_adapter(usb.vid) {
            continue;
        }
        let Some(mut port) = open(&info.port_name) else { continue };
        let started = Instant::now();
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 256];
        while started.elapsed() < PROBE {
            if let Ok(n) = port.read(&mut chunk) {
                buffer.extend_from_slice(&chunk[..n]);
                if next_reading(&mut buffer).is_some() {
                    return Some((info.port_name, port));
                }
            }
        }
    }
    None
}

/// Runs for the app's life on a thread of its own; reads only while this is
/// a wall screen.
pub(crate) fn start(app: &AppHandle) {
    if std::env::var_os("TIEDENWERK_NO_RADAR").is_some() {
        return;
    }
    let app = app.clone();
    let _ = std::thread::Builder::new().name("radar".into()).spawn(move || {
        let mut wait = SEARCH_FIRST;
        loop {
            if !shell::is_kiosk(&app) {
                std::thread::sleep(Duration::from_secs(5));
                continue;
            }
            match find() {
                Some((name, port)) => {
                    shell::trace("radar", json!({ "port": name }));
                    display::set_radar(true);
                    read(&app, port);
                    display::set_radar(false);
                    shell::trace("radar-lost", json!({ "port": name }));
                    wait = SEARCH_FIRST;
                }
                None => {
                    std::thread::sleep(wait);
                    wait = (wait * 2).min(SEARCH_MAX);
                }
            }
        }
    });
}

fn read(app: &AppHandle, mut port: Box<dyn serialport::SerialPort>) {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 256];
    let mut last_frame = Instant::now();
    let mut reported: Option<(Reading, Instant)> = None;
    while shell::is_kiosk(app) && last_frame.elapsed() < SILENT {
        match port.read(&mut chunk) {
            Ok(n) => buffer.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {}
            Err(_) => return,
        }
        if buffer.len() > 4096 {
            buffer.clear();
        }
        let mut latest = None;
        while let Some(reading) = next_reading(&mut buffer) {
            latest = Some(reading);
        }
        let Some(reading) = latest else { continue };
        last_frame = Instant::now();
        display::presence(app, reading.presence);
        let due = match reported {
            None => true,
            Some((last, at)) => last.presence != reading.presence || at.elapsed() >= REPORT_EVERY,
        };
        if due {
            if reported.is_none_or(|(last, _)| last.presence != reading.presence) {
                shell::trace("presence", json!({ "detected": reading.presence, "distance": reading.distance }));
            }
            reported = Some((reading, Instant::now()));
            let app = app.clone();
            tauri::async_runtime::spawn(async move { report(&app, reading).await });
        }
    }
}

/// `POST /api/presence` for this device, with the dashboard's session.
async fn report(app: &AppHandle, reading: Reading) {
    let Some((url, cookie)) = crate::lock::signed_in_server(app).await else {
        return;
    };
    let Ok(target) = url.join("api/presence") else { return };
    let Ok(client) = reqwest::Client::builder().timeout(Duration::from_secs(5)).build() else {
        return;
    };
    let result = client
        .post(target)
        .header("Cookie", cookie)
        .json(&json!({ "presence": reading.presence, "distance": reading.distance }))
        .send()
        .await;
    if !result.is_ok_and(|r| r.status().is_success()) {
        shell::trace("presence-report-failed", json!({}));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A basic target report as the LD2410 sends it.
    pub(crate) fn frame(state: u8, distance: u16) -> Vec<u8> {
        let mut data = vec![0x02, 0xAA, state];
        data.extend_from_slice(&120u16.to_le_bytes()); // moving distance
        data.push(50); // moving energy
        data.extend_from_slice(&80u16.to_le_bytes()); // static distance
        data.push(40); // static energy
        data.extend_from_slice(&distance.to_le_bytes());
        data.extend_from_slice(&[0x55, 0x00]);
        let mut out = HEADER.to_vec();
        out.extend_from_slice(&(data.len() as u16).to_le_bytes());
        out.extend_from_slice(&data);
        out.extend_from_slice(&FOOTER);
        out
    }

    #[test]
    fn reads_frames_among_noise_and_halves() {
        let mut buffer = vec![0x00, 0x13, 0xF4];
        buffer.extend(frame(1, 150));
        buffer.extend(frame(0, 0));
        let half = frame(3, 90);
        buffer.extend_from_slice(&half[..7]);
        assert_eq!(next_reading(&mut buffer), Some(Reading { presence: true, distance: 150 }));
        assert_eq!(next_reading(&mut buffer), Some(Reading { presence: false, distance: 0 }));
        assert_eq!(next_reading(&mut buffer), None);
        buffer.extend_from_slice(&half[7..]);
        assert_eq!(next_reading(&mut buffer), Some(Reading { presence: true, distance: 90 }));
    }

    #[test]
    fn only_serial_bridges_are_probed() {
        for vid in [0x1A86, 0x10C4, 0x0403, 0x067B] {
            assert!(is_adapter(vid), "{vid:04x}");
        }
        // Arduino, Arduino.org, Espressif, Raspberry Pi, Teensy.
        for vid in [0x2341, 0x2A03, 0x303A, 0x2E8A, 0x16C0] {
            assert!(!is_adapter(vid), "{vid:04x}");
        }
    }

    #[test]
    fn a_broken_frame_is_skipped() {
        let mut bad = frame(1, 150);
        let n = bad.len();
        bad[n - 1] = 0x00; // footer
        bad.extend(frame(2, 70));
        let mut buffer = bad;
        assert_eq!(next_reading(&mut buffer), Some(Reading { presence: true, distance: 70 }));
        // A command acknowledgement (FD FC FB FA) is not a report.
        let mut ack = vec![0xFD, 0xFC, 0xFB, 0xFA, 0x04, 0x00, 0xFF, 0x01, 0x00, 0x00, 0x04, 0x03, 0x02, 0x01];
        assert_eq!(next_reading(&mut ack), None);
    }
}
