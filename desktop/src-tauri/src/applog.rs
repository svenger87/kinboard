//! The rolling log (RFC-025 §9): every `shell::trace` event, one line each,
//! in the app's log folder (Windows `%LOCALAPPDATA%\<id>\logs`, Linux
//! `~/.local/share/<id>/logs`). 1 MB, then it moves to `tiedenwerk.log.1`
//! and starts again; two files at most. The menu's "Copy log" copies the
//! last 200 lines for a bug report.
//!
//! No secrets: fields that could hold one are dropped, and every address,
//! also inside an error message, is cut to its origin (scheme, host, port):
//! a path, a query or a fragment can carry a token or a join code. The
//! server's address stays: it is what a bug report needs.

use serde_json::Value;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};

const FILE: &str = "tiedenwerk.log";
const OLD: &str = "tiedenwerk.log.1";
const LIMIT: u64 = 1024 * 1024;
const COPY_LINES: usize = 200;
/// Never written, at any depth.
const SECRET_FIELDS: [&str; 7] = ["token", "pin", "cookie", "secret", "password", "session", "signature"];

static DIR: OnceLock<PathBuf> = OnceLock::new();
static WRITING: Mutex<()> = Mutex::new(());

pub(crate) fn init(app: &AppHandle) {
    let Ok(dir) = app.path().app_log_dir() else { return };
    if std::fs::create_dir_all(&dir).is_ok() {
        let _ = DIR.set(dir);
    }
}

pub(crate) fn write(event: &str, detail: &Value) {
    let Some(dir) = DIR.get() else { return };
    // Logging must never take the app down: a redaction that panics writes
    // a placeholder (and nothing of the detail).
    let detail = std::panic::catch_unwind(|| redact(detail)).unwrap_or_else(|_| Value::from("[unreadable]"));
    let line = format!("{} {} {}", chrono::Local::now().format("%Y-%m-%d %H:%M:%S"), event, detail);
    let _one = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let path = dir.join(FILE);
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > LIMIT) {
        let _ = std::fs::rename(&path, dir.join(OLD));
    }
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "{line}");
    }
}

/// What "Copy log" copies: a header, then the last 200 lines.
pub(crate) fn tail() -> String {
    let mut lines: Vec<String> = Vec::new();
    if let Some(dir) = DIR.get() {
        for name in [OLD, FILE] {
            if let Ok(text) = std::fs::read_to_string(dir.join(name)) {
                lines.extend(text.lines().map(str::to_owned));
            }
        }
    }
    let start = lines.len().saturating_sub(COPY_LINES);
    format!(
        "Tiedenwerk {} on {} {}\n{}\n",
        crate::version(),
        std::env::consts::OS,
        std::env::consts::ARCH,
        lines[start..].join("\n")
    )
}

pub(crate) fn redact(value: &Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .filter(|(k, _)| !SECRET_FIELDS.iter().any(|s| k.to_ascii_lowercase().contains(s)))
                .map(|(k, v)| (k.clone(), redact(v)))
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(redact).collect()),
        Value::String(s) => Value::String(redact_text(s)),
        other => other.clone(),
    }
}

/// Every address in `text` cut to its origin; other words stay. A plain
/// scan, failing closed: wherever `://` appears in a word, all after the
/// host goes (and credentials before an `@`); wherever a link scheme
/// (`mailto:`, `data:`, …) appears, all after it.
fn redact_text(text: &str) -> String {
    text.split_inclusive(char::is_whitespace).map(redact_word).collect()
}

const LINKY: [&str; 7] = ["mailto:", "data:", "tel:", "sms:", "blob:", "javascript:", "file:"];

fn redact_word(piece: &str) -> String {
    let lower = piece.to_ascii_lowercase();
    // The earliest trigger of either kind: nothing before it is an address.
    let trigger = std::iter::once(lower.find("://").map(|at| (at, None)))
        .chain(LINKY.iter().map(|scheme| lower.find(scheme).map(|at| (at, Some(*scheme)))))
        .flatten()
        .min_by_key(|(at, _)| *at);
    let Some((at, linky)) = trigger else { return piece.to_owned() };
    let space = &piece[piece.trim_end().len()..];
    if let Some(scheme) = linky {
        // `at` and `at + len` are boundaries: the scheme is ASCII.
        return format!("{}{}…{space}", &piece[..at], &piece[at..at + scheme.len()]);
    }
    // The scheme: ASCII letters (and + - .) right before "://"; indices from
    // char_indices, so a non-ASCII character before it can't split.
    let scheme_start = piece[..at]
        .char_indices()
        .rev()
        .take_while(|(_, c)| c.is_ascii_alphanumeric() || "+-.".contains(*c))
        .last()
        .map_or(at, |(i, _)| i);
    let rest = &piece[at + 3..];
    let end = rest.find(|c: char| "/?#\\".contains(c) || c.is_whitespace()).unwrap_or(rest.len());
    let host = rest[..end].rsplit('@').next().unwrap_or("");
    // Punctuation a message puts around an address stays: (…), "…".
    let host = host.trim_end_matches(|c: char| ")\"',;:".contains(c));
    let closing: String = piece.trim_end().chars().rev().take_while(|c| ")\"',;:.".contains(*c)).collect();
    let closing: String = closing.chars().rev().collect();
    format!("{}{}://{host}/{closing}{space}", &piece[..scheme_start], &piece[scheme_start..at])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn no_secrets() {
        let out = redact(&json!({
            "url": "https://user:pw@example.com/cb?code=abc#token=x",
            "token": "t", "pinHash": "h", "sessionCookie": "c",
            "nested": [{ "link": "mailto:someone@example.com?subject=hi" }],
            "server": "http://192.168.1.20:3002/",
            "key": "win",
        }));
        assert_eq!(out["url"], "https://example.com/");
        assert!(out.get("token").is_none() && out.get("pinHash").is_none() && out.get("sessionCookie").is_none());
        assert_eq!(out["nested"][0]["link"], "mailto:…");
        assert_eq!(out["server"], "http://192.168.1.20:3002/");
        assert_eq!(out["key"], "win");
        // Plain words stay; an address inside a message loses its path.
        assert_eq!(redact(&json!("Failed to inhibit: yes")), json!("Failed to inhibit: yes"));
        assert_eq!(
            redact(&json!("error sending request for url (http://nas.lan:3001/join/ABC123?x=1): timed out")),
            json!("error sending request for url (http://nas.lan:3001/): timed out")
        );
        assert_eq!(redact(&json!("https://example.com/reset/s3cret")), json!("https://example.com/"));
        // Glued to other text, host-less, or not parseable at all: still cut.
        assert_eq!(redact(&json!("url=http://nas.lan/join/X?y")), json!("url=http://nas.lan/"));
        assert_eq!(redact(&json!("file:///C:/Users/me/secret.txt")), json!("file:…"));
        assert_eq!(redact(&json!("weird://[nohost/ab?c")), json!("weird://[nohost/"));
        assert_eq!(redact(&json!("see:mailto:x@y.z?subject=s")), json!("see:mailto:…"));
        // The earliest trigger wins: a link payload before an address goes too.
        assert_eq!(redact(&json!("mailto:x?token=1http://a/b")), json!("mailto:…"));
        // Non-ASCII right before "://" or in the host: no panic, still cut.
        assert_eq!(redact(&json!("ä://x/y")), json!("ä://x/"));
        assert_eq!(redact(&json!("äh://x/y")), json!("äh://x/"));
        assert_eq!(redact(&json!("http://bücher.de/k?t")), json!("http://bücher.de/"));
        assert_eq!(redact(&json!("日本://")), json!("日本:///"));
    }
}
