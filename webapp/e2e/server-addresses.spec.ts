import { test, expect } from "@playwright/test";
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  MAX_ADDRESSES,
  addressesToPublish,
  isLoopback,
  normaliseServerAddresses,
  parseAddressList,
} from "../src/lib/server-addresses";
import { ADDRESSES_CONTEXT, addressesMessage, loadIdentity, newPair, signAddresses, type Store } from "../src/lib/server-identity";

/**
 * RFC-025 §3.5 (#627): the server lists the addresses it is reachable at in its
 * signed identity answer, so a desktop app that pinned it can find it again off
 * the home network (a tailnet carries no mDNS). The app follows a listed address
 * only after it proves the pinned key; the signature keeps a relay from adding
 * its own address to the list.
 */

type Row = { public_key: string; private_key: string };
function memoryStore(): Store {
  const rows: Row[] = [];
  return {
    read: async () => rows[0],
    insert: async (row) => {
      if (!rows.length) rows.push(row);
    },
  };
}

/** What the app does (desktop/src-tauri/src/server.rs, signed_addresses). */
function verifies(rawKey: string, challenge: string, addresses: string[], signature: string): boolean {
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: rawKey }, format: "jwk" });
  return verify(null, Buffer.from(addressesMessage(challenge, addresses)), key, Buffer.from(signature, "base64url"));
}

const challenge = Buffer.alloc(32, 3).toString("base64url");

test("the list: the admin's addresses first, then the announced and site address; origins, no loopback, no repeats", () => {
  expect(
    addressesToPublish([
      "http://nas.tail1234.ts.net:3001, 100.101.1.2:3001\nhttps://family.example/",
      "http://192.168.1.20:3001/",
      "https://family.example",
    ]),
  ).toEqual([
    "http://nas.tail1234.ts.net:3001",
    "http://100.101.1.2:3001",
    "https://family.example",
    "http://192.168.1.20:3001",
  ]);
  // SITE_URL's usual default names the PC the app runs on, never the server.
  expect(addressesToPublish(["http://localhost:3001", "http://127.0.0.1:3001", "http://[::1]:3001", null, undefined])).toEqual(
    [],
  );
  // Junk in the variable is skipped, not fatal for the rest.
  expect(addressesToPublish(["ftp://x, http://a.lan/path, http://ok.lan:1"])).toEqual(["http://ok.lan:1"]);
  const many = Array.from({ length: 12 }, (_, i) => `http://10.0.0.${i + 1}:3001`).join(",");
  expect(addressesToPublish([many])).toHaveLength(MAX_ADDRESSES);
});

test("loopback is recognised in its spellings", () => {
  for (const o of ["http://localhost:3000", "http://app.localhost", "http://127.8.0.1", "http://[::1]:3000", "http://0.0.0.0"]) {
    expect(isLoopback(o), o).toBe(true);
  }
  for (const o of ["http://10.0.0.1", "http://nas.tail1234.ts.net", "http://[fd7a:115c:a1e0::1]:3001"]) {
    expect(isLoopback(o), o).toBe(false);
  }
});

test("Settings takes origins one per line (or commas), and says so when one isn't", () => {
  expect(parseAddressList("nas.tail1234.ts.net:3001\n https://family.example/ ,")).toEqual([
    "http://nas.tail1234.ts.net:3001",
    "https://family.example",
  ]);
  expect(parseAddressList("http://ok.lan\nhttp://ok.lan/path")).toBeNull();
  expect(parseAddressList("http://user:pw@ok.lan")).toBeNull();
  expect(parseAddressList(Array.from({ length: MAX_ADDRESSES + 1 }, (_, i) => `h${i}.lan`).join("\n"))).toBeNull();
  expect(parseAddressList(42)).toBeNull();
  expect(normaliseServerAddresses("a.lan:1, b.lan:2")).toBe("http://a.lan:1\nhttp://b.lan:2");
  expect(normaliseServerAddresses(" , ")).toBeNull();
});

test("the list is signed with the identity key over the app's challenge, and only verifies unchanged", async () => {
  const identity = await loadIdentity(memoryStore());
  const list = ["http://nas.tail1234.ts.net:3001", "https://family.example"];
  const signature = signAddresses(identity, challenge, list);
  expect(verifies(identity.publicKey, challenge, list, signature)).toBe(true);
  // A relay adding its own address, a replay for another challenge, another key.
  expect(verifies(identity.publicKey, challenge, [...list, "http://relay.lan:3001"], signature)).toBe(false);
  expect(verifies(identity.publicKey, challenge.replace(/.$/, "A"), list, signature)).toBe(false);
  expect(verifies(newPair().publicKey, challenge, list, signature)).toBe(false);
  // An empty list is signed too: the app then forgets the old one.
  expect(verifies(identity.publicKey, challenge, [], signAddresses(identity, challenge, []))).toBe(true);
});

test("the signed bytes are the ones the app builds", () => {
  expect(addressesMessage("C", ["http://a", "http://b"])).toBe("tiedenwerk-server-addresses-v1:C\nhttp://a\nhttp://b");
  const rust = readFileSync("../desktop/src-tauri/src/server.rs", "utf8");
  expect(rust).toContain(`const ADDRESSES_CONTEXT: &str = "${ADDRESSES_CONTEXT}";`);
  expect(rust).toContain(`format!("{ADDRESSES_CONTEXT}{challenge}\\n{}", addresses.join("\\n"))`);
});

test("the identity answer carries the signed list, and an unreadable list never costs the identity", () => {
  const route = readFileSync("src/app/api/desktop/identity/route.ts", "utf8");
  expect(route).toMatch(/addressesSignature: signAddresses\(identity, challenge, addresses\)/);
  // The list is read in its own try: a database hiccup there leaves the key answer intact.
  const listTry = route.indexOf("await serverAddresses()");
  const identityTry = route.indexOf("await serverIdentity()");
  expect(listTry).toBeGreaterThan(identityTry);
  expect(route.slice(identityTry, listTry)).toMatch(/catch[\s\S]*503[\s\S]*try \{/);
});
