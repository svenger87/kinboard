-- migrations/098_server_identity.sql — the server's identity key (RFC-025 §4).
--
-- The desktop app trusts one server by its address. Over plain http on a LAN,
-- whatever answers at that address (a changed DNS entry, a new device on the
-- old IP) would get the app's bridge. So the server holds an Ed25519 key pair,
-- signs a challenge with it (GET /api/desktop/identity), and the app keeps the
-- public key from its first connection and checks it every time after.
--
-- One row, made by the webapp the first time it is asked
-- (src/lib/server-identity.ts). It lives in the database so it moves with
-- every backup, restore and export/import: a moved server is the same server.
--
-- Not exposed: the kinboard schema is not served by PostgREST, and nobody but
-- the owner may read the table.
--
-- Additive: a new table. An older image never reads it.

CREATE TABLE IF NOT EXISTS kinboard.server_identity (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- Raw 32-byte Ed25519 public key, base64url without padding.
  public_key TEXT NOT NULL,
  -- PKCS#8 PEM.
  private_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE kinboard.server_identity FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE kinboard.server_identity FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE kinboard.server_identity FROM authenticated;
  END IF;
END $$;
