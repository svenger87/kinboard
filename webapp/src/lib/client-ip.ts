import { BlockList, isIP } from "node:net";
import { randomBytes } from "node:crypto";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

/**
 * Who is on the other end of a request, and how it arrived.
 *
 * X-Forwarded-For, X-Real-IP, CF-Connecting-IP, X-Forwarded-Proto and
 * X-Forwarded-Host are written by whoever sends the request. A reverse proxy
 * in front of Tiedenwerk sets them, but so can anybody who reaches the port
 * directly (a router port forward), and proxies that *append* (nginx's
 * `$proxy_add_x_forwarded_for`, Cloudflare) keep whatever the client put in
 * front. So they are believed only when the connection itself came from a
 * trusted proxy, and X-Forwarded-For is read from the right: the first address
 * that is not a trusted proxy is the client.
 *
 * The connection's own address. Next 16 gives a route handler or the proxy no
 * socket: `request.ip` is gone, and the X-Forwarded-For Next adds itself
 * (base-server's `x-forwarded-for ??= socket.remoteAddress`) is only added
 * when the client did not send one, so it cannot tell the two apart. The
 * server process therefore stamps every request it accepts with the socket's
 * address and whether it was TLS (lib/peer-stamp.ts, installed from
 * instrumentation.ts) in PEER_HEADER, overwriting anything a client sent
 * under that name. The stamp carries a random per-process value, so one a
 * client wrote itself (or one on a request that arrived before the stamp was
 * installed, during the first moments of a start) is not mistaken for it:
 * without a valid stamp the peer is unknown, nothing forwarded is believed,
 * and the client address is unknown.
 *
 * Trusted proxies: TIEDENWERK_TRUSTED_PROXIES, a comma-separated list of
 * keywords, addresses and CIDRs. `private` is loopback and the private ranges
 * (a proxy on the same host, the docker network or the LAN), `cloudflare` is
 * Cloudflare's published edge ranges (orange cloud), `none` is nothing.
 * Unset means `private`. The list replaces the default, so a household behind
 * Cloudflare with a local proxy as well writes `private,cloudflare`.
 */

export const PEER_HEADER = "x-tiedenwerk-peer";

type HeaderReader = { get(name: string): string | null };
type EnvLike = Record<string, string | undefined>;

const NONCE_KEY = Symbol.for("tiedenwerk.peer-nonce");

/** This process's secret for the peer stamp. Shared through globalThis, so every bundle (instrumentation, routes, proxy) sees one value. */
export function peerNonce(): string {
  const g = globalThis as unknown as Record<symbol, unknown>;
  let nonce = g[NONCE_KEY];
  if (typeof nonce !== "string") {
    nonce = randomBytes(16).toString("hex");
    g[NONCE_KEY] = nonce;
  }
  return nonce as string;
}

/**
 * The value the server puts in PEER_HEADER for a connection from `address`.
 * `forwardedProtoSent` records whether the request arrived with an
 * X-Forwarded-Proto of its own: Next fills a missing one in (`http`), for the
 * routes under `next start` and already for the proxy under `next dev`, so
 * afterwards "the proxy sent none" can't be told from the headers. Left out (as specs that build requests by hand
 * do), the headers' own X-Forwarded-Proto answers.
 */
export function peerStamp(address: string | undefined, tls: boolean, forwardedProtoSent?: boolean): string {
  const base = `${peerNonce()} ${tls ? "https" : "http"} ${address ?? ""}`;
  return forwardedProtoSent === undefined ? base : `${base} ${forwardedProtoSent ? "xfp" : "-"}`;
}

function readPeer(headers: HeaderReader): { address: string | null; tls: boolean; forwardedProtoSent: boolean | undefined } | null {
  const raw = headers.get(PEER_HEADER);
  if (!raw) return null;
  const [nonce, scheme, address, xfp] = raw.split(" ");
  if (nonce !== peerNonce() || (scheme !== "http" && scheme !== "https")) return null;
  return {
    address: normaliseIp(address ?? ""),
    tls: scheme === "https",
    forwardedProtoSent: xfp === "xfp" ? true : xfp === "-" ? false : undefined,
  };
}

/**
 * An address as it appears in a header or on a socket, in plain form:
 * `[2001:db8::1]:443` → `2001:db8::1`, `198.51.100.7:51234` → `198.51.100.7`,
 * `::ffff:10.0.0.1` → `10.0.0.1`. Null when it is not an address at all.
 */
export function normaliseIp(value: string): string | null {
  let v = value.trim();
  if (!v) return null;
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(v);
  if (bracketed) v = bracketed[1];
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(v)) v = v.slice(0, v.lastIndexOf(":"));
  v = v.replace(/%.*$/, "").toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(v);
  if (mapped) v = mapped[1];
  return isIP(v) ? v : null;
}

const PRIVATE_V4: Array<[string, number]> = [
  ["127.0.0.0", 8],
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["100.64.0.0", 10], // CGNAT, and Tailscale's addresses
];
const PRIVATE_V6: Array<[string, number]> = [
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
];

function blockList(v4: Array<[string, number]>, v6: Array<[string, number]>): BlockList {
  const list = new BlockList();
  for (const [net, prefix] of v4) list.addSubnet(net, prefix, "ipv4");
  for (const [net, prefix] of v6) list.addSubnet(net, prefix, "ipv6");
  return list;
}

const DEFAULT_TRUSTED = blockList(PRIVATE_V4, PRIVATE_V6);
// "Not on the internet": the trusted defaults plus IPv4 link-local. Fixed,
// whatever TIEDENWERK_TRUSTED_PROXIES says: which proxies are trusted and
// which addresses are at home are different questions.
const NOT_PUBLIC = blockList([...PRIVATE_V4, ["169.254.0.0", 16]], PRIVATE_V6);

function inList(list: BlockList, ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return false;
  return list.check(ip, family === 4 ? "ipv4" : "ipv6");
}

type Interfaces = NodeJS.Dict<NetworkInterfaceInfo[]>;

/**
 * The /64s of this server's own global IPv6 addresses: a household with
 * global IPv6 on its LAN reaches a host-network, macvlan or bare-metal server
 * from addresses in the same /64, which are as much at home as 192.168.x.y.
 * (A bridged container sees such clients as the docker gateway anyway.)
 */
function homeV6(interfaces: Interfaces): BlockList {
  const list = new BlockList();
  for (const infos of Object.values(interfaces)) {
    for (const info of infos ?? []) {
      if (info.internal || info.family !== "IPv6") continue;
      const ip = normaliseIp(info.address);
      if (!ip || isIP(ip) !== 6 || inList(NOT_PUBLIC, ip)) continue;
      list.addSubnet(ip, 64, "ipv6");
    }
  }
  return list;
}

let homeCache: { at: number; list: BlockList } | null = null;
function ownHomeV6(): BlockList {
  // Addresses come and go (SLAAC, privacy extensions): looked at again each minute.
  const now = Date.now();
  if (!homeCache || now - homeCache.at > 60_000) {
    let list: BlockList;
    try {
      list = homeV6(networkInterfaces());
    } catch {
      list = new BlockList();
    }
    homeCache = { at: now, list };
  }
  return homeCache.list;
}

/**
 * True unless the address is loopback, private, CGNAT or link-local, or an
 * IPv6 address in the same /64 as one of this server's own global ones.
 * Anything that is not an address counts as public. `interfaces` is for
 * tests; by default the server's own.
 */
export function isPublicAddress(ip: string, interfaces?: Interfaces): boolean {
  const n = normaliseIp(ip);
  if (n === null) return true;
  if (inList(NOT_PUBLIC, n)) return false;
  if (isIP(n) === 6 && inList(interfaces ? homeV6(interfaces) : ownHomeV6(), n)) return false;
  return true;
}

/*
 * Cloudflare's edge, as published at https://www.cloudflare.com/ips-v4 and
 * https://www.cloudflare.com/ips-v6 (fetched 2026-12-02). They change rarely;
 * when they do, this list follows in a release.
 */
const CLOUDFLARE_V4: Array<[string, number]> = [
  ["173.245.48.0", 20], ["103.21.244.0", 22], ["103.22.200.0", 22], ["103.31.4.0", 22],
  ["141.101.64.0", 18], ["108.162.192.0", 18], ["190.93.240.0", 20], ["188.114.96.0", 20],
  ["197.234.240.0", 22], ["198.41.128.0", 17], ["162.158.0.0", 15], ["104.16.0.0", 13],
  ["104.24.0.0", 14], ["172.64.0.0", 13], ["131.0.72.0", 22],
];
const CLOUDFLARE_V6: Array<[string, number]> = [
  ["2400:cb00::", 32], ["2606:4700::", 32], ["2803:f800::", 32], ["2405:b500::", 32],
  ["2405:8100::", 32], ["2a06:98c0::", 29], ["2c0f:f248::", 32],
];
// Cloudflare's WARP / Zero Trust (Cloudflare One Client) egress, where any
// user's own requests leave from, is not part of these ranges: "Cloudflare
// does not publish Cloudflare One Client egress IP ranges" and they "are not
// listed at" cloudflare.com/ips
// (https://developers.cloudflare.com/cloudflare-one/traffic-policies/egress-policies/,
// checked 2026-12-02). Nothing to leave out here, then. Workers' outgoing
// requests do come from these ranges, which is why trusting `cloudflare` is
// only safe behind a firewall that admits Cloudflare alone, and a Tunnel or
// Authenticated Origin Pulls are better (wiki: Security-and-Threat-Model).
const CLOUDFLARE = blockList(CLOUDFLARE_V4, CLOUDFLARE_V6);

interface Trust {
  list: BlockList;
  cloudflare: boolean;
}

let parsedFor: string | undefined;
let parsed: Trust = { list: DEFAULT_TRUSTED, cloudflare: false };

/**
 * The trusted proxies for a TIEDENWERK_TRUSTED_PROXIES value: keywords
 * (`private`, `cloudflare`, `none`), addresses and CIDRs. Entries that are
 * none of those are skipped.
 */
export function trustedProxies(value: string | undefined): Trust {
  const raw = value?.trim() ?? "";
  if (raw === parsedFor) return parsed;
  const trust: Trust = { list: DEFAULT_TRUSTED, cloudflare: false };
  if (raw !== "") {
    const v4: Array<[string, number]> = [];
    const v6: Array<[string, number]> = [];
    for (const entry of raw.split(",").map((e) => e.trim()).filter(Boolean)) {
      const keyword = entry.toLowerCase();
      if (keyword === "none") continue;
      if (keyword === "private") {
        v4.push(...PRIVATE_V4);
        v6.push(...PRIVATE_V6);
        continue;
      }
      if (keyword === "cloudflare") {
        v4.push(...CLOUDFLARE_V4);
        v6.push(...CLOUDFLARE_V6);
        trust.cloudflare = true;
        continue;
      }
      const [addr, prefix] = entry.split("/");
      const ip = normaliseIp(addr ?? "");
      if (!ip) continue;
      const v6addr = isIP(ip) === 6;
      const max = v6addr ? 128 : 32;
      if (prefix !== undefined && !/^\d+$/.test(prefix)) continue;
      const bits = prefix === undefined ? max : Number(prefix);
      if (bits > max) continue;
      (v6addr ? v6 : v4).push([ip, bits]);
    }
    trust.list = blockList(v4, v6);
  }
  parsedFor = raw;
  parsed = trust;
  return trust;
}

function firstValue(value: string | null): string | null {
  const v = value?.split(",")[0]?.trim();
  return v ? v : null;
}

export interface ResolvedRequest {
  /** The address the connection came from; null when the request carries no valid stamp. */
  peer: string | null;
  /** Whether the peer is a trusted proxy, i.e. whether forwarded headers count. */
  peerTrusted: boolean;
  /** The client's address; null when unknown. Always an address: when a trusted proxy forwarded nothing usable, the nearest trusted hop or the proxy itself. */
  client: string | null;
  /** How the client reached us; null when unknown. */
  proto: "https" | "http" | null;
  /** X-Forwarded-Host from a trusted proxy, else null. */
  forwardedHost: string | null;
  /** Whether the request itself carried an X-Forwarded-Proto (not one Next filled in). */
  forwardedProtoSent: boolean;
  /** The peer is a Cloudflare edge (with `cloudflare` trusted): proto is the connection's own. */
  cloudflareEdge: boolean;
}

export function resolveRequest(headers: HeaderReader, env: EnvLike = process.env): ResolvedRequest {
  const stamp = readPeer(headers);
  if (!stamp || !stamp.address) {
    return { peer: null, peerTrusted: false, client: null, proto: null, forwardedHost: null, forwardedProtoSent: false, cloudflareEdge: false };
  }
  const trust = trustedProxies(env["TIEDENWERK_TRUSTED_PROXIES"]);
  const trusted = trust.list;
  const peer = stamp.address;
  const ownProto = stamp.tls ? "https" : "http";
  const forwardedProtoSent = stamp.forwardedProtoSent ?? Boolean(headers.get("x-forwarded-proto"));
  if (!inList(trusted, peer)) {
    return { peer, peerTrusted: false, client: peer, proto: ownProto, forwardedHost: null, forwardedProtoSent, cloudflareEdge: false };
  }

  let client: string | null = null;
  const cloudflareEdge = trust.cloudflare && inList(CLOUDFLARE, peer);
  if (cloudflareEdge) {
    // Cloudflare's edge connected to us itself: it overwrites CF-Connecting-IP
    // with the address it saw.
    client = normaliseIp(headers.get("cf-connecting-ip") ?? "");
  }
  if (client === null) {
    const raw = (headers.get("x-forwarded-for") ?? "").split(",").map((e) => e.trim()).filter(Boolean);
    // In a route handler under `next start`, Next has filled in
    // X-Forwarded-For with the peer when the request carried none; that
    // counts as none, so X-Real-IP still does.
    const xffIsNextsOwn = raw.length === 1 && normaliseIp(raw[0]) === peer;
    if (raw.length > 0 && !xffIsNextsOwn) {
      // From the right: trusted proxies are passed through, the first other
      // address is the client. An entry that is no address at all ("unknown",
      // garbage) ends the walk: whatever is left of it came through something
      // that isn't a trusted proxy and is not believed. The client is then the
      // last address walked through (a trusted proxy, so at home), or the peer.
      let lastTrusted: string | null = null;
      let ended = false;
      for (let i = raw.length - 1; i >= 0; i--) {
        const ip = normaliseIp(raw[i]);
        if (ip === null) {
          client = lastTrusted;
          ended = true;
          break;
        }
        if (!inList(trusted, ip)) {
          client = ip;
          ended = true;
          break;
        }
        lastTrusted = ip;
      }
      // Every hop a trusted proxy: the client is the furthest one, on the LAN.
      if (!ended) client = lastTrusted;
    } else {
      client = normaliseIp(headers.get("x-real-ip") ?? "") ?? normaliseIp(headers.get("cf-connecting-ip") ?? "");
    }
  }

  // A Cloudflare edge reports the *visitor's* scheme in X-Forwarded-Proto in
  // every SSL mode; in "Flexible" its own leg to this server is plain http
  // across the internet. From an edge, the connection itself decides.
  const fwdProto = forwardedProtoSent && !cloudflareEdge
    ? firstValue(headers.get("x-forwarded-proto"))?.toLowerCase()
    : undefined;
  return {
    peer,
    peerTrusted: true,
    client: client ?? peer,
    proto: fwdProto === "https" || fwdProto === "http" ? fwdProto : ownProto,
    forwardedHost: firstValue(headers.get("x-forwarded-host")),
    forwardedProtoSent: forwardedProtoSent && !cloudflareEdge,
    cloudflareEdge,
  };
}

/** The client's address (see resolveRequest), or null when unknown. */
export function clientAddress(headers: HeaderReader, env: EnvLike = process.env): string | null {
  return resolveRequest(headers, env).client;
}
