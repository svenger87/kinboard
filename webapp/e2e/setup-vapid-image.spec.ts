import { test, expect } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { writeVapidDockerStub, STUB_VAPID_PUBLIC, STUB_VAPID_PRIVATE } from "./helpers/vapid-docker-stub";

/**
 * RFC-023 PR 9: setup.sh makes the push (VAPID) keys with the Tiedenwerk image
 * (`docker run --rm --entrypoint node <image> -e …`) instead of `npx web-push`
 * on the host, so a git install needs no Node.js for push. npx stays the
 * fallback when Docker can't be used; with neither, setup still completes and
 * says why push is off. The keys land in .env exactly as before.
 */

const REPO = resolve(__dirname, "../..");
// The image's own pair check (tiedenwerk-init.mjs, an ES module: imported dynamically, as its spec does).
const init = import("../image/tiedenwerk-init.mjs") as unknown as Promise<{ vapidPairMatches: (pub: string, priv: string) => boolean }>;
const DOCKER_DIR = join(REPO, "webapp/docker");

/** A PATH with everything in /usr/bin and /bin except node, npx, npm and docker. */
function bareBin(root: string): string {
  const bin = join(root, "bare-bin");
  mkdirSync(bin);
  const skip = new Set(["node", "nodejs", "npx", "npm", "corepack", "docker"]);
  // By name, not existsSync: that follows links, and a runner's /bin holds dangling ones
  // (/bin is /usr/bin there, so every name comes twice).
  const linked = new Set<string>();
  for (const dir of ["/usr/bin", "/bin"]) {
    for (const name of readdirSync(dir)) {
      if (skip.has(name) || linked.has(name)) continue;
      linked.add(name);
      symlinkSync(join(dir, name), join(bin, name));
    }
  }
  return bin;
}

/** .env.example with these keys set (replaced where the example has them, else appended). */
function exampleWith(values: Record<string, string>): string {
  const left = { ...values };
  const lines = readFileSync(join(DOCKER_DIR, ".env.example"), "utf8")
    .split("\n")
    .map((l) => {
      const k = l.match(/^([A-Z_][A-Z0-9_]*)=/)?.[1];
      if (k && k in left) {
        const v = left[k];
        delete left[k];
        return `${k}=${v}`;
      }
      return l;
    });
  return `${lines.join("\n").trimEnd()}\n${Object.entries(left).map(([k, v]) => `${k}=${v}\n`).join("")}`;
}

function sandbox(env: string | null = null) {
  const root = mkdtempSync(join(tmpdir(), "setup-vapid-"));
  mkdirSync(join(root, "webapp/docker/diun"), { recursive: true });
  mkdirSync(join(root, "stub"));
  copyFileSync(join(REPO, "setup.sh"), join(root, "setup.sh"));
  copyFileSync(join(DOCKER_DIR, ".env.example"), join(root, "webapp/docker/.env.example"));
  copyFileSync(join(DOCKER_DIR, "diun/diun.yml"), join(root, "webapp/docker/diun/diun.yml"));
  copyFileSync(join(REPO, "webapp/.env.example"), join(root, "webapp/.env.example"));
  if (env !== null) writeFileSync(join(root, "webapp/docker/.env"), env);
  return { root, stub: join(root, "stub"), bare: bareBin(root) };
}

function run(s: ReturnType<typeof sandbox>, extraEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { NODE_ENV: "test", HOME: s.root, PATH: `${s.stub}:${s.bare}`, ...extraEnv };
  return spawnSync("bash", [join(s.root, "setup.sh"), "--non-interactive"], { cwd: s.root, encoding: "utf8", env, timeout: 60_000 });
}

const envOf = (s: ReturnType<typeof sandbox>) => readFileSync(join(s.root, "webapp/docker/.env"), "utf8");
const valueOf = (env: string, key: string) => env.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1] ?? "";
const calls = (s: ReturnType<typeof sandbox>) =>
  existsSync(join(s.stub, "docker.calls")) ? readFileSync(join(s.stub, "docker.calls"), "utf8").trim().split("\n") : [];

/** An npx (and node) on the stub PATH that print a fixed pair, recording that they ran. */
function npxStub(stub: string) {
  writeFileSync(join(stub, "npx"), `#!/bin/sh\ntouch "${join(stub, "npx.ran")}"\necho '{"publicKey":"BFromNpx","privateKey":"privFromNpx"}'\n`);
  chmodSync(join(stub, "npx"), 0o755);
  // setup.sh parses npx's JSON with node; a real node, by its absolute path.
  const node = execFileSync("bash", ["-c", "command -v node"], { encoding: "utf8" }).trim();
  symlinkSync(node, join(stub, "node"));
}

test.describe("setup.sh: push keys without Node on the host", () => {
  test("no Node, Docker works: the keys come from the image the install runs, in .env as before", () => {
    const s = sandbox();
    try {
      writeVapidDockerStub(s.stub);
      const r = run(s);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const env = envOf(s);
      expect(valueOf(env, "VAPID_PUBLIC_KEY")).toBe(STUB_VAPID_PUBLIC);
      expect(valueOf(env, "VAPID_PRIVATE_KEY")).toBe(STUB_VAPID_PRIVATE);
      expect(r.stdout).toContain("→ generating VAPID keys (web-push) with ghcr.io/svenger87/tiedenwerk:latest");
      expect(r.stdout).toContain("  set VAPID_PUBLIC_KEY");
      expect(r.stdout).not.toContain("Push notifications are OFF");
      // The keys never reach the terminal.
      expect(r.stdout + r.stderr).not.toContain(STUB_VAPID_PRIVATE);
      const runCall = calls(s).find((c) => c.startsWith("run "));
      expect(runCall).toMatch(/^run --rm --pull missing --network none --entrypoint node ghcr\.io\/svenger87\/tiedenwerk:latest -e /);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("the image's tag is the one .env names (TIEDENWERK_TAG, else the old KINBOARD_TAG)", () => {
    for (const [key, tag] of [["TIEDENWERK_TAG", "next"], ["KINBOARD_TAG", "1.51.0"]] as const) {
      const s = sandbox(exampleWith({ [key]: tag }));
      try {
        writeVapidDockerStub(s.stub);
        const r = run(s);
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(calls(s).find((c) => c.startsWith("run "))).toContain(` ghcr.io/svenger87/tiedenwerk:${tag} -e `);
      } finally {
        rmSync(s.root, { recursive: true, force: true });
      }
    }
  });

  test("keys already in .env are left alone and Docker is not asked", () => {
    const s = sandbox(exampleWith({ VAPID_PUBLIC_KEY: "BKept", VAPID_PRIVATE_KEY: "kept" }));
    try {
      writeVapidDockerStub(s.stub);
      const r = run(s);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain("→ VAPID keys already set, leaving alone");
      expect(valueOf(envOf(s), "VAPID_PUBLIC_KEY")).toBe("BKept");
      expect(calls(s).filter((c) => c.startsWith("run "))).toEqual([]);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("neither Docker nor Node: setup completes, push is off, and it says why", () => {
    const s = sandbox();
    try {
      const r = run(s);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(valueOf(envOf(s), "VAPID_PUBLIC_KEY")).toBe("");
      expect(r.stdout).toContain("⚠ skipping VAPID key generation: Docker is not installed (no `docker` on PATH), and no Node.js either");
      expect(r.stdout).toContain("Push notifications are OFF — no VAPID keys are set (Docker is not installed");
      // The other secrets are there as always.
      expect(valueOf(envOf(s), "POSTGRES_PASSWORD")).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  for (const mode of ["no-daemon", "run-fails", "garbage"] as const) {
    test(`Docker unusable (${mode}) without Node: push off, with the reason`, () => {
      const s = sandbox();
      try {
        writeVapidDockerStub(s.stub, mode);
        const r = run(s);
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(valueOf(envOf(s), "VAPID_PUBLIC_KEY")).toBe("");
        const why = {
          "no-daemon": "Docker is installed but not reachable from this user",
          "run-fails": "`docker run ghcr.io/svenger87/tiedenwerk:latest` failed",
          garbage: "ghcr.io/svenger87/tiedenwerk:latest did not print a key pair",
        }[mode];
        expect(r.stdout).toContain(`⚠ skipping VAPID key generation: ${why}`);
        expect(r.stdout).toContain("Push notifications are OFF");
      } finally {
        rmSync(s.root, { recursive: true, force: true });
      }
    });

    test(`Docker unusable (${mode}) with Node: npx makes them, as before`, () => {
      const s = sandbox();
      try {
        writeVapidDockerStub(s.stub, mode);
        npxStub(s.stub);
        const r = run(s);
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(existsSync(join(s.stub, "npx.ran"))).toBe(true);
        expect(r.stdout).toContain("→ generating VAPID keys (web-push) with npx: ");
        expect(valueOf(envOf(s), "VAPID_PUBLIC_KEY")).toBe("BFromNpx");
        expect(valueOf(envOf(s), "VAPID_PRIVATE_KEY")).toBe("privFromNpx");
      } finally {
        rmSync(s.root, { recursive: true, force: true });
      }
    });
  }

  test("Docker first even with Node on the host: npx is not run", () => {
    const s = sandbox();
    try {
      writeVapidDockerStub(s.stub);
      npxStub(s.stub);
      const r = run(s);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(existsSync(join(s.stub, "npx.ran"))).toBe(false);
      expect(valueOf(envOf(s), "VAPID_PUBLIC_KEY")).toBe(STUB_VAPID_PUBLIC);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("the script setup.sh hands the image makes a pair web-push and tiedenwerk-init accept", async () => {
    const { vapidPairMatches } = await init;
    const script = readFileSync(join(REPO, "setup.sh"), "utf8").match(/^VAPID_NODE_SCRIPT='(.*)'$/m)?.[1];
    expect(script).toBeTruthy();
    const webpush = createRequire(join(REPO, "webapp/package.json"))("web-push");
    for (let i = 0; i < 20; i++) {
      const [pub, priv] = execFileSync(process.execPath, ["-e", script!], { encoding: "utf8" }).trim().split("\n");
      expect(pub).toMatch(/^B[A-Za-z0-9_-]{86}$/);
      expect(priv).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(vapidPairMatches(pub, priv)).toBe(true);
      // web-push's own checks (it throws on a wrong length or encoding).
      expect(() => webpush.setVapidDetails("mailto:test@example.invalid", pub, priv)).not.toThrow();
    }
    // The stub's pair is a real one too, so specs using it test real-shaped keys.
    expect(vapidPairMatches(STUB_VAPID_PUBLIC, STUB_VAPID_PRIVATE)).toBe(true);
  });
});
