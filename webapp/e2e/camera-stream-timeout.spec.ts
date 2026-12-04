import { test, expect } from "@playwright/test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { connectTimeout } from "../src/lib/connect-timeout";

/**
 * An MJPEG live view is a response body that never ends. Both camera proxies
 * gave their upstream fetch an `AbortSignal.timeout(...)`, which keeps
 * counting after the headers arrive and aborts the body too — so the live
 * view of an MJPEG camera stopped after 10 s, and a Home Assistant camera
 * stream after 15 s. These tests run a real never-ending multipart server on
 * localhost with the limits scaled down (300 ms instead of 10 s).
 */

const LIMIT = 300;

interface Upstream {
  url: string;
  /** Connections the server has seen close (client went away). */
  closed: () => number;
  stop: () => Promise<void>;
}

/** A multipart/x-mixed-replace server that writes a frame every 50 ms forever. */
function startUpstream(headerDelayMs = 0): Promise<Upstream> {
  let closed = 0;
  const sockets = new Set<import("node:net").Socket>();
  const server = http.createServer((req, res) => {
    let frames: NodeJS.Timeout | undefined;
    const begin = setTimeout(() => {
      res.writeHead(200, { "content-type": "multipart/x-mixed-replace; boundary=f" });
      frames = setInterval(
        () => res.write("--f\r\nContent-Type: image/jpeg\r\n\r\nxxxx\r\n"),
        50,
      );
    }, headerDelayMs);
    req.on("close", () => {
      closed++;
      clearTimeout(begin);
      if (frames) clearInterval(frames);
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/`,
        closed: () => closed,
        stop: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

/** Read `body` for `ms`, return bytes read and whether it errored first. */
async function readFor(body: ReadableStream<Uint8Array>, ms: number) {
  const reader = body.getReader();
  let bytes = 0;
  let error: string | null = null;
  const stopAt = Date.now() + ms;
  try {
    while (Date.now() < stopAt) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<null>((r) => setTimeout(() => r(null), stopAt - Date.now())),
      ]);
      if (chunk === null) break;
      if (chunk.done) {
        error = "ended";
        break;
      }
      bytes += chunk.value.byteLength;
    }
  } catch (e) {
    error = (e as Error).name;
  }
  await reader.cancel().catch(() => {});
  return { bytes, error };
}

test("control: AbortSignal.timeout aborts the body of an endless stream", async () => {
  // The old code, as a control — this is the failure the fix removes, and
  // it proves the harness can see it.
  const up = await startUpstream();
  try {
    const res = await fetch(up.url, { signal: AbortSignal.timeout(LIMIT) });
    const { error } = await readFor(res.body!, LIMIT * 4);
    expect(error).toBe("TimeoutError");
  } finally {
    await up.stop();
  }
});

test("a stream keeps flowing long after the connect limit once headers are in", async () => {
  const up = await startUpstream();
  try {
    const deadline = connectTimeout(LIMIT);
    const res = await fetch(up.url, { signal: deadline.signal });
    deadline.connected();
    // Four times the limit, read past the point where the old code died.
    const { bytes, error } = await readFor(res.body!, LIMIT * 4);
    expect(error).toBeNull();
    expect(deadline.signal.aborted).toBe(false);
    // ~24 frames at 50 ms; be generous on a loaded machine.
    expect(bytes).toBeGreaterThan(10 * 30);
  } finally {
    await up.stop();
  }
});

test("an upstream that never sends headers still times out at the connect limit", async () => {
  const up = await startUpstream(10_000);
  try {
    const deadline = connectTimeout(LIMIT);
    const started = Date.now();
    const err = await fetch(up.url, { signal: deadline.signal }).then(
      () => null,
      (e: Error) => e,
    );
    const took = Date.now() - started;
    expect(err?.name).toBe("TimeoutError");
    expect(took).toBeGreaterThanOrEqual(LIMIT - 20);
    expect(took).toBeLessThan(LIMIT + 2_000);
  } finally {
    await up.stop();
  }
});

test("the viewer going away closes the upstream connection", async () => {
  const up = await startUpstream();
  try {
    const viewer = new AbortController();
    const deadline = connectTimeout(LIMIT, viewer.signal);
    const res = await fetch(up.url, { signal: deadline.signal });
    deadline.connected();
    const reader = res.body!.getReader();
    await reader.read();
    viewer.abort();
    await expect(reader.read()).rejects.toThrow();
    await expect.poll(up.closed, { timeout: 2_000 }).toBe(1);
  } finally {
    await up.stop();
  }
});

test("an already-aborted viewer aborts at once", () => {
  const viewer = new AbortController();
  viewer.abort();
  expect(connectTimeout(LIMIT, viewer.signal).signal.aborted).toBe(true);
});

test("both camera proxies use the connect-only limit, not AbortSignal.timeout", () => {
  for (const route of [
    "src/app/api/cameras/route.ts",
    "src/app/api/homeassistant/camera/route.ts",
  ]) {
    const src = readFileSync(join(__dirname, "..", route), "utf8");
    expect(src, route).not.toMatch(/AbortSignal\.timeout\(/);
    expect(src, route).toMatch(/connectTimeout\([^)]*request\.signal\)/);
    // The clock is stopped before the endless body is handed back.
    expect(src, route).toMatch(/deadline\.connected\(\);\s*\n[\s\S]{0,400}new NextResponse\(response\.body/);
  }
});

test("the MJPEG <img> src is built once per mount, not on every render", () => {
  // getStreamUrl stamps `t=Date.now()`. Called inline in the JSX, every
  // re-render gave the <img> a new src and the camera another connection.
  const src = readFileSync(join(__dirname, "../src/components/camera-viewer.tsx"), "utf8");
  const mjpegCase = src.slice(src.indexOf('case "mjpeg":'), src.indexOf('case "rtsp":'));
  expect(mjpegCase).toContain("<img");
  expect(mjpegCase).not.toMatch(/getStreamUrl\(/);
  expect(src).toMatch(/const mjpegUrl = useMemo\(\s*\(\) => getStreamUrl\("stream"\)/);
});
