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
//! Off the home network (a tailnet carries no multicast), the addresses the
//! server lists for itself, signed, are tried instead (RFC-025 §3.5).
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
/// pinned here, proven by a signed challenge) announcing another address, or,
/// when nothing on the home network is, answering at one of the addresses it
/// listed for itself (RFC-025 §3.5)?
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
    let url = match follow_announced(old, &key).await {
        Some(url) => url,
        None => {
            // Nothing on the home network: the addresses the server listed
            // for itself (RFC-025 §3.5), e.g. over a tailnet.
            let known = server::parse_known(server::read(app, server::KNOWN_ADDRESSES_FILE).as_deref(), &key);
            let url = follow_known(&known, old, &key).await?;
            crate::shell::trace("follow-known", serde_json::json!({ "url": url.as_str() }));
            url
        }
    };
    server::moved(app, &url, &key).ok()?;
    Some(url)
}

/// The announced address that proves `key`, when exactly one does.
async fn follow_announced(old: &url::Url, key: &str) -> Option<url::Url> {
    use crate::server;
    let found = tauri::async_runtime::spawn_blocking(|| search(Duration::from_millis(1500))).await.ok()?;
    let mut proven: Vec<url::Url> = Vec::new();
    for server in found.into_iter().filter(|f| f.key.as_deref() == Some(key)) {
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
        if server::identity(&url).await.ok().as_deref() != Some(key) {
            // Claims the key, can't sign with it: not this server.
            crate::shell::trace("follow-refused", serde_json::json!({ "url": url.as_str(), "why": "key" }));
            continue;
        }
        proven.push(url);
    }
    match proven.as_slice() {
        [url] => Some(url.clone()),
        [] => None,
        many => {
            let urls: Vec<&str> = many.iter().map(url::Url::as_str).collect();
            crate::shell::trace("follow-ambiguous", serde_json::json!({ "urls": urls }));
            None
        }
    }
}

/// The server's own addresses (signed by it, kept from its last answer):
/// all asked at once with a fresh challenge each; see `choose` for which one
/// is taken. A listed name that now leads to another machine is refused like
/// any other address with the wrong key.
pub(crate) async fn follow_known(known: &[url::Url], old: &url::Url, key: &str) -> Option<url::Url> {
    let candidates: Vec<url::Url> = known
        .iter()
        .filter(|url| url.origin() != old.origin())
        .filter(|url| {
            let allowed = scheme_allowed(old, url);
            if !allowed {
                crate::shell::trace("follow-refused", serde_json::json!({ "url": url.as_str(), "why": "scheme" }));
            }
            allowed
        })
        .cloned()
        .collect();
    let asks: Vec<_> = candidates
        .iter()
        .cloned()
        .map(|url| tauri::async_runtime::spawn(async move { answering_key(&url).await }))
        .collect();
    let mut keys = Vec::with_capacity(asks.len());
    for (url, ask) in candidates.iter().zip(asks) {
        let answered = ask.await.ok().flatten();
        if answered.as_deref().is_some_and(|k| k != key) {
            crate::shell::trace("follow-refused", serde_json::json!({ "url": url.as_str(), "why": "key" }));
        }
        keys.push(answered);
    }
    match choose(&candidates, &keys, key) {
        Choice::One(url) => Some(url),
        Choice::None => None,
        Choice::Ambiguous(many) => {
            let urls: Vec<&str> = many.iter().map(url::Url::as_str).collect();
            crate::shell::trace("follow-ambiguous", serde_json::json!({ "urls": urls, "from": "known" }));
            None
        }
    }
}

/// The key a Tiedenwerk server at `url` proves with a fresh challenge, if any.
async fn answering_key(url: &url::Url) -> Option<String> {
    crate::server::probe(url).await.ok()?;
    crate::server::identity(url).await.ok()
}

#[derive(Debug, PartialEq)]
enum Choice {
    One(url::Url),
    None,
    Ambiguous(Vec<url::Url>),
}

/// Which listed address that proved the pinned key is followed.
///
/// A proof over plain http says the key answers behind the address, not that
/// nothing sits in between: a machine that took over a listed address (a
/// stale LAN IP) can pass the challenge on to the real server. Binding the
/// signature to the address asked doesn't close that, the relay forwards
/// the Host it was sent (RFC-025 §3.4). So, as for announcements:
/// - https wins: one https address proving the key is followed even when
///   http ones prove it too (a relay can't present the name's certificate);
/// - plain http is followed only when it is the one address proving the key;
/// - two or more proving it in the same class: none is followed by itself
///   (Connect keeps waiting; someone at the PC can type an address).
fn choose(candidates: &[url::Url], keys: &[Option<String>], key: &str) -> Choice {
    let proven: Vec<&url::Url> = candidates
        .iter()
        .zip(keys)
        .filter(|(_, proven)| proven.as_deref() == Some(key))
        .map(|(url, _)| url)
        .collect();
    let https: Vec<&url::Url> = proven.iter().copied().filter(|u| u.scheme() == "https").collect();
    let class = if https.is_empty() { proven } else { https };
    match class.as_slice() {
        [] => Choice::None,
        [one] => Choice::One((*one).clone()),
        many => Choice::Ambiguous(many.iter().map(|u| (*u).clone()).collect()),
    }
}

/// Never from https to plain http.
fn scheme_allowed(old: &url::Url, new: &url::Url) -> bool {
    old.scheme() != "https" || new.scheme() == "https"
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> url::Url {
        url::Url::parse(s).unwrap()
    }

    #[test]
    fn only_a_candidate_proving_the_pinned_key_is_taken() {
        let a = u("http://10.0.0.9:3001/");
        let b = u("http://nas.tail1234.ts.net:3001/");
        let c = u("https://family.example/");
        let d = u("https://tiedenwerk.tail1234.ts.net/");
        let k = || Some("K".to_owned());
        let candidates = [a.clone(), b.clone(), c.clone(), d.clone()];
        // A different key, no answer, the pinned one: the pinned one.
        let keys = [Some("X".to_owned()), None, k(), None];
        assert_eq!(choose(&candidates, &keys, "K"), Choice::One(c.clone()));
        // Every one that answers has another key: none.
        let keys = [Some("X".to_owned()), Some("Y".to_owned()), None, None];
        assert_eq!(choose(&candidates, &keys, "K"), Choice::None);
        // One plain http address proving it, alone: followed.
        let keys = [None, k(), None, None];
        assert_eq!(choose(&candidates, &keys, "K"), Choice::One(b.clone()));
    }

    #[test]
    fn two_http_addresses_proving_the_key_are_followed_by_neither() {
        // One may be a machine on a stale address relaying the challenge.
        let a = u("http://10.0.0.9:3001/");
        let b = u("http://nas.tail1234.ts.net:3001/");
        let k = || Some("K".to_owned());
        assert_eq!(choose(&[a.clone(), b.clone()], &[k(), k()], "K"), Choice::Ambiguous(vec![a, b]));
    }

    #[test]
    fn https_wins_over_http_and_two_https_are_ambiguous() {
        let a = u("http://10.0.0.9:3001/");
        let c = u("https://family.example/");
        let d = u("https://tiedenwerk.tail1234.ts.net/");
        let k = || Some("K".to_owned());
        // http listed first, both prove it: https all the same.
        assert_eq!(choose(&[a.clone(), c.clone()], &[k(), k()], "K"), Choice::One(c.clone()));
        assert_eq!(
            choose(&[a, c.clone(), d.clone()], &[k(), k(), k()], "K"),
            Choice::Ambiguous(vec![c, d])
        );
    }

    /// A Tiedenwerk server on 127.0.0.1 that signs with `signing` and names
    /// `shown` as its key (an impostor names the pinned key it can't sign for).
    fn fake_server(signing: ed25519_dalek::SigningKey, shown: [u8; 32]) -> url::Url {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
        use ed25519_dalek::Signer;
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                if reader.read_line(&mut line).is_err() {
                    continue;
                }
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).unwrap_or(0) <= 2 {
                        break;
                    }
                }
                let path = line.split_whitespace().nth(1).unwrap_or("").to_owned();
                let body = if path == "/api/health" {
                    r#"{"status":"ok","version":"1.50.0","db":true}"#.to_owned()
                } else if let Some(challenge) = path.strip_prefix("/api/desktop/identity?challenge=") {
                    let signature = signing.sign(format!("tiedenwerk-server-identity-v1:{challenge}").as_bytes());
                    serde_json::json!({
                        "version": 1,
                        "key": URL_SAFE_NO_PAD.encode(shown),
                        "signature": URL_SAFE_NO_PAD.encode(signature.to_bytes()),
                    })
                    .to_string()
                } else {
                    String::new()
                };
                let mut stream = stream;
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        u(&format!("http://127.0.0.1:{port}/"))
    }

    fn key_of(seed: u8) -> (ed25519_dalek::SigningKey, [u8; 32], String) {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
        let signing = ed25519_dalek::SigningKey::from_bytes(&[seed; 32]);
        let public = signing.verifying_key().to_bytes();
        (signing, public, URL_SAFE_NO_PAD.encode(public))
    }

    /// The guard of RFC-025 §3.5 against real HTTP: a server at a remembered
    /// address with a different key, or naming the pinned key without being
    /// able to sign for it, is never followed; the one with the key is.
    #[test]
    fn a_remembered_address_with_another_key_is_never_followed() {
        let (pinned_signing, pinned_public, pinned) = key_of(1);
        let (other_signing, other_public, _) = key_of(2);
        let other = fake_server(other_signing.clone(), other_public);
        let impostor = fake_server(other_signing, pinned_public);
        let real = fake_server(pinned_signing, pinned_public);
        let dead = u("http://127.0.0.1:9/");
        let old = u("http://192.0.2.1:3001/");
        let run = |known: Vec<url::Url>| tauri::async_runtime::block_on(follow_known(&known, &old, &pinned));
        assert_eq!(run(vec![other.clone()]), None, "followed a server with another key");
        assert_eq!(run(vec![impostor.clone()]), None, "followed a server that can't sign for the key");
        assert_eq!(run(vec![dead.clone(), other.clone(), impostor.clone()]), None);
        assert_eq!(run(vec![dead, other, impostor, real.clone()]), Some(real.clone()));
        // The same server at two plain-http addresses (one could be a relay):
        // neither is followed by itself.
        let (pinned_signing, _, _) = key_of(1);
        let relay = fake_server(pinned_signing, pinned_public);
        assert_eq!(run(vec![real.clone(), relay]), None, "followed one of two http addresses proving the key");
        // Not back to the address that just failed, and never https → http.
        assert_eq!(tauri::async_runtime::block_on(follow_known(&[real.clone()], &real, &pinned)), None);
        let https_old = u("https://family.example/");
        assert_eq!(tauri::async_runtime::block_on(follow_known(&[real], &https_old, &pinned)), None);
    }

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
