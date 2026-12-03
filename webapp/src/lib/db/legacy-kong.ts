/**
 * The settings a compose file from before 1.15 still gives the webapp, read
 * here and nowhere else (RFC-024 §4.6, phase 7 step 3).
 *
 * Such a file runs Kong and sets no POSTGREST_URL. Kong routes `/rest/v1`
 * and `/storage/v1` to the services behind it and refuses a request without
 * the anon key in an `apikey` header. So, for those installs only:
 *
 * - `SUPABASE_URL` is Kong's address inside the stack (lib/db/api-base.ts
 *   `serverSupabaseUrl`, app/rest/v1, app/storage/v1);
 * - `NEXT_PUBLIC_SUPABASE_ANON_KEY` is the key app/rest/v1 adds on the way to
 *   Kong;
 * - and, because with KINBOARD_ENTRY=kong it is Kong, not the webapp, that
 *   answers the browser's `/rest/v1`, the page gets that key in
 *   `window.__ENV` as it did before 1.18, and the browser sends it as
 *   `apikey` only. Without a family token there is still no `Authorization`,
 *   so PostgREST still runs such a request as `anon`.
 *
 * Every other install gets no `window.__ENV`, and its browser sends no key.
 * Nothing else in webapp/src reads these names (e2e/anon-key-retired.spec.ts).
 *
 * Deprecated, and kept until 2.0 (#631). Such a compose file pulls the old
 * image name, `ghcr.io/svenger87/kinboard`, which receives every 1.x release,
 * and UPGRADING.md ("1.15", Watchtower) promises the new image keeps working
 * on the old file. So this path goes when that image name goes, in 2.0
 * (RFC-024 §4.6 step 7), not one release after the anon key retired. Until
 * then the server says so once at start (`announceLegacyKong`, called from
 * instrumentation.ts), so a household still on that file hears about it
 * before 2.0 rather than from a broken screen.
 *
 * Read through a parameter, never as `process.env.NEXT_PUBLIC_…`: Next
 * replaces that expression at build time with whatever the build machine
 * had, in server code too, and a baked key would win over the container's.
 * No server-only import here: the browser half below is in the bundle.
 */
type EnvLike = Record<string, string | undefined>;

/**
 * Kong's address from a pre-1.15 compose file, without a trailing slash, or null.
 * @deprecated The legacy Kong path, removed in 2.0 (#631).
 */
export function legacyKongUrl(env: EnvLike = process.env): string | null {
  const url = env.SUPABASE_URL?.trim().replace(/\/+$/, "");
  return url ? url : null;
}

/**
 * The anon key Kong wants as `apikey`, as that compose file passes it; "" when it doesn't.
 * @deprecated The legacy Kong path, removed in 2.0 (#631).
 */
export function legacyKongAnonKey(env: EnvLike = process.env): string {
  return env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
}

/**
 * Whether this server runs behind a pre-1.15 compose file's Kong (no POSTGREST_URL, a SUPABASE_URL).
 * @deprecated The legacy Kong path, removed in 2.0 (#631).
 */
export function behindLegacyKong(env: EnvLike = process.env): boolean {
  return !env.POSTGREST_URL?.trim() && legacyKongUrl(env) !== null;
}

/**
 * What the root layout hands the browser in `window.__ENV`: the key for Kong, or nothing at all.
 * @deprecated The legacy Kong path, removed in 2.0 (#631).
 */
export function legacyKongPageEnv(env: EnvLike = process.env): { NEXT_PUBLIC_SUPABASE_ANON_KEY: string } | null {
  const key = legacyKongAnonKey(env);
  return behindLegacyKong(env) && key ? { NEXT_PUBLIC_SUPABASE_ANON_KEY: key } : null;
}

/**
 * The inline script that sets it, or null. `<` is escaped so no value can
 * close the script element early.
 * @deprecated The legacy Kong path, removed in 2.0 (#631).
 */
export function legacyKongPageScript(env: EnvLike = process.env): string | null {
  const pageEnv = legacyKongPageEnv(env);
  return pageEnv ? `window.__ENV=${JSON.stringify(pageEnv).replace(/</g, "\\u003c")};` : null;
}

/**
 * The line the server logs at start behind a pre-1.15 Kong, or null when it
 * doesn't run behind one. It names the settings, never a value.
 */
export function legacyKongWarning(env: EnvLike = process.env): string | null {
  if (!behindLegacyKong(env)) return null;
  return (
    "[legacy] This server runs behind Kong, from a compose file older than 1.15 " +
    "(SUPABASE_URL is set, POSTGREST_URL is not). It keeps working until 2.0, which " +
    "removes this path: update the compose file before then " +
    '(UPGRADING.md, "1.15 — one container serves everything").'
  );
}

let announced = false;

/** Logs `legacyKongWarning` once per process; true when it did. */
export function announceLegacyKong(
  env: EnvLike = process.env,
  warn: (message: string) => void = (m) => console.warn(m),
): boolean {
  if (announced) return false;
  const line = legacyKongWarning(env);
  if (!line) return false;
  announced = true;
  warn(line);
  return true;
}

declare global {
  interface Window {
    /** Set only behind a pre-1.15 Kong (legacyKongPageEnv), or by a page rendered before 1.18. */
    __ENV?: { NEXT_PUBLIC_SUPABASE_ANON_KEY?: string; NEXT_PUBLIC_SUPABASE_URL?: string };
  }
}

/**
 * @deprecated The legacy Kong path, removed in 2.0 (#631).
 *
 * In the browser: the `apikey` Kong wants, when the page carries one, else
 * null. A page rendered before 1.18 carries it too (a service worker can
 * serve one); sending it there is harmless, since the webapp's /rest/v1 drops
 * an incoming `apikey` (lib/rest-proxy.ts). Its old NEXT_PUBLIC_SUPABASE_URL
 * is never read: the API is the page's own origin.
 */
export function legacyKongBrowserApikey(): string | null {
  if (typeof window === "undefined") return null;
  const key = window.__ENV?.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  return typeof key === "string" && key !== "" ? key : null;
}
