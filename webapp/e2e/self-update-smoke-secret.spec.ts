import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * After it recreates the webapp, the updater runs the deep health check
 * (`/api/health?deep=1`) inside the webapp container, behind the scheduled
 * jobs' secret. On compose.yml that secret is not in the container's
 * environment (the entrypoint hands it to the server only), so the command
 * reads the secrets store's cron_secret. It looked only in /kinboard/secrets,
 * the mount point from before the rename, which compose.yml keeps in the
 * webapp only until 2.0. Without it the check was called with an empty
 * secret, answered 401, and the update passed on the plain health check.
 *
 * The updater's specs answer this exec in their stand-in Docker, so here the
 * command's real text (SMOKE_SH in tiedenwerk-self-update.sh) runs in a shell
 * against throwaway folders, with a stand-in curl. The text is taken as the
 * script defines it; the two mount points are swapped for folders of the
 * test's own, the only change made to it.
 */

const SCRIPT = join(__dirname, "..", "docker", "tiedenwerk-self-update.sh");

/** The value of a shell variable the script defines, as the script would expand it. */
function scriptVar(name: string): string {
  const source = readFileSync(SCRIPT, "utf8");
  const defs = ["CONFIG_MOUNTS", "SECRETS_DIR_SH", "STORED_SECRETS_SH", "SMOKE_SH"]
    .map((v) => source.match(new RegExp(`^${v}=.*$`, "m"))?.[0])
    .filter((l): l is string => !!l);
  if (!defs.some((l) => l.startsWith(`${name}=`))) throw new Error(`${name} not found`);
  const r = spawnSync("sh", ["-c", `${defs.join("\n")}\nprintf '%s' "$${name}"`], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
}

const SHELLS = (() => {
  const found: string[][] = [];
  if (spawnSync("busybox", ["true"]).status === 0) found.push(["busybox", "sh"]);
  found.push(["/bin/sh"]);
  return found;
})();

let root: string;
let bin: string;
let newDir: string;
let oldDir: string;

test.beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tw-smoke-secret-"));
  bin = join(root, "bin");
  newDir = join(root, "tiedenwerk", "secrets");
  oldDir = join(root, "kinboard", "secrets");
  mkdirSync(bin);
  // curl stands in for the container's: it notes the header it was given and answers 200.
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh\nfor a in "$@"; do case "$a" in Authorization:*) printf '%s\\n' "$a" > "${root}/called" ;; esac; done\nprintf '{"deep":{"ok":true}}\\n200'\n`,
  );
  chmodSync(join(bin, "curl"), 0o755);
});
test.afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The two mount points, wherever the text names them, swapped for the test's folders. */
function local(text: string) {
  return text.replace(/(?<![\w.:])\/(tiedenwerk|kinboard)(?=[/\s;'"]|$)/g, (_m, name) => join(root, name));
}

function smoke(shell: string[], env: Record<string, string> = {}) {
  const r = spawnSync(shell[0], [...shell.slice(1), "-c", local(scriptVar("SMOKE_SH"))], {
    // Only PATH: a CRON_SECRET or *_SECRETS_DIR in the test's own environment must not leak in.
    env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, ...env },
    encoding: "utf8",
  });
  const called = existsSync(join(root, "called")) ? readFileSync(join(root, "called"), "utf8").trim() : null;
  const lines = r.stdout.split("\n");
  return { status: r.status, code: lines[lines.length - 1], called };
}

function store(dir: string, cron: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cron_secret"), `${cron}\n`);
}

test("the deep check and the log redaction find the store the same way", () => {
  const resolver = scriptVar("SECRETS_DIR_SH");
  expect(scriptVar("SMOKE_SH").startsWith(resolver)).toBe(true);
  expect(scriptVar("STORED_SECRETS_SH").startsWith(resolver)).toBe(true);
  // The mount points, new name first, named in one place.
  expect(scriptVar("CONFIG_MOUNTS")).toBe("/tiedenwerk /kinboard");
  const source = readFileSync(SCRIPT, "utf8");
  expect(source.match(/\/kinboard\/secrets/g) ?? [], "no hard-coded old store path left in code").toEqual([]);
});

test("the command passes `sh -n`", () => {
  for (const shell of SHELLS) {
    const r = spawnSync(shell[0], [...shell.slice(1), "-n", "-c", scriptVar("SMOKE_SH")], { encoding: "utf8" });
    expect(r.status, `${shell.join(" ")}: ${r.stderr}`).toBe(0);
  }
});

for (const shell of SHELLS) {
  test.describe(shell.join(" "), () => {
    test("the store at the new place (compose.yml since the rename)", () => {
      store(newDir, "from-new");
      const r = smoke(shell);
      expect(r.called).toBe("Authorization: Bearer from-new");
      expect(r.code).toBe("200");
    });

    test("the store at the old place only (a compose.yml from before the rename)", () => {
      store(oldDir, "from-old");
      expect(smoke(shell).called).toBe("Authorization: Bearer from-old");
    });

    test("both places: the new one wins", () => {
      store(newDir, "from-new");
      store(oldDir, "from-old");
      expect(smoke(shell).called).toBe("Authorization: Bearer from-new");
    });

    test("neither place and no variable: the check is not called, and says why", () => {
      const r = smoke(shell);
      expect(r.status).toBe(0);
      expect(r.called, "never called with an empty secret").toBeNull();
      expect(r.code).toBe("no-cron-secret");
    });

    test("a store without cron_secret: not called either", () => {
      mkdirSync(newDir, { recursive: true });
      writeFileSync(join(newDir, "jwt_secret"), "x\n");
      const r = smoke(shell);
      expect(r.called).toBeNull();
      expect(r.code).toBe("no-cron-secret");
    });

    test("CRON_SECRET in the environment (a legacy install) wins over the store", () => {
      store(newDir, "from-new");
      expect(smoke(shell, { CRON_SECRET: "from-the-env" }).called).toBe("Authorization: Bearer from-the-env");
    });

    test("TIEDENWERK_SECRETS_DIR, then KINBOARD_SECRETS_DIR (the all-in-one image), before the mount points", () => {
      const a = join(root, "aio-new");
      const b = join(root, "aio-old");
      store(a, "from-tiedenwerk-var");
      store(b, "from-kinboard-var");
      store(newDir, "from-default");
      expect(smoke(shell, { TIEDENWERK_SECRETS_DIR: a, KINBOARD_SECRETS_DIR: b }).called).toBe(
        "Authorization: Bearer from-tiedenwerk-var",
      );
      rmSync(join(root, "called"));
      expect(smoke(shell, { KINBOARD_SECRETS_DIR: b }).called).toBe("Authorization: Bearer from-kinboard-var");
    });
  });
}
