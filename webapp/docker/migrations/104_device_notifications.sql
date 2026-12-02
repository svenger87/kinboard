-- migrations/104_device_notifications.sql — the notification area
-- (RFC-026, #626): what the notification pipeline sent to each device, kept
-- 14 days so it can be looked up afterwards.
--
--   public.device_notifications   one row per notification and device it was
--                                 sent to, web push and desktop app alike.
--                                 Written by lib/notifications/inbox.ts from
--                                 sendPushToMultiple, after every rule of the
--                                 pipeline (family, person, the device's
--                                 switches, quiet hours) has been applied.
--   public.current_device_id()    the `device_id` claim of the request's
--                                 token, or NULL.
--
-- WHO READS WHAT. A device reads its own rows and no other's: the policy
-- keys every row on the family AND the device in the token, so a sibling's
-- tablet reads nothing of the wall screen's and the wall screen nothing of a
-- parent's phone. The browser roles may SELECT those rows and UPDATE their
-- read_at, nothing else; INSERT and DELETE are the server's (service role).
-- The bare anon key carries neither claim and reads nothing.
--
-- current_device_id() trusts the claim as current_family_id() trusts its
-- own: the token is signed by the server from the device's session
-- (lib/family-jwt.ts). Anything that isn't a UUID is NULL, and NULL matches
-- no row.
--
-- Live updates: the change-feed trigger, which announces only that a row of
-- the family changed (`id`); each screen refetches its own rows through its
-- own token.
--
-- Additive: a new table and function. An older image neither writes nor
-- reads them. A removed device takes its rows along, a deleted family too.
--
-- Idempotent: IF NOT EXISTS, CREATE OR REPLACE, DROP/CREATE for the policies
-- and the trigger, and the grants reset to the same set on every run.

-- One transaction, under a lock: two runners at once (the entrypoint and
-- ./start.sh migrate) wait for each other instead of colliding on the
-- CREATE/DROP statements below, and a failure leaves nothing half made.
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('tiedenwerk.104_device_notifications'));

CREATE OR REPLACE FUNCTION public.current_device_id()
RETURNS UUID
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN claim ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN claim::uuid
  END
  FROM (
    SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'device_id' AS claim
  ) c;
$$;

COMMENT ON FUNCTION public.current_device_id() IS
  'The device_id claim from the request JWT, or NULL when there is none or it '
  'is not a UUID. Policies pair it with current_family_id().';

CREATE TABLE IF NOT EXISTS public.device_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
  device_id UUID NOT NULL REFERENCES public.devices(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(title) <= 200),
  body TEXT NOT NULL DEFAULT '' CHECK (length(body) <= 1000),
  -- A path on the server ("/todos"), opened when the notification is tapped.
  url TEXT NOT NULL DEFAULT '/' CHECK (url LIKE '/%' AND url NOT LIKE '//%'),
  tag TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS device_notifications_device_recent
  ON public.device_notifications (device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS device_notifications_created
  ON public.device_notifications (created_at);
CREATE INDEX IF NOT EXISTS device_notifications_family
  ON public.device_notifications (family_id);

ALTER TABLE public.device_notifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS device_notifications_own_read ON public.device_notifications;
CREATE POLICY device_notifications_own_read ON public.device_notifications
  FOR SELECT USING (family_id = public.current_family_id() AND device_id = public.current_device_id());

DROP POLICY IF EXISTS device_notifications_own_mark ON public.device_notifications;
CREATE POLICY device_notifications_own_mark ON public.device_notifications
  FOR UPDATE USING (family_id = public.current_family_id() AND device_id = public.current_device_id())
  WITH CHECK (family_id = public.current_family_id() AND device_id = public.current_device_id());

REVOKE ALL ON TABLE public.device_notifications FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.device_notifications FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.device_notifications FROM authenticated;
    GRANT SELECT ON TABLE public.device_notifications TO authenticated;
    GRANT UPDATE (read_at) ON TABLE public.device_notifications TO authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.device_notifications TO service_role;
  END IF;
END $$;

DROP TRIGGER IF EXISTS tiedenwerk_change_feed ON public.device_notifications;
CREATE TRIGGER tiedenwerk_change_feed AFTER INSERT OR UPDATE OR DELETE ON public.device_notifications
  FOR EACH ROW EXECUTE FUNCTION public.tiedenwerk_notify_change();

NOTIFY pgrst, 'reload schema';

COMMIT;
