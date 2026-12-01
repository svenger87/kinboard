import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";

/**
 * `./start.sh migrate-env` copies .env, which holds every secret of the
 * install, twice: a backup and a working copy. Neither may be readable by
 * more people than .env itself, the working copy must not outlive the run,
 * success or failure, and .env keeps its own mode (written over, not moved).
 *
 * The working copy is checked while it exists: `awk` is a shim on PATH that
 * records the mode of every working copy present when it runs (the shell has
 * already created it for awk's output), then runs the real awk, or fails when
 * FAIL_AWK is set. Every run is under umask 022, the common default that would
 * make a file written with a plain `>` 0644.
 *
 * No stack needed: migrate-env never calls docker.
 */
const START_SH = resolve("docker/start.sh");
const ENV = [
  "PROJECT_NAME=kinboard",
  "POSTGRES_PASSWORD=not-a-real-secret",
  "KINBOARD_TAG=next",
  "KINBOARD_PROJECT_DIR=/srv/kinboard",
  "KINBOARD_PRESENCE_TOKEN=also-not-real",
  "",
].join("\n");

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "migrate-env-"));
  const bin = join(dir, "bin");
  const work = join(dir, "docker");
  mkdirSync(bin);
  mkdirSync(work);
  copyFileSync(START_SH, join(work, "start.sh"));
  // The renamed settings' helper, which start.sh sources from its own folder.
  copyFileSync(join(dirname(START_SH), "env-names.sh"), join(work, "env-names.sh"));
  copyFileSync(join(dirname(START_SH), "migrate-env.sh"), join(work, "migrate-env.sh"));
  chmodSync(join(work, "start.sh"), 0o755);
  const realAwk = spawnSync("bash", ["-c", "command -v awk"], { encoding: "utf8" }).stdout.trim();
  const modes = join(dir, "modes.log");
  writeFileSync(
    join(bin, "awk"),
    [
      "#!/usr/bin/env bash",
      `for f in .env.migrate-env.*; do [ -e "$f" ] && stat -c '%a' "$f" >> '${modes}'; done`,
      '[ -n "${FAIL_AWK:-}" ] && exit 1',
      `exec '${realAwk}' "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  writeFileSync(join(work, ".env"), ENV);
  chmodSync(join(work, ".env"), 0o600);
  const run = (extraEnv: Record<string, string> = {}) =>
    spawnSync("bash", ["-c", "umask 022 && exec ./start.sh migrate-env"], {
      cwd: work,
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...extraEnv },
    });
  const mode = (f: string) => (statSync(join(work, f)).mode & 0o777).toString(8);
  const leftovers = () => readdirSync(work).filter((f) => f.startsWith(".env.migrate-env."));
  const backups = () => readdirSync(work).filter((f) => f.startsWith(".env.pre-migrate-env-"));
  const recordedModes = () => {
    try {
      return readFileSync(modes, "utf8").trim().split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  return { dir, work, run, mode, leftovers, backups, recordedModes };
}

test("a successful run: copies no wider than 0600, no working copy left, .env keeps 0600", () => {
  const r = rig();
  try {
    const out = r.run();
    expect(out.status, out.stderr).toBe(0);
    const env = readFileSync(join(r.work, ".env"), "utf8");
    expect(env).toContain("TIEDENWERK_TAG=next");
    expect(env).not.toMatch(/^KINBOARD_/m);
    expect(r.mode(".env")).toBe("600");
    // The working copy existed while awk ran, at 0600, and is gone now.
    expect(r.recordedModes()).toEqual(["600"]);
    expect(r.leftovers()).toEqual([]);
    // The backup: as narrow as .env, named in the output; no secret printed.
    expect(r.backups()).toHaveLength(1);
    expect(r.mode(r.backups()[0])).toBe("600");
    expect(out.stdout).toContain(r.backups()[0]);
    expect(out.stdout + out.stderr).not.toContain("also-not-real");
    expect(out.stdout + out.stderr).not.toContain("not-a-real-secret");
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test("awk fails: .env unchanged, the error names the backup, no working copy left", () => {
  const r = rig();
  try {
    const out = r.run({ FAIL_AWK: "1" });
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain("ERROR: rename failed; .env is unchanged");
    expect(out.stderr).toContain(r.backups()[0]);
    expect(readFileSync(join(r.work, ".env"), "utf8")).toBe(ENV);
    expect(r.mode(".env")).toBe("600");
    expect(r.recordedModes()).toEqual(["600"]);
    expect(r.leftovers()).toEqual([]);
    expect(r.mode(r.backups()[0])).toBe("600");
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test("the write-back fails: the error says how to restore, no working copy left", () => {
  const r = rig();
  try {
    // .env not writable, so `cat … > .env` fails.
    chmodSync(join(r.work, ".env"), 0o400);
    const out = r.run();
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain("ERROR: could not write .env");
    expect(readFileSync(join(r.work, ".env"), "utf8")).toBe(ENV);
    expect(r.recordedModes()).toEqual(["600"]);
    expect(r.leftovers()).toEqual([]);
    // The backup takes .env's mode, which here is narrower still.
    expect(r.mode(r.backups()[0])).toBe("400");
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});
