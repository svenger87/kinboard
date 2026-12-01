/**
 * The addresses this server can be reached at (RFC-025 §3.5, #627), signed
 * into its identity answer so a desktop app that pinned the server can find
 * it again where the home network's mDNS search can't reach: over a tailnet
 * (Tailscale, any WireGuard-style VPN), through a reverse proxy, from another
 * network.
 *
 * The list is what the install says about itself; the container can't see
 * the host's Tailscale, so it never guesses:
 *   1. TIEDENWERK_SERVER_ADDRESSES, or when unset, Settings → This install;
 *   2. TIEDENWERK_ANNOUNCE_URL (what the mDNS announcement names);
 *   3. the site address (SITE_URL or the one saved in Settings).
 *
 * The app follows a listed address only after it proves the pinned key with
 * a fresh challenge. The signature (bound to that challenge) keeps a relay on
 * a plain-http path from adding its own address or replaying an old list
 * (signAddresses in lib/server-identity.ts). No node: imports here: Settings
 * checks what is typed with the same rules.
 */
import { normaliseSiteUrl } from "@/lib/first-run";

/** The install setting (instance_settings) behind Settings → This install. */
export const INSTANCE_SERVER_ADDRESSES_KEY = "server_addresses";

/** No more than this many: each is a request the app makes while it waits. */
export const MAX_ADDRESSES = 8;

/** Loopback names the PC the app runs on, never the server. */
export function isLoopback(origin: string): boolean {
  let host: string;
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    return true;
  }
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    /^127\./.test(host) ||
    host === "[::1]" ||
    host === "0.0.0.0" ||
    host === "[::]"
  );
}

/**
 * What someone typed (Settings, or the variable): origins separated by
 * commas, spaces or new lines. Null when any entry is not an origin or there
 * are too many, so a typo is said rather than silently dropped.
 */
export function parseAddressList(input: unknown): string[] | null {
  if (typeof input !== "string") return null;
  const parts = input.split(/[\s,]+/).filter(Boolean);
  if (parts.length > MAX_ADDRESSES) return null;
  const out: string[] = [];
  for (const part of parts) {
    const origin = normaliseSiteUrl(part);
    if (!origin) return null;
    if (!out.includes(origin)) out.push(origin);
  }
  return out;
}

/**
 * The published list from its sources, in order of preference: each entry an
 * origin, loopback and anything unparsable dropped, no repeats, at most
 * MAX_ADDRESSES.
 */
export function addressesToPublish(sources: ReadonlyArray<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const source of sources) {
    if (!source) continue;
    for (const part of source.split(/[\s,]+/).filter(Boolean)) {
      const origin = normaliseSiteUrl(part);
      if (!origin || isLoopback(origin) || out.includes(origin)) continue;
      out.push(origin);
      if (out.length === MAX_ADDRESSES) return out;
    }
  }
  return out;
}

/** For storing what Settings sent: one origin per line, or null when it isn't a valid list. */
export function normaliseServerAddresses(input: unknown): string | null {
  const list = parseAddressList(input);
  return list && list.length > 0 ? list.join("\n") : null;
}
