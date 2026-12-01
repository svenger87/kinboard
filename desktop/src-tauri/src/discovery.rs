//! Servers on the home network (RFC-025 §3): Connect lists what announces
//! itself as `_tiedenwerk._tcp` (webapp/image/announce.mjs), and a dashboard
//! whose server moved to another address follows it there, when the server
//! at the new address proves the key pinned here.
//!
//! One query from an ordinary port to the mDNS group ("legacy unicast",
//! RFC 6762 §6.7): servers answer straight back to that port. The app never
//! listens on 5353, so nothing competes with the system's own mDNS, and
//! Windows' firewall lets the answers in (a unicast response to the app's own
//! multicast) without asking anyone.
//!
//! An announcement is a claim, not proof: anything on the network can make
//! one. A found server is a suggestion someone taps (and the first
//! connection pins its key as before); only a server presenting the pinned
//! key is followed without asking, after a signed challenge.

use serde::Serialize;
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddrV4, UdpSocket};
use std::time::{Duration, Instant};

const SERVICE: &str = "_tiedenwerk._tcp.local";
const GROUP: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 251);
const TYPE_A: u16 = 1;
const TYPE_PTR: u16 = 12;
const TYPE_TXT: u16 = 16;
const TYPE_SRV: u16 = 33;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub(crate) struct Found {
    /// What the server calls itself ("Tiedenwerk 3fa2c1").
    pub name: String,
    pub url: String,
    /// The identity key it claims (base64url), unproven.
    pub key: Option<String>,
}

pub(crate) fn query_packet(id: u16) -> Vec<u8> {
    let mut out = Vec::with_capacity(48);
    out.extend_from_slice(&id.to_be_bytes());
    out.extend_from_slice(&[0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    encode_name(&mut out, SERVICE);
    out.extend_from_slice(&TYPE_PTR.to_be_bytes());
    out.extend_from_slice(&1u16.to_be_bytes());
    out
}

fn encode_name(out: &mut Vec<u8>, name: &str) {
    for label in name.trim_end_matches('.').split('.') {
        out.push(label.len() as u8);
        out.extend_from_slice(label.as_bytes());
    }
    out.push(0);
}

fn read_name(buf: &[u8], mut at: usize) -> Option<(String, usize)> {
    let mut labels = Vec::new();
    let mut end = None;
    for _ in 0..64 {
        let len = *buf.get(at)? as usize;
        if len == 0 {
            return Some((labels.join("."), end.unwrap_or(at + 1)));
        }
        if len & 0xC0 == 0xC0 {
            let target = ((len & 0x3F) << 8) | *buf.get(at + 1)? as usize;
            end.get_or_insert(at + 2);
            if target >= at {
                return None; // only backwards: no loops
            }
            at = target;
            continue;
        }
        labels.push(String::from_utf8_lossy(buf.get(at + 1..at + 1 + len)?).into_owned());
        at += 1 + len;
    }
    None
}

#[derive(Default, Debug)]
pub(crate) struct Records {
    instances: Vec<String>,
    srv: HashMap<String, (u16, String)>,
    txt: HashMap<String, HashMap<String, String>>,
    a: HashMap<String, Ipv4Addr>,
}

fn u16_at(buf: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes([*buf.get(at)?, *buf.get(at + 1)?]))
}

/// Adds the records of one response to `records`.
pub(crate) fn read_response(buf: &[u8], records: &mut Records) -> Option<()> {
    if u16_at(buf, 2)? & 0x8000 == 0 {
        return None;
    }
    let questions = u16_at(buf, 4)?;
    let count = u16_at(buf, 6)? as usize + u16_at(buf, 8)? as usize + u16_at(buf, 10)? as usize;
    let mut at = 12;
    for _ in 0..questions {
        at = read_name(buf, at)?.1 + 4;
    }
    for _ in 0..count {
        let (name, next) = read_name(buf, at)?;
        let kind = u16_at(buf, next)?;
        let len = u16_at(buf, next + 8)? as usize;
        let data_at = next + 10;
        let data = buf.get(data_at..data_at + len)?;
        let name = name.to_lowercase();
        match kind {
            TYPE_PTR if name == SERVICE => {
                let (instance, _) = read_name(buf, data_at)?;
                if !records.instances.iter().any(|i| i.eq_ignore_ascii_case(&instance)) {
                    records.instances.push(instance);
                }
            }
            TYPE_SRV if data.len() > 6 => {
                let port = u16::from_be_bytes([data[4], data[5]]);
                let (target, _) = read_name(buf, data_at + 6)?;
                records.srv.insert(name, (port, target.to_lowercase()));
            }
            TYPE_TXT => {
                let mut pairs = HashMap::new();
                let mut i = 0;
                while i < data.len() {
                    let l = data[i] as usize;
                    let entry = String::from_utf8_lossy(data.get(i + 1..i + 1 + l)?);
                    if let Some((k, v)) = entry.split_once('=') {
                        pairs.insert(k.to_lowercase(), v.to_owned());
                    }
                    i += 1 + l;
                }
                records.txt.insert(name, pairs);
            }
            TYPE_A if len == 4 => {
                records.a.insert(name, Ipv4Addr::new(data[0], data[1], data[2], data[3]));
            }
            _ => {}
        }
        at = data_at + len;
    }
    Some(())
}

/// The servers the records describe completely. `from` is where each
/// instance's answer came from, preferred over its A records.
pub(crate) fn servers(records: &Records, from: &HashMap<String, Ipv4Addr>) -> Vec<Found> {
    let mut found = Vec::new();
    for instance in &records.instances {
        let key = instance.to_lowercase();
        let Some((port, target)) = records.srv.get(&key) else { continue };
        let txt = records.txt.get(&key);
        if txt.and_then(|t| t.get("v")).is_some_and(|v| v != "1") {
            continue;
        }
        let url = txt
            .and_then(|t| t.get("url"))
            .and_then(|u| crate::server::normalize(u).ok())
            .map(|u| u.to_string())
            .or_else(|| {
                // Where the answer came from first: the server's route to this
                // PC. Its A records may include Docker bridges and VPNs.
                let ip = from.get(&key).or_else(|| records.a.get(target))?;
                Some(format!("http://{ip}:{port}/"))
            });
        let Some(url) = url else { continue };
        let name = instance.strip_suffix(&format!(".{SERVICE}")).unwrap_or(instance).to_owned();
        found.push(Found { name, url, key: txt.and_then(|t| t.get("key")).cloned() });
    }
    found.sort_by(|a, b| a.name.cmp(&b.name));
    found.dedup_by(|a, b| a.url == b.url);
    found
}

/// Asks the home network for servers and collects answers for `wait`.
pub(crate) fn search(wait: Duration) -> Vec<Found> {
    let Ok(socket) = UdpSocket::bind(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0)) else {
        return Vec::new();
    };
    let _ = socket.set_multicast_ttl_v4(255);
    let mut id = [0u8; 2];
    let _ = getrandom::getrandom(&mut id);
    let id = u16::from_be_bytes(id);
    let packet = query_packet(id);
    let started = Instant::now();
    // Per answering machine: one that reuses another's instance name must
    // not overwrite its records (and hide it from `follow`).
    let mut by_peer: Vec<(Ipv4Addr, Records)> = Vec::new();
    let mut buf = [0u8; 9000];
    let mut sent = 0;
    while started.elapsed() < wait {
        // Twice, a moment apart: a lost packet is common on Wi-Fi.
        if sent == 0 || (sent == 1 && started.elapsed() > wait / 3) {
            let _ = socket.send_to(&packet, SocketAddrV4::new(GROUP, 5353));
            sent += 1;
        }
        let _ = socket.set_read_timeout(Some(Duration::from_millis(100)));
        let Ok((n, peer)) = socket.recv_from(&mut buf) else { continue };
        if u16_at(&buf[..n], 0) != Some(id) {
            continue;
        }
        let std::net::SocketAddr::V4(peer) = peer else { continue };
        let at = match by_peer.iter().position(|(ip, _)| ip == peer.ip()) {
            Some(at) => at,
            None => {
                by_peer.push((*peer.ip(), Records::default()));
                by_peer.len() - 1
            }
        };
        let _ = read_response(&buf[..n], &mut by_peer[at].1);
    }
    let mut found: Vec<Found> = by_peer
        .iter()
        .flat_map(|(ip, records)| {
            let from = records.instances.iter().map(|i| (i.to_lowercase(), *ip)).collect();
            servers(records, &from)
        })
        .collect();
    found.sort_by(|a, b| (&a.name, &a.url).cmp(&(&b.name, &b.url)));
    found.dedup_by(|a, b| a.url == b.url);
    found
}

/// A dashboard whose server stopped answering: is the same server (the key
/// pinned here, proven by a signed challenge) announcing another address?
///
/// A signed challenge proves that the key answers behind an address, not
/// that nothing sits in between: a machine can pass the challenge on to the
/// real server (binding the signature to the Host header doesn't help, a
/// relay forwards its own). So it follows only when exactly one other
/// address proves the key (a relay next to the real server, which also
/// announces itself, makes two: none is followed) and never from https to
/// http.
pub(crate) async fn follow(app: &tauri::AppHandle, old: &url::Url) -> Option<url::Url> {
    use crate::server;
    let key = server::pinned_key(app)?;
    let found = tauri::async_runtime::spawn_blocking(|| search(Duration::from_millis(1500))).await.ok()?;
    let mut proven: Vec<url::Url> = Vec::new();
    for server in found.into_iter().filter(|f| f.key.as_deref() == Some(key.as_str())) {
        let Ok(url) = server::normalize(&server.url) else { continue };
        if url.origin() == old.origin() || proven.iter().any(|p| p.origin() == url.origin()) {
            continue;
        }
        if !scheme_allowed(old, &url) {
            crate::shell::trace("follow-refused", serde_json::json!({ "url": url.as_str(), "why": "scheme" }));
            continue;
        }
        if server::probe(&url).await.is_err() {
            continue;
        }
        if server::identity(&url).await.ok().as_deref() != Some(key.as_str()) {
            // Claims the key, can't sign with it: not this server.
            crate::shell::trace("follow-refused", serde_json::json!({ "url": url.as_str(), "why": "key" }));
            continue;
        }
        proven.push(url);
    }
    match proven.as_slice() {
        [url] => {
            server::moved(app, url, &key).ok()?;
            Some(url.clone())
        }
        [] => None,
        many => {
            let urls: Vec<&str> = many.iter().map(url::Url::as_str).collect();
            crate::shell::trace("follow-ambiguous", serde_json::json!({ "urls": urls }));
            None
        }
    }
}

/// Never from https to plain http.
fn scheme_allowed(old: &url::Url, new: &url::Url) -> bool {
    old.scheme() != "https" || new.scheme() == "https"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_follow_from_https_to_http() {
        let u = |s: &str| url::Url::parse(s).unwrap();
        assert!(!scheme_allowed(&u("https://nas.lan/"), &u("http://10.0.0.9:3002/")));
        assert!(scheme_allowed(&u("https://nas.lan/"), &u("https://10.0.0.9/")));
        assert!(scheme_allowed(&u("http://nas.lan:3002/"), &u("http://10.0.0.9:3002/")));
    }

    /// A response like announce.mjs sends: PTR, SRV, TXT, A, with a
    /// compressed name in the SRV target's place.
    fn response(id: u16, port: u16, ip: [u8; 4], txt: &[&str]) -> Vec<u8> {
        let instance = format!("Tiedenwerk 3fa2c1.{SERVICE}");
        let host = "tiedenwerk-3fa2c1.local";
        let mut out = id.to_be_bytes().to_vec();
        out.extend_from_slice(&[0x84, 0, 0, 1, 0, 1, 0, 0, 0, 3]);
        let question_at = out.len();
        encode_name(&mut out, SERVICE);
        out.extend_from_slice(&[0, 12, 0, 1]);
        let rr = |out: &mut Vec<u8>, name: &dyn Fn(&mut Vec<u8>), kind: u16, data: Vec<u8>| {
            name(out);
            out.extend_from_slice(&kind.to_be_bytes());
            out.extend_from_slice(&[0, 1, 0, 0, 0, 120]);
            out.extend_from_slice(&(data.len() as u16).to_be_bytes());
            out.extend_from_slice(&data);
        };
        let pointer = |at: usize| vec![0xC0 | (at >> 8) as u8, at as u8];
        let mut name = Vec::new();
        encode_name(&mut name, &instance);
        rr(&mut out, &|o| o.extend_from_slice(&pointer(question_at)), TYPE_PTR, name);
        let mut srv = vec![0, 0, 0, 0];
        srv.extend_from_slice(&port.to_be_bytes());
        encode_name(&mut srv, host);
        rr(&mut out, &|o| encode_name(o, &instance), TYPE_SRV, srv);
        let mut t = Vec::new();
        for entry in txt {
            t.push(entry.len() as u8);
            t.extend_from_slice(entry.as_bytes());
        }
        rr(&mut out, &|o| encode_name(o, &instance), TYPE_TXT, t);
        rr(&mut out, &|o| encode_name(o, host), TYPE_A, ip.to_vec());
        out
    }

    #[test]
    fn a_server_from_its_announcement() {
        let mut records = Records::default();
        read_response(&response(7, 3002, [192, 168, 1, 20], &["v=1", "key=abc"]), &mut records).unwrap();
        let found = servers(&records, &HashMap::new());
        assert_eq!(
            found,
            vec![Found { name: "Tiedenwerk 3fa2c1".into(), url: "http://192.168.1.20:3002/".into(), key: Some("abc".into()) }]
        );
        // Its own address wins over the A record (a reverse proxy, https).
        let mut records = Records::default();
        read_response(&response(7, 3000, [172, 17, 0, 2], &["v=1", "url=https://family.example/"]), &mut records).unwrap();
        assert_eq!(servers(&records, &HashMap::new())[0].url, "https://family.example/");
        // A later version of the announcement is not guessed at.
        let mut records = Records::default();
        read_response(&response(7, 3000, [10, 0, 0, 2], &["v=2"]), &mut records).unwrap();
        assert!(servers(&records, &HashMap::new()).is_empty());
    }

    #[test]
    fn garbage_is_no_server() {
        let mut records = Records::default();
        assert!(read_response(&[0x00, 0x01, 0x84], &mut records).is_none());
        // A name pointing at itself.
        let mut looped = vec![0, 1, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0];
        looped.extend_from_slice(&[0xC0, 12]);
        assert!(read_response(&looped, &mut records).is_none());
        assert!(query_packet(9).starts_with(&[0, 9, 0, 0, 0, 1]));
    }
}
