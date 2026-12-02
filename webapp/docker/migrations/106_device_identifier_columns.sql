-- migrations/106_device_identifier_columns.sql — a device's identifiers, and
-- a push subscription's address and keys, are the server's alone.
--
--   devices.hardware_id          the random id a browser keeps for itself;
--   devices.fingerprint,         derived from the browser. /api/session/
--   devices.fingerprint_history  recognize and /api/session/resume check
--                                these before they hand out a session.
--   push_subscriptions.endpoint, where a device's notifications are
--     p256dh_key, auth_key       delivered, and the keys they are
--                                encrypted for.
--   oauth_credentials            a family's Google tokens (encrypted).
--
-- Until now the browser roles could read all of these for every device of
-- their own family (the table-level SELECT every table here was given at
-- install), and write the device identifiers and the push endpoint. Row-level
-- security keeps other families out; inside a family, one screen could read
-- another's identifiers. They are now readable and writable only by the
-- server (service role), which is the only code that ever used them: the
-- session routes, the notification pipeline, the Google sync.
--
-- WHAT THE BROWSER KEEPS
--
--   devices              SELECT on every other column, listed below and in
--                        src/lib/device-columns.ts (DEVICE_CLIENT_COLUMNS);
--                        INSERT/UPDATE as 077_device_owner.sql left them,
--                        minus the three identifiers; DELETE unchanged. A
--                        `select=*` is refused now (PostgREST does not skip
--                        a column it may not read), so every browser query
--                        names its columns.
--   push_subscriptions   SELECT on every column but endpoint, p256dh_key and
--                        auth_key (Settings asks whether this device has an
--                        active row); no INSERT, UPDATE or DELETE: the
--                        subscribe, unsubscribe and desktop routes write it.
--   oauth_credentials    nothing.
--
-- The anon role keeps nothing on any of the three: it carries no family, so
-- row-level security already let it reach no row, and a grant it cannot use
-- is only surface.
--
-- A COLUMN ADDED LATER is readable by no browser until a migration grants
-- it: the grants are per column, not per table. That is deliberate.
-- e2e/device-identifier-columns.spec.ts compares the database with
-- DEVICE_CLIENT_COLUMNS and names a column that is in one and not the other.
--
-- Spelled out, not built from information_schema with format(): the grants
-- guards read the grants from the migration text.
--
-- Revoke first, then grant: a table-level REVOKE also takes the column
-- privileges, and a column-level REVOKE does nothing against a table-level
-- GRANT, so the table level goes first and the columns come back by name.
--
-- An older image on this schema (a rollback): its browser asks for
-- `select=*` or a bare `.select()` on devices and is refused, so Settings ->
-- Devices does not load and renaming a device or switching kiosk or presence
-- fails there; its heartbeat's read-back is skipped, as it is on any error.
-- Joining, resuming, notifications and every route are unaffected: they use
-- the service role. Rolling the image back for long needs
--   GRANT SELECT ON TABLE public.devices TO authenticated;
-- which also gives the identifiers back to the browser; revoke it again
-- before moving forward.
--
-- Additive (no table, column or object is removed) and idempotent: every
-- statement is a REVOKE or GRANT that lands on the same set each run.

-- One transaction, under a lock: two runners at once (the entrypoint and
-- ./start.sh migrate) wait for each other, and a failure leaves the grants as
-- they were rather than half revoked.
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('tiedenwerk.106_device_identifier_columns'));

-- devices -------------------------------------------------------------------

REVOKE ALL ON TABLE public.devices FROM anon, authenticated;
-- 077's grants were per column. A table-level REVOKE takes those along too;
-- named here as well so the file says what it removes.
REVOKE ALL (id, family_id, name, user_agent, is_kiosk, has_presence_sensor, last_seen, created_at,
            fingerprint, hardware_id, fingerprint_history, person_id, screen, layout_id, display_policy)
  ON TABLE public.devices FROM anon, authenticated;

GRANT SELECT (id, family_id, name, user_agent, is_kiosk, has_presence_sensor, last_seen, created_at,
              person_id, screen, layout_id, display_policy)
  ON TABLE public.devices TO authenticated;
-- 077_device_owner.sql's write grants, without the identifiers.
GRANT INSERT (id, family_id, name, user_agent, is_kiosk, has_presence_sensor, last_seen, created_at),
      UPDATE (id, family_id, name, user_agent, is_kiosk, has_presence_sensor, last_seen, created_at)
  ON TABLE public.devices TO authenticated;
GRANT DELETE ON TABLE public.devices TO authenticated;

COMMENT ON COLUMN public.devices.hardware_id IS
  'The random id the device keeps for itself; checked by /api/session/resume. '
  'Server only: no browser role may read or write it (106_device_identifier_columns.sql).';

-- push_subscriptions ----------------------------------------------------------

REVOKE ALL ON TABLE public.push_subscriptions FROM anon, authenticated;
REVOKE ALL (id, device_id, family_id, endpoint, p256dh_key, auth_key, user_agent, is_active,
            created_at, updated_at, vapid_key_fingerprint, vapid_key_retired_at)
  ON TABLE public.push_subscriptions FROM anon, authenticated;

GRANT SELECT (id, device_id, family_id, user_agent, is_active, created_at, updated_at,
              vapid_key_fingerprint, vapid_key_retired_at)
  ON TABLE public.push_subscriptions TO authenticated;

-- oauth_credentials -----------------------------------------------------------

REVOKE ALL ON TABLE public.oauth_credentials FROM anon, authenticated;
REVOKE ALL (id, family_id, provider, encrypted_refresh_token, encrypted_access_token, token_expires_at,
            created_at, updated_at)
  ON TABLE public.oauth_credentials FROM anon, authenticated;

-- PostgREST reloads after migrate.sh anyway; this is for a hand-run file.
NOTIFY pgrst, 'reload schema';

COMMIT;
