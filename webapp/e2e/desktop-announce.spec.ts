import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * RFC-025 §3: the server announces itself on the home network
 * (image/announce.mjs) so the desktop app lists it on Connect and follows it
 * to a new address. The app's side of the format is
 * desktop/src-tauri/src/discovery.rs; this checks the server's.
 *
 * Imported dynamically: Playwright's require hook mangles a statically
 * imported .mjs (see holiday-data.spec.ts).
 */
type Announce = {
  encodeName(name: string): Buffer;
  decodeName(buf: Buffer, offset: number): [string, number];
  parseQuestions(buf: Buffer): { name: string; type: number; unicast: boolean }[];
  answer(
    questions: { name: string; type: number; unicast: boolean }[],
    me: Me,
    opts?: { id?: number; echo?: Buffer & { count: number }; ttl?: number },
  ): Buffer | null;
  announcement(me: Me, ttl?: number): Buffer;
};
type Me = { instance: string; host: string; port: number; addresses: string[]; txt: Record<string, string | number> };

// The module is plain JavaScript; its declared shape is the one above.
const load = () => import("../image/announce.mjs") as unknown as Promise<Announce>;
const me: Me = {
  instance: "Tiedenwerk 3fa2c1",
  host: "tiedenwerk-3fa2c1",
  port: 3002,
  addresses: ["192.168.1.20", "172.17.0.1"],
  txt: { v: 1, key: "k".repeat(43) },
};

function query(a: Announce, name: string, type: number, id = 0, unicast = false) {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(id, 0);
  head.writeUInt16BE(1, 4);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(type, 0);
  tail.writeUInt16BE(unicast ? 0x8001 : 1, 2);
  return Buffer.concat([head, a.encodeName(name), tail]);
}

/** Every record of a response: { name, type, data offset, length }. */
function records(a: Announce, buf: Buffer) {
  const out: { name: string; type: number; at: number; len: number; ttl: number }[] = [];
  let at = 12;
  for (let i = 0; i < buf.readUInt16BE(4); i++) at = a.decodeName(buf, at)[1] + 4;
  const count = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  for (let i = 0; i < count; i++) {
    const [name, next] = a.decodeName(buf, at);
    const len = buf.readUInt16BE(next + 8);
    out.push({ name, type: buf.readUInt16BE(next), at: next + 10, len, ttl: buf.readUInt32BE(next + 4) });
    at = next + 10 + len;
  }
  return out;
}

test("a query for the service gets PTR, SRV, TXT and every address", async () => {
  const a = await load();
  const questions = a.parseQuestions(query(a, "_tiedenwerk._tcp.local", 12));
  expect(questions).toEqual([{ name: "_tiedenwerk._tcp.local", type: 12, unicast: false }]);
  const reply = a.answer(questions, me)!;
  expect(reply.readUInt16BE(2) & 0x8000).toBeTruthy();
  const rr = records(a, reply);
  expect(rr.map((r) => r.type)).toEqual([12, 33, 16, 1, 1]);
  const ptr = rr[0];
  expect(a.decodeName(reply, ptr.at)[0]).toBe("Tiedenwerk 3fa2c1._tiedenwerk._tcp.local");
  const srv = rr[1];
  expect(reply.readUInt16BE(srv.at + 4)).toBe(3002);
  expect(a.decodeName(reply, srv.at + 6)[0]).toBe("tiedenwerk-3fa2c1.local");
  const txt = reply.subarray(rr[2].at, rr[2].at + rr[2].len).toString("latin1");
  expect(txt).toContain("v=1");
  expect(txt).toContain(`key=${"k".repeat(43)}`);
  expect(rr.slice(3).map((r) => [...reply.subarray(r.at, r.at + 4)].join("."))).toEqual(["192.168.1.20", "172.17.0.1"]);
});

test("a legacy unicast query gets its ID and question back, short TTLs", async () => {
  const a = await load();
  const packet = query(a, "_tiedenwerk._tcp.local", 12, 0x1234);
  const end = packet.length;
  const echo = Object.assign(packet.subarray(12, end), { count: 1 });
  const reply = a.answer(a.parseQuestions(packet), me, { id: 0x1234, echo, ttl: 10 })!;
  expect(reply.readUInt16BE(0)).toBe(0x1234);
  expect(reply.readUInt16BE(4)).toBe(1);
  expect(reply.subarray(12, end)).toEqual(packet.subarray(12));
  expect(records(a, reply).every((r) => r.ttl === 10)).toBe(true);
});

test("other services, responses and garbage get nothing", async () => {
  const a = await load();
  expect(a.answer(a.parseQuestions(query(a, "_ipp._tcp.local", 12)), me)).toBeNull();
  const response = query(a, "_tiedenwerk._tcp.local", 12);
  response.writeUInt16BE(0x8400, 2);
  expect(a.parseQuestions(response)).toEqual([]);
  expect(a.parseQuestions(Buffer.from([1, 2, 3]))).toEqual([]);
  // A compressed name pointing at itself never loops.
  const looped = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), Buffer.from([0xc0, 12])]);
  expect(() => a.parseQuestions(looped)).toThrow();
});

test("the goodbye says TTL 0; the browse list names the service", async () => {
  const a = await load();
  expect(records(a, a.announcement(me, 0)).every((r) => r.ttl === 0)).toBe(true);
  const reply = a.answer(a.parseQuestions(query(a, "_services._dns-sd._udp.local", 12)), me)!;
  expect(a.decodeName(reply, records(a, reply)[0].at)[0]).toBe("_tiedenwerk._tcp.local");
});

test("the image ships it and the entrypoint starts it next to the server", () => {
  const root = join(__dirname, "..");
  expect(readFileSync(join(root, "image/Dockerfile"), "utf8")).toMatch(/COPY [^\n]*image\/announce\.mjs/);
  const entry = readFileSync(join(root, "image/webapp-entrypoint.sh"), "utf8");
  expect(entry).toMatch(/start_server\(\) \{\n {2}start_announcer/);
  expect(entry).toMatch(/node \/app\/announce\.mjs &/);
});

test("only senders on this machine's own networks get an answer", async () => {
  const a = (await load()) as Announce & { onLink(ip: string, nets: { address: string; netmask: string }[]): boolean };
  const nets = [
    { address: "192.168.1.20", netmask: "255.255.255.0" },
    { address: "172.17.0.1", netmask: "255.255.0.0" },
  ];
  expect(a.onLink("192.168.1.77", nets)).toBe(true);
  expect(a.onLink("172.17.4.2", nets)).toBe(true);
  expect(a.onLink("192.168.2.77", nets)).toBe(false);
  expect(a.onLink("8.8.8.8", nets)).toBe(false);
  expect(a.onLink("::ffff:192.168.1.77", nets)).toBe(false);
  expect(a.onLink("192.168.1.77", [])).toBe(false);
});

test("the announcer stops when the server that started it is gone", async () => {
  // The entrypoint starts it in the background and then execs the server, so
  // the server is its parent. In the all-in-one image s6 restarts a crashed
  // server, and each start used to add another announcer while the old ones
  // kept answering on 5353. Here a shell stands in for the server: it starts
  // the announcer the same way, then becomes `sleep`, which is killed.
  // PORT points nowhere, so the announcer waits for the server's identity
  // and never opens a socket.
  test.setTimeout(30_000);
  const script = join(__dirname, "..", "image", "announce.mjs");
  const server = spawn("sh", ["-c", `node "$1" & echo "$!"; exec sleep 60`, "sh", script], {
    env: { ...process.env, PORT: "9", TIEDENWERK_ANNOUNCE: "1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const pid = await new Promise<number>((resolve) =>
    server.stdout!.once("data", (d: Buffer) => resolve(Number(d.toString().trim()))),
  );
  const alive = (p: number) => {
    try {
      process.kill(p, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    await new Promise((r) => setTimeout(r, 1000));
    expect(alive(pid)).toBe(true);
    server.kill("SIGKILL");
    await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false);
  } finally {
    if (alive(pid)) process.kill(pid, "SIGKILL");
  }
});
