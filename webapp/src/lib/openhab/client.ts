/**
 * The only way Tiedenwerk's server talks to a household's openHAB — RFC-013.
 *
 * Built the way `lib/home/ha-client.ts` talks to Home Assistant, because the
 * same things are at stake:
 *
 * - the base from `openhabBase()` — http(s) only, no credentials, query or
 *   fragment in the configured URL — or no request at all;
 * - every path segment `encodeURIComponent`-ed;
 * - `redirect: "error"`, so a redirect cannot carry the token somewhere else,
 *   and a 10 s timeout;
 * - the credential in a header only, and never in an error message, a log
 *   line or an answer to the browser.
 *
 * openHAB takes an API token (`oh.…`, created on the Main UI profile page) as
 * `Authorization: Bearer`, or a username and password as Basic auth when the
 * household has switched `allowBasicAuth` on. A token wins when both are
 * stored.
 *
 * `io` exists for the specs (a stub `fetch` and settings loader); the routes
 * never pass it.
 */

import type { OpenhabSettings } from "@/types/openhab";
import { getMergedSetting } from "@/lib/integration-secrets";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { HomeUnavailable, HomeUpstreamError } from "@/lib/home/errors";

export const OH_TIMEOUT_MS = 10_000;
/** The most of one `GET /rest/items` read: the whole model, buffered in memory. */
export const OH_ITEMS_MAX_BYTES = 16 * 1024 * 1024;
/** The most of any other answer read (`/rest/`, one item, a rule list). */
export const OH_SMALL_MAX_BYTES = 1024 * 1024;

export interface OpenhabConnection {
  base: URL;
  /** The Authorization header, or none when nothing is stored. */
  authorization: string | null;
}

export interface OpenhabIo {
  fetch?: typeof fetch;
  loadSettings?: (familyId: string) => Promise<OpenhabSettings | null>;
}

/** The configured address as a base URL, or null when it is not one we will send a credential to. */
export function openhabBase(raw: unknown): URL | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let base: URL;
  try {
    base = new URL(raw.trim());
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    return null;
  }
  return base;
}

/** `path` under the configured base, keeping any base path a reverse proxy added. */
export function ohUrl(base: URL, path: string): URL {
  return new URL(`${base.pathname.replace(/\/$/, "")}${path}`, base);
}

/** The header a stored credential becomes: a token as Bearer, else a username and password as Basic. */
export function openhabAuthorization(settings: Pick<OpenhabSettings, "api_token" | "username" | "password">): string | null {
  const token = typeof settings.api_token === "string" ? settings.api_token.trim() : "";
  if (token) return `Bearer ${token}`;
  const user = typeof settings.username === "string" ? settings.username : "";
  const password = typeof settings.password === "string" ? settings.password : "";
  if (user && password) return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
  return null;
}

/** A connection from settings, or null when the address is unusable or no credential is stored. */
export function openhabConnectionFrom(settings: OpenhabSettings | null | undefined): OpenhabConnection | null {
  if (!settings) return null;
  const base = openhabBase(settings.url);
  const authorization = openhabAuthorization(settings);
  if (!base || !authorization) return null;
  return { base, authorization };
}

function loadStoredSettings(familyId: string): Promise<OpenhabSettings | null> {
  return getMergedSetting<OpenhabSettings>(familyId, SETTINGS_KEYS.openhab);
}

/** The family's openHAB base and credential, or `HomeUnavailable`. */
export async function openhabConnection(familyId: string, io: OpenhabIo = {}): Promise<OpenhabConnection> {
  const load = io.loadSettings ?? loadStoredSettings;
  let settings: OpenhabSettings | null;
  try {
    settings = await load(familyId);
  } catch {
    throw new HomeUnavailable("The openHAB settings could not be read");
  }
  if (!settings) throw new HomeUnavailable("openHAB is not connected");
  if (!openhabBase(settings.url)) throw new HomeUnavailable("The openHAB address is not usable");
  const connection = openhabConnectionFrom(settings);
  if (!connection) throw new HomeUnavailable("openHAB is not connected");
  return connection;
}

/**
 * One request to openHAB. `authorization: null` sends none — used only by the
 * connection test, to find out whether openHAB answers without one.
 * Throws `HomeUpstreamError` when openHAB cannot be reached at all.
 */
export async function ohRequest(
  base: URL,
  authorization: string | null,
  path: string,
  init: { method?: string; body?: string; contentType?: string; accept?: string; acceptLanguage?: string } = {},
  io: OpenhabIo = {},
): Promise<Response> {
  const doFetch = io.fetch ?? fetch;
  const headers: Record<string, string> = { Accept: init.accept ?? "application/json" };
  if (authorization) headers.Authorization = authorization;
  if (init.contentType) headers["Content-Type"] = init.contentType;
  if (init.acceptLanguage) headers["Accept-Language"] = init.acceptLanguage;
  try {
    return await doFetch(ohUrl(base, path), {
      method: init.method ?? "GET",
      headers,
      body: init.body,
      signal: AbortSignal.timeout(OH_TIMEOUT_MS),
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    throw new HomeUpstreamError("openHAB could not be reached");
  }
}

/** The body as JSON, refusing more than `maxBytes` — announced or actually sent. */
export async function readOpenhabJson(response: Response, maxBytes: number): Promise<unknown> {
  const announced = Number(response.headers.get("content-length"));
  if (Number.isFinite(announced) && announced > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new HomeUpstreamError("openHAB's answer was too large");
  }
  if (!response.body) throw new HomeUpstreamError("openHAB returned an empty answer");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new HomeUpstreamError("openHAB's answer was too large");
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HomeUpstreamError("openHAB returned an unexpected answer");
  }
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

export type OpenhabTestResult =
  | {
      ok: true;
      /** openHAB's version, from `GET /rest/` (`runtimeInfo.version`). */
      version: string;
      /** How many items the credential can read. */
      items: number;
      /**
       * openHAB also listed its items to a request with no credential at all:
       * `implicitUserRole` is on (openHAB's default), so anyone on the network
       * can command this house without a token (RFC-013 §3, §6.3).
       */
      openWithoutCredentials: boolean;
    }
  | { ok: false; error: "bad_url" | "no_credentials" | "unreachable" | "unauthorized" | "not_openhab"; status?: number };

/**
 * The Test button (RFC-013 §6.3): `GET /rest/` for the version, then
 * `GET /rest/items?fields=name` with the credential — the first request that
 * needs one — then the same without it, to find out whether openHAB would
 * have answered anyway.
 *
 * Nothing in the result carries the URL or the credential.
 */
export async function testOpenhab(settings: OpenhabSettings, io: OpenhabIo = {}): Promise<OpenhabTestResult> {
  const base = openhabBase(settings.url);
  if (!base) return { ok: false, error: "bad_url" };
  const authorization = openhabAuthorization(settings);
  if (!authorization) return { ok: false, error: "no_credentials" };

  let root: Response;
  try {
    root = await ohRequest(base, authorization, "/rest/", {}, io);
  } catch {
    return { ok: false, error: "unreachable" };
  }
  if (root.status === 401 || root.status === 403) {
    await discard(root);
    return { ok: false, error: "unauthorized", status: root.status };
  }
  if (!root.ok) {
    await discard(root);
    return { ok: false, error: "not_openhab", status: root.status };
  }
  let version: string;
  try {
    const body = (await readOpenhabJson(root, OH_SMALL_MAX_BYTES)) as { runtimeInfo?: { version?: unknown } } | null;
    const v = body?.runtimeInfo?.version;
    if (typeof v !== "string" || v === "") return { ok: false, error: "not_openhab" };
    version = v;
  } catch {
    return { ok: false, error: "not_openhab" };
  }

  let items: Response;
  try {
    items = await ohRequest(base, authorization, "/rest/items?fields=name", {}, io);
  } catch {
    return { ok: false, error: "unreachable" };
  }
  if (items.status === 401 || items.status === 403) {
    await discard(items);
    return { ok: false, error: "unauthorized", status: items.status };
  }
  if (!items.ok) {
    await discard(items);
    return { ok: false, error: "not_openhab", status: items.status };
  }
  let count: number;
  try {
    const list = await readOpenhabJson(items, OH_ITEMS_MAX_BYTES);
    if (!Array.isArray(list)) return { ok: false, error: "not_openhab" };
    count = list.length;
  } catch {
    return { ok: false, error: "not_openhab" };
  }

  // The same read with no credential. Only a 200 with a list counts as open:
  // openHAB answers 401 (or, for the list, 404) once implicitUserRole is off.
  let openWithoutCredentials = false;
  try {
    const anon = await ohRequest(base, null, "/rest/items?fields=name", {}, io);
    if (anon.ok) {
      try {
        openWithoutCredentials = Array.isArray(await readOpenhabJson(anon, OH_ITEMS_MAX_BYTES));
      } catch {
        openWithoutCredentials = false;
      }
    } else {
      await discard(anon);
    }
  } catch {
    // Unreachable a moment later: say nothing rather than guess.
  }

  return { ok: true, version, items: count, openWithoutCredentials };
}
