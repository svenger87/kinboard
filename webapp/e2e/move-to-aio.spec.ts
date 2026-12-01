import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * `./start.sh move-to-aio` (webapp/docker/move-to-aio.sh) moves a household's
 * git install to the all-in-one image, stopping the old stack on the way. Its
 * preflight must refuse, changing nothing, wherever the move could not end
 * well: the two sides on different builds (the import refuses the archive,
 * after the household is already down), a version without the #605 import,
 * no dry run, too little disk, a port another container also publishes,
 * Unraid (its Docker page owns the containers), a data folder in use. And
 * `./start.sh up` must not start the old stack again once the household runs
 * on the new container.
 *
 * These run both scripts against a `docker` that answers from a scenario
 * file and records every call; the real moves are scripts/rigs/test-move-to-aio.sh.
 */

const REPO = resolve(__dirname, "../..");
const DOCKER_DIR = join(REPO, "webapp/docker");
const REV = "d64d12c66bfbdcc2084b1c435a69c749a1adcb73";

type Container = {
  running?: boolean;
  image?: string;
  labels?: Record<string, string>;
  env?: string[];
  networks?: string[];
  ports?: Record<string, [string, string][]>;
  storage?: string;
};
type Scenario = {
  containers: Record<string, Container>;
  images: Record<string, Record<string, string>>;
  dbBytes?: string;
  filesKb?: string;
  ps?: string[];
  /** `docker ps --filter label=com.docker.compose.project=…`: "name\tworking dir" */
  projectPs?: string[];
};

/**
 * The stand-in: inspect templates answered by what they ask for, the rest by
 * kind. It runs on this test's own node (process.execPath), not `env node`:
 * the scripts run with PATH cut down to the stand-in and /usr/bin:/bin, and a
 * CI runner keeps node elsewhere (the tool cache, /usr/local/bin). With
 * `env node` the stand-in itself failed there, and every test read
 * "Docker does not answer here".
 */
const STUB = `#!${process.execPath}\n` + String.raw`
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, "docker " + args.join(" ") + "\n");
const sc = JSON.parse(fs.readFileSync(process.env.STUB_SCENARIO, "utf8"));
const out = (s) => process.stdout.write(s);
const answer = (t, c, isImage) => {
  if (t.includes("{{.Id}}")) return "0123456789ab";
  if (t.includes(".State.Running")) return String(!!c.running);
  if (t.includes(".State.Status")) return c.running ? "running" : "exited";
  const idx = [...t.matchAll(/index \.Config\.Labels "([^"]+)"/g)];
  if (idx.length) return idx.map((x) => (c.labels || {})[x[1]] || "").join("");
  let m;
  if (t.includes(".Config.Labels")) return Object.entries(c.labels || {}).map(([k, v]) => k + "\x1f" + v + "\0").join("");
  if (t.includes(".Config.Env")) return (c.env || []).map((e) => e + (t.includes("x00") ? "\0" : "\n")).join("");
  if (t.includes(".NetworkSettings.Networks")) return (c.networks || []).map((n) => n + "\n").join("");
  m = t.match(/eq \$p "([^"]+)"/);
  if (m) return ((c.ports || {})[m[1]] || []).map(([ip, p]) => ip + " " + p + "\n").join("");
  if (t.includes(".HostConfig.PortBindings")) return Object.entries(c.ports || {}).flatMap(([cp, b]) => b.map(([ip, p]) => cp + " " + ip + " " + p + "\n")).join("");
  if (t.includes("/var/lib/storage")) return c.storage || "";
  if (t.includes(".Config.Image")) return c.image || "";
  if (t.includes(".Name")) return "/" + (c.name || "");
  return "";
};
let a = args;
if (a[0] === "info" || a[0] === "pull") process.exit(0);
if (a[0] === "image" && a[1] === "inspect") {
  const ref = a[a.length - 1], labels = sc.images[ref];
  if (!labels) process.exit(1);
  if (a[2] === "-f") out(answer(a[3], { labels }, true));
  process.exit(0);
}
if (a[0] === "inspect") {
  const name = a[a.length - 1], c = sc.containers[name];
  if (!c) { process.stderr.write("Error: no such object: " + name + "\n"); process.exit(1); }
  out(answer(a[2], { ...c, name }));
  process.exit(0);
}
if (a[0] === "exec") {
  if (a.some((x) => x.includes("pg_database_size"))) { out((sc.dbBytes || "10485760") + "\n"); process.exit(0); }
  if (a.includes("du")) { out((sc.filesKb || "2048") + "\t/var/lib/storage/files\n"); process.exit(0); }
  process.exit(1);
}
if (a[0] === "logs") { out("[entrypoint] starting Next.js server\n"); process.exit(0); }
if (a[0] === "ps" && a.includes("--filter")) { out((sc.projectPs || []).map((l) => l + "\n").join("")); process.exit(0); }
if (a[0] === "ps") { out((sc.ps || []).map((l) => l + "\n").join("")); process.exit(0); }
if (a[0] === "network" && a[1] === "inspect") process.exit(1);
if (a[0] === "compose") process.exit(0);
process.exit(0);
`;

function base(dataDir: string, over: Partial<Container> = {}, revAio = REV): Scenario {
  const webapp: Container = {
    running: true,
    image: "ghcr.io/svenger87/tiedenwerk:next",
    labels: {
      "com.docker.compose.project": "kinboard",
      "org.opencontainers.image.version": "1.18.0-rc.2",
      "org.opencontainers.image.revision": REV,
    },
    env: ["TZ=Europe/Berlin", "SITE_URL=http://kitchen.lan:3001", "GOOGLE_CLIENT_SECRET=kbtest-google-secret-value", "JWT_SECRET=kbtest-jwt-never"],
    networks: ["kinboard_kinboard"],
    ports: { "3000/tcp": [["", "3001"]] },
    storage: join(dataDir, "storage"),
    ...over,
  };
  return {
    containers: { "kinboard-webapp": webapp, "kinboard-db": { running: true, image: "supabase/postgres:15.14.1.159" } },
    images: { "ghcr.io/svenger87/tiedenwerk-aio:next": { "org.opencontainers.image.version": "1.18.0-rc.2", "org.opencontainers.image.revision": revAio } },
    ps: ["kinboard-webapp\t0.0.0.0:3001->3000/tcp", "kinboard-db\t0.0.0.0:5432->5432/tcp"],
  };
}

/** `./start.sh <args>` in a throwaway checkout whose docker is the stand-in. */
function run(args: string[], scenario: (dataDir: string) => Scenario, opts: { env?: Record<string, string>; state?: string; dryRun?: string; files?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "move-to-aio-"));
  try {
    const checkout = join(dir, "kinboard");
    const docker = join(checkout, "webapp/docker");
    mkdirSync(docker, { recursive: true });
    for (const f of ["start.sh", "move-to-aio.sh", "tiedenwerk-entry.sh", "env-names.sh"]) copyFileSync(join(DOCKER_DIR, f), join(docker, f));
    const dataDir = join(dir, "data");
    mkdirSync(join(dataDir, "storage"), { recursive: true });
    writeFileSync(join(docker, ".env"), `PROJECT_NAME=kinboard\nKINBOARD_TAG=next\nDATA_DIR=${dataDir}\n`);
    for (const [p, body] of Object.entries(opts.files ?? {})) {
      mkdirSync(resolve(dir, p, ".."), { recursive: true });
      writeFileSync(join(dir, p), body);
    }
    if (opts.state || opts.dryRun) mkdirSync(join(docker, ".move-to-aio"), { recursive: true });
    if (opts.state) writeFileSync(join(docker, ".move-to-aio/state"), opts.state);
    if (opts.dryRun) writeFileSync(join(docker, ".move-to-aio/dry-run"), opts.dryRun);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "docker"), STUB);
    chmodSync(join(bin, "docker"), 0o755);
    const log = join(dir, "calls.log");
    writeFileSync(log, "");
    const sc = join(dir, "scenario.json");
    writeFileSync(sc, JSON.stringify(scenario(dataDir)));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${bin}:/usr/bin:/bin`,
      STUB_LOG: log,
      STUB_SCENARIO: sc,
      KINBOARD_UNRAID_VERSION_FILE: join(dir, "no-unraid-here"),
      ...opts.env,
    };
    for (const k of ["COMPOSE_FILES", "PROJECT_NAME", "KINBOARD_TAG", "DATA_DIR", "KINBOARD_MOVE_FROM_START"]) if (!opts.env || !(k in opts.env)) delete env[k];
    if (opts.env?.KINBOARD_UNRAID_VERSION_FILE === "<create>") {
      const f = join(dir, "unraid-version");
      writeFileSync(f, 'version="7.3.4"\n');
      env.KINBOARD_UNRAID_VERSION_FILE = f;
    }
    const r = spawnSync("bash", [join(docker, "start.sh"), ...args], { cwd: docker, env, encoding: "utf8", timeout: 60_000, input: "" });
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
    return { code: r.status, out: `${r.stdout}${r.stderr}`, calls, dir };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Calls that change something: none of them may happen in a refusal. */
// `docker compose version` is start.sh asking which Compose there is: a read, no action.
const CHANGING = /^docker (run|create|start|stop|rm|restart|kill|network (create|connect|disconnect|rm)|compose(?! version)|exec -i)\b/;
const changing = (calls: string[]) => calls.filter((c) => CHANGING.test(c));

const freshDryRun = (rev = REV) => `revision=${rev}\nversion=1.18.0-rc.2\nimage=x\nat=${Math.floor(Date.now() / 1000)}\nwhen=now\nsummary=ok\n`;

test.describe("./start.sh move-to-aio: the preflight", () => {
  test("a ready install passes: the dry run's plan, nothing changed without --yes", () => {
    const r = run(["move-to-aio"], (d) => base(d));
    expect(r.out).toContain("Dry run: export from the running install");
    expect(r.out).toContain("Nothing was changed. Run it again with --yes");
    expect(r.out).not.toContain("can't start");
    expect(changing(r.calls)).toEqual([]);
  });

  test("the move's plan names the settings carried over, never their values", () => {
    const r = run(["move-to-aio"], (d) => base(d), { dryRun: freshDryRun() });
    expect(r.out).toContain("settings carried over: TZ SITE_URL GOOGLE_CLIENT_SECRET");
    expect(r.out).not.toContain("kbtest-google-secret-value");
    expect(r.out).not.toMatch(/JWT_SECRET|kbtest-jwt-never/);
    expect(r.out).toContain("no network, no port");
    expect(changing(r.calls)).toEqual([]);
  });

  test("different builds on the two sides: refused, with the way to the same one", () => {
    const r = run(["move-to-aio", "--dry-run", "--yes"], (d) => base(d, {}, "aaaaaaa000000000000000000000000000000000"));
    expect(r.code).toBe(1);
    expect(r.out).toContain("the two sides are different builds");
    expect(r.out).toContain("TIEDENWERK_TAG=next");
    expect(r.out).toContain("git pull");
    expect(r.out).toContain("./start.sh up");
    expect(changing(r.calls)).toEqual([]);
  });

  test("a dry run's container left behind is the move's own under its label from before the rename too; a stranger's is refused", () => {
    for (const [labels, refused] of [
      [{ "app.tiedenwerk.move": "dry-run" }, false],
      [{ "app.kinboard.move": "dry-run" }, false],
      [{}, true],
    ] as const) {
      const r = run(["move-to-aio", "--dry-run", "--yes"], (d) => {
        const sc = base(d, {}, "aaaaaaa000000000000000000000000000000000");
        sc.containers["kinboard-dryrun"] = { running: false, labels: { ...labels } };
        return sc;
      });
      expect(r.out.includes("a container named kinboard-dryrun exists and isn't this command's"), JSON.stringify(labels)).toBe(refused);
    }
  });

  test("a version before 1.18.0-rc.2: refused", () => {
    const r = run(["move-to-aio", "--dry-run", "--yes"], (d) =>
      base(d, { labels: { "com.docker.compose.project": "kinboard", "org.opencontainers.image.version": "1.18.0-rc.1", "org.opencontainers.image.revision": REV } }),
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain("runs Tiedenwerk 1.18.0-rc.1; the move needs 1.18.0-rc.2 or newer");
    expect(changing(r.calls)).toEqual([]);
  });

  test("no dry run of this build in the last 24 hours: the move refuses under --yes", () => {
    for (const dryRun of [undefined, freshDryRun("bbbbbbb000000000000000000000000000000000"), freshDryRun().replace(/at=\d+/, `at=${Math.floor(Date.now() / 1000) - 25 * 3600}`)]) {
      const r = run(["move-to-aio", "--yes"], (d) => base(d), { dryRun });
      expect(r.code).toBe(1);
      expect(r.out).toContain("the move needs a dry run of 1.18.0-rc.2 (d64d12c) from the last 24 hours");
      expect(changing(r.calls)).toEqual([]);
    }
  });

  test("not enough disk for the archive and three times the database: refused", () => {
    const r = run(["move-to-aio", "--dry-run", "--yes"], (d) => ({ ...base(d), dbBytes: String(2 ** 52) }));
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/not enough room on \S+: it has \d+ MB free and needs about \d+ MB/);
    expect(changing(r.calls)).toEqual([]);
  });

  test("a port the new install takes over, also published by another container: refused", () => {
    const r = run(["move-to-aio", "--dry-run", "--yes"], (d) => ({ ...base(d), ps: [...base(d).ps!, "other-app\t192.168.1.5:3001->80/tcp"] }));
    expect(r.code).toBe(1);
    expect(r.out).toContain("port 3001 (tcp) is also published by the container other-app");
    expect(changing(r.calls)).toEqual([]);
  });

  test("another install in the same compose project (two folders called webapp/docker): refused, nothing touched", () => {
    const r = run(["move-to-aio", "--dry-run", "--yes"], (d) => ({
      ...base(d),
      projectPs: ["kinboard-webapp\t" + resolve(d, "../kinboard/webapp/docker"), "other-webapp\t/srv/another/webapp/docker"],
    }));
    expect(r.code).toBe(1);
    expect(r.out).toContain("the compose project 'kinboard' also holds containers of another install: other-webapp (from /srv/another/webapp/docker)");
    expect(changing(r.calls)).toEqual([]);
  });

  test("Unraid: refused before Docker is asked anything, pointing at the guide", () => {
    const r = run(["move-to-aio", "--dry-run", "--yes"], (d) => base(d), { env: { KINBOARD_UNRAID_VERSION_FILE: "<create>" } });
    expect(r.code).toBe(1);
    expect(r.out).toContain("this is Unraid");
    expect(r.out).toContain("wiki/All-in-one#moving-between-the-compose-file-and-the-all-in-one-image");
    // Nothing but start.sh's probe for which Compose there is.
    expect(r.calls.filter((c) => !/^docker compose version( --short)?$/.test(c))).toEqual([]);
  });

  test("a data folder that isn't empty: refused", () => {
    const r = run(["move-to-aio", "--dry-run", "--yes", "--data", "/tmp/../tmp"], (d) => base(d));
    expect(r.code).toBe(1);
    expect(r.out).toContain("the data folder /tmp is not empty");
    expect(changing(r.calls)).toEqual([]);
  });

  test("a reverse proxy other than label-based Traefik: refused, pointing at the guide", () => {
    const r = run(["move-to-aio", "--dry-run", "--yes"], (d) => base(d, { networks: ["kinboard_kinboard", "npm_default"] }));
    expect(r.code).toBe(1);
    expect(r.out).toContain("also on the network(s) npm_default without Traefik labels");
    expect(changing(r.calls)).toEqual([]);
  });

  test("Traefik labels are found, with the network they share", () => {
    const labels = {
      "com.docker.compose.project": "kinboard",
      "org.opencontainers.image.version": "1.18.0-rc.2",
      "org.opencontainers.image.revision": REV,
      "traefik.enable": "true",
      "traefik.http.routers.kinboard-webapp.rule": "Host(`kinboard.example`)",
      "traefik.http.services.kinboard-webapp.loadbalancer.server.url": "http://kinboard-webapp:3000",
    };
    const r = run(["move-to-aio"], (d) => base(d, { labels, networks: ["kinboard_kinboard", "proxy"] }), { dryRun: freshDryRun() });
    expect(r.out).toContain("Traefik in front: network proxy, Host kinboard.example, 3 labels");
    expect(r.out).toContain("on proxy with the webapp's Traefik labels, pointed at kinboard:3000");
    expect(changing(r.calls)).toEqual([]);
  });

  test("run on its own, outside start.sh: refused", () => {
    const r = spawnSync("bash", [join(DOCKER_DIR, "move-to-aio.sh"), "--status"], { encoding: "utf8", env: { ...process.env, PATH: "/usr/bin:/bin", KINBOARD_MOVE_FROM_START: "" } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("run this as ./start.sh move-to-aio");
  });
});

test.describe("./start.sh up after a move", () => {
  const moved = (phase: string) => `phase=${phase}\naio_name=kinboard\nmoved_at=2026-11-28 18:00:00\n`;
  const withAio = (running: boolean) => (d: string) => {
    const s = base(d);
    s.containers.kinboard = { running, image: "ghcr.io/svenger87/kinboard-aio:next" };
    return s;
  };

  test("refuses while the all-in-one container runs, and starts nothing", () => {
    const r = run(["up"], withAio(true), { state: moved("done") });
    expect(r.code).toBe(1);
    expect(r.out).toContain("this install moved to the all-in-one container kinboard");
    expect(r.out).toContain("./start.sh move-to-aio --rollback");
    expect(changing(r.calls)).toEqual([]);
  });

  test("restart refuses the same way", () => {
    const r = run(["restart"], withAio(true), { state: moved("done") });
    expect(r.code).toBe(1);
    expect(changing(r.calls)).toEqual([]);
  });

  test("refuses in the middle of an interrupted move", () => {
    const r = run(["up"], withAio(true), { state: moved("aio") });
    expect(r.code).toBe(1);
    expect(r.out).toContain("was interrupted (aio)");
    expect(r.out).toContain("--resume");
    expect(changing(r.calls)).toEqual([]);
  });

  test("after a rollback, or with no move at all, up goes ahead", () => {
    for (const state of [moved("rolled-back"), undefined]) {
      const r = run(["up"], withAio(false), { state });
      expect(r.out).not.toContain("moved to the all-in-one");
      expect(r.calls.some((c) => c.startsWith("docker compose") && c.includes(" up -d"))).toBe(true);
    }
  });
});
