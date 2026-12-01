import { test, expect } from "@playwright/test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

/**
 * tiedenwerk-volume-move (webapp/image/tiedenwerk-volume-move.sh): the one-time
 * move of a one-file install's kinboard-* volumes to the tiedenwerk-* ones.
 * Run here against temporary folders, under the host's sh and under BusyBox
 * (the images' shell and tools), so every guard is exercised without Docker.
 * The real ordering (compose stopping the old database first, a killed
 * PostgreSQL's cluster starting again) is rehearsed on a real stack.
 */
const SCRIPT = join(__dirname, "..", "image", "tiedenwerk-volume-move.sh");
const BUSYBOX = ["/usr/bin/busybox", "/bin/busybox"].find((p) => existsSync(p));
const TOOLS = ["sh", "find", "cp", "mv", "rm", "rmdir", "mkdir", "stat", "touch", "sed", "grep", "head", "cat",
  "chown", "chmod", "sync", "sleep", "date", "printf", "du", "df", "awk", "cut", "dirname", "sort", "tail"];

type Shell = "host" | "busybox";
const SHELLS: Shell[] = BUSYBOX ? ["host", "busybox"] : ["host"];

function rig(shell: Shell) {
  const dir = mkdtempSync(join(tmpdir(), "vmove-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  if (shell === "busybox") for (const t of TOOLS) symlinkSync(BUSYBOX!, join(bin, t));
  const path = shell === "busybox" ? bin : `${bin}:/usr/bin:/bin`;
  const shBin = shell === "busybox" ? join(bin, "sh") : "/bin/sh";
  const run = (kind: string, n: string, o: string, env: Record<string, string> = {}, cmd: string[] = ["sh", "-c", "echo RAN"]) => {
    const r = spawnSync(shBin, [SCRIPT, kind, n, o, "--", ...cmd], {
      encoding: "utf8",
      env: { ...process.env, PATH: path, TIEDENWERK_MOVE_PROBE_SECONDS: "1", ...env },
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}`, ran: r.stdout.includes("RAN") };
  };
  return { dir, run, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The script in the background (for a test that keeps a "postmaster" reading meanwhile). */
function runAsync(dir: string, shell: Shell, args: string[], env: Record<string, string>): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(shell === "busybox" ? join(dir, "bin", "sh") : "/bin/sh", [SCRIPT, ...args, "--", "sh", "-c", "echo RAN"], {
      env: { ...process.env, PATH: shell === "busybox" ? join(dir, "bin") : process.env.PATH, ...env },
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (status) => resolve({ status, out }));
  });
}

/** Every file under a folder, relative path → sha256 (and mode for folders). */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) {
        out[`${relative(root, p)}/`] = (st.mode & 0o777).toString(8);
        walk(p);
      } else {
        out[relative(root, p)] = `${(st.mode & 0o777).toString(8)} ${createHash("sha256").update(readFileSync(p)).digest("hex")}`;
      }
    }
  };
  walk(root);
  return out;
}

function write(p: string, content: string, mode?: number) {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, content, mode === undefined ? undefined : { mode });
}

/** An old volume with data of each kind. */
function oldData(kind: string, d: string) {
  mkdirSync(d, { recursive: true });
  if (kind === "db") {
    write(join(d, "PG_VERSION"), "15\n", 0o600);
    write(join(d, "base", "5", "1259"), "relation bytes", 0o600);
    write(join(d, "global", "pg_control"), "control", 0o600);
    write(join(d, "postgresql.auto.conf"), "# auto\n", 0o600);
  } else if (kind === "config") {
    write(join(d, "secrets", "postgres_password"), "pw-1234", 0o640);
    write(join(d, "secrets", "jwt_secret"), "jwt-5678", 0o640);
    write(join(d, "updater", "update.log"), "log\n");
  } else {
    write(join(d, "files", "fam", "photo.jpg"), "jpeg bytes");
    write(join(d, "files", ".moved-from-storage-api"), "1");
  }
}

const marker = (n: string) => readFileSync(join(n, ".tiedenwerk-move"), "utf8");

for (const shell of SHELLS) {
  test.describe(`volume move (${shell})`, () => {
    for (const kind of ["db", "config", "storage"]) {
      test(`${kind}: copies once, then moves the old content aside, then does nothing`, () => {
        const r = rig(shell);
        try {
          const n = join(r.dir, "new");
          const o = join(r.dir, "old");
          mkdirSync(n);
          oldData(kind, o);
          const before = tree(o);
          const first = r.run(kind, n, o);
          expect(first.status, first.out).toBe(0);
          expect(first.ran).toBe(true);
          expect(first.out).toContain("copying");
          expect(marker(n)).toContain("state=moved");
          const { [".tiedenwerk-move"]: _m, ...copied } = tree(n);
          expect(copied).toEqual(before);
          // The old content is whole, only renamed into its subfolder.
          // Only renamed into its subfolder, beside the note that keeps an old file's database off it.
          expect(readdirSync(o).sort()).toEqual(["MOVED-TO-TIEDENWERK.txt", "moved-to-tiedenwerk"]);
          expect(tree(join(o, "moved-to-tiedenwerk"))).toEqual(before);
          const again = r.run(kind, n, o);
          expect(again.status, again.out).toBe(0);
          expect(again.ran).toBe(true);
          expect(again.out).not.toContain("copying");
          expect(tree(join(o, "moved-to-tiedenwerk"))).toEqual(before);
        } finally {
          r.cleanup();
        }
      });
    }

    test("no old volume mounted: runs the command, touches nothing", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        mkdirSync(n);
        const res = r.run("db", n, join(r.dir, "absent"));
        expect(res.status, res.out).toBe(0);
        expect(res.ran).toBe(true);
        expect(readdirSync(n)).toEqual([]);
      } finally {
        r.cleanup();
      }
    });

    test("a fresh install (both empty): nothing moved, no marker (PostgreSQL's initdb wants an empty folder)", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        mkdirSync(n);
        mkdirSync(o);
        const res = r.run("db", n, o);
        expect(res.status, res.out).toBe(0);
        expect(res.ran).toBe(true);
        expect(readdirSync(n)).toEqual([]);
        expect(readdirSync(o)).toEqual([]);
      } finally {
        r.cleanup();
      }
    });

    test("the same folder twice (a bind mount set under both names): skipped, nothing moved aside", () => {
      const r = rig(shell);
      try {
        const o = join(r.dir, "data");
        oldData("db", o);
        const before = tree(o);
        const res = r.run("db", o, o);
        expect(res.status, res.out).toBe(0);
        expect(res.ran).toBe(true);
        expect(res.out).toContain("same folder");
        // Nothing but the record that the first start's check was done.
        const { [".tiedenwerk-move"]: _m, ...after } = tree(o);
        expect(after).toEqual(before);
        expect(marker(o)).toContain("state=same");
        // A symlink to it is the same folder too.
        symlinkSync(o, join(r.dir, "link"));
        expect(r.run("db", join(r.dir, "link"), o).out).toContain("same folder");
        const { [".tiedenwerk-move"]: _m2, ...after2 } = tree(o);
        expect(after2).toEqual(before);
      } finally {
        r.cleanup();
      }
    });

    test("cut short after the copy, the old one used again: the next start copies again", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        mkdirSync(n);
        oldData("storage", o);
        const cut = r.run("storage", n, o, { TIEDENWERK_MOVE_TEST_STOP: "after-copy" });
        expect(cut.status).toBe(99);
        expect(cut.ran).toBe(false);
        expect(marker(n)).toContain("state=copied");
        expect(existsSync(join(o, "moved-to-tiedenwerk"))).toBe(false);
        // The old install ran in between: a new upload, one removed.
        write(join(o, "files", "fam", "new.jpg"), "newer");
        rmSync(join(o, "files", "fam", "photo.jpg"));
        const before = tree(o);
        const res = r.run("storage", n, o);
        expect(res.status, res.out).toBe(0);
        expect(res.out).toContain("not finished");
        const { [".tiedenwerk-move"]: _m, ...copied } = tree(n);
        expect(copied).toEqual(before);
        expect(marker(n)).toContain("state=moved");
      } finally {
        r.cleanup();
      }
    });

    test("cut short mid-copy (state=copying with a partial copy): cleared and copied again", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        oldData("db", o);
        write(join(n, ".tiedenwerk-move"), "state=copying\n");
        write(join(n, "base", "5", "half"), "partial");
        const before = tree(o);
        const res = r.run("db", n, o);
        expect(res.status, res.out).toBe(0);
        const { [".tiedenwerk-move"]: _m, ...copied } = tree(n);
        expect(copied).toEqual(before);
        expect(existsSync(join(n, "base", "5", "half"))).toBe(false);
      } finally {
        r.cleanup();
      }
    });

    test("cut short after the aside started: the next start finishes it, no second copy", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        mkdirSync(n);
        oldData("config", o);
        const before = tree(o);
        const cut = r.run("config", n, o, { TIEDENWERK_MOVE_TEST_STOP: "aside-started" });
        expect(cut.status).toBe(99);
        const res = r.run("config", n, o);
        expect(res.status, res.out).toBe(0);
        expect(res.out).toContain("finishing");
        expect(res.out).not.toContain("copying");
        expect(readdirSync(o).sort()).toEqual(["MOVED-TO-TIEDENWERK.txt", "moved-to-tiedenwerk"]);
        expect(tree(join(o, "moved-to-tiedenwerk"))).toEqual(before);
        expect(marker(n)).toContain("state=moved");
      } finally {
        r.cleanup();
      }
    });

    test("both hold data and the new one has no record of a move: refused, neither touched", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        oldData("db", o);
        write(join(n, "PG_VERSION"), "15\n");
        write(join(n, "base", "5", "other"), "another install");
        const [bn, bo] = [tree(n), tree(o)];
        const res = r.run("db", n, o);
        expect(res.status).toBe(1);
        expect(res.ran).toBe(false);
        expect(res.out).toContain("both hold data");
        expect(tree(n)).toEqual(bn);
        expect(tree(o)).toEqual(bo);
      } finally {
        r.cleanup();
      }
    });

    test("moved, then an old compose file ran on the old volume again: refused, neither touched", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        mkdirSync(n);
        oldData("db", o);
        expect(r.run("db", n, o).status).toBe(0);
        // The old file's PostgreSQL would refuse the non-empty folder; say
        // someone moved the content back and started it.
        oldData("db", o);
        const [bn, bo] = [tree(n), tree(o)];
        const res = r.run("db", n, o);
        expect(res.status).toBe(1);
        expect(res.out).toContain("has data again");
        expect(tree(n)).toEqual(bn);
        expect(tree(o)).toEqual(bo);
      } finally {
        r.cleanup();
      }
    });

    test("db: a PostgreSQL still reading postmaster.pid on the old volume: refused, nothing copied", async () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        mkdirSync(n);
        oldData("db", o);
        write(join(o, "postmaster.pid"), "57\n/var/lib/postgresql/data\n");
        // A "running postmaster": reads its lock file every 0.2 s.
        const reader = spawn("/bin/sh", ["-c", `while :; do cat "${join(o, "postmaster.pid")}" >/dev/null; sleep 0.2; done`]);
        try {
          await new Promise((res) => setTimeout(res, 300));
          const res = await new Promise<{ status: number | null; out: string }>((resolve) => {
            const p = spawn(shell === "busybox" ? join(r.dir, "bin", "sh") : "/bin/sh", [SCRIPT, "db", n, o, "--", "sh", "-c", "echo RAN"], {
              env: { ...process.env, PATH: shell === "busybox" ? join(r.dir, "bin") : process.env.PATH, TIEDENWERK_MOVE_PROBE_SECONDS: "2" },
            });
            let out = "";
            p.stdout.on("data", (d) => (out += d));
            p.stderr.on("data", (d) => (out += d));
            p.on("close", (status) => resolve({ status, out }));
          });
          expect(res.status, res.out).toBe(1);
          expect(res.out).toContain("still running");
          expect(res.out).not.toContain("RAN");
          expect(readdirSync(n)).toEqual([]);
          expect(existsSync(join(o, "PG_VERSION"))).toBe(true);
        } finally {
          reader.kill();
        }
      } finally {
        r.cleanup();
      }
    });

    test("db: a killed PostgreSQL's leftover postmaster.pid (nobody reads it): copied, without the lock file", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        mkdirSync(n);
        oldData("db", o);
        write(join(o, "postmaster.pid"), "57\n", 0o600);
        const res = r.run("db", n, o);
        expect(res.status, res.out).toBe(0);
        expect(res.out).toContain("stopped, not shut down");
        expect(existsSync(join(n, "PG_VERSION"))).toBe(true);
        expect(existsSync(join(n, "postmaster.pid"))).toBe(false);
        // Kept in the old content, whole.
        expect(existsSync(join(o, "moved-to-tiedenwerk", "postmaster.pid"))).toBe(true);
      } finally {
        r.cleanup();
      }
    });

    test("a copy cut short whose source is gone: refused, the partial copy is not started on", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        mkdirSync(o);
        write(join(n, ".tiedenwerk-move"), "state=copying\n");
        write(join(n, "PG_VERSION"), "15\n");
        const res = r.run("db", n, o);
        expect(res.status).toBe(1);
        expect(res.out).toContain("cut short");
        expect(existsSync(join(n, "PG_VERSION"))).toBe(true);
      } finally {
        r.cleanup();
      }
    });

    test("config: a new folder with other things in it is never cleared; refused, both kept", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        write(join(n, "compose.yml"), "services: {}\n");
        write(join(n, ".env"), "WEBAPP_PORT=3001\n");
        oldData("config", o);
        const [bn, bo] = [tree(n), tree(o)];
        const res = r.run("config", n, o);
        expect(res.status, res.out).toBe(1);
        expect(res.out).toContain("both hold data");
        expect(res.out).toMatch(/MB, last changed/);
        expect(tree(n)).toEqual(bn);
        expect(tree(o)).toEqual(bo);
      } finally {
        r.cleanup();
      }
    });

    test("config: only the secrets and the updater's state are moved, never a folder that sits inside the old one", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        mkdirSync(n);
        oldData("config", o);
        oldData("db", join(o, "db"));
        const db = tree(join(o, "db"));
        const res = r.run("config", n, o);
        expect(res.status, res.out).toBe(0);
        expect(readdirSync(n).sort()).toEqual([".tiedenwerk-move", "secrets", "updater"]);
        expect(tree(join(o, "db")), "the database folder stays where it is, untouched").toEqual(db);
        expect(readdirSync(join(o, "moved-to-tiedenwerk")).sort()).toEqual(["secrets", "updater"]);
      } finally {
        r.cleanup();
      }
    });

    test("not enough free space for a second copy: refused before anything is copied", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        mkdirSync(n);
        oldData("storage", o);
        const before = tree(o);
        const res = r.run("storage", n, o, { TIEDENWERK_MOVE_TEST_FREE_KB: "1000" });
        expect(res.status).toBe(1);
        expect(res.out).toContain("not enough free space");
        expect(readdirSync(n)).toEqual([]);
        expect(tree(o)).toEqual(before);
      } finally {
        r.cleanup();
      }
    });

    test("moved, and the old volume removed and recreated empty: the note is written again, so an old file's database stays off it", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        mkdirSync(n);
        oldData("db", o);
        expect(r.run("db", n, o).status).toBe(0);
        rmSync(o, { recursive: true });
        mkdirSync(o);
        const res = r.run("db", n, o);
        expect(res.status, res.out).toBe(0);
        expect(readdirSync(o)).toEqual(["MOVED-TO-TIEDENWERK.txt"]);
      } finally {
        r.cleanup();
      }
    });

    test("db, one folder under both names: the first start still checks for a running PostgreSQL, then never again", async () => {
      const r = rig(shell);
      try {
        const o = join(r.dir, "data");
        oldData("db", o);
        write(join(o, "postmaster.pid"), "1\n");
        const reader = spawn("/bin/sh", ["-c", `while :; do cat "${join(o, "postmaster.pid")}" >/dev/null; sleep 0.2; done`]);
        try {
          await new Promise((res) => setTimeout(res, 300));
          const live = await runAsync(r.dir, shell, ["db", o, o], { TIEDENWERK_MOVE_PROBE_SECONDS: "2" });
          expect(live.status, live.out).toBe(1);
          expect(live.out).toContain("still running");
        } finally {
          reader.kill();
        }
        const res = r.run("db", o, o);
        expect(res.status, res.out).toBe(0);
        expect(marker(o)).toContain("state=same");
        const again = r.run("db", o, o);
        expect(again.out).not.toContain("checking for");
        expect(again.out).toContain("same folder");
      } finally {
        r.cleanup();
      }
    });

    test("db, one folder under both names on a new install: nothing written, so PostgreSQL's initdb finds it empty", () => {
      // A record written here made initdb refuse, and the database restarted
      // forever (end-to-end run, 2026-11-29).
      const r = rig(shell);
      try {
        const o = join(r.dir, "data");
        mkdirSync(o);
        const first = r.run("db", o, o);
        expect(first.status, first.out).toBe(0);
        expect(first.ran).toBe(true);
        expect(readdirSync(o)).toEqual([]);
      } finally {
        r.cleanup();
      }
    });

    test("db-precheck (init), one folder under both names: never checks, since init runs while this stack's own database still runs on it", async () => {
      // An update (pull, up -d) starts init before Compose recreates db, so the
      // PostgreSQL reading postmaster.pid is this install's own. A check here
      // refused every update of an install made by install.sh (2026-11-29).
      const r = rig(shell);
      try {
        const o = join(r.dir, "data");
        oldData("db", o);
        write(join(o, "postmaster.pid"), "1\n");
        const reader = spawn("/bin/sh", ["-c", `while :; do cat "${join(o, "postmaster.pid")}" >/dev/null; sleep 0.2; done`]);
        try {
          await new Promise((res) => setTimeout(res, 300));
          const pre = await runAsync(r.dir, shell, ["db-precheck", o, o], { TIEDENWERK_MOVE_PROBE_SECONDS: "2" });
          expect(pre.status, pre.out).toBe(0);
          expect(pre.out).not.toContain("checking for");
          expect(pre.out).toContain("RAN");
        } finally {
          reader.kill();
        }
      } finally {
        r.cleanup();
      }
    });

    test("db-precheck (init): refuses a running PostgreSQL before anything moves; a passed check spares the db step a second wait", async () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        const record = join(r.dir, "config", "bin", ".db-checked");
        mkdirSync(n);
        oldData("db", o);
        write(join(o, "postmaster.pid"), "1\n");
        const reader = spawn("/bin/sh", ["-c", `while :; do cat "${join(o, "postmaster.pid")}" >/dev/null; sleep 0.2; done`]);
        try {
          await new Promise((res) => setTimeout(res, 300));
          const live = await runAsync(r.dir, shell, ["db-precheck", n, o], { TIEDENWERK_MOVE_PROBE_SECONDS: "2", TIEDENWERK_MOVE_CHECK_RECORD: record });
          expect(live.status, live.out).toBe(1);
          expect(live.out).toContain("still running");
          expect(existsSync(record)).toBe(false);
        } finally {
          reader.kill();
        }
        const pre = r.run("db-precheck", n, o, { TIEDENWERK_MOVE_CHECK_RECORD: record });
        expect(pre.status, pre.out).toBe(0);
        expect(existsSync(record)).toBe(true);
        expect(readdirSync(n), "the precheck moves nothing").toEqual([]);
        const res = r.run("db", n, o, { TIEDENWERK_MOVE_CHECK_RECORD: record, TIEDENWERK_MOVE_PROBE_SECONDS: "30" });
        expect(res.status, res.out).toBe(0);
        expect(res.out).toContain("init checked a moment ago");
        expect(marker(n)).toContain("state=moved");
      } finally {
        r.cleanup();
      }
    });
    test("config: an updater that started first left its log in the new volume: still moved (only the secrets count)", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        write(join(n, "updater", "update.log"), "the new updater's first line\n");
        oldData("config", o);
        const res = r.run("config", n, o);
        expect(res.status, res.out).toBe(0);
        expect(readFileSync(join(n, "secrets", "postgres_password"), "utf8")).toBe("pw-1234");
        expect(marker(n)).toContain("state=moved");
      } finally {
        r.cleanup();
      }
    });

    test("config: an old volume with only an updater log and no secrets has nothing to move", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        mkdirSync(n);
        write(join(o, "updater", "update.log"), "log\n");
        const res = r.run("config", n, o);
        expect(res.status, res.out).toBe(0);
        expect(readdirSync(n)).toEqual([]);
        expect(existsSync(join(o, "updater", "update.log"))).toBe(true);
      } finally {
        r.cleanup();
      }
    });

    test("the way back taken (data copied back, the new volume removed): moved again, the first move's leftover kept under a dated name", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        mkdirSync(n);
        oldData("db", o);
        const first = tree(o);
        expect(r.run("db", n, o).status).toBe(0);
        // UPGRADING.md's way back: the new volume's content copied into the old one, then the new volume removed.
        oldData("db", o);
        write(join(o, "base", "5", "written-on-the-new-install"), "later");
        rmSync(n, { recursive: true });
        mkdirSync(n);
        const back = tree(o);
        const res = r.run("db", n, o);
        expect(res.status, res.out).toBe(0);
        expect(res.out).toContain("used again");
        expect(existsSync(join(n, "base", "5", "written-on-the-new-install"))).toBe(true);
        // The old volume: this move's aside folder, and the first one's under a dated name.
        const top = readdirSync(o).sort();
        expect(top).toHaveLength(3);
        expect(top.slice(0, 2)).toEqual(["MOVED-TO-TIEDENWERK.txt", "moved-to-tiedenwerk"]);
        expect(top[2]).toMatch(/^moved-to-tiedenwerk\.\d{8}T\d{6}Z$/);
        expect(tree(join(o, top[2]))).toEqual(first);
        const { [".tiedenwerk-move"]: _m, ...copied } = tree(n);
        const { ...want } = Object.fromEntries(Object.entries(back).filter(([k]) => !k.startsWith("moved-to-tiedenwerk") && !k.startsWith("MOVED-TO-TIEDENWERK")));
        expect(copied).toEqual(want);
      } finally {
        r.cleanup();
      }
    });

    test("the way back taken but the new volume kept: refused, neither touched", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        mkdirSync(n);
        oldData("storage", o);
        expect(r.run("storage", n, o).status).toBe(0);
        write(join(o, "files", "fam", "copied-back.jpg"), "x");
        const [bn, bo] = [tree(n), tree(o)];
        const res = r.run("storage", n, o);
        expect(res.status).toBe(1);
        expect(res.out).toContain("both hold data");
        expect(tree(n)).toEqual(bn);
        expect(tree(o)).toEqual(bo);
      } finally {
        r.cleanup();
      }
    });

    test("an empty aside folder left by a way back is ignored, and the move runs again", () => {
      const r = rig(shell);
      try {
        const n = join(r.dir, "new");
        const o = join(r.dir, "old");
        mkdirSync(n);
        oldData("storage", o);
        mkdirSync(join(o, "moved-to-tiedenwerk"));
        const res = r.run("storage", n, o);
        expect(res.status, res.out).toBe(0);
        expect(marker(n)).toContain("state=moved");
        expect(existsSync(join(n, "files", "fam", "photo.jpg"))).toBe(true);
      } finally {
        r.cleanup();
      }
    });
  });
}

test("the old volume's folder names in the script match what UPGRADING.md's way back moves", () => {
  const script = readFileSync(SCRIPT, "utf8");
  const upgrading = readFileSync(join(__dirname, "..", "..", "UPGRADING.md"), "utf8");
  expect(script).toContain("ASIDE=moved-to-tiedenwerk\n");
  expect(script).toContain("MARK=.tiedenwerk-move\n");
  expect(upgrading).toContain("moved-to-tiedenwerk");
  expect(upgrading).toContain(".tiedenwerk-move");
});
