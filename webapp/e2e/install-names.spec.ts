import { test, expect } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { writeVapidDockerStub } from "./helpers/vapid-docker-stub";

/**
 * New installs are called tiedenwerk (folder, containers, compose project);
 * installs from before the rename keep kinboard, with nothing to do
 * (docs/install-names.md). The names come from PROJECT_NAME and
 * COMPOSE_PROJECT_NAME in webapp/docker/.env, which compose uses to recognise
 * its own containers and network, so an existing install must never be given
 * new ones: not by the compose files' defaults, not by setup.sh (--force
 * included), and not by the installer.
 *
 * No stack needed; the compose and installer cases need the docker CLI.
 */
const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");
const hasCompose = spawnSync("docker", ["compose", "version"], { encoding: "utf8" }).status === 0;
const DOCKER_DIR = resolvePath("docker");
const REPO_ROOT = resolvePath("..");

/** The shell's environment beats --env-file in compose; keep the names out. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(KINBOARD|TIEDENWERK)_/.test(k) || ["COMPOSE_FILES", "PROJECT_NAME", "COMPOSE_PROJECT_NAME"].includes(k)) delete env[k];
  }
  return env;
}

type Resolved = {
  name: string;
  services: Record<string, { container_name?: string; command?: string[] | string }>;
  networks: Record<string, { name: string }>;
};

/** `docker compose config` with `envText` as the whole .env. */
function resolveCompose(envText: string, files: string[]): Resolved {
  const dir = mkdtempSync(join(tmpdir(), "install-names-"));
  try {
    const envFile = join(dir, "env");
    writeFileSync(envFile, envText);
    const out = execFileSync(
      "docker",
      ["compose", "--env-file", envFile, ...files.flatMap((f) => ["-f", f]), "config", "--format", "json"],
      { cwd: DOCKER_DIR, encoding: "utf8", env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] },
    );
    return JSON.parse(out) as Resolved;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const example = () => read("docker/.env.example");
/** An .env as installs had it before the rename: the example with the old names. */
const oldEnv = (project: string | null, composeProject: string | null) =>
  example()
    .replace(/^PROJECT_NAME=.*$/m, project === null ? "" : `PROJECT_NAME=${project}`)
    .replace(/^COMPOSE_PROJECT_NAME=.*$/m, composeProject === null ? "" : `COMPOSE_PROJECT_NAME=${composeProject}`);

function names(r: Resolved) {
  const containers = Object.fromEntries(Object.entries(r.services).map(([k, v]) => [k, v.container_name]));
  const cron = r.services.cron.command;
  return { project: r.name, network: r.networks.kinboard.name, containers, cron: Array.isArray(cron) ? cron.join(" ") : cron };
}

test.describe("compose names", () => {
  const FILES = ["docker-compose.yml", "docker-compose.diun.yml"];
  const expectPrefix = (r: ReturnType<typeof names>, prefix: string) => {
    for (const svc of ["db", "db-init", "rest", "webapp", "cron", "go2rtc", "diun", "webhook"]) {
      expect(r.containers[svc], svc).toBe(`${prefix}-${svc}`);
    }
    // The scheduler drives exactly this stack's webapp.
    expect(r.cron).toContain(`name=${prefix}-webapp`);
  };

  test(".env.example: a new install is tiedenwerk", () => {
    test.skip(!hasCompose, "needs docker compose");
    expect(example()).toMatch(/^PROJECT_NAME=tiedenwerk$/m);
    expect(example()).toMatch(/^COMPOSE_PROJECT_NAME=tiedenwerk$/m);
    const r = names(resolveCompose(example(), FILES));
    expectPrefix(r, "tiedenwerk");
    expect([r.project, r.network]).toEqual(["tiedenwerk", "tiedenwerk_kinboard"]);
  });

  test("an install from before the rename keeps every name: kinboard, project from the folder", () => {
    test.skip(!hasCompose, "needs docker compose");
    const r = names(resolveCompose(oldEnv("kinboard", null), FILES));
    expectPrefix(r, "kinboard");
    // webapp/docker → project `docker`, network docker_kinboard, as before.
    expect([r.project, r.network]).toEqual(["docker", "docker_kinboard"]);
  });

  test("an .env without PROJECT_NAME still means kinboard", () => {
    test.skip(!hasCompose, "needs docker compose");
    expectPrefix(names(resolveCompose(oldEnv(null, null), FILES)), "kinboard");
  });

  test("prod's shape (COMPOSE_PROJECT_NAME=kinboard) keeps kinboard_kinboard", () => {
    test.skip(!hasCompose, "needs docker compose");
    const r = names(resolveCompose(oldEnv("kinboard", "kinboard"), FILES));
    expectPrefix(r, "kinboard");
    expect([r.project, r.network]).toEqual(["kinboard", "kinboard_kinboard"]);
  });

  test("the compose files fall back to kinboard, never to the new name", () => {
    for (const f of ["docker-compose.yml", "docker-compose.diun.yml", "docker-compose.traefik.yml", "docker-compose.demo.yml.example"]) {
      const text = read(`docker/${f}`);
      expect(text, f).not.toMatch(/PROJECT_NAME:-tiedenwerk/);
      expect(text, f).not.toMatch(/^name:/m);
    }
    // The network key is part of every install's network name and of people's
    // own overrides (`networks: [kinboard]`).
    expect(read("docker/docker-compose.yml")).toMatch(/^networks:\n {2}kinboard:\n/m);
  });

  test("the demo scheduler's INI follows PROJECT_NAME", () => {
    test.skip(!hasCompose, "needs docker compose");
    const files = ["docker-compose.yml", "docker-compose.demo.yml.example"];
    expect(names(resolveCompose(example(), files)).cron).toContain("s/^container = kinboard-/container = tiedenwerk-/");
    expect(names(resolveCompose(oldEnv("kinboard", null), files)).cron).toContain("s/^container = kinboard-/container = kinboard-/");
    // Every job in the INI is one the rewrite reaches.
    const containers = read("docker/ofelia.demo.ini").match(/^container = .*$/gm) ?? [];
    expect(containers.length).toBeGreaterThan(0);
    for (const c of containers) expect(c).toMatch(/^container = kinboard-(webapp|db)$/);
  });
});

test("no shipped script addresses a container by a fixed kinboard- name", () => {
  const scripts = ["docker/start.sh", "docker/tiedenwerk-self-update.sh", "docker/tiedenwerk-entry.sh", "docker/migrate.sh", "image/webapp-entrypoint.sh", "docker/move-to-aio.sh", "docker/adopt.sh", "docker/migrate-env.sh", "docker/kinboard-updater.sh", "../setup.sh", "../install.sh"];
  const fixed = /docker\s+(exec|restart|logs|inspect|rm|stop|start|kill)\b[^\n]*\bkinboard-(db|db-init|rest|webapp|cron|go2rtc|diun|webhook)\b/;
  for (const f of scripts) {
    const code = read(f).split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
    expect(code, f).not.toMatch(fixed);
  }
  // The self-update restarts Diun as a compose service.
  expect(read("docker/tiedenwerk-self-update.sh")).toContain("docker compose $COMPOSE_FILES restart diun");
});

test.describe("setup.sh", () => {
  /** A copy of what setup.sh reads, with a stub npx so no key is fetched. */
  function sandbox(env: string | null) {
    const root = mkdtempSync(join(tmpdir(), "install-names-setup-"));
    mkdirSync(join(root, "webapp/docker/diun"), { recursive: true });
    mkdirSync(join(root, "bin"));
    copyFileSync(join(REPO_ROOT, "setup.sh"), join(root, "setup.sh"));
    copyFileSync(join(DOCKER_DIR, ".env.example"), join(root, "webapp/docker/.env.example"));
    copyFileSync(join(DOCKER_DIR, "diun/diun.yml"), join(root, "webapp/docker/diun/diun.yml"));
    copyFileSync(join(REPO_ROOT, "webapp/.env.example"), join(root, "webapp/.env.example"));
    writeFileSync(join(root, "bin/npx"), '#!/bin/sh\necho \'{"publicKey":"pub","privateKey":"priv"}\'\n');
    chmodSync(join(root, "bin/npx"), 0o755);
    writeVapidDockerStub(join(root, "bin"));
    if (env !== null) writeFileSync(join(root, "webapp/docker/.env"), env);
    return root;
  }
  function run(root: string, args: string[]) {
    const env = cleanEnv();
    env.PATH = `${join(root, "bin")}:${env.PATH}`;
    execFileSync("bash", [join(root, "setup.sh"), "--non-interactive", ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
    return readFileSync(join(root, "webapp/docker/.env"), "utf8");
  }
  const lines = (env: string, key: string) => env.split("\n").filter((l) => l.startsWith(`${key}=`));

  test("a new install is written with tiedenwerk, and Diun is pointed at the webhook service and the hook's new id", () => {
    const root = sandbox(null);
    try {
      const env = run(root, []);
      expect(lines(env, "PROJECT_NAME")).toEqual(["PROJECT_NAME=tiedenwerk"]);
      expect(lines(env, "COMPOSE_PROJECT_NAME")).toEqual(["COMPOSE_PROJECT_NAME=tiedenwerk"]);
      const diun = readFileSync(join(root, "webapp/docker/diun/diun.yml"), "utf8");
      expect(diun).toContain("endpoint: http://webhook:9000/hooks/tiedenwerk-update");
      expect(diun).not.toContain("REPLACE_WITH_DIUN_WEBHOOK_SECRET");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an install whose diun.yml already has its secret keeps calling the old hook id, which the webhook still serves", () => {
    const root = sandbox(oldEnv("kinboard", null));
    try {
      const yml = join(root, "webapp/docker/diun/diun.yml");
      const before = readFileSync(yml, "utf8").replace("REPLACE_WITH_DIUN_WEBHOOK_SECRET", "oldsecret");
      writeFileSync(yml, before);
      run(root, []);
      expect(readFileSync(yml, "utf8")).toBe(before);
      expect(before).toContain("/hooks/kinboard-update");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a re-run writes down the name an .env without PROJECT_NAME runs under (kinboard), and nothing else of the names", () => {
    test.skip(!hasCompose, "needs docker compose");
    // A whole .env from before the names were in it (setup.sh needs its keys).
    const before = oldEnv(null, null);
    const root = sandbox(before);
    try {
      const env = run(root, []);
      expect(lines(env, "PROJECT_NAME")).toEqual(["PROJECT_NAME=kinboard"]);
      expect(lines(env, "COMPOSE_PROJECT_NAME")).toEqual([]);
      // Added at the end, after a note; no other line of the names changed.
      expect(env.trimEnd().split("\n").pop()).toBe("PROJECT_NAME=kinboard");
      // And compose resolves the same names as before.
      const files = ["docker-compose.yml", "docker-compose.diun.yml"];
      expect(names(resolveCompose(env, files))).toEqual(names(resolveCompose(before, files)));
      // A second run adds nothing more.
      expect(run(root, [])).toBe(env);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an empty PROJECT_NAME= line is given the name in place, not a second line", () => {
    const root = sandbox(oldEnv("", null));
    try {
      const env = run(root, []);
      expect(lines(env, "PROJECT_NAME")).toEqual(["PROJECT_NAME=kinboard"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const [label, before, project, compose] of [
    ["PROJECT_NAME=kinboard, no COMPOSE_PROJECT_NAME", "PROJECT_NAME=kinboard\n", ["PROJECT_NAME=kinboard"], []],
    ["no PROJECT_NAME (means kinboard)", "POSTGRES_PASSWORD=abc\n", ["PROJECT_NAME=kinboard"], []],
    ["prod's shape", "PROJECT_NAME=kinboard\nCOMPOSE_PROJECT_NAME=kinboard\n", ["PROJECT_NAME=kinboard"], ["COMPOSE_PROJECT_NAME=kinboard"]],
    ["a name of its own", "PROJECT_NAME=familyboard\n", ["PROJECT_NAME=familyboard"], []],
  ] as const) {
    test(`--force keeps an existing install's names: ${label}`, () => {
      const root = sandbox(before);
      try {
        const env = run(root, ["--force"]);
        expect(lines(env, "PROJECT_NAME")).toEqual(project);
        expect(lines(env, "COMPOSE_PROJECT_NAME")).toEqual(compose);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

test.describe("install.sh", () => {
  function install(setup: (cwd: string) => void, extraEnv: Record<string, string> = {}) {
    const cwd = mkdtempSync(join(tmpdir(), "install-names-install-"));
    setup(cwd);
    // A repository that cannot be cloned: the installer must stop before it.
    // The git install: the old-folder check is its own (the one-file install,
    // the default since 1.50, refuses kinboard-* containers and volumes).
    const env = { ...cleanEnv(), TIEDENWERK_INSTALL_MODE: "git", TIEDENWERK_REPOSITORY: join(cwd, "no-such-repo"), ...extraEnv };
    const r = spawnSync("bash", [join(REPO_ROOT, "install.sh")], { cwd, env, encoding: "utf8" });
    return { ...r, cwd };
  }

  test("defaults to ./tiedenwerk", () => {
    expect(read("../install.sh")).toContain('INSTALL_DIR="${TIEDENWERK_DIR:-${KINBOARD_DIR:-$PWD/tiedenwerk}}"');
  });

  test("stops next to an install in the old default folder, without touching it", () => {
    test.skip(!hasCompose, "the installer checks for docker compose first");
    const r = install((cwd) => mkdirSync(join(cwd, "kinboard")));
    try {
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("from before the rename");
      expect(r.stderr).toContain("TIEDENWERK_DIR=");
      expect(existsSync(join(r.cwd, "tiedenwerk"))).toBe(false);
    } finally {
      rmSync(r.cwd, { recursive: true, force: true });
    }
  });

  test("refuses an existing ./tiedenwerk, as it refuses every existing target", () => {
    test.skip(!hasCompose, "the installer checks for docker compose first");
    const r = install((cwd) => mkdirSync(join(cwd, "tiedenwerk")));
    try {
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("already exists. This installer never changes an existing installation.");
    } finally {
      rmSync(r.cwd, { recursive: true, force: true });
    }
  });

  test("a folder named explicitly goes ahead next to ./kinboard", () => {
    test.skip(!hasCompose, "the installer checks for docker compose first");
    const r = install((cwd) => mkdirSync(join(cwd, "kinboard")), { TIEDENWERK_DIR: "second" });
    try {
      // Past both checks: it got as far as cloning the (missing) repository.
      expect(r.stdout).toContain("Installing Tiedenwerk in second");
      expect(r.stderr).not.toContain("from before the rename");
    } finally {
      rmSync(r.cwd, { recursive: true, force: true });
    }
  });
});
