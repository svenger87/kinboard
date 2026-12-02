import { BlockList, isIP } from "node:net";
import { randomBytes } from "node:crypto";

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
 * Trusted proxies: loopback and the private ranges by default (a proxy on the
 * same host, the docker network or the LAN), or exactly the list in
 * TIEDENWERK_TRUSTED_PROXIES (comma-separated addresses and CIDRs), or
 * nothing with TIEDENWERK_TRUSTED_PROXIES=none.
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

/** The value the server puts in PEER_HEADER for a connection from `address`. */
export function peerStamp(address: string | undefined, tls: boolean): string {
  return `${peerNonce()} ${tls ? "https" : "http"} ${address ?? ""}`;
}

function readPeer(headers: HeaderReader): { address: string | null; tls: boolean } | null {
  const raw = headers.get(PEER_HEADER);
  if (!raw) return null;
  const [nonce, scheme, address] = raw.split(" ");
  if (nonce !== peerNonce() || (scheme !== "http" && scheme !== "https")) return null;
  return { address: normaliseIp(address ?? ""), tls: scheme === "https" };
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

/** True unless the address is loopback, private, CGNAT or link-local. Anything that is not an address counts as public. */
export function isPublicAddress(ip: string): boolean {
  const n = normaliseIp(ip);
  return n === null || !inList(NOT_PUBLIC, n);
}

let parsedFor: string | undefined;
let parsed: BlockList = DEFAULT_TRUSTED;

/** The trusted proxies for a TIEDENWERK_TRUSTED_PROXIES value. Entries that aren't an address or CIDR are skipped. */
export function trustedProxies(value: string | undefined): BlockList {
  const raw = value?.trim() ?? "";
  if (raw === parsedFor) return parsed;
  let list: BlockList;
  if (raw === "") list = DEFAULT_TRUSTED;
  else {
    list = new BlockList();
    if (raw.toLowerCase() !== "none") {
      for (const entry of raw.split(",")) {
        const [addr, prefix] = entry.trim().split("/");
        const ip = normaliseIp(addr ?? "");
        if (!ip) continue;
        const family = isIP(ip) === 4 ? "ipv4" : "ipv6";
        const max = family === "ipv4" ? 32 : 128;
        const bits = prefix === undefined ? max : Number(prefix);
        if (!Number.isInteger(bits) || bits < 0 || bits > max || (prefix !== undefined && !/^\d+$/.test(prefix))) continue;
        list.addSubnet(ip, bits, family);
      }
    }
  }
  parsedFor = raw;
  parsed = list;
  return list;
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
  /** The client's address; null when unknown. Not always an address: a garbage X-Forwarded-For entry behind a trusted proxy is returned as it was (cut to 128 characters). */
  client: string | null;
  /** How the client reached us; null when unknown. */
  proto: "https" | "http" | null;
  /** X-Forwarded-Host from a trusted proxy, else null. */
  forwardedHost: string | null;
}

export function resolveRequest(headers: HeaderReader, env: EnvLike = process.env): ResolvedRequest {
  const stamp = readPeer(headers);
  if (!stamp || !stamp.address) {
    return { peer: null, peerTrusted: false, client: null, proto: null, forwardedHost: null };
  }
  const trusted = trustedProxies(env["TIEDENWERK_TRUSTED_PROXIES"]);
  const peer = stamp.address;
  const ownProto = stamp.tls ? "https" : "http";
  if (!inList(trusted, peer)) {
    return { peer, peerTrusted: false, client: peer, proto: ownProto, forwardedHost: null };
  }

  let client: string | null = null;
  const xff = headers.get("x-forwarded-for");
  const entries = (xff ?? "").split(",").map((e) => e.trim()).filter(Boolean);
  if (entries.length > 0) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const ip = normaliseIp(entries[i]);
      if (ip === null) {
        client = entries[i].slice(0, 128);
        break;
      }
      if (!inList(trusted, ip)) {
        client = ip;
        break;
      }
    }
    // Every hop a trusted proxy: the client is the furthest one, on the LAN.
    client ??= normaliseIp(entries[0]);
  } else {
    client = normaliseIp(headers.get("x-real-ip") ?? "") ?? normaliseIp(headers.get("cf-connecting-ip") ?? "");
  }

  const fwdProto = firstValue(headers.get("x-forwarded-proto"))?.toLowerCase();
  return {
    peer,
    peerTrusted: true,
    client: client ?? peer,
    proto: fwdProto === "https" || fwdProto === "http" ? fwdProto : ownProto,
    forwardedHost: firstValue(headers.get("x-forwarded-host")),
  };
}

/** The client's address (see resolveRequest), or null when unknown. */
export function clientAddress(headers: HeaderReader, env: EnvLike = process.env): string | null {
  return resolveRequest(headers, env).client;
}
