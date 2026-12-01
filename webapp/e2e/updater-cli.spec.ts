import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * `tiedenwerk-updater` as a command (webapp/docker/tiedenwerk-updater.sh, the
 * image's /usr/local/bin/tiedenwerk-updater), and `kinboard-updater`, its name
 * before the rename, which every compose.yml, Unraid template and `docker run`
 * from before then names as the entrypoint (kinboard-updater.sh, handing over
 * until 2.0). Until this, it ignored its
 * arguments and started the update loop on every call: on an Unraid test
 * install (7.3.4, the all-in-one image, 2026-11-27) `docker exec
 * kinboard-updater kinboard-updater --help` started a second loop beside the
 * container's own. Now:
 *
 *   --help        usage, exit 0, nothing run
 *   --check-now   one check (kinboard-self-update.sh --tick: the loop's own
 *                 check, through the same lock), then exit
 *   --loop        the loop, asked for by name
 *   (none)        the loop only as the container's main process; from a
 *                 shell or docker exec, the usage and exit 2
 *   anything else the usage on stderr, exit 2, nothing run
 *
 * The main-process case needs a real container (PID 1); it was checked in one
 * when this was written (see the PR). Here the wrapper runs next to a stub of
 * the script that records how it was called.
 */

const DOCKER = resolve(__dirname, "../docker");

/**
 * The image's /usr/local/bin, in a folder: both command names, the old
 * name's script wrapper, and a stub of the script that records how it was
 * called and under which names it was marked as the updater's run.
 * `preRename`: the script is there under its old name only.
 */
function rig(opts: { preRename?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kb-updater-cli-"));
  for (const [from, to] of [
    ["tiedenwerk-updater.sh", "tiedenwerk-updater"],
    ["kinboard-updater.sh", "kinboard-updater"],
    ["kinboard-self-update.sh", "kinboard-self-update.sh"],
  ]) {
    copyFileSync(join(DOCKER, from), join(dir, to));
    chmodSync(join(dir, to), 0o755);
  }
  const calls = join(dir, "calls");
  const stub = `echo "TIEDENWERK_UPDATER=$TIEDENWERK_UPDATER KINBOARD_UPDATER=$KINBOARD_UPDATER $*" >> "${calls}"\n`;
  writeFileSync(join(dir, opts.preRename ? "kinboard-self-update.sh" : "tiedenwerk-self-update.sh"), stub);
  const run = (command: string, ...args: string[]) => {
    const r = spawnSync("sh", [join(dir, command), ...args], {
      encoding: "utf8",
      env: { ...process.env, TIEDENWERK_UPDATER: "", KINBOARD_UPDATER: "" },
    });
    return {
      status: r.status,
      stdout: r.stdout,
      stderr: r.stderr,
      calls: existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : [],
    };
  };
  return { dir, run, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

for (const command of ["tiedenwerk-updater", "kinboard-updater"]) {
  test.describe(`${command}'s arguments`, () => {
    test("--help (and -h): the usage on stdout, exit 0, nothing run", () => {
      const r = rig();
      try {
        for (const flag of ["--help", "-h"]) {
          const res = r.run(command, flag);
          expect(res.status, flag).toBe(0);
          expect(res.stdout).toContain("usage: tiedenwerk-updater [--check-now | --loop | --help]");
          for (const word of ["--check-now", "--loop", "update.log"]) expect(res.stdout).toContain(word);
          expect(res.stderr).toBe("");
        }
        expect(r.run(command).calls, "the stub never ran").toEqual([]);
      } finally {
        r.cleanup();
      }
    });

    test("--check-now: one check, the loop's own (--tick, as the updater, under both names), and nothing else", () => {
      const r = rig();
      try {
        const res = r.run(command, "--check-now");
        expect(res.status).toBe(0);
        expect(res.calls).toEqual(["TIEDENWERK_UPDATER=1 KINBOARD_UPDATER=1 --tick"]);
      } finally {
        r.cleanup();
      }
    });

    test("--loop: the loop, asked for by name", () => {
      const r = rig();
      try {
        expect(r.run(command, "--loop").calls).toEqual(["TIEDENWERK_UPDATER=1 KINBOARD_UPDATER=1 --tick-loop"]);
      } finally {
        r.cleanup();
      }
    });

    test("no argument outside the container's main process (docker exec, a shell): the usage, exit 2, no loop", () => {
      const r = rig();
      try {
        const res = r.run(command);
        expect(res.status).toBe(2);
        expect(res.stderr).toContain("usage: tiedenwerk-updater");
        expect(res.calls).toEqual([]);
      } finally {
        r.cleanup();
      }
    });

    test("an unknown argument, or one too many: the usage on stderr, exit 2, nothing run", () => {
      const r = rig();
      try {
        for (const args of [["--bogus"], ["help"], ["--tick-loop"], ["--check-now", "--loop"], ["--help", "x"], [""]]) {
          const res = r.run(command, ...args);
          expect(res.status, args.join(" ")).toBe(2);
          expect(res.stderr, args.join(" ")).toContain("usage: tiedenwerk-updater");
          expect(res.stdout, args.join(" ")).toBe("");
        }
        expect(r.run(command, "--help").calls, "none of them reached the script").toEqual([]);
      } finally {
        r.cleanup();
      }
    });
  });
}

test.describe("the old names, until 2.0", () => {
  test("`docker exec <updater> kinboard-self-update.sh` reaches the script under its new name", () => {
    const r = rig();
    try {
      const res = r.run("kinboard-self-update.sh", "--tick");
      expect(res.status).toBe(0);
      expect(res.calls).toEqual(["TIEDENWERK_UPDATER= KINBOARD_UPDATER= --tick"]);
    } finally {
      r.cleanup();
    }
  });

  test("an image with the script under its old name only: tiedenwerk-updater runs that one", () => {
    const r = rig({ preRename: true });
    try {
      expect(r.run("tiedenwerk-updater", "--check-now").calls).toEqual(["TIEDENWERK_UPDATER=1 KINBOARD_UPDATER=1 --tick"]);
    } finally {
      r.cleanup();
    }
  });

  test("kinboard-updater alone, with nothing to hand over to, says so and runs nothing", () => {
    const r = rig();
    try {
      rmSync(join(r.dir, "tiedenwerk-updater"));
      const res = r.run("kinboard-updater", "--check-now");
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("tiedenwerk-updater is not next to");
      expect(res.calls).toEqual([]);
    } finally {
      r.cleanup();
    }
  });

  test("as the container's main process (PID 1), kinboard-updater with no argument still starts the loop", () => {
    test.skip(spawnSync("docker", ["image", "inspect", "alpine:3.20"]).status !== 0, "needs docker and alpine:3.20");
    const r = rig();
    try {
      // The stub writes to the folder's path as seen from the host; inside, it is /b.
      writeFileSync(join(r.dir, "tiedenwerk-self-update.sh"), 'echo "pid=$$ $*" >> /b/calls\n');
      const out = spawnSync("docker", ["run", "--rm", "--network", "none", "-v", `${r.dir}:/b`, "--entrypoint", "/b/kinboard-updater", "alpine:3.20"], {
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(out.status, out.stderr).toBe(0);
      expect(readFileSync(join(r.dir, "calls"), "utf8").trim()).toBe("pid=1 --tick-loop");
    } finally {
      spawnSync("docker", ["run", "--rm", "-v", `${r.dir}:/b`, "alpine:3.20", "rm", "-f", "/b/calls"]);
      r.cleanup();
    }
  });
});

test("the image carries both names, next to the script they run", () => {
  const df = readFileSync(join(DOCKER, "Dockerfile.webhook"), "utf8");
  expect(df).toContain("COPY tiedenwerk-self-update.sh /usr/local/bin/tiedenwerk-self-update.sh");
  expect(df).toContain("COPY tiedenwerk-updater.sh /usr/local/bin/tiedenwerk-updater");
  expect(df).toContain("COPY kinboard-self-update.sh /usr/local/bin/kinboard-self-update.sh");
  expect(df).toContain("COPY kinboard-updater.sh /usr/local/bin/kinboard-updater");
  expect(df).toMatch(/chmod 0755 [^\n]*\/usr\/local\/bin\/tiedenwerk-updater/);
  expect(df).toMatch(/\/usr\/local\/bin\/kinboard-updater\n/);
  // The healthcheck finds the loop under either name.
  expect(readFileSync(join(DOCKER, "tiedenwerk-updater.sh"), "utf8")).toContain('exec sh "$SCRIPT" --tick-loop');
  expect(df).toContain("pgrep -f 'self-update[.]sh --tick-loop'");
});
