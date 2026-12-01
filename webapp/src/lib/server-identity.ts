/**
 * The server's identity key (RFC-025 §4, migration 098).
 *
 * The desktop app keeps the public key from its first connection and, on every
 * start, page load and connection check, asks the server to sign a fresh
 * challenge with it. A different key means another machine is answering at
 * the address, and the app stops trusting the page.
 *
 * Over plain http this protects against something else answering at the
 * address, not against someone relaying to the real server (only https does
 * that).
 *
 * The pair is made the first time it is needed and stored in
 * tiedenwerk.server_identity, which PostgREST does not serve; it is read over
 * the same direct connection settings as the live-updates hub.
 */
import { createPrivateKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import postgres from "postgres";

/** What the signature covers, before the challenge: a fixed, versioned context. */
export const IDENTITY_CONTEXT = "tiedenwerk-server-identity-v1:";

/** A challenge is 16 to 64 random bytes, base64url without padding. */
export const CHALLENGE = /^[A-Za-z0-9_-]{22,86}$/;

export interface Identity {
  publicKey: string;
  privateKey: KeyObject;
}

/** The raw 32-byte public key of an Ed25519 key, base64url. */
export function rawPublicKey(key: KeyObject): string {
  const jwk = key.export({ format: "jwk" }) as { x?: string };
  if (!jwk.x) throw new Error("not an Ed25519 key");
  return jwk.x;
}

export function newPair(): { publicKey: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: rawPublicKey(publicKey),
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
}

export function signChallenge(identity: Identity, challenge: string): string {
  return sign(null, Buffer.from(IDENTITY_CONTEXT + challenge, "utf8"), identity.privateKey).toString("base64url");
}

/** What the address signature covers, before the challenge (RFC-025 §3.5). */
export const ADDRESSES_CONTEXT = "tiedenwerk-server-addresses-v1:";

/** The signed bytes for the address list; the app (desktop/src-tauri/src/server.rs) builds the same. */
export function addressesMessage(challenge: string, addresses: readonly string[]): string {
  return `${ADDRESSES_CONTEXT}${challenge}\n${addresses.join("\n")}`;
}

/** The addresses this server lists, signed over the app's challenge. */
export function signAddresses(identity: Identity, challenge: string, addresses: readonly string[]): string {
  return sign(null, Buffer.from(addressesMessage(challenge, addresses), "utf8"), identity.privateKey).toString(
    "base64url",
  );
}

type Row = { public_key: string; private_key: string };
export type Store = {
  read: () => Promise<Row | undefined>;
  insert: (row: Row) => Promise<void>;
};

/** The pair in the database, made on first use. Two first requests at once make one pair. */
export async function loadIdentity(store: Store): Promise<Identity> {
  let row = await store.read();
  if (!row) {
    const pair = newPair();
    await store.insert({ public_key: pair.publicKey, private_key: pair.privateKeyPem });
    row = await store.read();
    if (!row) throw new Error("server identity was not stored");
  }
  const privateKey = createPrivateKey(row.private_key);
  if (rawPublicKey(privateKey) !== row.public_key) throw new Error("server identity pair does not match");
  return { publicKey: row.public_key, privateKey };
}

function databaseStore(): Store {
  const sql = postgres({
    host: process.env.POSTGRES_HOST || "localhost",
    port: Number(process.env.POSTGRES_PORT || 5432),
    user: process.env.POSTGRES_USER || "postgres",
    password: process.env.POSTGRES_PASSWORD,
    database: process.env.POSTGRES_DB || "postgres",
    max: 1,
    idle_timeout: 30,
    fetch_types: false,
    connect_timeout: 10,
    connection: { application_name: "tiedenwerk-identity" },
    onnotice: () => {},
  });
  return {
    read: async () => {
      const rows = await sql<Row[]>`SELECT public_key, private_key FROM tiedenwerk.server_identity WHERE id = 1`;
      return rows[0];
    },
    insert: async (row) => {
      await sql`INSERT INTO tiedenwerk.server_identity (id, public_key, private_key)
                VALUES (1, ${row.public_key}, ${row.private_key}) ON CONFLICT (id) DO NOTHING`;
    },
  };
}

let cached: Promise<Identity> | null = null;

/** The identity, loaded once per process (a failed load is tried again next time). */
export function serverIdentity(store: () => Store = databaseStore): Promise<Identity> {
  if (!cached) {
    cached = loadIdentity(store()).catch((err) => {
      cached = null;
      throw err;
    });
  }
  return cached;
}
