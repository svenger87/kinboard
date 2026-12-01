import { test, expect } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import {
  COMPOSE_REVISIONS,
  LATEST_COMPOSE_REVISION,
  REQUIRED_COMPOSE_REVISION,
  composeRevisionStatus,
  parseComposeRevision,
  type ComposeRevision,
} from "../src/lib/compose-revision";

/** Imported dynamically: Playwright's require hook mangles a statically imported .mjs (see secrets-store.spec.ts). */
interface ReleaseModule {
  releaseCompose(text: string, o: { tag: string; image: string; updaterImage?: string; repo?: string }): { text: string; channel: string; revision: number };
}
const releaseModule: Promise<ReleaseModule> = import("../../scripts/release-compose.mjs");

/**
 * The one-file compose.yml at the repository root (RFC-023 §4.6), the file
 * every new install will run:
 *
 *   - it pastes into the Compose UIs of §4.6 (OMV, Portainer, Unraid's
 *     Compose Manager, Dockge, CasaOS) and starts with no .env and no repo;
 *   - it is wired the way the RFC says (secrets store, one-shots, conditions);
 *   - its image names come from docker.yml, and its shared services match the
 *     legacy file's (§10: two files to keep in step);
 *   - KINBOARD_COMPOSE_REVISION and the Settings notice;
 *   - the release asset made from it.
 *
 * Each lint is also run against a broken copy, which must fail it.
 */

const WEBAPP = join(__dirname, "..");
const REPO = join(WEBAPP, "..");
const read = (p: string) => readFileSync(join(REPO, p), "utf8");
const COMPOSE = read("compose.yml");
const LEGACY = read("webapp/docker/docker-compose.yml");

type Service = Record<string, any>;
type ComposeFile = { services: Record<string, Service>; volumes?: Record<string, any>; networks?: Record<string, any>; [k: string]: unknown };

const load = (text: string) => yaml.load(text) as ComposeFile;

/** The opt-in updater (RFC-023 §4.11.3): its service, its profile, and the one host path it may mount. */
const UPDATER_SERVICE = "updater";
const UPDATER_PROFILE = "autoupdate";
const SOCKET = "/var/run/docker.sock:/var/run/docker.sock";

/**
 * The optional variables compose.yml may use: §4.6's table, plus the image's
 * name for a mirror, PUID/PGID for NAS folders (RFC-024 §6.3) and the
 * operator family. The secrets of an install moving to this file (§5.2) are
 * KINBOARD_-prefixed: OMV and Dockge hand every stack a shared global.env,
 * where another app's POSTGRES_PASSWORD would otherwise become Tiedenwerk's.
 */
const SECRET_VARIABLES = [
  "POSTGRES_PASSWORD", "JWT_SECRET", "CRON_SECRET", "PRESENCE_SENSOR_TOKEN",
  "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "ANON_KEY", "SERVICE_ROLE_KEY",
];
const ALLOWED_VARIABLES = new Set([
  "WEBAPP_PORT", "TZ", "KINBOARD_TAG", "KINBOARD_IMAGE", "KINBOARD_UPDATER_IMAGE",
  "KINBOARD_DB_DIR", "KINBOARD_STORAGE_DIR", "KINBOARD_CONFIG_DIR",
  "SITE_URL", "WEBRTC_LAN_IP", "PUID", "PGID", "INSTANCE_ADMIN_FAMILY_ID",
  "LEGACY_DB_DIR", "LEGACY_STORAGE_DIR", "LEGACY_CONFIG_DIR",
  ...SECRET_VARIABLES.map((v) => `KINBOARD_${v}`),
]);
const DIR_VARIABLES: Record<string, string> = {
  KINBOARD_DB_DIR: "tiedenwerk-db",
  KINBOARD_STORAGE_DIR: "tiedenwerk-storage",
  KINBOARD_CONFIG_DIR: "tiedenwerk-config",
  // The volumes from before the rename, mounted under /tiedenwerk-legacy/ for
  // the one-time move (until 2.0); read here as LEGACY_<X> (below).
  LEGACY_DB_DIR: "kinboard-db",
  LEGACY_STORAGE_DIR: "kinboard-storage",
  LEGACY_CONFIG_DIR: "kinboard-config",
};
/** Where compose.yml mounts the old volumes; nothing else may be mounted there. */
const LEGACY_ROOT = "/tiedenwerk-legacy/";

/**
 * What every UI in §4.6 can run: the problems in a compose file, or none.
 *
 * - `${VAR:-default}` only, so nothing needs a .env: no bare `$VAR` or
 *   `${VAR}` (CasaOS and an empty Portainer form leave those empty) and no
 *   `${VAR:?}` (which refuses to start without one);
 * - no file next to it: no build, env_file, extends, include, configs or
 *   secrets from files, no relative or literal host path (Portainer CE puts
 *   `./data` inside its own volume, Unraid on the flash drive);
 * - volumes are named, with a fixed name, so a stack renamed in a UI keeps
 *   its data; a folder is one KINBOARD_*_DIR away;
 * - no Docker socket, no published database port, no fixed subnet.
 *
 * One service is the exception, and only opt-in (RFC-023 §4.11.3, §6.6): the
 * automatic updater, under the `autoupdate` profile and no other, may mount
 * the Docker socket. Without COMPOSE_PROFILES=autoupdate it never starts.
 */
function pasteProblems(input: string): string[] {
  const problems: string[] = [];
  // The rename: every variable is read as `${TIEDENWERK_X:-${KINBOARD_X:-d}}`,
  // the new name first and the old one for installs made before it (until
  // 2.0). Exactly that pair, and nothing else nested, is accepted; the rules
  // below then look at the old name, as they always have. (Compose 2.3 and
  // later read it; the listings get the new name alone, see
  // scripts/stores/lib/sources.mjs.)
  // The old volumes' mounts read the old folder variable alone,
  // `${KINBOARD_X_DIR:-kinboard-x}`, under /tiedenwerk-legacy/: a folder set
  // under the old name is that folder twice (nothing to move), and setting
  // only the new name moves the old volume's data into it. Read here as
  // LEGACY_X_DIR, so the rules below tell them from the new ones.
  const unlegacy = input.replace(/\$\{KINBOARD_([A-Z0-9_]+_DIR):-([^}$]*)\}(:\/tiedenwerk-legacy\/[^\s]*)/g, (_all, a: string, d: string, target: string) => `\${LEGACY_${a}:-${d}}${target}`);
  const text = unlegacy.replace(/\$\{TIEDENWERK_([A-Z0-9_]+):-\$\{KINBOARD_([A-Z0-9_]+):-([^}$]*)\}\}/g, (all, a: string, b: string, d: string) => {
    if (a !== b) problems.push(`${all}: the new and the old name differ`);
    return `\${KINBOARD_${b}:-${d}}`;
  });
  for (const m of text.matchAll(/\$\{(TIEDENWERK_[A-Z0-9_]+)\b/g)) problems.push(`\${${m[1]}}: the new name without its old one as fallback`);
  const raw = text.replace(/\$\$/g, ""); // `$$` is a literal dollar for the container
  for (const m of raw.matchAll(/\$\{([^}]*)\}/g)) {
    const v = /^([A-Z_][A-Z0-9_]*):-[^}$]*$/.exec(m[1]);
    if (!v) problems.push(`\${${m[1]}}: only \${VAR:-default} works without a .env`);
    else if (!ALLOWED_VARIABLES.has(v[1])) problems.push(`\${${v[1]}}: not one of the file's optional variables`);
  }
  for (const m of raw.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)) problems.push(`$${m[1]}: a bare variable is empty without a .env`);

  let doc: ComposeFile;
  try {
    doc = load(text);
  } catch (err) {
    return [...problems, `not YAML: ${(err as Error).message}`];
  }
  for (const key of ["version", "include", "secrets", "configs", "env_file"]) {
    if (key in doc) problems.push(`top-level ${key}: not in a pasted file`);
  }
  const declared = doc.volumes ?? {};
  for (const [name, v] of Object.entries(declared)) {
    if (!v || v.name !== name) problems.push(`volume ${name}: needs name: ${name}, or a renamed stack starts empty`);
    if (v?.external) problems.push(`volume ${name}: external volumes don't exist on a new install`);
  }
  for (const [nname, n] of Object.entries(doc.networks ?? {})) {
    if (n?.ipam) problems.push(`network ${nname}: a fixed subnet collides with other projects`);
  }
  for (const [sname, svc] of Object.entries(doc.services ?? {})) {
    const optIn = sname === UPDATER_SERVICE && JSON.stringify(svc.profiles) === JSON.stringify([UPDATER_PROFILE]);
    for (const key of ["build", "env_file", "extends", "profiles", "privileged"]) {
      if (key === "profiles" && optIn) continue;
      if (key in svc) problems.push(`${sname}: ${key} is not for the pasted file`);
    }
    if (!/^tiedenwerk-[a-z0-9-]+$/.test(String(svc.container_name ?? ""))) {
      problems.push(`${sname}: needs a fixed container_name tiedenwerk-*`);
    }
    for (const vol of svc.volumes ?? []) {
      if (typeof vol !== "string") {
        problems.push(`${sname}: long-syntax volume; keep the short form the UIs show`);
        continue;
      }
      const source = vol.split(":")[0];
      const src = /^\$\{([A-Z_]+):-([^}]*)\}/.exec(vol);
      if (vol === SOCKET && optIn) continue;
      if (src) {
        if (DIR_VARIABLES[src[1]] !== src[2]) problems.push(`${sname}: ${src[1]} must default to the volume ${DIR_VARIABLES[src[1]] ?? "?"}`);
        if (src[1].startsWith("LEGACY_") !== vol.slice(src[0].length + 1).startsWith(LEGACY_ROOT)) problems.push(`${sname}: ${vol}: an old volume belongs under ${LEGACY_ROOT}, and only there`);
        if (!(src[2] in declared)) problems.push(`${sname}: ${src[2]} is not a declared volume`);
      } else if (!(source in declared)) {
        problems.push(`${sname}: ${vol}: a host path or an undeclared volume`);
      }
      if (vol.includes("docker.sock")) problems.push(`${sname}: the Docker socket is not in the default stack`);
    }
    if (sname === "db" && svc.ports) problems.push("db: no published port; nothing outside the stack needs it");
  }
  return problems;
}

test.describe("compose.yml pastes into every Compose UI (RFC-023 §4.6)", () => {
  test("the file passes", () => {
    expect(pasteProblems(COMPOSE)).toEqual([]);
  });

  // Red: each rule against a copy broken on purpose.
  const broken: [string, (s: string) => string, RegExp][] = [
    ["a bare ${VAR}", (s) => s.replace("${TZ:-Europe/Berlin}", "${TZ}"), /\$\{TZ\}: only/],
    ["a required ${VAR:?}", (s) => s.replace("${WEBAPP_PORT:-3001}", "${WEBAPP_PORT:?set it}"), /WEBAPP_PORT:\?set it/],
    ["a bare $VAR", (s) => s.replace("TZ: ${TZ:-Europe/Berlin}", "TZ: $TZ"), /\$TZ: a bare/],
    ["an unknown variable", (s) => s.replace("${SITE_URL:-}", "${DOMAIN:-}"), /DOMAIN\}: not one/],
    ["a secret under a name another stack shares", (s) => s.replace("${TIEDENWERK_JWT_SECRET:-${KINBOARD_JWT_SECRET:-}}", "${JWT_SECRET:-}"), /JWT_SECRET\}: not one/],
    ["env_file", (s) => s.replace("  webapp:\n", "  webapp:\n    env_file: .env\n"), /webapp: env_file/],
    ["build", (s) => s.replace("  webapp:\n", "  webapp:\n    build: ./webapp\n"), /webapp: build/],
    ["a relative bind mount", (s) => s.replace("${TIEDENWERK_STORAGE_DIR:-${KINBOARD_STORAGE_DIR:-tiedenwerk-storage}}:/var/lib/storage", "./data/storage:/var/lib/storage"), /\.\/data\/storage.*host path/],
    ["the Docker socket", (s) => s.replace("      - ${TIEDENWERK_STORAGE_DIR:-${KINBOARD_STORAGE_DIR:-tiedenwerk-storage}}:/var/lib/storage\n", "      - ${TIEDENWERK_STORAGE_DIR:-${KINBOARD_STORAGE_DIR:-tiedenwerk-storage}}:/var/lib/storage\n      - /var/run/docker.sock:/var/run/docker.sock:ro\n"), /docker\.sock/],
    ["a volume without a fixed name", (s) => s.replace("    name: tiedenwerk-storage\n", ""), /tiedenwerk-storage: needs name/],
    ["an old volume without its fixed name", (s) => s.replace("    name: kinboard-storage\n", ""), /kinboard-storage: needs name/],
    ["a container still called kinboard-*", (s) => s.replace("container_name: tiedenwerk-rest", "container_name: kinboard-rest"), /rest: needs a fixed container_name tiedenwerk-\*/],
    ["an old volume mounted where the new one goes", (s) => s.replace("${KINBOARD_STORAGE_DIR:-kinboard-storage}:/tiedenwerk-legacy/storage", "${KINBOARD_STORAGE_DIR:-kinboard-storage}:/var/lib/storage/old"), /KINBOARD_STORAGE_DIR must default to the volume tiedenwerk-storage/],
    ["an old volume falling back to the new folder (data in the old volume would be ignored)", (s) => s.replace("${KINBOARD_DB_DIR:-kinboard-db}:/tiedenwerk-legacy/db\n", "${KINBOARD_DB_DIR:-${TIEDENWERK_DB_DIR:-kinboard-db}}:/tiedenwerk-legacy/db\n"), /only \$\{VAR:-default\} works|not one of the file's optional variables/],
    ["the new volume under the old volumes' folder", (s) => s.replace("${TIEDENWERK_STORAGE_DIR:-${KINBOARD_STORAGE_DIR:-tiedenwerk-storage}}:/var/lib/storage", "${TIEDENWERK_STORAGE_DIR:-${KINBOARD_STORAGE_DIR:-tiedenwerk-storage}}:/tiedenwerk-legacy/x"), /an old volume belongs under/],
    ["an old volume defaulting to the new one", (s) => s.replace("${KINBOARD_DB_DIR:-kinboard-db}:/tiedenwerk-legacy/db\n", "${KINBOARD_DB_DIR:-tiedenwerk-db}:/tiedenwerk-legacy/db\n"), /LEGACY_DB_DIR must default to the volume kinboard-db/],
    ["a published database port", (s) => s.replace("    container_name: tiedenwerk-db\n", "    container_name: tiedenwerk-db\n    ports: [\"5432:5432\"]\n"), /db: no published port/],
    ["a fixed subnet", (s) => s.replace("  tiedenwerk: {}", "  tiedenwerk:\n    ipam:\n      config:\n        - subnet: 10.200.0.0/24"), /fixed subnet/],
    ["a folder variable defaulting to a path", (s) => s.replace("${TIEDENWERK_DB_DIR:-${KINBOARD_DB_DIR:-tiedenwerk-db}}:/var/lib", "${TIEDENWERK_DB_DIR:-${KINBOARD_DB_DIR:-./db}}:/var/lib"), /KINBOARD_DB_DIR must default/],
    ["a profile", (s) => s.replace("  go2rtc:\n", "  go2rtc:\n    profiles: [cameras]\n"), /go2rtc: profiles/],
    ["the socket on a default service, beside the updater's", (s) => s.replace("      - ${TIEDENWERK_STORAGE_DIR:-${KINBOARD_STORAGE_DIR:-tiedenwerk-storage}}:/var/lib/storage\n", `      - \${TIEDENWERK_STORAGE_DIR:-\${KINBOARD_STORAGE_DIR:-kinboard-storage}}:/var/lib/storage\n      - ${SOCKET}\n`), /webapp: .*docker\.sock/],
    ["the updater without its profile (it would start by default, with the socket)", (s) => s.replace('    profiles: ["autoupdate"]\n', ""), /updater: .*docker\.sock/],
    ["the updater under another profile", (s) => s.replace('profiles: ["autoupdate"]', 'profiles: ["autoupdate", "debug"]'), /updater: profiles/],
  ];
  for (const [what, breakIt, expected] of broken) {
    test(`red: ${what}`, () => {
      const copy = breakIt(COMPOSE);
      expect(copy, "the breakage applied").not.toBe(COMPOSE);
      expect(pasteProblems(copy).join("\n")).toMatch(expected);
    });
  }

  const docker = spawnSync("docker", ["compose", "version"], { encoding: "utf8" }).status === 0;
  test("docker compose reads it with no .env, no variables and no other file", () => {
    test.skip(!docker, "no docker compose here");
    const dir = mkdtempSync(join(tmpdir(), "compose-paste-"));
    try {
      const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH, HOME: process.env.HOME };
      // As a file in an empty folder, and as a paste on stdin (Portainer's web editor).
      writeFileSync(join(dir, "compose.yml"), COMPOSE);
      const images = execFileSync("docker", ["compose", "config", "--images"], { cwd: dir, env, encoding: "utf8" });
      expect(images.trim().split("\n").sort(), "no updater without the profile").toEqual([
        "alexxit/go2rtc:1.9.14", "ghcr.io/svenger87/tiedenwerk:latest", "ghcr.io/svenger87/tiedenwerk:latest",
        "ghcr.io/svenger87/tiedenwerk:latest", "postgrest/postgrest:v14.16", "supabase/postgres:15.14.1.159",
      ]);
      // The profile, as RFC-023 §4.11.3 turns it on: COMPOSE_PROFILES from the environment (or .env).
      const withUpdater = execFileSync("docker", ["compose", "config", "--services"], {
        cwd: dir, env: { ...env, COMPOSE_PROFILES: "autoupdate" }, encoding: "utf8",
      });
      expect(withUpdater.trim().split("\n")).toContain("updater");
      writeFileSync(join(dir, ".env"), "COMPOSE_PROFILES=autoupdate\n");
      expect(execFileSync("docker", ["compose", "config", "--services"], { cwd: dir, env, encoding: "utf8" })).toContain("updater");
      rmSync(join(dir, ".env"));
      rmSync(join(dir, "compose.yml"));
      const json = execFileSync("docker", ["compose", "-p", "someproject", "-f", "-", "config", "--format", "json"], {
        cwd: dir, env, input: COMPOSE, encoding: "utf8",
      });
      const cfg = JSON.parse(json);
      expect(cfg.services.webapp.ports[0]).toMatchObject({ target: 3000, published: "3001" });
      expect(cfg.volumes["tiedenwerk-db"].name, "the volume keeps its name under any project").toBe("tiedenwerk-db");
      expect(cfg.volumes["kinboard-db"].name, "the old one too, so the move finds it under any project").toBe("kinboard-db");
      // An absolute folder turns a volume into a bind, and nothing else changes.
      const bound = JSON.parse(execFileSync("docker", ["compose", "-f", "-", "config", "--format", "json"], {
        cwd: dir, env: { ...env, KINBOARD_DB_DIR: "/srv/kinboard/db" }, input: COMPOSE, encoding: "utf8",
      }));
      expect(bound.services.db.volumes[0]).toMatchObject({ type: "bind", source: "/srv/kinboard/db", target: "/var/lib/postgresql/data" });
      // The old name for a folder is that folder under both mounts (the move then skips it).
      const legacyOf = (c: any) => c.services.db.volumes.find((v: any) => v.target === "/tiedenwerk-legacy/db");
      expect(legacyOf(bound)).toMatchObject({ type: "bind", source: "/srv/kinboard/db" });
      // The new name alone: the old volume is still looked at, so its data moves into the folder.
      const boundNew = JSON.parse(execFileSync("docker", ["compose", "-f", "-", "config", "--format", "json"], {
        cwd: dir, env: { ...env, TIEDENWERK_DB_DIR: "/srv/tiedenwerk/db" }, input: COMPOSE, encoding: "utf8",
      }));
      expect(boundNew.services.db.volumes[0]).toMatchObject({ type: "bind", source: "/srv/tiedenwerk/db" });
      expect(legacyOf(boundNew)).toMatchObject({ type: "volume", source: "kinboard-db" });
      // Both set: the old folder is moved into the new one.
      const both = JSON.parse(execFileSync("docker", ["compose", "-f", "-", "config", "--format", "json"], {
        cwd: dir, env: { ...env, TIEDENWERK_DB_DIR: "/srv/new", KINBOARD_DB_DIR: "/srv/old" }, input: COMPOSE, encoding: "utf8",
      }));
      expect([both.services.db.volumes[0].source, legacyOf(both).source]).toEqual(["/srv/new", "/srv/old"]);
      // Neither: the two named volumes.
      expect([cfg.services.db.volumes[0].source, legacyOf(cfg).source]).toEqual(["tiedenwerk-db", "kinboard-db"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test.describe("before 1.18 is released", () => {
  // Remove this test with the pre-release line (RELEASE.md, pre-release checklist).
  test("the file says it needs 1.18, on one line the release can drop", () => {
    const lines = COMPOSE.split("\n").filter((l) => l.startsWith("# PRE-RELEASE:"));
    expect(lines).toEqual(["# PRE-RELEASE: needs Tiedenwerk 1.18 or newer, the release that introduces this file. Until 1.18 is out, install with the README's instructions."]);
  });
});

test.describe("compose.yml is wired as the RFC says", () => {
  const doc = load(COMPOSE);
  const s = doc.services;

  test("the services, and nothing in the default stack that needs a socket", () => {
    const byDefault = Object.fromEntries(Object.entries(s).filter(([, svc]) => !svc.profiles));
    expect(Object.keys(byDefault).sort()).toEqual(["db", "db-init", "go2rtc", "init", "rest", "webapp"]);
    // The parsed file, not its comments (which say there is no ofelia).
    expect(JSON.stringify({ ...doc, services: byDefault })).not.toMatch(/ofelia|docker\.sock/);
  });

  test("the updater: opt-in under the autoupdate profile, the one service with the socket (§4.11.3, §6.6)", () => {
    const u = s.updater;
    expect(u.profiles).toEqual(["autoupdate"]);
    expect(u.container_name).toBe("tiedenwerk-updater");
    // After init, which fills the config volume it logs into (and moves the old one there first).
    expect(u.depends_on).toEqual({ init: { condition: "service_completed_successfully" } });
    expect(u.entrypoint).toEqual(["kinboard-updater"]);
    // In the service, not only in the entrypoint: `docker exec` doesn't inherit what that exports.
    expect(u.environment.KINBOARD_UPDATER).toBe("1");
    expect(u.restart).toBe("unless-stopped");
    expect(u.volumes).toEqual([SOCKET, "${TIEDENWERK_CONFIG_DIR:-${KINBOARD_CONFIG_DIR:-tiedenwerk-config}}:/kinboard"]);
    expect(u.ports, "no port: it takes no requests").toBeUndefined();
    expect(u.privileged).toBeUndefined();
    const withSocket = Object.entries(s).filter(([, svc]) => JSON.stringify(svc.volumes ?? []).includes("docker.sock"));
    expect(withSocket.map(([n]) => n)).toEqual(["updater"]);
  });

  test("startup order: init -> db -> db-init -> rest -> webapp", () => {
    expect(s.db.depends_on).toEqual({ init: { condition: "service_completed_successfully" } });
    expect(s["db-init"].depends_on).toEqual({ db: { condition: "service_healthy" } });
    expect(s.rest.depends_on).toEqual({
      db: { condition: "service_healthy" }, "db-init": { condition: "service_completed_successfully" },
    });
    expect(s.webapp.depends_on).toEqual({
      db: { condition: "service_healthy" }, "db-init": { condition: "service_completed_successfully" },
      rest: { condition: "service_started" },
    });
  });

  test("one-shots run once per Up; the rest stays up", () => {
    for (const name of ["init", "db-init"]) {
      expect(s[name].restart, name).toBe("no");
      expect(s[name].healthcheck, `${name}: the image's health check means nothing for a one-shot`).toEqual({ disable: true });
    }
    // init goes through the image's entrypoint to tiedenwerk-init, or says the image is too old.
    expect(s.init.command).toBeUndefined();
    expect(s.init.entrypoint.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(s.init.entrypoint[2]).toContain("if [ -x /usr/local/bin/tiedenwerk-volume-move ] && [ -x /usr/local/bin/tiedenwerk-init ]; then exec /app/webapp-entrypoint.sh tiedenwerk-init; fi;");
    expect(s.init.entrypoint[2]).toMatch(/older than 1\.50 [\s\S]*empty volumes[\s\S]*TIEDENWERK_TAG[\s\S]*exit 1$/);
    expect(s["db-init"].command).toEqual(["tiedenwerk-db-init"]);
    for (const name of ["db", "rest", "webapp", "go2rtc"]) expect(s[name].restart, name).toBe("unless-stopped");
  });

  test("the secrets come from the store: _FILE for the database, @file for PostgREST, nothing in the webapp's environment", () => {
    expect(s.db.environment.POSTGRES_PASSWORD_FILE).toBe("/tiedenwerk/secrets/postgres_password");
    expect(s.db.environment, "both set make the database refuse to start").not.toHaveProperty("POSTGRES_PASSWORD");
    expect(s.rest.environment.PGRST_DB_URI).toBe("@/tiedenwerk/secrets/db_uri");
    expect(s.rest.environment.PGRST_JWT_SECRET).toBe("@/tiedenwerk/secrets/jwt_secret");
    for (const name of ["POSTGRES_PASSWORD", "JWT_SECRET", "CRON_SECRET", "VAPID_PRIVATE_KEY", "PRESENCE_SENSOR_TOKEN"]) {
      expect(s.webapp.environment, `webapp: ${name}`).not.toHaveProperty(name);
      expect(s.init.environment[name], `init: ${name} only from an existing install, under a TIEDENWERK_ name (or its old KINBOARD_ one)`).toBe(`\${TIEDENWERK_${name}:-\${KINBOARD_${name}:-}}`);
    }
  });

  test("the config volume: read-write in init only, read-only elsewhere, absent from go2rtc (§6.1)", () => {
    const mounts = (svc: Service) => (svc.volumes ?? []).filter((v: string) => v.startsWith("${TIEDENWERK_CONFIG_DIR"));
    expect(mounts(s.init)).toEqual(["${TIEDENWERK_CONFIG_DIR:-${KINBOARD_CONFIG_DIR:-tiedenwerk-config}}:/tiedenwerk"]);
    // The old config volume: read-write in init alone, which moves it.
    for (const [name, svc] of Object.entries(s)) {
      const old = (svc.volumes ?? []).filter((v: string) => v.includes("kinboard-config}"));
      expect(old, name).toEqual(name === "init" ? ["${KINBOARD_CONFIG_DIR:-kinboard-config}:/tiedenwerk-legacy/config"] : []);
    }
    // The updater's state and log (updater/), only with the autoupdate profile.
    expect(mounts(s.updater)).toEqual(["${TIEDENWERK_CONFIG_DIR:-${KINBOARD_CONFIG_DIR:-tiedenwerk-config}}:/kinboard"]);
    for (const name of ["db", "db-init", "rest"]) {
      expect(mounts(s[name]), name).toEqual(["${TIEDENWERK_CONFIG_DIR:-${KINBOARD_CONFIG_DIR:-tiedenwerk-config}}:/tiedenwerk:ro"]);
    }
    // The webapp's also at /kinboard, its mount point before the rename,
    // read-only too: where the updater (which still looks there, until 2.0)
    // finds the install's config for its backup and its log's redaction.
    expect(mounts(s.webapp)).toEqual([
      "${TIEDENWERK_CONFIG_DIR:-${KINBOARD_CONFIG_DIR:-tiedenwerk-config}}:/tiedenwerk:ro",
      "${TIEDENWERK_CONFIG_DIR:-${KINBOARD_CONFIG_DIR:-tiedenwerk-config}}:/kinboard:ro",
    ]);
    expect(read("webapp/docker/tiedenwerk-self-update.sh"), "the updater still looks for it there").toContain("mount_source webapp /kinboard");
    expect(s.go2rtc.volumes).toBeUndefined();
    expect(s.init.volumes).toContain("${TIEDENWERK_DB_DIR:-${KINBOARD_DB_DIR:-tiedenwerk-db}}:/tiedenwerk-db:ro");
  });

  test("the webapp schedules its own jobs and declares the file's revision", () => {
    expect(s.webapp.environment.TIEDENWERK_SCHEDULER).toBe("internal");
    expect(s.webapp.environment.TIEDENWERK_COMPOSE_REVISION).toBe(String(LATEST_COMPOSE_REVISION));
    // And under the old name, the same value: the updater reads that one off
    // the running container (until 2.0).
    expect(s.webapp.environment.KINBOARD_COMPOSE_REVISION).toBe(String(LATEST_COMPOSE_REVISION));
    expect(read("webapp/docker/tiedenwerk-self-update.sh")).toContain("KINBOARD_COMPOSE_REVISION");
  });

  test("go2rtc runs on its inline config (§4.3)", () => {
    expect(s.go2rtc.command).toEqual(["go2rtc", "-config", "{webrtc: {candidates: ['$${WEBRTC_LAN_IP:}:8555', 'stun:8555']}}"]);
    expect(s.go2rtc.environment.WEBRTC_LAN_IP).toBe("${WEBRTC_LAN_IP:-}");
  });

  test("the network is called tiedenwerk; the Traefik overlay adds its own to whichever the base file has (§4.9)", () => {
    for (const [name, svc] of Object.entries(s)) expect(svc.networks, name).toEqual(["tiedenwerk"]);
    expect(doc.networks).toEqual({ tiedenwerk: {} });
    const traefik = load(read("webapp/docker/docker-compose.traefik.yml"));
    // Compose merges a service's networks across files: the overlay names
    // only Traefik's, so it fits the git file's `kinboard` and this one's.
    expect(traefik.services.webapp.networks).toEqual(["traefik"]);
    expect(s.webapp.container_name).toBe("tiedenwerk-webapp");
  });

  test("after the move, each database image starts its own way: tiedenwerk-postgres through its guard, supabase/postgres as before", () => {
    // Self-hosting's move to PostgreSQL 17 changes only the db image line. A
    // fixed supabase start skipped the stock image's guard: on an old folder
    // it failed on /etc/postgresql instead of refusing with the reason.
    const launcher = s.db.entrypoint[8] as string;
    const run = (withGuard: "new" | "old" | false) => {
      const bin = mkdtempSync(join(tmpdir(), "db-start-"));
      try {
        writeFileSync(join(bin, "docker-entrypoint.sh"), '#!/bin/sh\necho "SUPABASE $*"\n', { mode: 0o755 });
        if (withGuard === "new") writeFileSync(join(bin, "tiedenwerk-postgres-guard.sh"), '#!/bin/sh\necho "GUARD $*"\n', { mode: 0o755 });
        // A tiedenwerk-postgres image from before the rename has only the old name.
        if (withGuard === "old") writeFileSync(join(bin, "kinboard-postgres-guard.sh"), '#!/bin/sh\necho "OLD GUARD $*"\n', { mode: 0o755 });
        return execFileSync("/bin/sh", ["-c", launcher], { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" }).trim();
      } finally {
        rmSync(bin, { recursive: true, force: true });
      }
    };
    expect(run("new")).toBe("GUARD postgres");
    expect(run("old")).toBe("OLD GUARD postgres");
    // supabase/postgres's own ENTRYPOINT and CMD, exactly.
    expect(run(false)).toBe("SUPABASE postgres -D /etc/postgresql");
    // Compose would otherwise expand a $ in the launcher.
    expect(launcher).not.toContain("$");
  });

  test("the move from the kinboard-* volumes: each where nothing writes the old data, and the image checked first", () => {
    // Every new volume has its old one beside it, in the service that moves it.
    // init writable on the old database too: its check for a running PostgreSQL sets the lock file's access time.
    expect(s.init.volumes).toContain("${KINBOARD_DB_DIR:-kinboard-db}:/tiedenwerk-legacy/db");
    expect(s.db.volumes).toContain("${KINBOARD_DB_DIR:-kinboard-db}:/tiedenwerk-legacy/db");
    expect(s.webapp.volumes).toContain("${KINBOARD_STORAGE_DIR:-kinboard-storage}:/tiedenwerk-legacy/storage");
    for (const name of ["db-init", "rest", "go2rtc", "updater"]) {
      expect(JSON.stringify(s[name].volumes ?? []), name).not.toContain("tiedenwerk-legacy");
    }
    // The database: the move first (from the config volume, where init put
    // it), then the image's own start (the next test).
    expect(s.db.entrypoint.slice(0, 9)).toEqual(["sh", "/tiedenwerk/bin/tiedenwerk-volume-move", "db", "/var/lib/postgresql/data", "/tiedenwerk-legacy/db", "--", "sh", "-c", s.db.entrypoint[8]]);
    expect(s.db.entrypoint).toHaveLength(9);
    expect(s.db.command).toEqual([]);
    // A copy can take a while: no "unhealthy" while it runs.
    expect(s.db.healthcheck.start_period).toBe("20m");
    expect(s.db.stop_grace_period).toBe("60s");
    for (const v of ["kinboard-db", "kinboard-storage", "kinboard-config", "tiedenwerk-db", "tiedenwerk-storage", "tiedenwerk-config"]) {
      expect(doc.volumes?.[v], v).toEqual({ name: v });
    }
    const entry = readFileSync(join(WEBAPP, "image/webapp-entrypoint.sh"), "utf8");
    // init: the check for a running database first, then the config, then the script into the config volume for db.
    const init = entry.slice(entry.indexOf("  tiedenwerk-init | kinboard-init)"), entry.indexOf(";;", entry.indexOf("  tiedenwerk-init | kinboard-init)")));
    expect(init.indexOf('db-precheck')).toBeGreaterThan(0);
    expect(init.indexOf('db-precheck')).toBeLessThan(init.indexOf('sh "$VOLUME_MOVE" config'));
    expect(init.indexOf('sh "$VOLUME_MOVE" config')).toBeLessThan(init.indexOf("tiedenwerk-volume-move.tmp"));
    expect(entry).toContain('mv -f "$bin_dir/.tiedenwerk-volume-move.tmp" "$bin_dir/tiedenwerk-volume-move"');
    // webapp: the files, before anything touches them.
    expect(entry.indexOf('sh "$VOLUME_MOVE" storage /var/lib/storage')).toBeLessThan(entry.indexOf("node /app/secrets-store.mjs"));
    expect(readFileSync(join(WEBAPP, "image/Dockerfile"), "utf8")).toContain("COPY image/tiedenwerk-volume-move.sh /usr/local/bin/tiedenwerk-volume-move");
  });
});

test.describe("image names from one place, and the legacy file in step", () => {
  const doc = load(COMPOSE);
  const legacy = load(LEGACY);
  const workflow = yaml.load(read(".github/workflows/docker.yml")) as { env: Record<string, string> };

  test("the Tiedenwerk image is named once, as docker.yml publishes it; the updater's too", () => {
    const anchors = COMPOSE.match(/ghcr\.io\/[^}:\s]+/g) ?? [];
    expect(anchors, "one place in the file for each").toHaveLength(2);
    // The owner docker.yml takes from GitHub, as the app's own version check names the repository.
    const owner = /const REPO = "([^/"]+)\/(?:kinboard|tiedenwerk)"/.exec(read("webapp/src/app/api/version-check/route.ts"))?.[1];
    const published = `${workflow.env.REGISTRY}/${workflow.env.IMAGE_NAME.replace("${{ github.repository_owner }}", owner ?? "?")}`;
    const updater = `${workflow.env.REGISTRY}/${workflow.env.UPDATER_IMAGE_NAME.replace("${{ github.repository_owner }}", owner ?? "?")}`;
    expect(anchors[0]).toBe(published);
    expect(anchors[1]).toBe(updater);
    expect(doc.services.updater.image).toBe(`\${TIEDENWERK_UPDATER_IMAGE:-\${KINBOARD_UPDATER_IMAGE:-${updater}}}:\${TIEDENWERK_TAG:-\${KINBOARD_TAG:-latest}}`);
    for (const name of ["init", "db-init", "webapp"]) {
      expect(doc.services[name].image, name).toBe(`\${TIEDENWERK_IMAGE:-\${KINBOARD_IMAGE:-${published}}}:\${TIEDENWERK_TAG:-\${KINBOARD_TAG:-latest}}`);
    }
    expect(legacy.services.webapp.image, "the legacy file's image").toBe(`${published}:\${TIEDENWERK_TAG:-\${KINBOARD_TAG:-latest}}`);
  });

  test("db, rest and go2rtc run the same images as the legacy file", () => {
    for (const name of ["db", "rest", "go2rtc"]) {
      expect(doc.services[name].image, name).toBe(legacy.services[name].image);
    }
  });

  test("the same health checks and log limits as the legacy file", () => {
    // Apart from the start period: compose.yml's database may first be moved.
    const { start_period: _sp, ...dbCheck } = doc.services.db.healthcheck;
    expect(dbCheck).toEqual(legacy.services.db.healthcheck);
    expect(doc.services.webapp.healthcheck).toEqual(legacy.services.webapp.healthcheck);
    for (const name of Object.keys(doc.services)) expect(doc.services[name].logging, name).toEqual(legacy.services.db.logging);
  });

  test("PostgREST is configured alike, apart from where its secrets come from", () => {
    const env = (svc: Service) => {
      const e = { ...svc.environment };
      delete e.PGRST_DB_URI;
      delete e.PGRST_JWT_SECRET;
      return e;
    };
    expect(env(doc.services.rest)).toEqual(env(legacy.services.rest));
  });

  test("the legacy file stays as git installs run it: no revision, no internal scheduler, no init service", () => {
    expect(LEGACY).not.toContain("KINBOARD_COMPOSE_REVISION");
    expect(LEGACY).not.toContain("KINBOARD_SCHEDULER");
    expect(Object.keys(legacy.services)).not.toContain("init");
  });
});

test.describe("TIEDENWERK_COMPOSE_REVISION", () => {
  const fixture: ComposeRevision[] = [
    { revision: 1, release: "1.18.0", changes: [] },
    { revision: 2, release: "1.19.0", changes: [{ id: "postgrestPin", service: "rest", from: "image: postgrest/postgrest:v14.16", to: "image: postgrest/postgrest:v14.20" }] },
    { revision: 3, release: "1.21.0", changes: [{ id: "newVolume", service: "webapp", to: "- ${KINBOARD_CACHE_DIR:-kinboard-cache}:/cache" }] },
  ];

  test("only a whole number of 1 or more is a revision; anything else says nothing", () => {
    expect(parseComposeRevision("1")).toBe(1);
    expect(parseComposeRevision(" 12 ")).toBe(12);
    for (const v of [undefined, null, "", "0", "-1", "1.5", "x", "01", "1e3", "9999999"]) {
      expect(parseComposeRevision(v as string), String(v)).toBeNull();
    }
  });

  test("a git install (no variable) never gets the notice", () => {
    expect(composeRevisionStatus(undefined)).toBeNull();
    expect(composeRevisionStatus("")).toBeNull();
  });

  test("the image says which revision it ships, for the updater (§4.11.3): the newest, the file's", () => {
    // Under the new label and the old one, the same value: the updater reads the old one (until 2.0).
    const labels = [...read("webapp/image/Dockerfile").matchAll(/^LABEL app\.tiedenwerk\.compose-revision="([^"]*)" \\\n\s+app\.kinboard\.compose-revision="([^"]*)"$/gm)];
    expect(labels, "one label line, in the final stage").toHaveLength(1);
    expect(labels[0][1]).toBe(String(LATEST_COMPOSE_REVISION));
    expect(labels[0][2]).toBe(String(LATEST_COMPOSE_REVISION));
    const dockerfile = read("webapp/image/Dockerfile");
    expect(dockerfile.indexOf("app.tiedenwerk.compose-revision")).toBeGreaterThan(dockerfile.lastIndexOf("\nFROM "));
    // The script reads that label, under that name.
    expect(read("webapp/docker/tiedenwerk-self-update.sh")).toContain('{{index .Config.Labels "app.kinboard.compose-revision"}}');
  });

  test("the file in the repository is what this image wants", () => {
    const st = composeRevisionStatus(String(LATEST_COMPOSE_REVISION))!;
    expect(st.outdated).toBe(false);
    expect(st.changes).toEqual([]);
    expect(REQUIRED_COMPOSE_REVISION).toBeLessThanOrEqual(LATEST_COMPOSE_REVISION);
  });

  test("older than required: outdated, with every line to change since, oldest first", () => {
    const st = composeRevisionStatus("1", fixture, 3)!;
    expect(st).toMatchObject({ declared: 1, required: 3, latest: 3, outdated: true });
    expect(st.changes.map((c) => [c.revision, c.release, c.id, c.from, c.to])).toEqual([
      [2, "1.19.0", "postgrestPin", "image: postgrest/postgrest:v14.16", "image: postgrest/postgrest:v14.20"],
      [3, "1.21.0", "newVolume", undefined, "- ${KINBOARD_CACHE_DIR:-kinboard-cache}:/cache"],
    ]);
    expect(composeRevisionStatus("2", fixture, 3)!.changes.map((c) => c.id)).toEqual(["newVolume"]);
  });

  test("older than the newest but not than required: no notice, the changes still listed", () => {
    const st = composeRevisionStatus("2", fixture, 2)!;
    expect(st.outdated).toBe(false);
    expect(st.changes).toHaveLength(1);
  });

  test("a file newer than this image (an older image on a newer file): no notice", () => {
    expect(composeRevisionStatus("5", fixture, 3)!.outdated).toBe(false);
  });

  test("revisions count up by one, and each change names a service in the file", () => {
    COMPOSE_REVISIONS.forEach((r, i) => expect(r.revision, `entry ${i}`).toBe(i + 1));
    expect(COMPOSE_REVISIONS[0].changes, "the first file changes nothing").toEqual([]);
    const services = Object.keys(load(COMPOSE).services);
    for (const r of COMPOSE_REVISIONS) {
      for (const c of r.changes) {
        expect(services, `${r.revision}/${c.id}`).toContain(c.service);
        expect(c.from !== undefined || c.to !== undefined, `${r.revision}/${c.id}: a line to change`).toBe(true);
      }
    }
  });

  test("the notice and every change's line are in en, de, fr and zh", () => {
    const KEYS = ["title", "body", "revisions", "linesIntro", "inService", "whatChanged", "currentFile"];
    for (const locale of ["en", "de", "fr", "zh"]) {
      const m = JSON.parse(readFileSync(join(WEBAPP, "messages", `${locale}.json`), "utf8")).settings.composeRevision;
      for (const k of KEYS) expect(typeof m?.[k], `${locale}: ${k}`).toBe("string");
      expect(m.revisions, locale).toContain("{declared}");
      expect(m.revisions, locale).toContain("{required}");
      for (const r of COMPOSE_REVISIONS) for (const c of r.changes) expect(typeof m.changes?.[c.id], `${locale}: changes.${c.id}`).toBe("string");
    }
  });

  test("the route gives the answer to the install's operator only, by #547's gate", () => {
    const route = readFileSync(join(WEBAPP, "src/app/api/compose-revision/route.ts"), "utf8");
    expect(route).toContain("requireSession(request)");
    expect(route).toContain('import { isInstallOperator } from "@/lib/install-operator"');
    const gate = route.indexOf("if (!(await isInstallOperator(auth.session.familyId))) return NextResponse.json({ revision: null })");
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(route.indexOf("return NextResponse.json({ revision: status })"));
    const updateStatus = readFileSync(join(WEBAPP, "src/app/api/update-status/route.ts"), "utf8");
    expect(updateStatus, "the same gate as the updater's status").toContain('import { isInstallOperator as operator } from "@/lib/install-operator"');
  });

  test("the notice shows only when outdated, under the version in Settings", () => {
    const notice = readFileSync(join(WEBAPP, "src/components/settings/compose-revision-notice.tsx"), "utf8");
    expect(notice).toContain("if (!status || !status.outdated) return null;");
    const page = readFileSync(join(WEBAPP, "src/app/settings/page.tsx"), "utf8");
    // Right after the version line, where "update available" is (§4.11.3).
    const version = page.indexOf('t("appVersionDynamic"');
    const at = page.indexOf("<ComposeRevisionNotice status={composeRevision} />");
    expect(at).toBeGreaterThan(version);
    expect(at).toBeLessThan(page.indexOf('data-testid="settings-updated-line"'));
  });
});

test.describe("the release asset (scripts/release-compose.mjs)", () => {
  let releaseCompose: ReleaseModule["releaseCompose"];
  test.beforeAll(async () => {
    ({ releaseCompose } = await releaseModule);
  });
  const make = (tag: string, text = COMPOSE, image = "ghcr.io/owner/kinboard") =>
    releaseCompose(text, { tag, image, repo: "owner/kinboard" });

  test("a stable release: the channel `latest`, docker.yml's image, a header naming the release", () => {
    const out = make("v1.18.0");
    expect(out.channel).toBe("latest");
    expect(out.revision).toBe(LATEST_COMPOSE_REVISION);
    expect(out.text.split("\n")[0]).toBe(
      `# compose.yml from Tiedenwerk v1.18.0, revision ${LATEST_COMPOSE_REVISION}. Current file: https://github.com/owner/kinboard/releases/latest/download/compose.yml`,
    );
    expect(out.text).toContain("x-tiedenwerk-image: &tiedenwerk-image ${TIEDENWERK_IMAGE:-${KINBOARD_IMAGE:-ghcr.io/owner/kinboard}}:${TIEDENWERK_TAG:-${KINBOARD_TAG:-latest}}");
    expect(out.text).not.toContain("ghcr.io/svenger87/tiedenwerk");
  });

  test("a release candidate: the channel `next`", () => {
    const out = make("v1.18.0-rc.2");
    expect(out.channel).toBe("next");
    expect(out.text).toContain("${TIEDENWERK_TAG:-${KINBOARD_TAG:-next}}");
  });

  test("everything else is the repository's file, byte for byte, and still pastes", () => {
    const out = make("v1.18.0");
    const body = out.text.slice(out.text.indexOf("\n") + 1);
    expect(out.text).toContain("${TIEDENWERK_UPDATER_IMAGE:-${KINBOARD_UPDATER_IMAGE:-ghcr.io/owner/kinboard-updater}}:${TIEDENWERK_TAG:-${KINBOARD_TAG:-latest}}");
    const restore = body
      .replace("ghcr.io/owner/kinboard-updater", "ghcr.io/svenger87/tiedenwerk-updater")
      .replace("ghcr.io/owner/kinboard}", "ghcr.io/svenger87/tiedenwerk}");
    expect(restore).toBe(COMPOSE);
    expect(pasteProblems(out.text)).toEqual([]);
    expect(pasteProblems(make("v1.18.0-rc.1").text)).toEqual([]);
  });

  test("red: what it can't make is refused, not guessed", () => {
    expect(() => make("1.18.0")).toThrow(/not a release tag/);
    expect(() => make("v1.18")).toThrow(/not a release tag/);
    expect(() => make("v1.18.0", COMPOSE, "ghcr.io/owner/kinboard:latest")).toThrow(/without a tag/);
    expect(make("v1.18.0", COMPOSE, "ghcr.io/Owner/kinboard").text, "an owner with capitals").toContain("${TIEDENWERK_IMAGE:-${KINBOARD_IMAGE:-ghcr.io/owner/kinboard}}");
    expect(() => make("v1.18.0", COMPOSE.replace(/^x-tiedenwerk-image:.*$/m, ""))).toThrow(/found 0/);
    expect(() => make("v1.18.0", COMPOSE.replace(/^(x-tiedenwerk-image:.*)$/m, "$1\n$1"))).toThrow(/found 2/);
    expect(() => make("v1.18.0", COMPOSE.replace(/^\s+TIEDENWERK_COMPOSE_REVISION:.*\n/m, ""))).toThrow(/TIEDENWERK_COMPOSE_REVISION exactly once; found 0/);
    // The old name's copy may be left out, but never says another revision.
    expect(make("v1.18.0", COMPOSE.replace(/^\s+KINBOARD_COMPOSE_REVISION:.*\n/m, "")).revision).toBe(LATEST_COMPOSE_REVISION);
    expect(() => make("v1.18.0", COMPOSE.replace(/^(\s+KINBOARD_COMPOSE_REVISION: )"\d+"$/m, '$1"99"'))).toThrow(/KINBOARD_COMPOSE_REVISION \(99\) differs/);
    expect(() => make("v1.18.0", COMPOSE.replace(/^x-tiedenwerk-updater-image:.*$/m, ""))).toThrow(/updater's image on exactly one x-tiedenwerk-updater-image line; found 0/);
    expect(
      releaseCompose(COMPOSE, { tag: "v1.18.0-rc.1", image: "ghcr.io/o/kinboard", updaterImage: "ghcr.io/o/updater" }).text,
      "the updater's name from docker.yml, and the channel",
    ).toContain("${TIEDENWERK_UPDATER_IMAGE:-${KINBOARD_UPDATER_IMAGE:-ghcr.io/o/updater}}:${TIEDENWERK_TAG:-${KINBOARD_TAG:-next}}");
  });

  test("the CLI writes the asset and says what it made", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-compose-"));
    try {
      const out = join(dir, "compose.yml");
      const log = spawnSync("node", [join(REPO, "scripts/release-compose.mjs"), "v1.18.0", "ghcr.io/o/kinboard", join(REPO, "compose.yml"), out], {
        encoding: "utf8", env: { ...process.env, REPO: "o/kinboard" },
      });
      expect(log.status, log.stderr).toBe(0);
      expect(log.stderr).toContain("default tag latest");
      expect(readFileSync(out, "utf8")).toContain("${TIEDENWERK_IMAGE:-${KINBOARD_IMAGE:-ghcr.io/o/kinboard}}:${TIEDENWERK_TAG:-${KINBOARD_TAG:-latest}}");
      const bad = spawnSync("node", [join(REPO, "scripts/release-compose.mjs"), "nope", "ghcr.io/o/kinboard", join(REPO, "compose.yml"), out], { encoding: "utf8" });
      expect(bad.status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
