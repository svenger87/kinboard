import http from "node:http";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import type { TLSSocket } from "node:tls";
import { PEER_HEADER, peerStamp } from "./client-ip";

/**
 * Stamp every request this process accepts with the address of the socket it
 * came in on (see lib/client-ip.ts for why Next 16 leaves no other way to
 * learn it). Patches `emit` on the http and https Server prototypes, so it
 * covers the server Next has already created: `next start`, the standalone
 * server.js and `next dev` alike. Runs once per process; a second call does
 * nothing.
 *
 * The stamp overwrites any header of the same name the client sent.
 */
const INSTALLED = Symbol.for("tiedenwerk.peer-stamp");

export function stampRequest(req: IncomingMessage): void {
  const socket = req.socket as TLSSocket | undefined;
  // Whether X-Forwarded-Proto came with the request: Next adds one later.
  req.headers[PEER_HEADER] = peerStamp(socket?.remoteAddress, Boolean(socket?.encrypted), req.headers["x-forwarded-proto"] !== undefined);
}

export function installPeerStamp(): void {
  for (const proto of [http.Server.prototype, https.Server.prototype] as Array<{ emit: (event: string | symbol, ...args: unknown[]) => boolean }>) {
    if (Object.prototype.hasOwnProperty.call(proto, INSTALLED)) continue;
    const original = proto.emit;
    proto.emit = function (this: unknown, event: string | symbol, ...args: unknown[]): boolean {
      if (event === "request" && args[0]) stampRequest(args[0] as IncomingMessage);
      return original.call(this, event, ...args);
    };
    Object.defineProperty(proto, INSTALLED, { value: true });
  }
}
