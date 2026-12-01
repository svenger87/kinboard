import { createHmac } from "node:crypto";

/**
 * Server settings under a new name, with the old names still read (RFC-024
 * §4.6, phase 7 step 1), and the product's own prefix renamed on top.
 *
 * `env("KINBOARD_X", "SUPABASE_X")` is the first of those variables that is
 * set and not empty, or undefined. When the value came from an old name, it
 * says so once per process, naming both, and never the value.
 *
 * The rename. Every setting that carried the product's name was `KINBOARD_<X>`
 * and is `TIEDENWERK_<X>` now. Both are read, here and nowhere else: any name
 * given to `env`/`envFrom` that starts with either prefix stands for the pair,
 * `TIEDENWERK_<X>` first, then `KINBOARD_<X>`. So `env("KINBOARD_TAG")` and
 * `env("TIEDENWERK_TAG")` read the same two variables, and code written before
 * the rename needs no change to honour the new name. The old names keep
 * working until 2.0 (the old image name keeps receiving updates until then
 * too, so both share the one date); an install that uses one is told once, in
 * the server log, which name to use instead. Nobody's `.env` is rewritten for
 * them (`./start.sh migrate-env` does it on request). The shell scripts and
 * the images' entrypoints apply the same rule (webapp/docker/env-names.sh),
 * so a value set under either name reaches this process under both.
 *
 * Server-only, and never inlined: the name is looked up when the function
 * runs, so Next has no `process.env.NAME` expression to replace at build time
 * with whatever the build machine had (the trap lib/db/legacy-kong.ts documents).
 * `node:crypto` keeps it out of any browser bundle; the guard spec
 * (e2e/env-helper.spec.ts) checks that no client component imports it, and
 * e2e/env-rename.spec.ts that nothing reads `process.env.KINBOARD_*` directly.
 *
 * An empty value counts as unset, the same as `${VAR:-default}` in compose
 * and the shell scripts: compose passes an unset variable on as "".
 */
export const ENV_PREFIX = "TIEDENWERK_";
export const LEGACY_ENV_PREFIX = "KINBOARD_";

type EnvLike = Record<string, string | undefined>;
type Warn = (message: string) => void;

const present = (v: string | undefined): v is string => typeof v === "string" && v !== "";

/**
 * The settings a household sets itself, by the part after the prefix: the
 * same list as TW_ENV_USER_KEYS in webapp/docker/env-names.sh (held to it by
 * e2e/env-rename.spec.ts). Only these are announced when the old name is the
 * one in use. The rest are the images' own wiring (KINBOARD_AIO,
 * KINBOARD_SCHEDULER, KINBOARD_DATA, …), which the images and older
 * updaters set and read under the old name until 2.0: announcing them told
 * every household to rename settings it never wrote.
 */
export const USER_ENV_KEYS: ReadonlySet<string> = new Set([
  "TAG", "PROJECT_DIR", "DEMO_FAMILY_CODE", "BACKUP_DIR", "IMAGE_SEARCH", "PRESENCE_TOKEN",
  "URL", "DIR", "REPOSITORY", "IMAGE", "UPDATER_IMAGE", "POSTGRES_IMAGE", "POSTGRES_TAG",
  "WEBHOOK_IMAGE", "WEBHOOK_TAG", "DB_DIR", "STORAGE_DIR", "CONFIG_DIR",
  "POSTGRES_PASSWORD", "JWT_SECRET", "CRON_SECRET", "PRESENCE_SENSOR_TOKEN",
  "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "ANON_KEY", "SERVICE_ROLE_KEY", "UPDATE_TICK",
  "TICK_INTERVAL", "HEALTH_TIMEOUT", "HEALTH_POLL", "SMOKE_TIMEOUT", "REGISTRY_TIMEOUT",
  "INSECURE_REGISTRIES", "LOG_MAX", "AIO_CONTAINER", "PG_UPGRADE", "PG_UPGRADE_TIMEOUT",
  "PG_ROLLBACK", "PG_ROLLBACK_WINDOW", "BACKUP_SCHEDULE", "BACKUP_TIME", "BACKUP_DAY",
  "BACKUP_KEEP", "BACKUP_PATH",
]);

const announced = new Set<string>();

/** The line logged the first time an old name is the one in use. */
export function legacyEnvWarning(name: string): string {
  return (
    `[env] ${LEGACY_ENV_PREFIX}${name} is the old name for ${ENV_PREFIX}${name}. ` +
    `It keeps working until 2.0; rename it in your .env or compose file when convenient.`
  );
}

/**
 * The part after the product's prefix, or null for a name without one:
 * `renamed("KINBOARD_TAG")` and `renamed("TIEDENWERK_TAG")` are both "TAG".
 */
export function renamed(name: string): string | null {
  if (name.startsWith(ENV_PREFIX)) return name.slice(ENV_PREFIX.length) || null;
  if (name.startsWith(LEGACY_ENV_PREFIX)) return name.slice(LEGACY_ENV_PREFIX.length) || null;
  return null;
}

/** The names actually read for `names`, in order: each prefixed one as its pair. */
export function expandEnvNames(names: readonly string[]): string[] {
  const out: string[] = [];
  for (const name of names) {
    const rest = renamed(name);
    for (const n of rest ? [ENV_PREFIX + rest, LEGACY_ENV_PREFIX + rest] : [name]) {
      if (!out.includes(n)) out.push(n);
    }
  }
  return out;
}

export function env(newName: string, ...oldNames: string[]): string | undefined {
  return envFrom(process.env, newName, ...oldNames);
}

/** `env`, over a given environment (for tests and callers that pass one in). */
export function envFrom(source: EnvLike, newName: string, ...oldNames: string[]): string | undefined {
  return pick(source, newName, oldNames, (m) => console.info(m));
}

function pick(source: EnvLike, newName: string, oldNames: string[], say: Warn): string | undefined {
  const rest = renamed(newName);
  for (const name of expandEnvNames([newName, ...oldNames])) {
    const value = source[name];
    if (!present(value)) continue;
    if (rest && name === LEGACY_ENV_PREFIX + rest) {
      // The rename's own fallback: the old prefix of the name asked for.
      const note = `rename>${rest}`;
      if (USER_ENV_KEYS.has(rest) && !announced.has(note)) {
        announced.add(note);
        say(legacyEnvWarning(rest));
      }
    } else if (name !== newName && name !== (rest ? ENV_PREFIX + rest : newName)) {
      const note = `${name}>${newName}`;
      if (!announced.has(note)) {
        announced.add(note);
        say(`[env] ${newName} is not set; using ${name}, its older name. Both keep working.`);
      }
    }
    return value;
  }
  return undefined;
}

/**
 * `envFrom` over any object of settings, typed or not: the AioEnv-style
 * interfaces the libraries take for their tests have no index signature.
 */
export function envOf(source: object, newName: string, ...oldNames: string[]): string | undefined {
  return envFrom(source as EnvLike, newName, ...oldNames);
}

/**
 * `TIEDENWERK_<name>`, else `KINBOARD_<name>`, else undefined, warning once per
 * old name through `warn`. `name` is the part after the prefix:
 * `envVar("DEMO_FAMILY_CODE")`. The same as `env("TIEDENWERK_" + name)`.
 */
export function envVar(
  name: string,
  source: EnvLike = process.env,
  warn: Warn = (m) => console.warn(m),
): string | undefined {
  return pick(source, ENV_PREFIX + name, [], warn);
}

/** For tests: forget which old names were already announced. */
export function forgetEnvNotices(): void {
  announced.clear();
}

/** The same, under the name the rename's specs use. */
export const resetLegacyEnvWarnings = forgetEnvNotices;

/**
 * The service-role key's names, newest first. `SUPABASE_SERVICE_ROLE_KEY` is
 * what docker-compose.yml (the pre-1.18 file) gives the container from
 * `.env`'s `SERVICE_ROLE_KEY`, and stays read for as long as that file is in
 * use; `SERVICE_ROLE_KEY` is the `.env` name itself.
 */
export const SERVICE_ROLE_KEY_NAMES = ["TIEDENWERK_SERVICE_ROLE_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SERVICE_ROLE_KEY"] as const;

/**
 * The service-role key minted from the JWT secret: HS256 over a fixed payload,
 * no `iat`, no `exp`, so the same secret always gives the same key. Byte for
 * byte what image/secrets-store.mjs `deriveKey("service_role", …)` makes at
 * container start (RFC-023 §4.1); e2e/env-helper.spec.ts holds the two equal.
 */
export function deriveServiceRoleKey(secret: string): string {
  const b64 = (s: string) => Buffer.from(s).toString("base64url");
  const input = `${b64('{"alg":"HS256","typ":"JWT"}')}.${b64('{"role":"service_role","iss":"kinboard"}')}`;
  return `${input}.${createHmac("sha256", secret).update(input).digest("base64url")}`;
}

/**
 * The key server code reaches PostgREST with, bypassing row-level security.
 * In order: `TIEDENWERK_SERVICE_ROLE_KEY`, `KINBOARD_SERVICE_ROLE_KEY`; `SUPABASE_SERVICE_ROLE_KEY`, then
 * `SERVICE_ROLE_KEY`; otherwise derived from `JWT_SECRET` (or
 * `PGRST_JWT_SECRET`, as lib/family-jwt.ts reads it). In the container the
 * entrypoint has already settled this and set the new name; the fallbacks
 * here are for `next dev` and the test runner.
 *
 * The only place in the app that reads the key's variables. It never leaves
 * the server: /rest/v1 refuses it from outside (lib/rest-proxy.ts).
 */
export function serviceRoleKey(source: EnvLike = process.env): string {
  const named = envFrom(source, ...SERVICE_ROLE_KEY_NAMES);
  if (named) return named;
  const secret = source.JWT_SECRET || source.PGRST_JWT_SECRET;
  if (present(secret)) return deriveServiceRoleKey(secret);
  throw new Error("TIEDENWERK_SERVICE_ROLE_KEY (or the old KINBOARD_SERVICE_ROLE_KEY) is not set, and there is no JWT_SECRET to derive it from");
}
