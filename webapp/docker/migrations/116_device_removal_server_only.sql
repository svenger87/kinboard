-- 116: removing a screen, and switching it to a wall screen, are the server's.
--
-- Until now a family token -- any screen of the household, a child's phone
-- included -- could delete another device of its family through /rest/v1
-- (106_device_identifier_columns.sql granted DELETE on devices), which signs
-- that screen out, and could switch is_kiosk on another screen. Both are
-- settings under Settings -> Devices, and every other setting there already
-- goes through a route behind the settings PIN.
--
-- Now:
--   DELETE /api/devices/[id]       removes a device (settings PIN, except a
--                                  device removing itself: "Leave family")
--   PUT    /api/devices/[id]/kiosk switches is_kiosk (settings PIN)
-- Both with the service role, so this file only takes the two privileges
-- away from the browser roles. Everything else the browser writes on its own
-- row stays: the heartbeat (last_seen), a rename (name), the presence-sensor
-- switch, and INSERT as 106 left it.
--
-- Removing a device still takes its sessions with it: device_sessions
-- cascades on the device (013_device_sessions_cascade.sql), whoever deletes.
--
-- An older image on this schema (a rollback), or a browser tab still running
-- the previous version: its direct delete or kiosk switch is refused by
-- PostgREST with "permission denied" (42501), which Settings -> Devices shows
-- as its "couldn't remove" / "couldn't change" toast -- refused visibly,
-- nothing removed. "Leave family" in an old tab logs the refusal and signs
-- the screen out locally; its row stays in the list until it is removed
-- there. Rolling back for long needs
--   GRANT DELETE ON TABLE public.devices TO authenticated;
--   GRANT UPDATE (is_kiosk) ON TABLE public.devices TO authenticated;
-- which gives the hole back; revoke them again before moving forward.
--
-- 106 granted UPDATE per column, never on the table, so the column-level
-- REVOKE below is the whole of it (has_column_privilege then answers false).
--
-- Additive (no table, column or object is removed) and idempotent: a REVOKE
-- of what is already revoked is a no-op.

BEGIN;
SELECT pg_advisory_xact_lock(hashtext('tiedenwerk.116_device_removal_server_only'));

REVOKE DELETE ON TABLE public.devices FROM anon, authenticated;
REVOKE UPDATE (is_kiosk) ON TABLE public.devices FROM anon, authenticated;

-- PostgREST reloads after migrate.sh anyway; this is for a hand-run file.
NOTIFY pgrst, 'reload schema';

COMMIT;
