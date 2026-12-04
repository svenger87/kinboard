// Announces this server on the home network (RFC-025 §3, discovery), so the
// desktop app lists it on Connect and finds it again after its address
// changed. Multicast DNS / DNS-SD, the way printers and TVs do it:
//   _tiedenwerk._tcp.local  PTR  <instance>._tiedenwerk._tcp.local
//   <instance>              SRV  <host>.local:<port>,  TXT v=1 key=<identity key> [url=...]
//   <host>.local            A    each of this machine's IPv4 addresses
// The key is the server's identity key (lib/server-identity.ts). It proves
// nothing by itself (anyone can announce anything); the app checks it with a
// signed challenge before it trusts an address.
//
// Multicast doesn't leave Docker's default bridge network: this reaches the
// home network only with host networking or a macvlan/ipvlan address (the
// install guide says so). Env:
//   TIEDENWERK_ANNOUNCE=0        off
//   TIEDENWERK_ANNOUNCE_PORT     the port the home network reaches (default PORT, 3000)
//   TIEDENWERK_ANNOUNCE_URL      the address to open instead (a reverse proxy, https)
//   TIEDENWERK_ANNOUNCE_NAME     the name shown on Connect (default "Tiedenwerk")
import dgram from "node:dgram";
import os from "node:os";
import crypto from "node:crypto";
// TIEDENWERK_<X>, else the old KINBOARD_<X> (until 2.0), as every script of the image reads them.
import { env } from "./image-env.mjs";
const GROUP = "224.0.0.251";
const MDNS_PORT = 5353;
const SERVICE = "_tiedenwerk._tcp.local";
const META = "_services._dns-sd._udp.local";
const TTL = 120;
const TYPE = { A: 1, PTR: 12, TXT: 16, SRV: 33, ANY: 255 };
const log = (...args) => console.log("[announce]", ...args);

// ------------------------------------------------------------ DNS encoding

export function encodeName(name) {
  const parts = name.replace(/\.$/, "").split(".");
  const out = [];
  for (const part of parts) {
    const bytes = Buffer.from(part, "utf8");
    if (bytes.length > 63) throw new Error("label too long");
    out.push(Buffer.from([bytes.length]), bytes);
  }
  out.push(Buffer.from([0]));
  return Buffer.concat(out);
}

/** Reads a (possibly compressed) name at `offset`: [name, next offset]. */
export function decodeName(buf, offset) {
  const labels = [];
  let next = -1;
  let jumps = 0;
  for (;;) {
    if (offset >= buf.length) throw new Error("short name");
    const len = buf[offset];
    if (len === 0) { offset += 1; break; }
    if ((len & 0xc0) === 0xc0) {
      if (++jumps > 16) throw new Error("name loop");
      if (next < 0) next = offset + 2;
      offset = ((len & 0x3f) << 8) | buf[offset + 1];
      continue;
    }
    labels.push(buf.toString("utf8", offset + 1, offset + 1 + len));
    offset += 1 + len;
  }
  return [labels.join("."), next >= 0 ? next : offset];
}

function record(name, type, data, { flush = false, ttl = TTL } = {}) {
  const head = Buffer.alloc(10);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(flush ? 0x8001 : 0x0001, 2); // IN, cache-flush for unique records
  head.writeUInt32BE(ttl, 4);
  head.writeUInt16BE(data.length, 8);
  return Buffer.concat([encodeName(name), head, data]);
}

function txtData(pairs) {
  return Buffer.concat(
    Object.entries(pairs).map(([k, v]) => {
      const s = Buffer.from(`${k}=${v}`, "utf8");
      return Buffer.concat([Buffer.from([Math.min(s.length, 255)]), s.subarray(0, 255)]);
    }),
  );
}

function srvData(port, target) {
  const head = Buffer.alloc(6);
  head.writeUInt16BE(0, 0);
  head.writeUInt16BE(0, 2);
  head.writeUInt16BE(port, 4);
  return Buffer.concat([head, encodeName(target)]);
}

/** The questions of a query: [{ name, type, unicast }]. */
export function parseQuestions(buf) {
  if (buf.length < 12) return [];
  const flags = buf.readUInt16BE(2);
  if (flags & 0x8000) return []; // a response
  const count = buf.readUInt16BE(4);
  const questions = [];
  let offset = 12;
  for (let i = 0; i < count; i++) {
    const [name, next] = decodeName(buf, offset);
    if (next + 4 > buf.length) break;
    const type = buf.readUInt16BE(next);
    const klass = buf.readUInt16BE(next + 2);
    questions.push({ name: name.toLowerCase(), type, unicast: (klass & 0x8000) !== 0 });
    offset = next + 4;
  }
  return questions;
}

/**
 * The answer to `questions` for this server, or null when nothing asked is
 * ours. `id` and `echo` are set for a legacy unicast query (from a port
 * other than 5353), which wants its ID and questions back.
 */
export function answer(questions, me, { id = 0, echo = null, ttl = TTL } = {}) {
  const instance = `${me.instance}.${SERVICE}`;
  const host = `${me.host}.local`;
  const wants = (name, ...types) =>
    questions.some((q) => q.name === name.toLowerCase() && (types.includes(q.type) || q.type === TYPE.ANY));
  const ptr = wants(SERVICE, TYPE.PTR);
  const meta = wants(META, TYPE.PTR);
  const inst = wants(instance, TYPE.SRV, TYPE.TXT);
  const a = wants(host, TYPE.A);
  if (!ptr && !meta && !inst && !a) return null;
  const answers = [];
  const extra = [];
  const unique = { flush: echo === null, ttl };
  const srv = record(instance, TYPE.SRV, srvData(me.port, host), unique);
  const txt = record(instance, TYPE.TXT, txtData(me.txt), unique);
  const addresses = me.addresses.map((ip) => record(host, TYPE.A, Buffer.from(ip.split(".").map(Number)), unique));
  if (meta) answers.push(record(META, TYPE.PTR, encodeName(SERVICE), { ttl }));
  if (ptr) {
    answers.push(record(SERVICE, TYPE.PTR, encodeName(instance), { ttl }));
    extra.push(srv, txt, ...addresses);
  }
  if (inst && !ptr) {
    answers.push(srv, txt);
    extra.push(...addresses);
  }
  if (a && !ptr && !inst) answers.push(...addresses);
  const question = echo ?? Buffer.alloc(0);
  const head = Buffer.alloc(12);
  head.writeUInt16BE(id, 0);
  head.writeUInt16BE(0x8400, 2); // response, authoritative
  head.writeUInt16BE(echo ? echo.count : 0, 4);
  head.writeUInt16BE(answers.length, 6);
  head.writeUInt16BE(0, 8);
  head.writeUInt16BE(extra.length, 10);
  return Buffer.concat([head, question, ...answers, ...extra]);
}

/** The unsolicited announcement (and, with ttl 0, the goodbye). */
export function announcement(me, ttl = TTL) {
  return answer([{ name: SERVICE, type: TYPE.PTR, unicast: false }], me, { ttl });
}

// ------------------------------------------------------------ this server

function interfaces() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal);
}

function addresses() {
  return interfaces().map((i) => i.address);
}

const toInt = (ip) => ip.split(".").reduce((n, part) => ((n << 8) | Number(part)) >>> 0, 0);

/**
 * Whether `ip` is on one of the networks in `nets` ({ address, netmask }).
 * Only those get an answer (RFC 6762 §11): mDNS is for the link, and an
 * answer to a far sender would make this a reflector.
 */
export function onLink(ip, nets) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  const addr = toInt(ip);
  return nets.some((n) => {
    const mask = toInt(n.netmask);
    return (addr & mask) === (toInt(n.address) & mask);
  });
}

async function identityKey(port) {
  const challenge = crypto.randomBytes(32).toString("base64url");
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/desktop/identity?challenge=${challenge}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        const body = await response.json();
        if (typeof body.key === "string") return body.key;
      }
    } catch {
      // The server is still starting.
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
}

/**
 * Calls `onGone` once the process that started this one has exited. The
 * entrypoint starts the announcer in the background and then execs the
 * server, so that parent is the server. In the all-in-one image s6 restarts
 * a crashed server; without this, the announcer of every earlier start kept
 * running and answering on 5353 next to the new one. (When the parent exits,
 * the process is handed to another one, so its parent id changes.)
 */
export function exitWithParent(onGone, { interval = 2000, ppid = () => process.ppid } = {}) {
  const parent = ppid();
  const timer = setInterval(() => {
    if (ppid() === parent) return;
    clearInterval(timer);
    onGone();
  }, interval);
  timer.unref();
  return timer;
}

async function main() {
  if (env("ANNOUNCE") === "0") return log("off (TIEDENWERK_ANNOUNCE=0)");
  // Until the socket is open there is nothing to say goodbye with.
  let stop = () => process.exit(0);
  exitWithParent(() => {
    log("the server stopped; stopping too");
    // The goodbye is best effort: gone within two seconds either way.
    setTimeout(() => process.exit(0), 2000);
    stop();
  });
  const serverPort = Number(process.env.PORT || 3000);
  const port = Number(env("ANNOUNCE_PORT") || serverPort);
  const key = await identityKey(serverPort);
  const short = Buffer.from(key, "base64url").toString("hex").slice(0, 6);
  const name = (env("ANNOUNCE_NAME") || "Tiedenwerk").replace(/[.\u0000-\u001f]/g, " ").slice(0, 40).trim();
  const me = {
    instance: `${name} ${short}`,
    host: `tiedenwerk-${short}`,
    port,
    addresses: addresses(),
    txt: { v: 1, key, ...(env("ANNOUNCE_URL") ? { url: env("ANNOUNCE_URL") } : {}) },
  };

  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  socket.on("error", (e) => {
    log("socket:", e.message);
    process.exit(1);
  });
  socket.on("message", (msg, from) => {
    // This machine itself (loopback) counts as on the link.
    const nets = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === "IPv4");
    if (!onLink(from.address, nets)) return;
    let questions;
    try {
      questions = parseQuestions(msg);
    } catch {
      return;
    }
    me.addresses = addresses();
    if (from.port !== MDNS_PORT) {
      // Legacy unicast (RFC 6762 §6.7): straight back, its ID and questions.
      let end = 12;
      try {
        for (let i = 0; i < msg.readUInt16BE(4); i++) end = decodeName(msg, end)[1] + 4;
      } catch {
        return;
      }
      const echo = Object.assign(msg.subarray(12, end), { count: msg.readUInt16BE(4) });
      const reply = answer(questions, me, { id: msg.readUInt16BE(0), echo, ttl: 10 });
      if (reply) socket.send(reply, from.port, from.address);
      return;
    }
    const reply = answer(questions, me);
    if (!reply) return;
    if (questions.some((q) => q.unicast)) socket.send(reply, from.port, from.address);
    else socket.send(reply, MDNS_PORT, GROUP);
  });
  socket.bind(MDNS_PORT, () => {
    for (const ip of addresses()) {
      try {
        socket.addMembership(GROUP, ip);
      } catch (e) {
        log(`no multicast on ${ip}:`, e.message);
      }
    }
    socket.setMulticastTTL(255);
    log(`"${me.instance}" on port ${port}, ${me.addresses.join(", ") || "no address"}`);
    // Announced at start, again after one and three seconds (RFC 6762 §8.3).
    for (const delay of [0, 1000, 3000]) setTimeout(() => socket.send(announcement(me), MDNS_PORT, GROUP), delay);
  });
  const goodbye = () => socket.send(announcement(me, 0), MDNS_PORT, GROUP, () => process.exit(0));
  stop = goodbye;
  process.on("SIGTERM", goodbye);
  process.on("SIGINT", goodbye);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    log("stopped:", e.message);
    process.exit(1);
  });
}
