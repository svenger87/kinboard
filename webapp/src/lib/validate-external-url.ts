/**
 * Decide whether a URL, or an address, may be fetched on someone's behalf.
 *
 * Two entry points:
 *
 *  - `validateExternalUrl(input)` — the shape check for a URL from outside:
 *    http(s) only, and a host that is not a local or private address.
 *  - `isPrivateOrLoopbackHostname(host)` — the address check itself, for a
 *    hostname or for an address DNS returned.
 *
 * The address check parses rather than pattern-matches. IPv4 notations are
 * canonicalised the way the URL parser does it (`127.1`, `0x7f.1`,
 * `2130706433` are all 127.0.0.1); IPv6 is expanded, and every IPv6 form
 * that carries an IPv4 address (mapped, translated, compatible, NAT64,
 * 6to4) is judged by the IPv4 rules. Loopback, private, shared (CGNAT),
 * link-local, multicast, reserved and documentation ranges are refused in
 * both families, as are `localhost` and `*.localhost`.
 *
 * On its own this reads only what the URL says. A hostname can resolve to a
 * private address, and a public server can redirect to one, so a route that
 * fetches a URL from a request uses `lib/safe-fetch.ts`: it runs this same
 * check on an IP-literal host before connecting, on every address the
 * hostname resolves to, again at connection time on the address actually
 * used (so a DNS answer that changes between check and connect is caught),
 * and on every redirect hop.
 *
 * URLs that come from a family's own settings (Home Assistant, Immich,
 * CalDAV) are a different case: a LAN address is the point there, and the
 * boundary is the session and family scope, not this check.
 */
import { BlockList, isIP } from "node:net";

export type ValidateExternalUrlResult =
  | { ok: true; url: URL }
  | { ok: false; reason: string };

/**
 * IPv4 space that is not the public internet. One list, applied to plain
 * IPv4 addresses and to every IPv4 address found inside an IPv6 one.
 */
const PRIVATE_V4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], //        "this network"
  ["10.0.0.0", 8], //       RFC 1918
  ["100.64.0.0", 10], //    carrier-grade NAT (also Tailscale's range)
  ["127.0.0.0", 8], //      loopback
  ["169.254.0.0", 16], //   link-local; cloud metadata services live here
  ["172.16.0.0", 12], //    RFC 1918
  ["192.0.0.0", 24], //     IETF protocol assignments
  ["192.0.2.0", 24], //     documentation
  ["192.88.99.0", 24], //   6to4 relay anycast (deprecated)
  ["192.168.0.0", 16], //   RFC 1918
  ["198.18.0.0", 15], //    benchmarking
  ["198.51.100.0", 24], //  documentation
  ["203.0.113.0", 24], //   documentation
  ["224.0.0.0", 4], //      multicast
  ["240.0.0.0", 4], //      reserved, and 255.255.255.255
] as const) {
  PRIVATE_V4.addSubnet(network, prefix, "ipv4");
}

function isPrivateIpv4(address: string): boolean {
  return PRIVATE_V4.check(address, "ipv4");
}

function v4FromWords(high: number, low: number): string {
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/**
 * Expand an IPv6 address (already accepted by `net.isIP`) to its eight
 * 16-bit words, including a dotted IPv4 tail (`::ffff:1.2.3.4`).
 */
function ipv6Words(address: string): number[] {
  let text = address;
  const tail: number[] = [];
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted[2].split(".").map(Number);
    tail.push((a << 8) | b, (c << 8) | d);
    text = dotted[1].endsWith("::") ? dotted[1] : dotted[1].slice(0, -1);
  }
  const [head, rest] = text.includes("::") ? text.split("::") : [text, undefined];
  const parse = (part: string | undefined) =>
    part ? part.split(":").map((word) => parseInt(word, 16)) : [];
  const left = parse(head);
  const right = [...parse(rest), ...tail];
  const fill = rest === undefined ? [] : new Array(8 - left.length - right.length).fill(0);
  return [...left, ...fill, ...right];
}

function isPrivateIpv6(address: string): boolean {
  const w = ipv6Words(address);
  if (w.length !== 8 || w.some((x) => !Number.isInteger(x))) return true; // unparseable: refuse

  const zeros = (n: number) => w.slice(0, n).every((x) => x === 0);
  const embedded = () => isPrivateIpv4(v4FromWords(w[6], w[7]));

  // IPv6 forms that carry an IPv4 address: the IPv4 rules decide.
  if (zeros(5) && w[5] === 0xffff) return embedded(); //                       ::ffff:a.b.c.d (mapped)
  if (zeros(4) && w[4] === 0xffff && w[5] === 0) return embedded(); //          ::ffff:0:a.b.c.d (SIIT)
  if (zeros(6)) return embedded(); //                       ::a.b.c.d (compatible); also :: and ::1
  if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every((x) => x === 0)) {
    return embedded(); //                                                       64:ff9b::/96 (NAT64)
  }
  if (w[0] === 0x2002) return isPrivateIpv4(v4FromWords(w[1], w[2])); //       2002::/16 (6to4)

  const first = w[0];
  if (first < 0x0100) return true; //                    ::/8 otherwise: reserved
  if (w[0] === 0x64 && w[1] === 0xff9b && w[2] === 1) return true; //          64:ff9b:1::/48, local NAT64
  if (first === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true; // 100::/64, discard
  if (first === 0x2001 && w[1] === 0) return true; //                            2001::/32, Teredo
  if (first === 0x2001 && w[1] === 0x0db8) return true; //                       2001:db8::/32, documentation
  if ((first & 0xfe00) === 0xfc00) return true; //                               fc00::/7, unique local
  if ((first & 0xffc0) === 0xfe80) return true; //                               fe80::/10, link-local
  if ((first & 0xffc0) === 0xfec0) return true; //                               fec0::/10, site-local
  if ((first & 0xff00) === 0xff00) return true; //                               ff00::/8, multicast
  return false;
}

/**
 * Exported so callers that resolve DNS themselves can run the same test
 * against the *resolved* addresses — see `lib/safe-fetch.ts`. The check
 * accepts hostnames and bare IPs alike, in any spelling: a URL's hostname,
 * a bracketed IPv6 literal, or what the resolver returned (which may carry
 * a zone, `fe80::1%eth0`).
 *
 * It reads the address, not the text. IPv6 has several ways to carry an IPv4
 * address (mapped, translated, compatible, NAT64, 6to4), and `new URL` writes
 * them in hex, so a text match on `::ffff:127.0.0.1` misses the form a URL
 * actually hands over. Everything is parsed and any embedded IPv4 address is
 * judged by the IPv4 rules.
 */
export function isPrivateOrLoopbackHostname(hostname: string): boolean {
  let host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  host = host.replace(/%.*$/, ""); // IPv6 zone id
  host = host.replace(/\.+$/, ""); // fully qualified: "localhost.", "localhost.."

  if (host === "" || host === "localhost" || host.endsWith(".localhost")) return true;

  // A bare name or number that isn't a canonical address yet (`2130706433`,
  // `0x7f.1`, `127.1`): let the URL parser canonicalise it the same way the
  // fetch will. URL hostnames already arrive canonical, so this only matters
  // for callers passing raw text.
  if (!isIP(host) && !host.includes(":")) {
    try {
      host = new URL(`http://${host}/`).hostname;
    } catch {
      return true; // not a hostname anything could connect to
    }
  }

  switch (isIP(host)) {
    case 4:
      return isPrivateIpv4(host);
    case 6:
      return isPrivateIpv6(host);
    default:
      // Contains a colon but isn't an address: refuse rather than guess.
      return host.includes(":");
  }
}

export function validateExternalUrl(input: string): ValidateExternalUrlResult {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, reason: "invalid-url" };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "non-http-protocol" };
  }

  if (isPrivateOrLoopbackHostname(url.hostname)) {
    return { ok: false, reason: "private-or-loopback-host" };
  }

  return { ok: true, url };
}
