import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { sha256Hex, sha256HexSync } from "../src/lib/sha256";

/**
 * RFC-009 §4, M2. The folder drop recognises a photo it already has by the
 * SHA-256 of its bytes, and on a plain-http LAN address the browser has no
 * crypto.subtle — so the fallback is what answers there, and it has to give
 * exactly the answer node:crypto (the upload route's hash) gives.
 */

const node = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test("the known vectors", () => {
  expect(sha256HexSync(new Uint8Array())).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  expect(sha256HexSync(new TextEncoder().encode("abc"))).toBe(
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  expect(
    sha256HexSync(new TextEncoder().encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")),
  ).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
});

test("the fallback agrees with node:crypto at every padding boundary", () => {
  // 0–200 covers one-block and two-block tails, 55/56/63/64/119/120 included.
  for (let n = 0; n <= 200; n++) {
    const bytes = new Uint8Array(n).map((_, i) => (i * 31 + n) & 0xff);
    expect(sha256HexSync(bytes), `length ${n}`).toBe(node(bytes));
  }
});

test("the fallback agrees with node:crypto on a photo-sized input", () => {
  const bytes = new Uint8Array(3 * 1024 * 1024 + 17);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 2654435761) >>> 24;
  expect(sha256HexSync(bytes)).toBe(node(bytes));
});

test("sha256Hex gives the same answer with and without crypto.subtle", async () => {
  const bytes = new TextEncoder().encode("a photo, give or take");
  const expected = node(bytes);
  expect(await sha256Hex(bytes)).toBe(expected);
  expect(await sha256Hex(bytes.buffer as ArrayBuffer)).toBe(expected);

  // A plain-http page: no subtle at all.
  const own = Object.getOwnPropertyDescriptor(globalThis.crypto, "subtle");
  try {
    Object.defineProperty(globalThis.crypto, "subtle", { value: undefined, configurable: true });
    expect(globalThis.crypto.subtle).toBeUndefined();
    expect(await sha256Hex(bytes)).toBe(expected);
  } finally {
    if (own) Object.defineProperty(globalThis.crypto, "subtle", own);
    else delete (globalThis.crypto as { subtle?: unknown }).subtle;
  }
  expect(globalThis.crypto.subtle).toBeDefined();
});
