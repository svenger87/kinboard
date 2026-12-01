//! The Settings PIN in front of leaving a wall screen (RFC-025 §5.4, §2a.2).
//!
//! On a wall screen the app menu, quitting, leaving fullscreen and changing
//! the server ask for the family's Settings PIN first, in the app's own
//! overlay (so it works when the page doesn't). The app checks it with the
//! server itself (`/api/desktop/pin`, the dashboard's session cookie, after
//! the server proved its identity key): the page never sees the PIN. While
//! the server is away it checks against a slow, salted hash of the last PIN
//! that was right here. A family without a PIN gets a confirm instead.

use crate::{server, shell};
use serde::Deserialize;
use serde_json::json;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

/// The last PIN that was right here, as an Argon2id hash (PHC string).
const HASH_FILE: &str = "settings-pin-hash";
/// What the server last said: `set` or `none`.
const STATE_FILE: &str = "settings-pin-state";
/// The session cookie the dashboard's page signed in with (webapp/src/lib/session-cookie.ts).
const SESSION_COOKIE: &str = "tiedenwerk_session";
/// Its name before the rename, for a page that hasn't been answered by an
/// updated server yet (which re-issues it under the new name). Until 2.0.
const LEGACY_SESSION_COOKIES: [&str; 1] = ["kinboard_session"];

/// Wrong PINs here, the server's limits (webapp/src/lib/settings-pin.ts):
/// five a minute and twenty an hour. They matter for the offline hash, which
/// someone could reach on purpose by pulling the network cable.
const MAX_FAILS_PER_MINUTE: usize = 5;
const MAX_FAILS_PER_HOUR: usize = 20;
static FAILS: Mutex<Vec<Instant>> = Mutex::new(Vec::new());

/// Whether the family has a PIN, as far as this PC knows: unknown counts as
/// yes, so a wall screen never opens on a guess.
pub(crate) fn pin_known_absent(app: &AppHandle) -> bool {
    server::read(app, STATE_FILE).as_deref() == Some("none")
}

fn throttled() -> bool {
    let mut fails = FAILS.lock().unwrap();
    fails.retain(|at| at.elapsed() < Duration::from_secs(3600));
    let last_minute = fails.iter().filter(|at| at.elapsed() < Duration::from_secs(60)).count();
    last_minute >= MAX_FAILS_PER_MINUTE || fails.len() >= MAX_FAILS_PER_HOUR
}

fn record_fail() {
    FAILS.lock().unwrap().push(Instant::now());
}

fn hash(pin: &str) -> Option<String> {
    use argon2::password_hash::{PasswordHasher, SaltString};
    let mut salt = [0u8; 16];
    getrandom::getrandom(&mut salt).ok()?;
    let salt = SaltString::encode_b64(&salt).ok()?;
    argon2::Argon2::default()
        .hash_password(pin.as_bytes(), &salt)
        .ok()
        .map(|h| h.to_string())
}

fn matches_hash(stored: &str, pin: &str) -> bool {
    use argon2::password_hash::{PasswordHash, PasswordVerifier};
    PasswordHash::new(stored).is_ok_and(|parsed| {
        argon2::Argon2::default()
            .verify_password(pin.as_bytes(), &parsed)
            .is_ok()
    })
}

fn remember(app: &AppHandle, pin: &str) {
    if let Some(hashed) = hash(pin) {
        let _ = server::write(app, HASH_FILE, &hashed);
    }
    let _ = server::write(app, STATE_FILE, "set");
}

fn forget(app: &AppHandle) {
    server::remove(app, HASH_FILE);
    let _ = server::write(app, STATE_FILE, "none");
}

/// Why the server could not be asked. Only `Unreachable` lets the kept hash
/// answer: a server that is there but refuses (no session, another key)
/// must not turn into the offline check.
enum NotAsked {
    Unreachable,
    Refused,
}

/// The server, its identity proven, and the dashboard's session cookie.
async fn server_session(app: &AppHandle) -> Result<(url::Url, String), NotAsked> {
    let url = shell::state(app).server.lock().unwrap().clone().ok_or(NotAsked::Refused)?;
    match shell::verify_identity(app, &url).await {
        Ok(true) => {}
        Ok(false) => return Err(NotAsked::Unreachable),
        Err(_) => return Err(NotAsked::Refused),
    }
    let page = app.get_webview(shell::PAGE).ok_or(NotAsked::Refused)?;
    // Not on the event loop: reading cookies there deadlocks on Windows.
    let cookies = page.cookies_for_url(url.clone()).map_err(|_| NotAsked::Refused)?;
    let session = cookies
        .iter()
        .find(|c| c.name() == SESSION_COOKIE)
        .or_else(|| cookies.iter().find(|c| LEGACY_SESSION_COOKIES.contains(&c.name())))
        .ok_or(NotAsked::Refused)?;
    Ok((url, format!("{}={}", session.name(), session.value())))
}

/// For other reports to the server (radar.rs): the same proof first.
pub(crate) async fn signed_in_server(app: &AppHandle) -> Option<(url::Url, String)> {
    server_session(app).await.ok()
}

fn client() -> Option<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()
}

#[derive(Deserialize)]
struct PinStatus {
    set: bool,
}

/// Asks the server whether the family has a PIN, and keeps the answer.
/// `None` when it can't be asked.
pub(crate) async fn refresh_state(app: &AppHandle) -> Option<bool> {
    let (url, cookie) = server_session(app).await.ok()?;
    let response = client()?
        .get(url.join("api/desktop/pin").ok()?)
        .header("Cookie", cookie)
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let status: PinStatus = response.json().await.ok()?;
    if status.set {
        let _ = server::write(app, STATE_FILE, "set");
    } else {
        forget(app);
    }
    Some(status.set)
}

#[derive(Deserialize)]
struct PinAnswer {
    result: String,
}

async fn check_online(app: &AppHandle, pin: &str) -> Result<String, NotAsked> {
    let (url, cookie) = server_session(app).await?;
    let ask = url.join("api/desktop/pin").map_err(|_| NotAsked::Refused)?;
    let response = client()
        .ok_or(NotAsked::Refused)?
        .post(ask)
        .header("Cookie", cookie)
        .json(&json!({ "pin": pin }))
        .send()
        .await
        .map_err(|_| NotAsked::Unreachable)?;
    match response.status().as_u16() {
        200 => {}
        // Up, but its database isn't (the route answers 503 then).
        502..=504 => return Err(NotAsked::Unreachable),
        _ => return Err(NotAsked::Refused),
    }
    response
        .json::<PinAnswer>()
        .await
        .map(|a| a.result)
        .map_err(|_| NotAsked::Refused)
}

/// Checks a PIN typed into the overlay. `Err` is a key the overlay shows:
/// `wrong`, `wait` (too many tries), `unavailable` (the server is away and
/// this PC has never seen the right PIN).
pub(crate) async fn check(app: &AppHandle, pin: &str) -> Result<(), String> {
    if throttled() {
        shell::trace("pin", json!({ "result": "wait" }));
        return Err("wait".to_owned());
    }
    let online = check_online(app, pin).await;
    let result = match online.as_ref().map(String::as_str) {
        Ok("valid") => {
            remember(app, pin);
            Ok(())
        }
        // The family has no PIN (any more): nothing to protect with.
        Ok("none") => {
            forget(app);
            Ok(())
        }
        Ok("rate-limited") => Err("wait".to_owned()),
        Ok(_) => {
            record_fail();
            Err("wrong".to_owned())
        }
        Err(NotAsked::Refused) => Err("unavailable".to_owned()),
        Err(NotAsked::Unreachable) => match server::read(app, HASH_FILE) {
            Some(stored) if matches_hash(&stored, pin) => Ok(()),
            Some(_) => {
                record_fail();
                Err("wrong".to_owned())
            }
            None => Err("unavailable".to_owned()),
        },
    };
    shell::trace(
        "pin",
        json!({
            "result": result.as_ref().err().map_or("ok", String::as_str),
            "online": online.is_ok(),
        }),
    );
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_kept_hash_knows_only_its_pin() {
        let stored = hash("4711").unwrap();
        assert!(stored.starts_with("$argon2id$"));
        assert!(!stored.contains("4711"));
        assert!(matches_hash(&stored, "4711"));
        assert!(!matches_hash(&stored, "4712"));
        assert!(!matches_hash("garbage", "4711"));
        // Salted: the same PIN never hashes the same twice.
        assert_ne!(stored, hash("4711").unwrap());
    }
}
