import { test, expect } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Rig, SCRIPT, type Service } from "./helpers/self-update-stub";
import { writeVapidDockerStub } from "./helpers/vapid-docker-stub";

/**
 * A git install from before the rename, updated to this release by any of
 * its ways (git pull and ./start.sh up, the Diun self-update, setup.sh run
 * again), keeps what it is: its kinboard-* containers, its compose project
 * and network, its mounts and its settings, with an .env that still says
 * KINBOARD_* and may have no PROJECT_NAME at all. The identifiers the git
 * install's own files carry are tiedenwerk-* now (the scripts, the hook id,
 * the update log's folder, the local build tags, the lock and state files);
 * each old one keeps working until 2.0. docs/install-names.md has the list.
 *
 * The old side is a real release: v1.18.0-rc.3's compose files and .env
 * example, from git.
 */

const REPO = resolve(__dirname, "../..");
const DOCKER = join(REPO, "webapp/docker");
const OLD = "v1.18.0-rc.3";
const hasCompose = spawnSync("docker", ["compose", "version"], { encoding: "utf8" }).status === 0;
const hasOld = spawnSync("git", ["-C", REPO, "cat-file", "-e", `${OLD}:webapp/docker/docker-compose.yml`]).status === 0;
const show = (path: string) => execFileSync("git", ["-C", REPO, "show", `${OLD}:${path}`], { encoding: "utf8" });

/** The shell's environment beats .env in compose; keep the names out. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(KINBOARD|TIEDENWERK)_/.test(k) || ["COMPOSE_FILES", "PROJECT_NAME", "COMPOSE_PROJECT_NAME", "DATA_DIR"].includes(k)) delete env[k];
  }
  return { ...env, ...extra };
}

/** KEY=value in place of the line that sets KEY, or appended. */
function setKey(text: string, key: string, value: string): string {
  const re = new RegExp(`^${key}=.*$`, "m");
  return re.test(text) ? text.replace(re, `${key}=${value}`) : `${text.replace(/\n*$/, "\n")}${key}=${value}\n`;
}

/**
 * The .env of an install made from 1.18.0-rc.3 or earlier: that release's
 * example, the settings under their old names only, and no PROJECT_NAME line
 * (an install older still never had one; it means kinboard).
 */
function oldInstallEnv(): string {
  let env = show("webapp/docker/.env.example").replace(/^PROJECT_NAME=.*\n/m, "").replace(/^COMPOSE_PROJECT_NAME=.*\n/m, "");
  for (const [k, v] of Object.entries({
    KINBOARD_TAG: "next",
    KINBOARD_PROJECT_DIR: "/srv/kinboard",
    KINBOARD_DEMO_FAMILY_CODE: "DEMO01",
    DATA_DIR: "/srv/kinboard-data",
    POSTGRES_PASSWORD: "pw0123456789",
    JWT_SECRET: "jwt0123456789",
    ANON_KEY: "anon.key.x",
    SERVICE_ROLE_KEY: "service.key.x",
    CRON_SECRET: "cron0123456789",
    PRESENCE_SENSOR_TOKEN: "presence0123456789",
    DIUN_WEBHOOK_SECRET: "diun0123456789",
    VAPID_PUBLIC_KEY: "pub",
    VAPID_PRIVATE_KEY: "priv",
  })) {
    env = setKey(env, k, v);
  }
  expect(env).not.toMatch(/^(PROJECT_NAME|COMPOSE_PROJECT_NAME|TIEDENWERK_[A-Z_]+)=/m);
  return env;
}

type Resolved = {
  name: string;
  services: Record<
    string,
    {
      container_name?: string;
      image?: string;
      networks?: Record<string, unknown>;
      volumes?: { type: string; source?: string; target: string }[];
      environment?: Record<string, string | null>;
    }
  >;
  networks: Record<string, { name: string; ipam?: unknown }>;
};

/** `docker compose config` of `files` (in `dir`) with `envText` as the whole .env. */
function resolveCompose(dir: string, envText: string, files: string[]): Resolved {
  const tmp = mkdtempSync(join(tmpdir(), "old-names-env-"));
  try {
    writeFileSync(join(tmp, "env"), envText);
    const out = execFileSync("docker", ["compose", "--env-file", join(tmp, "env"), ...files.flatMap((f) => ["-f", f]), "config", "--format", "json"], {
      cwd: dir,
      encoding: "utf8",
      env: cleanEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    return JSON.parse(out) as Resolved;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** What an install is: per service its container, image, networks and mounts (the folder written as <dir>). */
function identity(r: Resolved, dir: string) {
  const services = Object.fromEntries(
    Object.entries(r.services).map(([svc, s]) => [
      svc,
      {
        container: s.container_name,
        image: s.image,
        networks: Object.keys(s.networks ?? {}).map((k) => r.networks[k]?.name),
        mounts: (s.volumes ?? []).map((v) => `${(v.source ?? "").split(dir).join("<dir>")}:${v.target}`).sort(),
      },
    ]),
  );
  return { project: r.name, networks: Object.fromEntries(Object.entries(r.networks).map(([k, n]) => [k, { name: n.name, ipam: n.ipam }])), services };
}

/** Run the new setup.sh --non-interactive over `env` in a copy of what it reads; the .env it leaves. */
function throughSetup(env: string): string {
  const root = mkdtempSync(join(tmpdir(), "old-names-setup-"));
  try {
    mkdirSync(join(root, "webapp/docker/diun"), { recursive: true });
    mkdirSync(join(root, "bin"));
    copyFileSync(join(REPO, "setup.sh"), join(root, "setup.sh"));
    copyFileSync(join(DOCKER, ".env.example"), join(root, "webapp/docker/.env.example"));
    copyFileSync(join(DOCKER, "diun/diun.yml"), join(root, "webapp/docker/diun/diun.yml"));
    copyFileSync(join(REPO, "webapp/.env.example"), join(root, "webapp/.env.example"));
    writeFileSync(join(root, "bin/npx"), "#!/bin/sh\necho '{\"publicKey\":\"pub\",\"privateKey\":\"priv\"}'\n");
    chmodSync(join(root, "bin/npx"), 0o755);
    writeVapidDockerStub(join(root, "bin"));
    writeFileSync(join(root, "webapp/docker/.env"), env);
    const e = cleanEnv();
    e.PATH = `${join(root, "bin")}:${e.PATH}`;
    execFileSync("bash", [join(root, "setup.sh"), "--non-interactive"], { encoding: "utf8", env: e, stdio: ["ignore", "pipe", "pipe"] });
    return readFileSync(join(root, "webapp/docker/.env"), "utf8");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test.describe(`a git install from ${OLD} or before, with only KINBOARD_* settings and no PROJECT_NAME`, () => {
  test.skip(!hasCompose, "needs docker compose");
  test.skip(!hasOld, `needs the ${OLD} tag (git fetch --tags)`);
  const FILES = ["docker-compose.yml", "docker-compose.diun.yml"];

  test("after setup.sh (the self-update runs it after every pull), compose resolves the same install as the old files did", () => {
    // webapp/docker, as on every install: the folder's name is the project's.
    const oldRoot = mkdtempSync(join(tmpdir(), "old-names-checkout-"));
    const oldDir = join(oldRoot, "webapp", "docker");
    mkdirSync(oldDir, { recursive: true });
    try {
      for (const f of FILES) writeFileSync(join(oldDir, f), show(`webapp/docker/${f}`));
      const before = oldInstallEnv();
      const after = throughSetup(before);
      // setup.sh wrote down the name the install runs under, and renamed no setting.
      expect(after).toMatch(/^PROJECT_NAME=kinboard$/m);
      for (const k of ["KINBOARD_TAG", "KINBOARD_PROJECT_DIR", "KINBOARD_DEMO_FAMILY_CODE"]) expect(after).toMatch(new RegExp(`^${k}=`, "m"));
      expect(after).not.toMatch(/^TIEDENWERK_[A-Z_]+=./m);
      expect(after).not.toMatch(/^COMPOSE_PROJECT_NAME=/m);

      const was = identity(resolveCompose(oldDir, before, FILES), oldDir);
      const is = identity(resolveCompose(DOCKER, after, FILES), DOCKER);
      // And without setup.sh (git pull && docker compose up -d by hand): the fallback.
      const byHand = identity(resolveCompose(DOCKER, before, FILES), DOCKER);

      // What is meant to differ: the images' new names (the same images, same
      // tag), and the folder the webhook keeps the update log in.
      const intended = (x: typeof was) =>
        JSON.parse(
          JSON.stringify(x)
            .replaceAll("ghcr.io/svenger87/kinboard-webhook:", "ghcr.io/svenger87/tiedenwerk-webhook:")
            .replaceAll("ghcr.io/svenger87/kinboard:", "ghcr.io/svenger87/tiedenwerk:")
            .replaceAll("/var/lib/kinboard-update:/var/log", "/var/lib/tiedenwerk-update:/var/log"),
        );
      expect(is).toEqual(intended(was));
      expect(byHand).toEqual(is);

      // Spelled out, for whoever reads a failure.
      expect(is.project).toBe("docker");
      expect(is.networks.kinboard.name).toBe("docker_kinboard");
      for (const svc of ["db", "db-init", "rest", "webapp", "cron", "go2rtc", "diun", "webhook"]) expect(is.services[svc].container, svc).toBe(`kinboard-${svc}`);
      expect(is.services.webapp.image).toBe("ghcr.io/svenger87/tiedenwerk:next");
      expect(is.services.webhook.mounts).toContain("/srv/kinboard:/srv/kinboard");
      expect(is.services.webapp.mounts.some((m) => m.startsWith("/srv/kinboard-data/"))).toBe(true);
    } finally {
      rmSync(oldRoot, { recursive: true, force: true });
    }
  });

  test("its settings reach the containers under the new names, from the old lines", () => {
    const r = resolveCompose(DOCKER, throughSetup(oldInstallEnv()), FILES);
    expect(r.services.webapp.environment?.TIEDENWERK_DEMO_FAMILY_CODE).toBe("DEMO01");
    expect(r.services.webhook.environment?.PROJECT_DIR).toBe("/srv/kinboard");
    expect(r.services.webhook.environment?.LOG_FILE).toBe("/var/log/tiedenwerk-update.log");
  });

  test("the scheduler still drives this install's webapp", () => {
    const r = resolveCompose(DOCKER, throughSetup(oldInstallEnv()), FILES);
    const cron = r.services.cron as unknown as { command: string[] | string };
    expect([cron.command].flat().join(" ")).toContain("name=kinboard-webapp");
  });
});

test.describe("./start.sh with that .env", () => {
  /** start.sh and what it runs, in a folder of their own, with a docker that records its calls. */
  function startSh(env: string, cmd: string, configOut = "") {
    const dir = mkdtempSync(join(tmpdir(), "old-names-start-"));
    try {
      const docker = join(dir, "webapp/docker");
      const bin = join(dir, "bin");
      mkdirSync(docker, { recursive: true });
      mkdirSync(bin);
      for (const f of ["start.sh", "env-names.sh", "tiedenwerk-entry.sh", "kinboard-entry.sh", "seed-demo.sql"]) copyFileSync(join(DOCKER, f), join(docker, f));
      writeFileSync(join(docker, ".env"), env);
      const calls = join(dir, "calls");
      writeFileSync(join(dir, "config-out"), configOut);
      writeFileSync(
        join(bin, "docker"),
        `#!/bin/sh\necho "docker $*" >> "${calls}"\ncase "$*" in *" config"*) cat "${join(dir, "config-out")}" ;; "compose version --short") echo 2.29.0 ;; esac\nexit 0\n`,
      );
      chmodSync(join(bin, "docker"), 0o755);
      const r = spawnSync("bash", [join(docker, "start.sh"), cmd], {
        encoding: "utf8",
        cwd: docker,
        env: cleanEnv({ PATH: `${bin}:/usr/bin:/bin` }),
        timeout: 20_000,
      });
      return {
        code: r.status,
        out: (r.stdout ?? "") + (r.stderr ?? ""),
        calls: readFileSync(calls, "utf8").split("\n").filter(Boolean),
        envAfter: readFileSync(join(docker, ".env"), "utf8"),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("addresses the kinboard-* containers, names the old setting, and leaves .env as it is", () => {
    const env = "KINBOARD_TAG=next\nKINBOARD_DEMO_FAMILY_CODE=DEMO01\n";
    const r = startSh(env, "seed-demo");
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toContain("docker exec -i kinboard-db psql -U postgres -d postgres");
    expect(r.out).toContain("note: KINBOARD_TAG is the old name for TIEDENWERK_TAG; it keeps working until 2.0.");
    expect(r.envAfter).toBe(env);
  });

  test("restart builds the webapp when the build overlay names it under its old tag (a copy from before the rename)", () => {
    for (const tag of ["tiedenwerk-webapp:local", "kinboard-webapp:local"]) {
      const r = startSh("KINBOARD_TAG=next\n", "restart", `services:\n  webapp:\n    image: ${tag}\n`);
      expect(r.code, r.out).toBe(0);
      expect(r.calls.some((c) => c.includes("compose -f docker-compose.yml build --no-cache webapp")), tag).toBe(true);
      expect(r.calls.some((c) => c.includes("compose -f docker-compose.yml pull webapp")), tag).toBe(false);
    }
  });

  test("the webhook's fallback images include a webhook built here under either tag", () => {
    const sh = readFileSync(join(DOCKER, "start.sh"), "utf8");
    expect(sh).toMatch(/for ref in "\$WEBHOOK_PUBLISHED:latest" tiedenwerk-webhook:local kinboard-webhook:local "\$WEBHOOK_PINNED_REF"/);
  });
});

test.describe("the old script names", () => {
  /** A folder like webapp/docker: the real scripts, and stubs that record how they were called. */
  function folder() {
    const dir = mkdtempSync(join(tmpdir(), "old-names-scripts-"));
    for (const f of ["kinboard-self-update.sh", "kinboard-entry.sh", "kinboard-updater.sh"]) copyFileSync(join(DOCKER, f), join(dir, f));
    const calls = join(dir, "calls");
    for (const f of ["tiedenwerk-self-update.sh", "tiedenwerk-entry.sh"]) writeFileSync(join(dir, f), `echo "${f} $# $*" >> "${calls}"\n`);
    return { dir, calls, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  test("each runs the new one beside it, with every argument: as `sh file`, by a relative path and by an absolute one", () => {
    const f = folder();
    try {
      const run = (args: string[], cwd: string) => spawnSync(args[0], args.slice(1), { cwd, encoding: "utf8" });
      chmodSync(join(f.dir, "kinboard-self-update.sh"), 0o755);
      expect(run(["sh", "kinboard-self-update.sh", "--tick"], f.dir).status).toBe(0);
      expect(run(["sh", "./kinboard-entry.sh", "prepare"], f.dir).status).toBe(0);
      expect(run([join(f.dir, "kinboard-self-update.sh"), "--tick-loop"], tmpdir()).status).toBe(0);
      expect(run(["sh", join(f.dir, "kinboard-entry.sh"), "two words", "x"], "/").status).toBe(0);
      expect(readFileSync(f.calls, "utf8").split("\n").filter(Boolean)).toEqual([
        "tiedenwerk-self-update.sh 1 --tick",
        "tiedenwerk-entry.sh 1 prepare",
        "tiedenwerk-self-update.sh 1 --tick-loop",
        "tiedenwerk-entry.sh 2 two words x",
      ]);
    } finally {
      f.cleanup();
    }
  });

  test("the wrappers are tracked as executable, as the hook and old cron lines run them", () => {
    const modes = execFileSync("git", ["-C", REPO, "ls-files", "-s", "webapp/docker/"], { encoding: "utf8" });
    for (const f of ["kinboard-self-update.sh", "tiedenwerk-self-update.sh", "kinboard-entry.sh", "tiedenwerk-entry.sh"]) {
      expect(modes, f).toMatch(new RegExp(`^100755 [0-9a-f]+ 0\\twebapp/docker/${f}$`, "m"));
    }
  });

  test("the renamed scripts still find env-names.sh beside them, by their own path", () => {
    for (const f of ["tiedenwerk-self-update.sh", "tiedenwerk-updater.sh"]) {
      expect(readFileSync(join(DOCKER, f), "utf8"), f).toMatch(/\$\(dirname "\$0"\)[^\n]*env-names\.sh/);
    }
  });
});

test.describe("the self-update, on what an install from before the rename left", () => {
  const WEBAPP = "ghcr.io/svenger87/tiedenwerk";
  const NEXT = `${WEBAPP}:next`;
  const STACK: Record<string, Service> = { db: { ref: "supabase/postgres:15.14.1.159" }, webapp: { ref: NEXT } };
  const IMAGES: Record<string, string> = { "supabase/postgres:15.14.1.159": "sha256:pg", [NEXT]: "sha256:web1" };
  const RUNNING = Object.fromEntries(Object.entries(STACK).map(([svc, s]) => [svc, { ref: s.ref, id: IMAGES[s.ref] }]));

  test("a checkout that tracks the script under its old name only is still a Tiedenwerk checkout", () => {
    const r = new Rig({ stack: STACK, containers: RUNNING, images: IMAGES, oldNamesOnly: true });
    try {
      const res = r.run();
      expect(res.status, res.out).toBe(0);
      expect(res.out).not.toContain("not of Tiedenwerk");
      expect(res.out).toContain("=== self-update fired ===");
    } finally {
      r.cleanup();
    }
  });

  test("its state file (failed ticks, held versions) and an unfinished hashes file are taken over", () => {
    const until = Math.floor(Date.now() / 1000) + 3600;
    const r = new Rig({
      stack: STACK,
      containers: RUNNING,
      images: IMAGES,
      oldStateNames: true,
      stateFile: `baseline 2026-11-01T00:00:00Z\nfailures 2\nbackoff_until ${until}\n`,
    });
    try {
      const res = r.run(["--tick"]);
      expect(res.out).toContain("tick: backing off after 2 failed tick(s)");
      expect(res.calls.filter((c) => / compose .* (up|pull) /.test(c))).toEqual([]);
    } finally {
      r.cleanup();
    }
  });

  test("a copy of the script on its own (no env-names.sh beside it) still reads the old names", () => {
    const dir = mkdtempSync(join(tmpdir(), "old-names-alone-"));
    const r = new Rig({ stack: STACK, containers: RUNNING, images: IMAGES, stateFile: "baseline 2026-11-01T00:00:00Z\n" });
    try {
      const alone = join(dir, "tiedenwerk-self-update.sh");
      copyFileSync(SCRIPT, alone);
      // The setting in the environment only, under its old name: the run's
      // first look at the switch is the environment's.
      const res = r.run(["--tick"], { SCRIPT: alone, KINBOARD_UPDATE_TICK: "off" });
      expect(res.out).toContain("switched off");
      expect(res.calls).toEqual([]);
    } finally {
      r.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
