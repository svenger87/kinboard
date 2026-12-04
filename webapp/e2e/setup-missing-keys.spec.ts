import { test, expect } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeVapidDockerStub, STUB_VAPID_PUBLIC } from "./helpers/vapid-docker-stub";

/**
 * setup.sh runs under `set -euo pipefail`, and it read existing keys with
 * `$(grep -E "^KEY=" .env | head -n1 | cut …)`. When the key isn't in the
 * file at all, grep exits 1, pipefail carries that out of the substitution,
 * and `set -e` ends the script on the spot — no message, exit 1, half the
 * .env written. An .env from before a key existed, or one written by hand
 * without ANON_KEY, hit it. So did an .env without the optional
 * OPENWEATHERMAP_API_KEY or Google client: the summary at the end read them
 * the same way, and the self-update, which runs setup.sh before it touches a
 * container, stopped with "setup.sh failed" on every check.
 *
 * Every read of an existing key now goes through `env_first`, which cannot
 * fail. The list of keys removed below is read off the script, so a key a
 * later change starts reading is covered without anyone adding it here.
 *
 * This runs the real script on a copy of the repository, so it covers the
 * pipelines as they are, not a reimplementation of them.
 */

const repo = resolve(__dirname, "../..");
const setupSource = readFileSync(join(repo, "setup.sh"), "utf8");

/** Every .env key setup.sh reads by name: through env_first, a prompt, the
 *  summary loop at the end, or (in an older shape) a bare grep. */
function keysTheScriptReads(): string[] {
  const keys = new Set<string>();
  const patterns = [
    /\benv_first\s+([A-Z][A-Z0-9_]*)\b/g,
    /\bprompt_for_key\s+([A-Z][A-Z0-9_]*)\b/g,
    /grep -E\s+["']\^([A-Z][A-Z0-9_]*)=/g,
  ];
  for (const re of patterns) for (const m of setupSource.matchAll(re)) keys.add(m[1]);
  for (const m of setupSource.matchAll(/^\s*for key in ([A-Z0-9_ ]+); do/gm)) {
    for (const k of m[1].trim().split(/\s+/)) keys.add(k);
  }
  return [...keys].sort();
}

function freshCopy(): string {
  const dir = mkdtempSync(join(tmpdir(), "setup-keys-"));
  // The tracked files as they are in the working tree, so an uncommitted
  // setup.sh is what runs.
  execFileSync("bash", ["-c", `cd "$1" && git ls-files -z | tar --null -T - -c | tar -x -C "$2"`, "_", repo, dir]);
  return dir;
}

function stubPath(dir: string): string {
  const bin = join(dir, ".stub-bin");
  mkdirSync(bin, { recursive: true });
  writeVapidDockerStub(bin);
  return `${bin}:${process.env.PATH}`;
}

// A `docker` that prints a fixed push key pair, so no image is pulled.
function runSetup(dir: string) {
  return spawnSync("./setup.sh", ["--non-interactive"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, PATH: stubPath(dir) },
  });
}

function removeKeys(envPath: string, removed: string[]) {
  const kept = readFileSync(envPath, "utf8")
    .split("\n")
    .filter((l) => !removed.some((k) => l.startsWith(`${k}=`)))
    .join("\n");
  writeFileSync(envPath, kept);
}

test("the key list read off setup.sh includes the optional keys of the summary and the prompts", () => {
  const keys = keysTheScriptReads();
  for (const k of [
    "ANON_KEY",
    "SERVICE_ROLE_KEY",
    "VAPID_PUBLIC_KEY",
    "OPENWEATHERMAP_API_KEY",
    "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET",
    "SMTP_ADMIN_EMAIL",
  ]) {
    expect(keys).toContain(k);
  }
});

test("setup.sh reads existing keys only in ways that survive a missing key", () => {
  // A command substitution that starts with grep fails when grep finds
  // nothing; under pipefail that ends the script unless the line says
  // `|| true`. New reads belong in env_first, which already does.
  const offenders = setupSource
    .split("\n")
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => !/^\s*#/.test(line))
    .filter(({ line }) => /\$\(\s*grep\b/.test(line) && !/\|\|\s*true/.test(line))
    .map(({ line, n }) => `setup.sh:${n}: ${line.trim()}`);
  expect(offenders).toEqual([]);
});

test("setup.sh mints keys that are missing from an existing .env instead of exiting silently", () => {
  test.setTimeout(240_000);
  const dir = freshCopy();
  try {
    expect(runSetup(dir).status).toBe(0);
    const envPath = join(dir, "webapp/docker/.env");
    const removed = keysTheScriptReads();
    removeKeys(envPath, removed);

    const second = runSetup(dir);
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(second.stdout).toContain("Setup complete");

    const env = readFileSync(envPath, "utf8");
    for (const key of ["ANON_KEY", "SERVICE_ROLE_KEY", "VAPID_PUBLIC_KEY"]) {
      expect(env).toMatch(new RegExp(`^${key}=.+`, "m"));
    }
    // Made by the image (here the stub), not by npx on the host.
    expect(env).toContain(`VAPID_PUBLIC_KEY=${STUB_VAPID_PUBLIC}`);
    // The optional keys are named as still to fill in, not fatal.
    for (const key of ["OPENWEATHERMAP_API_KEY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]) {
      expect(second.stdout).toContain(key);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setup.sh asks for optional keys missing from .env instead of exiting silently", () => {
  // The prompts only run on a terminal; `script` gives the run one. Every
  // prompt is answered with Enter.
  const hasScript = spawnSync("script", ["--version"], { encoding: "utf8" }).status === 0;
  test.skip(!hasScript, "util-linux `script` is not installed");
  test.setTimeout(240_000);
  const dir = freshCopy();
  try {
    expect(runSetup(dir).status).toBe(0);
    const envPath = join(dir, "webapp/docker/.env");
    removeKeys(envPath, keysTheScriptReads());

    const second = spawnSync("script", ["-qec", "./setup.sh", "/dev/null"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 120_000,
      input: "\n".repeat(40),
      env: { ...process.env, PATH: stubPath(dir) },
    });
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(second.stdout).toContain("SMTP_ADMIN_EMAIL (Enter to skip)");
    expect(second.stdout).toContain("GOOGLE_CLIENT_SECRET (Enter to skip)");
    expect(second.stdout).toContain("Setup complete");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
