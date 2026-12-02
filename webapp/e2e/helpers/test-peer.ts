import { randomInt } from "node:crypto";
/**
 * The test seam for specs that call route handlers in-process.
 *
 * A request reaching a route through the real server carries the peer stamp
 * (src/lib/peer-stamp.ts); a NextRequest built in a spec has none, so its
 * client address is unknown and every such request would share one
 * rate-limit bucket ("unknown"). `lanPeer` mints the stamp the server would
 * have written for a connection from a random address on the home network:
 * each call is its own client, as the random X-Forwarded-For these specs
 * used to send was before forwarded headers needed a trusted proxy.
 *
 * `allowNewFamilies` sets TIEDENWERK_ALLOW_NEW_FAMILIES=true in this test
 * process for the file's tests: the live specs make families of their own on
 * a database that already has one, which a household's server refuses
 * (src/lib/family-gate.ts).
 */
import { test } from "@playwright/test";
import { PEER_HEADER, peerStamp } from "../../src/lib/client-ip";

export function lanPeer(prefix = "10.96"): Record<string, string> {
  return { [PEER_HEADER]: peerStamp(`${prefix}.${randomInt(250)}.${1 + randomInt(250)}`, false) };
}

export function allowNewFamilies(): void {
  let before: string | undefined;
  test.beforeAll(() => {
    before = process.env.TIEDENWERK_ALLOW_NEW_FAMILIES;
    process.env.TIEDENWERK_ALLOW_NEW_FAMILIES = "true";
  });
  test.afterAll(() => {
    if (before === undefined) delete process.env.TIEDENWERK_ALLOW_NEW_FAMILIES;
    else process.env.TIEDENWERK_ALLOW_NEW_FAMILIES = before;
  });
}
