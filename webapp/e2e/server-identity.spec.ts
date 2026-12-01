import { test, expect } from "@playwright/test";
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  CHALLENGE,
  IDENTITY_CONTEXT,
  loadIdentity,
  newPair,
  signChallenge,
  type Store,
} from "../src/lib/server-identity";

/**
 * RFC-025 §4: the server's identity key. The desktop app keeps the public key
 * from its first connection and checks a signature over a fresh challenge on
 * every start, page load and connection check, so something else answering at
 * the address does not get the app's bridge.
 */

type Row = { public_key: string; private_key: string };

/** A store that behaves like the table: one row, the first insert wins. */
function memoryStore(): Store & { rows: Row[]; inserts: number } {
  const store = {
    rows: [] as Row[],
    inserts: 0,
    read: async () => store.rows[0],
    insert: async (row: Row) => {
      store.inserts++;
      if (!store.rows.length) store.rows.push(row);
    },
  };
  return store;
}

/** What the app does (desktop/src-tauri/src/server.rs): verify against the raw key. */
function verifies(rawKey: string, challenge: string, signature: string): boolean {
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: rawKey }, format: "jwk" });
  return verify(null, Buffer.from(IDENTITY_CONTEXT + challenge), key, Buffer.from(signature, "base64url"));
}

const challenge = Buffer.alloc(32, 7).toString("base64url");

test("the first request makes the pair, later ones read the same one", async () => {
  const store = memoryStore();
  const first = await loadIdentity(store);
  const again = await loadIdentity(store);
  expect(store.inserts).toBe(1);
  expect(again.publicKey).toBe(first.publicKey);
  expect(Buffer.from(first.publicKey, "base64url")).toHaveLength(32);
});

test("two first requests at once end with one key", async () => {
  const store = memoryStore();
  const [a, b] = await Promise.all([loadIdentity(store), loadIdentity(store)]);
  expect(store.rows).toHaveLength(1);
  expect(a.publicKey).toBe(store.rows[0].public_key);
  expect(b.publicKey).toBe(store.rows[0].public_key);
});

test("a signature verifies with the public key, and only for its own challenge", async () => {
  const identity = await loadIdentity(memoryStore());
  const signature = signChallenge(identity, challenge);
  expect(verifies(identity.publicKey, challenge, signature)).toBe(true);
  expect(verifies(identity.publicKey, challenge.replace(/.$/, "A"), signature)).toBe(false);
  expect(verifies(newPair().publicKey, challenge, signature)).toBe(false);
});

test("a stored pair whose halves don't belong together is refused", async () => {
  const store = memoryStore();
  store.rows.push({ public_key: newPair().publicKey, private_key: newPair().privateKeyPem });
  await expect(loadIdentity(store)).rejects.toThrow(/does not match/);
});

test("the challenge must be 16 to 64 bytes of base64url", () => {
  expect(CHALLENGE.test(challenge)).toBe(true);
  expect(CHALLENGE.test(Buffer.alloc(16).toString("base64url"))).toBe(true);
  expect(CHALLENGE.test(Buffer.alloc(8).toString("base64url"))).toBe(false);
  expect(CHALLENGE.test(Buffer.alloc(65).toString("base64url"))).toBe(false);
  expect(CHALLENGE.test(challenge + "=")).toBe(false);
  expect(CHALLENGE.test("a/b+c" + challenge)).toBe(false);
});

test("the key lives where PostgREST can't serve it, and nobody else may read it", () => {
  const sql = readFileSync("docker/migrations/098_server_identity.sql", "utf8");
  const code = sql.replace(/--.*$/gm, "");
  expect(code).toMatch(/CREATE TABLE IF NOT EXISTS kinboard\.server_identity/);
  expect(code).not.toMatch(/public\.server_identity/);
  expect(code).toMatch(/REVOKE ALL ON TABLE kinboard\.server_identity FROM PUBLIC/);
  expect(code).toMatch(/REVOKE ALL ON TABLE kinboard\.server_identity FROM anon/);
  expect(code).toMatch(/REVOKE ALL ON TABLE kinboard\.server_identity FROM authenticated/);
  expect(code).not.toMatch(/\bGRANT\b/);
  // The route never sends the private half.
  const route = readFileSync("src/app/api/desktop/identity/route.ts", "utf8");
  expect(route).not.toMatch(/privateKey|private_key/);
});
