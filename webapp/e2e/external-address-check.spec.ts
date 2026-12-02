import { test, expect } from "@playwright/test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { isPrivateOrLoopbackHostname, validateExternalUrl } from "../src/lib/validate-external-url";
import { Agent } from "undici";
import { safeFetch, BlockedAddressError, isBlockedAddressError } from "../src/lib/safe-fetch";

/**
 * The address check behind every fetch of a URL somebody typed.
 *
 * `isPrivateOrLoopbackHostname` sees two kinds of input: a URL's hostname
 * (after `new URL` has normalised it) and the addresses DNS resolved it to.
 * An address can be written many ways — IPv6 has several forms that carry an
 * IPv4 address inside — and the check has to read the address, not the
 * spelling. Each case below is a spelling that reaches somewhere other than
 * the public internet.
 *
 * Offline on purpose, apart from one loopback listener this spec starts.
 */

/** Hostnames as `new URL(...).hostname` hands them over, plus raw resolver output. */
const BLOCKED: Array<[string, string]> = [
  // IPv4 ranges
  ["127.0.0.1", "loopback"],
  ["127.255.255.254", "loopback, top of the /8"],
  ["10.1.2.3", "RFC 1918"],
  ["172.16.0.1", "RFC 1918"],
  ["172.31.255.255", "RFC 1918, top"],
  ["192.168.1.1", "RFC 1918"],
  ["169.254.169.254", "link-local, cloud metadata"],
  ["0.0.0.0", "this network"],
  ["0.1.2.3", "this network, whole /8"],
  ["100.64.0.1", "CGNAT / Tailscale"],
  ["100.127.255.254", "CGNAT, top"],
  ["192.0.0.8", "IETF protocol assignments"],
  ["198.18.0.1", "benchmarking"],
  ["224.0.0.1", "multicast"],
  ["239.255.255.250", "multicast (SSDP)"],
  ["240.0.0.1", "reserved"],
  ["255.255.255.255", "broadcast"],
  // Names
  ["localhost", "localhost"],
  ["app.localhost", "*.localhost"],
  ["localhost.", "localhost with the root dot"],
  ["localhost..", "localhost with two trailing dots"],
  ["app.localhost...", "*.localhost with trailing dots"],
  ["127.0.0.1..", "loopback with trailing dots"],
  // IPv6, plain
  ["::1", "IPv6 loopback"],
  ["[::1]", "IPv6 loopback, bracketed as URL.hostname gives it"],
  ["0:0:0:0:0:0:0:1", "IPv6 loopback, long form"],
  ["::", "unspecified"],
  ["fe80::1", "link-local"],
  ["fe80::1%eth0", "link-local with a zone, as a resolver can return it"],
  ["febf::1", "link-local, top of fe80::/10"],
  ["fec0::1", "site-local (deprecated)"],
  ["fc00::1", "unique local"],
  ["fd12:3456::1", "unique local"],
  ["ff02::1", "multicast"],
  ["64:ff9b:1::1", "local-use NAT64"],
  // IPv6 carrying an IPv4 address
  ["::ffff:127.0.0.1", "IPv4-mapped, dotted"],
  ["[::ffff:7f00:1]", "IPv4-mapped, hex — what new URL makes of the dotted form"],
  ["::ffff:7f00:1", "IPv4-mapped, hex, unbracketed"],
  ["::ffff:a9fe:a9fe", "IPv4-mapped metadata address"],
  ["::ffff:a00:1", "IPv4-mapped 10.0.0.1"],
  ["0:0:0:0:0:ffff:7f00:1", "IPv4-mapped, long form"],
  ["::ffff:0:7f00:1", "IPv4-translated (SIIT)"],
  ["64:ff9b::7f00:1", "NAT64 of loopback"],
  ["64:ff9b::a9fe:a9fe", "NAT64 of metadata"],
  ["64:ff9b::192.168.0.1", "NAT64, dotted tail"],
  ["::7f00:1", "IPv4-compatible loopback"],
  ["::127.0.0.1", "IPv4-compatible, dotted"],
  ["2002:7f00:1::", "6to4 of loopback"],
  ["2002:a9fe:a9fe::1", "6to4 of metadata"],
];

const ALLOWED = [
  "example.com",
  "93.184.216.34",
  "8.8.8.8",
  "9.9.9.9",
  "172.32.0.1", // just past 172.16.0.0/12
  "100.63.255.255", // just below CGNAT
  "100.128.0.1", // just above CGNAT
  "2606:4700::1111",
  "[2606:4700::1111]",
  "2a00:1450:4001:830::200e",
  "::ffff:5db8:d822", // IPv4-mapped 93.184.216.34
  "64:ff9b::808:808", // NAT64 of 8.8.8.8
  "2002:808:808::1", // 6to4 of 8.8.8.8
];

test.describe("isPrivateOrLoopbackHostname", () => {
  for (const [host, why] of BLOCKED) {
    test(`blocks ${host} (${why})`, () => {
      expect(isPrivateOrLoopbackHostname(host)).toBe(true);
    });
  }

  for (const host of ALLOWED) {
    test(`allows ${host}`, () => {
      expect(isPrivateOrLoopbackHostname(host)).toBe(false);
    });
  }
});

test.describe("validateExternalUrl reads the address, not the spelling", () => {
  // `new URL` canonicalises every IPv4 notation to dotted quads and every
  // IPv6 literal to its compressed hex form. The check must hold for what
  // comes out, whatever went in.
  const urls: Array<[string, string]> = [
    ["http://2130706433/", "127.0.0.1"],
    ["http://0x7f.1/", "127.0.0.1"],
    ["http://127.1/", "127.0.0.1"],
    ["http://0177.0.0.1/", "127.0.0.1"],
    ["http://017700000001/", "127.0.0.1"],
    ["http://127.0.0.1./", "127.0.0.1"],
    ["http://0/", "0.0.0.0"],
    ["http://0xa9fea9fe/", "169.254.169.254"],
    ["http://[::ffff:127.0.0.1]/", "[::ffff:7f00:1]"],
    ["http://[::ffff:169.254.169.254]/", "[::ffff:a9fe:a9fe]"],
    ["http://[0:0:0:0:0:ffff:7f00:1]/", "[::ffff:7f00:1]"],
    ["http://[64:ff9b::127.0.0.1]/", "[64:ff9b::7f00:1]"],
    ["http://[::]/", "[::]"],
    ["http://LOCALHOST/", "localhost"],
    ["http://localhost./", "localhost."],
  ];

  for (const [input, normalised] of urls) {
    test(`${input} is ${normalised} and refused`, () => {
      expect(new URL(input).hostname).toBe(normalised);
      const result = validateExternalUrl(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("private-or-loopback-host");
    });
  }

  test("an ordinary public URL passes", () => {
    for (const input of ["https://example.com/feed", "http://93.184.216.34/", "https://[2606:4700::1111]/"]) {
      expect(validateExternalUrl(input).ok, input).toBe(true);
    }
  });
});

test.describe("a refusal at connection time is still recognised as one", () => {
  // The connection-time check (DNS answer changed after the first check)
  // throws inside undici's lookup hook, and undici reports it as
  // `TypeError: fetch failed` with the refusal on `cause`. The routes must
  // still answer with the private-network message, so they look down the
  // chain. This reproduces undici's wrapping with a lookup hook that refuses
  // everything; no DNS or network is involved.
  test("undici wraps the refusal, and isBlockedAddressError finds it", async () => {
    const refusing = new Agent({
      connect: {
        lookup(hostname, _options, callback) {
          callback(new BlockedAddressError(hostname), undefined as never, undefined as never);
        },
      },
    });
    let caught: unknown;
    try {
      await fetch("http://rebinding.example.invalid/", { dispatcher: refusing } as RequestInit & { dispatcher: Agent });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(caught).not.toBeInstanceOf(BlockedAddressError);
    expect(isBlockedAddressError(caught)).toBe(true);
    await refusing.close();
  });

  test("other errors are not mistaken for a refusal", () => {
    expect(isBlockedAddressError(new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") }))).toBe(false);
    expect(isBlockedAddressError(undefined)).toBe(false);
    expect(isBlockedAddressError("text")).toBe(false);
  });
});

test.describe("safeFetch refuses a literal address before connecting", () => {
  // Node never calls the connection-time `lookup` hook for an IP literal, so
  // the check before the request is the only one a literal meets. Prove it
  // with a real listener: if the check missed, the request would land here.
  let server: Server;
  let port = 0;
  let hits = 0;

  test.beforeAll(async () => {
    server = createServer((_req, res) => {
      hits++;
      res.end("reached");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  test.afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("the listener is reachable at all, so a zero below means something", async () => {
    const before = hits;
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(await res.text()).toBe("reached");
    expect(hits).toBe(before + 1);
  });

  for (const host of [
    "127.0.0.1",
    "127.1",
    "2130706433",
    "[::ffff:127.0.0.1]",
    "[::ffff:7f00:1]",
    "[::ffff:0:7f00:1]",
    "[::127.0.0.1]",
    "[::1]",
  ]) {
    test(`http://${host}:<port>/ never reaches the listener`, async () => {
      const before = hits;
      await expect(safeFetch(`http://${host}:${port}/`, { signal: AbortSignal.timeout(3_000) }))
        .rejects.toBeInstanceOf(BlockedAddressError);
      expect(hits).toBe(before);
    });
  }
});
