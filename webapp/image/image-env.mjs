/**
 * image-env.mjs: the renamed settings and paths, for every .mjs the images
 * run (tiedenwerk-init, tiedenwerk-transfer, tiedenwerk-scheduled-backup,
 * secrets-store, announce).
 *
 * Settings. Every variable that carried the product's name was KINBOARD_<X>
 * and is TIEDENWERK_<X> now. `env("X")` is TIEDENWERK_X when it is set and
 * not empty, else KINBOARD_X, else undefined: the rule webapp/docker/
 * env-names.sh applies in the shell steps and webapp/src/lib/env.ts in the
 * server. The old names keep working until 2.0, and a container created
 * before the rename (an Unraid template, an updater that carried the old
 * container's settings over) has only them.
 *
 * Paths. compose.yml mounts the config volume at /tiedenwerk and the
 * database volume (read-only, for init) at /tiedenwerk-db; a compose.yml
 * from before the rename, which a household may keep using with the newest
 * image until 2.0, mounts them at /kinboard and /kinboard-db. The image
 * looks at the new path first and takes the old one when only it is there.
 * A variable (TIEDENWERK_CONFIG_ROOT, …) still wins over both, as before.
 */
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const PREFIX = "TIEDENWERK_";
export const LEGACY_PREFIX = "KINBOARD_";

const present = (v) => typeof v === "string" && v !== "";

/**
 * A setting by the part after the prefix: `env("AIO")` reads TIEDENWERK_AIO,
 * then KINBOARD_AIO. Empty counts as unset, as `${X:-…}` does in compose.
 * @param {string} name
 * @param {Record<string, string | undefined>} [source]
 */
export function env(name, source = process.env) {
  if (present(source[PREFIX + name])) return source[PREFIX + name];
  if (present(source[LEGACY_PREFIX + name])) return source[LEGACY_PREFIX + name];
  return undefined;
}

/** Where compose.yml mounts the config volume: the new path, then the one from before the rename. */
export const CONFIG_ROOTS = Object.freeze(["/tiedenwerk", "/kinboard"]);
/** Where compose.yml's init mounts the database volume (read-only), new path first. */
export const DB_MOUNTS = Object.freeze(["/tiedenwerk-db", "/kinboard-db"]);

/** The first of `paths` that exists, or the first (the new name) when none does. */
export function firstPresent(paths, exists = existsSync) {
  return paths.find((p) => exists(p)) ?? paths[0];
}

/**
 * The config volume's mount point: TIEDENWERK_CONFIG_ROOT (or the old name)
 * when set, else /tiedenwerk when it exists, else /kinboard when it exists,
 * else /tiedenwerk.
 */
export function configRoot(source = process.env, exists = existsSync) {
  return env("CONFIG_ROOT", source) || firstPresent(CONFIG_ROOTS, exists);
}

/** The secrets store: TIEDENWERK_SECRETS_DIR (or the old name), else <config root>/secrets. */
export function secretsDir(source = process.env, exists = existsSync) {
  return env("SECRETS_DIR", source) || join(configRoot(source, exists), "secrets");
}

/** The database volume as init sees it: TIEDENWERK_DB_MOUNT (or the old name), else the mount that exists. */
export function dbMount(source = process.env, exists = existsSync) {
  return env("DB_MOUNT", source) || firstPresent(DB_MOUNTS, exists);
}

/** The all-in-one image's build record, new path first (/etc/kinboard-aio/build before the rename). */
export const BUILD_FILES = Object.freeze(["/etc/tiedenwerk-aio/build", "/etc/kinboard-aio/build"]);
export function buildFile(source = process.env, exists = existsSync) {
  return env("AIO_BUILD", source) || firstPresent(BUILD_FILES, exists);
}

/**
 * Whether the module at `url` (its import.meta.url) is the script node was
 * started with. Through realpath on both sides: the old names in the image
 * (/app/kinboard-init.mjs, …) are links to the renamed files, and node
 * resolves a linked main module to its target, so a plain comparison of the
 * two paths would never run main() when started under the old name.
 */
export function isMain(url) {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return realpathSync(arg) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}
