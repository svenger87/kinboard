import { test, expect } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * `./start.sh adopt` (RFC-023 §5.2, PR 9) without containers: what it refuses
 * before it changes anything, and the git stack's commands refusing once an
 * install is adopted. The real run (a v1.51.0 install adopted, failed adopts
 * rolled back, --rollback) is scripts/rigs/test-adopt.sh.
 */

const REPO = resolve(__dirname, "../..");

/** A copy of the tracked files with a git install's .env, and a `docker` that knows nothing runs. */
function checkout(envExtra = "") {
  const dir = mkdtempSync(join(tmpdir(), "start-adopt-"));
  execFileSync("bash", ["-c", `cd "$1" && git ls-files -z | tar --null -T - -c | tar -x -C "$2"`, "_", REPO, dir]);
  const docker = join(dir, "webapp/docker");
  writeFileSync(
    join(docker, ".env"),
    `PROJECT_NAME=kbtest\nCOMPOSE_PROJECT_NAME=kbtest\nDATA_DIR=./data\nPOSTGRES_PASSWORD=pw-${"a".repeat(20)}\nJWT_SECRET=${"b".repeat(64)}\nGOOGLE_CLIENT_SECRET=never-printed\n${envExtra}`,
  );
  const bin = join(dir, ".bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
echo "$*" >> "${join(bin, "calls")}"
case "$1 $2" in
  "compose version") case "$*" in *--short*) echo 2.30.0 ;; *) echo "Docker Compose version v2.30.0" ;; esac; exit 0 ;;
esac
case "$1" in inspect) exit 1 ;; esac
exit 0
`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  return { dir, docker, bin };
}

function startSh(c: ReturnType<typeof checkout>, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync("bash", [join(c.docker, "start.sh"), ...args], {
    cwd: c.docker,
    encoding: "utf8",
    env: { NODE_ENV: "test", HOME: c.dir, PATH: `${c.bin}:/usr/bin:/bin`, ...env },
    input: "",
    timeout: 60_000,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const calls = (c: ReturnType<typeof checkout>) =>
  existsSync(join(c.bin, "calls")) ? readFileSync(join(c.bin, "calls"), "utf8").trim().split("\n") : [];

/** Calls that would change something: anything but reading. */
const changing = (c: ReturnType<typeof checkout>) =>
  calls(c).filter((l) => !/^(compose version|inspect |compose -f docker-compose.yml config|info)/.test(l));

test.describe("./start.sh adopt refuses before changing anything", () => {
  test("adopt.sh run on its own refuses", () => {
    const c = checkout();
    try {
      const r = spawnSync("bash", [join(c.docker, "adopt.sh"), "--yes"], { cwd: c.docker, encoding: "utf8" });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("run this as ./start.sh adopt");
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
    }
  });

  test("--help names the options and needs nothing", () => {
    const c = checkout();
    try {
      const r = startSh(c, ["adopt", "--help"]);
      expect(r.code).toBe(0);
      for (const o of ["--dry-run", "--yes", "--status", "--rollback"]) expect(r.out).toContain(o);
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
    }
  });

  test("an overlay, a root .env and a stopped stack: every reason named, nothing written", () => {
    const c = checkout('COMPOSE_FILES="-f docker-compose.yml -f docker-compose.traefik.yml"\n');
    try {
      writeFileSync(join(c.dir, ".env"), "MINE=1\n");
      const r = startSh(c, ["adopt", "--yes"]);
      expect(r.code).toBe(1);
      expect(r.out).toContain("overlays adopt doesn't carry over: docker-compose.traefik.yml");
      expect(r.out).toContain(".env already exists");
      expect(r.out).toContain("the git stack is not running (kbtest-webapp, kbtest-db)");
      expect(r.out).toContain("Nothing was changed.");
      expect(r.out).not.toContain("never-printed");
      expect(r.out).not.toContain("pw-aaaa");
      expect(readFileSync(join(c.dir, ".env"), "utf8")).toBe("MINE=1\n");
      expect(existsSync(join(c.docker, ".adopt/state"))).toBe(false);
      expect(changing(c)).toEqual([]);
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
    }
  });

  test("a recorded move to the all-in-one image is a refusal too", () => {
    const c = checkout();
    try {
      mkdirSync(join(c.docker, ".move-to-aio"));
      writeFileSync(join(c.docker, ".move-to-aio/state"), "phase=rolled-back\n");
      const r = startSh(c, ["adopt", "--dry-run"]);
      expect(r.code).toBe(1);
      expect(r.out).toContain("a move to the all-in-one image on record");
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
    }
  });

  test("--rollback with nothing adopted refuses", () => {
    const c = checkout();
    try {
      const r = startSh(c, ["adopt", "--rollback", "--yes"]);
      expect(r.code).toBe(1);
      expect(r.out).toContain("nothing to roll back");
      expect(changing(c)).toEqual([]);
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
    }
  });
});

test.describe("an adopted install: the git stack's commands refuse", () => {
  function adopted(phase: string) {
    const c = checkout();
    mkdirSync(join(c.docker, ".adopt"));
    writeFileSync(join(c.docker, ".adopt/state"), `phase=${phase}\nadopted_at=2026-12-03 12:00:00\n`);
    return c;
  }

  for (const cmd of ["up", "down", "restart", "migrate", "seed-demo", "move-to-aio"]) {
    test(`./start.sh ${cmd} after an adopt`, () => {
      const c = adopted("done");
      try {
        const r = startSh(c, [cmd]);
        expect(r.code).toBe(1);
        expect(r.out).toContain("this install was adopted (2026-12-03 12:00:00)");
        expect(r.out).toContain(`./start.sh ${cmd} would act on the old git stack's files`);
        expect(r.out).toContain("./start.sh adopt --rollback");
        expect(changing(c)).toEqual([]);
      } finally {
        rmSync(c.dir, { recursive: true, force: true });
      }
    });
  }

  test("an interrupted adopt: up points at --rollback", () => {
    const c = adopted("starting-new");
    try {
      const r = startSh(c, ["up"]);
      expect(r.code).toBe(1);
      expect(r.out).toContain("an adopt was interrupted (starting-new)");
      expect(r.out).toContain("./start.sh adopt --rollback");
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
    }
  });

  test("adopt itself refuses a second time, and --status says what happened", () => {
    const c = adopted("done");
    try {
      const again = startSh(c, ["adopt", "--yes"]);
      expect(again.code).toBe(1);
      expect(again.out).toContain("this install is adopted already");
      const status = startSh(c, ["adopt", "--status"]);
      expect(status.code).toBe(0);
      expect(status.out).toContain("Adopted on 2026-12-03 12:00:00");
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
    }
  });

  test("rolled back: the git stack's commands work again", () => {
    const c = adopted("rolled-back");
    try {
      const r = startSh(c, ["down"]);
      expect(r.code, r.out).toBe(0);
      expect(calls(c)).toContain("compose -f docker-compose.yml down");
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
    }
  });
});
