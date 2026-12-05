import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The updater takes secrets out of the log excerpt a failed update shows in
 * Settings, and among them the ones the stack keeps as files. It reads those
 * with a small script it runs inside the database container
 * (STORED_SECRETS_SH in tiedenwerk-self-update.sh). The specs of the updater
 * run against a stand-in Docker, which answers that exec itself — so the
 * script's own text was never run, and nobody saw that it looked only in
 * /kinboard/secrets: since the rename, compose.yml mounts the config folder
 * at /tiedenwerk in the database, the script found nothing, said so with
 * success, and the excerpt was redacted without the stored secrets.
 *
 * Here the real text runs in a shell (BusyBox sh where there is one, as in
 * the updater's Alpine image; else /bin/sh) against throwaway folders. Its
 * two built-in places are swapped for folders of the test's own, the only
 * change made to it.
 */

const SCRIPT = join(__dirname, "..", "docker", "tiedenwerk-self-update.sh");

/** STORED_SECRETS_SH as the script expands it (it starts with the shared SECRETS_DIR_SH). */
function storedSecretsSh(): string {
  const source = readFileSync(SCRIPT, "utf8");
  const defs = ["CONFIG_MOUNTS", "SECRETS_DIR_SH", "STORED_SECRETS_SH"].map((v) => {
    const line = source.match(new RegExp(`^${v}=.*$`, "m"))?.[0];
    if (!line) throw new Error(`${v} not found`);
    return line;
  });
  const r = spawnSync("sh", ["-c", `${defs.join("\n")}\nprintf '%s' "$STORED_SECRETS_SH"`], { encoding: "utf8" });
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
let newDir: string;
let oldDir: string;

test.beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tw-stored-secrets-"));
  newDir = join(root, "tiedenwerk", "secrets");
  oldDir = join(root, "kinboard", "secrets");
});
test.afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(shell: string[], env: Record<string, string> = {}) {
  const text = storedSecretsSh();
  // The two mount points; newDir and oldDir are their secrets/ folders.
  const local = text.replace("/tiedenwerk ", `${join(root, "tiedenwerk")} `).replace("/kinboard;", `${join(root, "kinboard")};`);
  const r = spawnSync(shell[0], [...shell.slice(1), "-c", local], {
    // Only PATH: a *_SECRETS_DIR in the test's own environment must not leak in.
    env: { NODE_ENV: "test", PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
    encoding: "utf8",
  });
  return { status: r.status, out: r.stdout };
}

function store(dir: string, files: Record<string, string>) {
  mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), value);
}

test("the script names both places once each, the new one first", () => {
  const text = storedSecretsSh();
  expect(text).toContain("for c in /tiedenwerk /kinboard;");
  expect(text.split("/tiedenwerk").length - 1).toBe(1);
  expect(text.split("/kinboard").length - 1).toBe(1);
});

test("the script passes `sh -n`", () => {
  for (const shell of SHELLS) {
    const r = spawnSync(shell[0], [...shell.slice(1), "-n", "-c", storedSecretsSh()], { encoding: "utf8" });
    expect(r.status, `${shell.join(" ")}: ${r.stderr}`).toBe(0);
  }
});

for (const shell of SHELLS) {
  test.describe(shell.join(" "), () => {
    test("reads the store at the new place (compose.yml since the rename)", () => {
      store(newDir, { jwt_secret: "jwt-from-new", vapid_private_key: "vapid-line-1\nvapid-line-2\n" });
      const r = run(shell);
      expect(r.status).toBe(0);
      expect(r.out.split("\n").filter(Boolean).sort()).toEqual(
        ["STORED_SECRET=jwt-from-new", "STORED_SECRET=vapid-line-1", "STORED_SECRET=vapid-line-2"].sort(),
      );
    });

    test("reads the store at the old place (a compose.yml from before the rename)", () => {
      store(oldDir, { postgres_password: "pg-from-old" });
      const r = run(shell);
      expect(r.status).toBe(0);
      expect(r.out).toBe("STORED_SECRET=pg-from-old\n");
    });

    test("prefers the new place when both are there", () => {
      store(newDir, { a: "from-new" });
      store(oldDir, { a: "from-old" });
      const r = run(shell);
      expect(r.status).toBe(0);
      expect(r.out).toBe("STORED_SECRET=from-new\n");
    });

    test("fails when there is no store at all, so the excerpt is withheld", () => {
      const r = run(shell);
      expect(r.status).not.toBe(0);
      expect(r.out).toBe("");
    });

    test("fails when the folder a variable names is not there", () => {
      store(newDir, { a: "x" });
      const r = run(shell, { TIEDENWERK_SECRETS_DIR: join(root, "elsewhere") });
      expect(r.status).not.toBe(0);
      expect(r.out).toBe("");
    });

    test("an empty store is success, and nothing", () => {
      mkdirSync(newDir, { recursive: true });
      const r = run(shell);
      expect(r.status).toBe(0);
      expect(r.out).toBe("");
    });

    test("TIEDENWERK_SECRETS_DIR wins, then KINBOARD_SECRETS_DIR (the all-in-one image)", () => {
      const a = join(root, "aio-new");
      const b = join(root, "aio-old");
      store(a, { k: "from-tiedenwerk-var" });
      store(b, { k: "from-kinboard-var" });
      store(newDir, { k: "from-default" });
      expect(run(shell, { TIEDENWERK_SECRETS_DIR: a, KINBOARD_SECRETS_DIR: b }).out).toBe("STORED_SECRET=from-tiedenwerk-var\n");
      expect(run(shell, { KINBOARD_SECRETS_DIR: b }).out).toBe("STORED_SECRET=from-kinboard-var\n");
    });

    test("a file that cannot be read fails the read", () => {
      // Root reads any file, so this case means something only without it.
      test.skip(process.getuid?.() === 0, "running as root");
      store(newDir, { ok: "fine", locked: "hidden" });
      chmodSync(join(newDir, "locked"), 0o000);
      const r = run(shell);
      expect(r.status).toBe(3);
    });

    test("a value is printed, never expanded", () => {
      store(newDir, { tricky: "$(echo pwned) `id` $HOME \\n %s" });
      const r = run(shell);
      expect(r.status).toBe(0);
      expect(r.out).toBe("STORED_SECRET=$(echo pwned) `id` $HOME \\n %s\n");
    });
  });
}
