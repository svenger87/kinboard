import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * image/cron-call.sh, what ofelia runs for every job on a compose install,
 * against a real curl and a tiny local server. It used to be a bare
 * `curl -sS -X POST`, which exits 0 whatever the status — so a refused secret
 * or a crashing route was recorded as a successful job — and has no timeout,
 * so a route that hangs held its job forever. The internal scheduler
 * (lib/schedule/start.ts) already did both; secrets-store.spec.ts covers how
 * the script finds the secret.
 */

const SCRIPT = join(__dirname, "..", "image", "cron-call.sh");

let server: Server;
let base: string;
test.beforeAll(async () => {
  server = createServer((req, res) => {
    const route = req.url ?? "";
    if (route.endsWith("/hang")) return; // never answers
    const status = Number(/\/(\d{3})$/.exec(route)?.[1] ?? 200);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ route, auth: req.headers.authorization ?? null }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

/** Async on purpose: a synchronous spawn would block the server it calls. */
function call(script: string, route: string): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const p = spawn("sh", [script, route], {
      env: { PATH: process.env.PATH ?? "", CRON_SECRET: "s3cret", TIEDENWERK_CRON_BASE: base } as unknown as NodeJS.ProcessEnv,
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d: Buffer) => (stdout += d));
    p.stderr.on("data", (d: Buffer) => (stderr += d));
    p.on("close", (code: number | null) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
  });
}

test("200: the job succeeds and the answer is in its log", async () => {
  const r = await call(SCRIPT, "process-notifications");
  expect(r.code, r.stderr).toBe(0);
  expect(JSON.parse(r.stdout)).toEqual({ route: "/api/cron/process-notifications", auth: "Bearer s3cret" });
});

for (const status of [401, 500]) {
  test(`${status}: the job fails, and the route's answer is still printed`, async () => {
    const r = await call(SCRIPT, `x/${status}`);
    expect(r.code).toBe(22);
    expect(r.stdout).toContain(`/api/cron/x/${status}`);
    expect(r.stderr).toContain(String(status));
  });
}

test("a route that never answers is abandoned at the timeout", async () => {
  // The real script with its 30 minutes cut to 2 seconds.
  const dir = mkdtempSync(join(tmpdir(), "cron-call-"));
  try {
    const short = join(dir, "cron-call.sh");
    const text = readFileSync(SCRIPT, "utf8");
    expect(text).toContain("--max-time 1800 ");
    writeFileSync(short, text.replace("--max-time 1800 ", "--max-time 2 "));
    const r = await call(short, "hang");
    expect(r.code).toBe(28);
    expect(r.ms).toBeLessThan(10_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the same timeout as the internal scheduler", () => {
  const start = readFileSync(join(__dirname, "..", "src", "lib", "schedule", "start.ts"), "utf8");
  const m = /const CALL_TIMEOUT_MS = (\d+) \* 60_000;/.exec(start);
  expect(m, "start.ts no longer sets CALL_TIMEOUT_MS in minutes").not.toBeNull();
  const seconds = Number(/--max-time (\d+) /.exec(readFileSync(SCRIPT, "utf8"))![1]);
  expect(seconds).toBe(Number(m![1]) * 60);
});
