-- migrations/101_desktop_notifications.sql — system notifications in the
-- desktop app (RFC-025 §14).
--
-- The desktop app's web view has no Push API, so a device that runs the app
-- gets its notifications another way. The notification pipeline stays the
-- one it is: a device that turns notifications on in the app gets a row in
-- public.push_subscriptions like a browser does, with the endpoint
-- `tiedenwerk-desktop:<device id>` (no push service, no keys). Every sender
-- already picks its recipients there (the family, the person, the device's
-- switches and quiet hours), and lib/push-sender.ts hands a desktop row's
-- notification to the outbox below instead of to a push service. The app
-- fetches it with its device session (GET /api/desktop/notifications/inbox).
--
--   tiedenwerk.desktop_notifications           the outbox: one row per device
--                                              and notification, kept a day.
--   tiedenwerk.desktop_notifications_claim()   hands a device what waits for
--                                              it, once: marked delivered in
--                                              the same statement, and rows
--                                              another claim holds are skipped.
--   tiedenwerk.push_key_check()                leaves desktop rows alone: they
--                                              have no VAPID key to change.
--
-- Not exposed: the tiedenwerk schema is not served by PostgREST, and nobody
-- but the owner may read the outbox or call the function.
--
-- Additive: a new table and function, and a function replaced with one that
-- skips rows an older image never writes. An older image ignores the outbox;
-- a desktop row it finds in push_subscriptions it tries to send as web push,
-- which fails without deactivating anything (no status code).
--
-- Idempotent, as every migration here (migrate.sh).

CREATE SCHEMA IF NOT EXISTS tiedenwerk;
REVOKE ALL ON SCHEMA tiedenwerk FROM PUBLIC;

CREATE TABLE IF NOT EXISTS tiedenwerk.desktop_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
  -- A removed device takes what waits for it along.
  device_id UUID NOT NULL REFERENCES public.devices(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  -- A path on the server ("/todos"), opened when the notification is clicked.
  url TEXT,
  tag TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS desktop_notifications_waiting
  ON tiedenwerk.desktop_notifications (device_id, created_at)
  WHERE delivered_at IS NULL;
CREATE INDEX IF NOT EXISTS desktop_notifications_created
  ON tiedenwerk.desktop_notifications (created_at);

REVOKE ALL ON TABLE tiedenwerk.desktop_notifications FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE tiedenwerk.desktop_notifications FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE tiedenwerk.desktop_notifications FROM authenticated;
  END IF;
END $$;

-- What waits for one device of one family, handed out once. Only while the
-- device's desktop row is on: a device that turned notifications off gets
-- nothing more, also not what was queued a moment before. Younger than
-- p_max_age only, as a push service drops a push after its TTL: a PC that
-- was off overnight is not greeted with yesterday's reminders.
CREATE OR REPLACE FUNCTION tiedenwerk.desktop_notifications_claim(
  p_family UUID,
  p_device UUID,
  p_max_age INTERVAL DEFAULT interval '1 hour',
  p_limit INTEGER DEFAULT 20
)
RETURNS TABLE (id UUID, title TEXT, body TEXT, url TEXT, tag TEXT, created_at TIMESTAMPTZ)
LANGUAGE sql
SET search_path = public, pg_temp
AS $$
  UPDATE tiedenwerk.desktop_notifications n
     SET delivered_at = now()
   WHERE n.id IN (
           SELECT w.id
             FROM tiedenwerk.desktop_notifications w
            WHERE w.family_id = p_family
              AND w.device_id = p_device
              AND w.delivered_at IS NULL
              AND w.created_at > now() - p_max_age
              AND EXISTS (
                    SELECT 1 FROM public.push_subscriptions s
                     WHERE s.family_id = p_family
                       AND s.device_id = p_device
                       AND s.endpoint = 'tiedenwerk-desktop:' || p_device::text
                       AND s.is_active IS TRUE)
            ORDER BY w.created_at
            LIMIT greatest(p_limit, 1)
              FOR UPDATE SKIP LOCKED)
  RETURNING n.id, n.title, n.body, n.url, n.tag, n.created_at
$$;

REVOKE ALL ON FUNCTION tiedenwerk.desktop_notifications_claim(UUID, UUID, INTERVAL, INTEGER) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION tiedenwerk.desktop_notifications_claim(UUID, UUID, INTERVAL, INTEGER) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION tiedenwerk.desktop_notifications_claim(UUID, UUID, INTERVAL, INTEGER) FROM authenticated;
  END IF;
END $$;

-- The body of migrations/100_tiedenwerk_schema.sql's push_key_check, with
-- desktop rows left out of all three statements: their key columns are
-- empty, and a VAPID key that changes changes nothing for them.
CREATE OR REPLACE FUNCTION tiedenwerk.push_key_check(p_fingerprint TEXT)
RETURNS TABLE (previous TEXT, backfilled INTEGER, deactivated INTEGER, removed INTEGER)
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  previous := NULL;
  backfilled := 0;
  deactivated := 0;
  removed := 0;
  IF p_fingerprint IS NULL OR p_fingerprint = '' THEN
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT value INTO previous FROM public.instance_settings WHERE key = 'push_vapid_key';

  UPDATE public.push_subscriptions
     SET vapid_key_fingerprint = coalesce(previous, p_fingerprint)
   WHERE vapid_key_fingerprint IS NULL
     AND endpoint NOT LIKE 'tiedenwerk-desktop:%';
  GET DIAGNOSTICS backfilled = ROW_COUNT;

  DELETE FROM public.push_subscriptions
   WHERE vapid_key_fingerprint <> p_fingerprint
     AND is_active IS NOT TRUE
     AND vapid_key_retired_at IS NULL
     AND endpoint NOT LIKE 'tiedenwerk-desktop:%';
  GET DIAGNOSTICS removed = ROW_COUNT;

  UPDATE public.push_subscriptions
     SET is_active = false, vapid_key_retired_at = now(), updated_at = now()
   WHERE vapid_key_fingerprint <> p_fingerprint AND is_active IS TRUE
     AND endpoint NOT LIKE 'tiedenwerk-desktop:%';
  GET DIAGNOSTICS deactivated = ROW_COUNT;

  INSERT INTO public.instance_settings (key, value)
  VALUES ('push_vapid_key', p_fingerprint)
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
   WHERE public.instance_settings.value IS DISTINCT FROM EXCLUDED.value;

  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION tiedenwerk.push_key_check(TEXT) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION tiedenwerk.push_key_check(TEXT) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION tiedenwerk.push_key_check(TEXT) FROM authenticated;
  END IF;
END $$;
