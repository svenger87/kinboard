-- The product's own database names carry its new name: the server-only
-- schema `kinboard` is `tiedenwerk`, the change feed is
-- `tiedenwerk_change_feed` / `public.tiedenwerk_notify_change()` on the
-- `tiedenwerk_changes` channel, and the Integration API's actor header is
-- `x-tiedenwerk-actor`.
--
-- The old names keep working until 2.0, for an older image started on this
-- database (a rollback, RFC-023 §4.11.4) and for anyone's own queries:
--
--   kinboard.schema_migrations   a view of tiedenwerk.schema_migrations. An
--                                older migrate.sh still finds its table
--                                (CREATE TABLE IF NOT EXISTS skips a view of
--                                that name), reads it, and records into it:
--                                a simple view is updatable, ON CONFLICT too.
--                                migrate.sh moves the table itself, before
--                                this file runs: it is the runner's own
--                                record.
--   kinboard.server_identity     a view of tiedenwerk.server_identity, for the
--                                same reasons (an older image reads it and
--                                inserts ON CONFLICT DO NOTHING).
--   kinboard.push_key_check()    calls tiedenwerk.push_key_check(), so an
--                                older entrypoint's call gives the same answer.
--   kinboard_changes             the feed announces every change on both
--                                channels; an older webapp listens on this one.
--   x-kinboard-actor             todo_actor() reads the new header, then this
--                                one, which an older webapp sends.
--   kinboard_notify_change()     left as it is. Nothing calls it once the
--                                triggers below are replaced; applied
--                                migrations (084, 086, 097, 099) name it, and
--                                a cascade re-run of them recreates triggers
--                                this file then replaces again.
--
-- Additive for an older image: every name it uses still answers. Tables move
-- schema with ALTER TABLE … SET SCHEMA, which keeps their rows, indexes,
-- grants and owner, and the compat views take the old names in the same
-- transaction. At 2.0 the `kinboard` schema, the old channel and the old
-- header go.
--
-- What stays `kinboard`: the transaction settings the triggers read
-- (`kinboard.hard_delete`, `kinboard.series_write`, `kinboard.todo_system`,
-- `kinboard.actor_id`, `kinboard.event_source`). They are set and read only
-- inside functions that applied migrations define (056, 053, 066, 067, 082,
-- 083); renaming them means redefining every one of those functions.
--
-- Idempotent: a re-run finds the tables moved, the functions replaced, and
-- recreates the triggers from their own definitions.

CREATE SCHEMA IF NOT EXISTS tiedenwerk;
REVOKE ALL ON SCHEMA tiedenwerk FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 1. server_identity moves, the old name becomes a view
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  -- Two runners at once (CLAUDE.md: the entrypoint and ./start.sh migrate)
  -- must not both move it.
  PERFORM pg_advisory_xact_lock(hashtext('tiedenwerk.schema-rename'));

  IF to_regclass('tiedenwerk.server_identity') IS NULL
     AND EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'kinboard' AND c.relname = 'server_identity' AND c.relkind = 'r') THEN
    ALTER TABLE kinboard.server_identity SET SCHEMA tiedenwerk;
  ELSIF to_regclass('tiedenwerk.server_identity') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'kinboard' AND c.relname = 'server_identity' AND c.relkind = 'r') THEN
    -- Both exist as tables: something from before the rename recreated the
    -- old one next to the moved one. The identity already in use wins; the
    -- other row fills in only if there is none. The old table stays where it
    -- is (and no view replaces it): nothing is dropped.
    INSERT INTO tiedenwerk.server_identity (id, public_key, private_key, created_at)
    SELECT id, public_key, private_key, created_at FROM kinboard.server_identity
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS tiedenwerk.server_identity (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- Raw 32-byte Ed25519 public key, base64url without padding.
  public_key TEXT NOT NULL,
  -- PKCS#8 PEM.
  private_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE SCHEMA IF NOT EXISTS kinboard;
REVOKE ALL ON SCHEMA kinboard FROM PUBLIC;

DO $$
BEGIN
  IF to_regclass('kinboard.server_identity') IS NULL THEN
    -- until 2.0
    CREATE VIEW kinboard.server_identity AS
      SELECT id, public_key, private_key, created_at FROM tiedenwerk.server_identity;
  END IF;
END $$;

REVOKE ALL ON TABLE tiedenwerk.server_identity FROM PUBLIC;
REVOKE ALL ON TABLE kinboard.server_identity FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE tiedenwerk.server_identity FROM anon;
    REVOKE ALL ON TABLE kinboard.server_identity FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE tiedenwerk.server_identity FROM authenticated;
    REVOKE ALL ON TABLE kinboard.server_identity FROM authenticated;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. push_key_check: the function under the new schema, the old one calls it
-- ---------------------------------------------------------------------------
-- The body of migrations/095_push_key_fingerprint.sql, unchanged.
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
   WHERE vapid_key_fingerprint IS NULL;
  GET DIAGNOSTICS backfilled = ROW_COUNT;

  DELETE FROM public.push_subscriptions
   WHERE vapid_key_fingerprint <> p_fingerprint
     AND is_active IS NOT TRUE
     AND vapid_key_retired_at IS NULL;
  GET DIAGNOSTICS removed = ROW_COUNT;

  UPDATE public.push_subscriptions
     SET is_active = false, vapid_key_retired_at = now(), updated_at = now()
   WHERE vapid_key_fingerprint <> p_fingerprint AND is_active IS TRUE;
  GET DIAGNOSTICS deactivated = ROW_COUNT;

  INSERT INTO public.instance_settings (key, value)
  VALUES ('push_vapid_key', p_fingerprint)
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
   WHERE public.instance_settings.value IS DISTINCT FROM EXCLUDED.value;

  RETURN NEXT;
END;
$$;

-- until 2.0: an older entrypoint calls the old name.
CREATE OR REPLACE FUNCTION kinboard.push_key_check(p_fingerprint TEXT)
RETURNS TABLE (previous TEXT, backfilled INTEGER, deactivated INTEGER, removed INTEGER)
LANGUAGE sql
AS $$ SELECT * FROM tiedenwerk.push_key_check(p_fingerprint) $$;

REVOKE ALL ON FUNCTION tiedenwerk.push_key_check(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION kinboard.push_key_check(TEXT) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION tiedenwerk.push_key_check(TEXT) FROM anon;
    REVOKE ALL ON FUNCTION kinboard.push_key_check(TEXT) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION tiedenwerk.push_key_check(TEXT) FROM authenticated;
    REVOKE ALL ON FUNCTION kinboard.push_key_check(TEXT) FROM authenticated;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Who made a change: the new header first, the old one until 2.0
-- ---------------------------------------------------------------------------
-- migrations/066_todo_turns.sql's todo_actor(), reading x-tiedenwerk-actor
-- (lib/db/server.ts) and then x-kinboard-actor (an older webapp).
CREATE OR REPLACE FUNCTION public.todo_actor(p_family UUID, OUT device_id UUID, OUT source TEXT)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  claims JSONB;
  claimed TEXT;
  headers JSONB;
  actor TEXT;
BEGIN
  BEGIN
    claims := nullif(current_setting('request.jwt.claims', true), '')::JSONB;
  EXCEPTION WHEN OTHERS THEN claims := NULL;
  END;
  claimed := claims ->> 'device_id';
  IF claimed ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT d.id INTO device_id FROM public.devices d WHERE d.id = claimed::UUID AND d.family_id = p_family;
  END IF;
  IF device_id IS NOT NULL THEN source := 'device'; RETURN; END IF;
  BEGIN
    headers := nullif(current_setting('request.headers', true), '')::JSONB;
    actor := coalesce(headers ->> 'x-tiedenwerk-actor', headers ->> 'x-kinboard-actor');
  EXCEPTION WHEN OTHERS THEN actor := NULL;
  END;
  source := CASE
    WHEN actor = 'integration' THEN 'integration'
    WHEN claims ->> 'role' = 'authenticated' THEN 'device'
    ELSE 'server'
  END;
END $$;

-- ---------------------------------------------------------------------------
-- 4. The change feed under the new name, announced on both channels
-- ---------------------------------------------------------------------------
-- The body of migrations/084_change_feed.sql's kinboard_notify_change(); only
-- the channel differs: tiedenwerk_changes (src/lib/realtime/hub.ts), and
-- kinboard_changes for an older webapp until 2.0.
CREATE OR REPLACE FUNCTION public.tiedenwerk_notify_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  new_row jsonb;
  old_row jsonb;
  row_any jsonb;
  family  uuid;
  keep    text[] := ARRAY['id'];
  payload jsonb;
  body    text;
BEGIN
  IF TG_OP <> 'DELETE' THEN new_row := to_jsonb(NEW); END IF;
  IF TG_OP <> 'INSERT' THEN old_row := to_jsonb(OLD); END IF;
  row_any := coalesce(new_row, old_row);

  IF row_any ? 'family_id' THEN
    family := (row_any ->> 'family_id')::uuid;
  ELSIF TG_TABLE_NAME = 'events' THEN
    SELECT c.family_id INTO family FROM public.calendars c
     WHERE c.id = (row_any ->> 'calendar_id')::uuid;
  ELSIF TG_TABLE_NAME = 'recipe_ingredients' THEN
    SELECT r.family_id INTO family FROM public.recipes r
     WHERE r.id = (row_any ->> 'recipe_id')::uuid;
  ELSIF TG_TABLE_NAME = 'meal_plan_entries' THEN
    SELECT m.family_id INTO family FROM public.meal_plans m
     WHERE m.id = (row_any ->> 'meal_plan_id')::uuid;
  ELSIF row_any ? 'account_id' THEN
    SELECT a.family_id INTO family FROM public.pocket_money_accounts a
     WHERE a.id = (row_any ->> 'account_id')::uuid;
  END IF;

  IF family IS NULL THEN
    RETURN NULL;
  END IF;

  -- What the screens read from the change itself (src/hooks/use-realtime.ts).
  IF TG_TABLE_NAME = 'todos' THEN
    keep := keep || ARRAY[
      'completed', 'last_completed', 'last_completed_by', 'points',
      'recurrence', 'person_id', 'rotation_person_ids', 'track_completion',
      'schedule_start_day', 'schedule_anchor_day', 'rotation_offset',
      'carry_day', 'tracking_started_day', 'last_completed_day'];
  ELSIF TG_TABLE_NAME = 'settings' THEN
    keep := keep || ARRAY['key'];
  ELSIF TG_TABLE_NAME = 'birthday_gift_ideas' THEN
    keep := keep || ARRAY['birthday_id'];
  ELSIF TG_TABLE_NAME = 'assistant_action_requests' THEN
    keep := keep || ARRAY['status'];
  END IF;

  payload := jsonb_build_object(
    'table', TG_TABLE_NAME,
    'op', TG_OP,
    'family_id', family,
    'new', (SELECT jsonb_object_agg(k, new_row -> k) FROM unnest(keep) k WHERE new_row ? k),
    'old', (SELECT jsonb_object_agg(k, old_row -> k) FROM unnest(keep) k WHERE old_row ? k));

  body := payload::text;
  IF octet_length(body) > 7000 THEN
    body := jsonb_build_object('table', TG_TABLE_NAME, 'op', TG_OP, 'family_id', family)::text;
  END IF;

  PERFORM pg_notify('tiedenwerk_changes', body);
  -- until 2.0: an older webapp (a rollback) listens here.
  PERFORM pg_notify('kinboard_changes', body);
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION public.tiedenwerk_notify_change() FROM PUBLIC;

-- Every table with the old trigger gets the new one, with the same events and
-- columns (devices announces only some columns' updates), and loses the old
-- one, in one transaction: a change is announced once, never twice or not at
-- all. Rebuilt from the old trigger's own definition, so the list of tables
-- is the database's, not a copy of 084's.
DO $$
DECLARE
  r record;
  def text;
BEGIN
  FOR r IN
    SELECT t.oid, c.relname
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND t.tgname = 'kinboard_change_feed' AND NOT t.tgisinternal
  LOOP
    def := pg_get_triggerdef(r.oid);
    def := regexp_replace(def, '^CREATE TRIGGER kinboard_change_feed ', 'CREATE TRIGGER tiedenwerk_change_feed ');
    def := regexp_replace(def, 'EXECUTE FUNCTION (public\.)?kinboard_notify_change\(\)$', 'EXECUTE FUNCTION public.tiedenwerk_notify_change()');
    IF def NOT LIKE 'CREATE TRIGGER tiedenwerk_change_feed %EXECUTE FUNCTION public.tiedenwerk_notify_change()' THEN
      RAISE EXCEPTION 'unexpected change-feed trigger on %: %', r.relname, pg_get_triggerdef(r.oid);
    END IF;
    EXECUTE format('DROP TRIGGER IF EXISTS tiedenwerk_change_feed ON public.%I', r.relname);
    EXECUTE def;
    EXECUTE format('DROP TRIGGER kinboard_change_feed ON public.%I', r.relname);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
