-- Tiedenwerk Database Schema
-- PostgreSQL 15 with Row Level Security

-- Enable required extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
-- pg_cron only where the image ships it and preloads it (supabase/postgres).
-- Nothing schedules a job with it; stock PostgreSQL (kinboard-postgres) has
-- neither, and the extension would buy nothing there (RFC-024 §4.2).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_cron')
     AND current_setting('shared_preload_libraries') ~ '(^|[ ,])pg_cron($|[ ,])' THEN
    CREATE EXTENSION IF NOT EXISTS "pg_cron";
  END IF;
END
$$;

-- supabase/realtime expects a `_realtime` schema (with underscore) to
-- store its own migration tracking. Some versions of supabase/postgres
-- don't create it automatically, and the realtime container crash-loops
-- with "ERROR 3F000 (invalid_schema_name) no schema has been selected"
-- if it's missing. This is benign on installs where supabase already
-- created it.
CREATE SCHEMA IF NOT EXISTS _realtime;

-- ===================
-- TABLES
-- ===================

-- Families (top-level entity)
CREATE TABLE IF NOT EXISTS public.families (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name TEXT NOT NULL,
    join_code TEXT UNIQUE NOT NULL,
    join_code_expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Devices (connected to families)
CREATE TABLE IF NOT EXISTS public.devices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    user_agent TEXT,
    is_kiosk BOOLEAN DEFAULT false,
    has_presence_sensor BOOLEAN DEFAULT false,
    last_seen TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- People (family members)
CREATE TABLE IF NOT EXISTS public.people (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#3b82f6',
    avatar_url TEXT,
    is_child BOOLEAN DEFAULT false,
    birth_date DATE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Calendars
CREATE TABLE IF NOT EXISTS public.calendars (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    person_id UUID REFERENCES public.people(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    google_calendar_id TEXT,
    color TEXT NOT NULL DEFAULT '#3b82f6',
    sync_enabled BOOLEAN DEFAULT true,
    is_holidays BOOLEAN DEFAULT false,
    is_waste_collection BOOLEAN DEFAULT false,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Calendar Events
CREATE TABLE IF NOT EXISTS public.events (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    calendar_id UUID NOT NULL REFERENCES public.calendars(id) ON DELETE CASCADE,
    google_event_id TEXT,
    title TEXT NOT NULL,
    description TEXT,
    location TEXT,
    start_at TIMESTAMPTZ NOT NULL,
    end_at TIMESTAMPTZ NOT NULL,
    all_day BOOLEAN DEFAULT false,
    recurrence_rule TEXT,
    person_id UUID REFERENCES public.people(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Todos
CREATE TABLE IF NOT EXISTS public.todos (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    person_id UUID REFERENCES public.people(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    completed BOOLEAN DEFAULT false,
    due_date DATE,
    priority TEXT DEFAULT 'medium',
    recurrence TEXT DEFAULT 'once',
    last_completed TIMESTAMPTZ,
    last_completed_day DATE,
    icon TEXT,
    points INTEGER NOT NULL DEFAULT 0 CHECK (points BETWEEN 0 AND 10000),
    source_device_id UUID REFERENCES public.devices(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Shopping Items
CREATE TABLE IF NOT EXISTS public.shopping_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    checked BOOLEAN DEFAULT false,
    bring_item_id TEXT,
    category TEXT,
    source_device_id UUID REFERENCES public.devices(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- School Subjects (Fächer)
CREATE TABLE IF NOT EXISTS public.subjects (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#3b82f6',
    icon TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- School Schedules
CREATE TABLE IF NOT EXISTS public.schedules (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    person_id UUID NOT NULL REFERENCES public.people(id) ON DELETE CASCADE,
    day_of_week INTEGER NOT NULL CHECK (day_of_week >= 0 AND day_of_week <= 6),
    time_slots JSONB NOT NULL DEFAULT '[]',
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Birthdays
CREATE TABLE IF NOT EXISTS public.birthdays (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    date DATE NOT NULL,
    notify_days_before INTEGER DEFAULT 7,
    person_id UUID REFERENCES public.people(id) ON DELETE SET NULL,
    image_url TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Birthday gift ideas
CREATE TABLE IF NOT EXISTS public.birthday_gift_ideas (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    birthday_id UUID NOT NULL REFERENCES public.birthdays(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    bought BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Notes
CREATE TABLE IF NOT EXISTS public.notes (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'typed' CHECK (kind IN ('typed', 'drawn')),
    strokes JSONB CHECK (strokes IS NULL OR pg_column_size(strokes) <= 2097152),
    pinned BOOLEAN DEFAULT false,
    person_id UUID REFERENCES public.people(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- OAuth Credentials (encrypted)
CREATE TABLE IF NOT EXISTS public.oauth_credentials (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    encrypted_refresh_token TEXT NOT NULL,
    encrypted_access_token TEXT,
    token_expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(family_id, provider)
);

-- Settings (key-value)
CREATE TABLE IF NOT EXISTS public.settings (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value JSONB NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(family_id, key)
);

-- Writes to settings must go through the Next.js server (which enforces
-- family membership and splits secret-bearing keys into
-- integration_secrets). See migrations/039_settings_write_lockdown.sql for
-- rationale — this mirrors that migration's REVOKE for fresh installs.
-- SELECT stays granted: useSetting() reads directly via PostgREST, and
-- Realtime broadcasts on this table are unaffected.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE INSERT, UPDATE, DELETE ON public.settings FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE INSERT, UPDATE, DELETE ON public.settings FROM authenticated;
  END IF;
END $$;

-- Integration secrets (server-only; not in the realtime publication, not
-- readable by anon/authenticated). See migrations/020_integration_secrets.sql
-- for rationale — this mirrors that migration's CREATE TABLE for fresh
-- installs, without the one-time data moves (nothing to move yet).
CREATE TABLE IF NOT EXISTS public.integration_secrets (
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (family_id, key)
);

REVOKE ALL ON TABLE public.integration_secrets FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.integration_secrets FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.integration_secrets FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON TABLE public.integration_secrets TO service_role;
  END IF;
END $$;

-- ===================
-- INDEXES
-- ===================

CREATE INDEX IF NOT EXISTS idx_devices_family ON public.devices(family_id);
CREATE INDEX IF NOT EXISTS idx_people_family ON public.people(family_id);
CREATE INDEX IF NOT EXISTS idx_calendars_family ON public.calendars(family_id);
CREATE INDEX IF NOT EXISTS idx_events_calendar ON public.events(calendar_id);
CREATE INDEX IF NOT EXISTS idx_events_start ON public.events(start_at);
CREATE INDEX IF NOT EXISTS idx_todos_family ON public.todos(family_id);
CREATE INDEX IF NOT EXISTS idx_todos_person ON public.todos(person_id);
CREATE INDEX IF NOT EXISTS idx_shopping_family ON public.shopping_items(family_id);
CREATE INDEX IF NOT EXISTS idx_subjects_family ON public.subjects(family_id);
CREATE INDEX IF NOT EXISTS idx_schedules_family ON public.schedules(family_id);
CREATE INDEX IF NOT EXISTS idx_schedules_person ON public.schedules(person_id);
CREATE INDEX IF NOT EXISTS idx_birthdays_family ON public.birthdays(family_id);
CREATE INDEX IF NOT EXISTS idx_birthdays_date ON public.birthdays(date);
CREATE INDEX IF NOT EXISTS idx_gift_ideas_birthday ON public.birthday_gift_ideas(birthday_id);
CREATE INDEX IF NOT EXISTS idx_notes_family ON public.notes(family_id);
CREATE INDEX IF NOT EXISTS idx_settings_family ON public.settings(family_id);

-- ===================
-- ROW LEVEL SECURITY
-- ===================
--
-- Enabled, and defined in migrations/049_row_level_security.sql — not here. The entrypoint
-- applies every migration on boot, so that file is the single definition of
-- who can see what.
--
-- What used to be here, for anyone reading the history: 25 policies keyed on
-- `current_setting('app.current_family_id')`, a GUC the application never
-- set, with RLS deliberately left off so they could not block the join flow.
-- The reasoning was "trusted home network" — and it held right up until the
-- instance was published. The browser talks to PostgREST directly with the
-- anon key, which is public by design, so an unauthenticated request from the
-- internet returned a family's join code on 2026-08-04.
--
-- The replacement reads a `family_id` claim from the request's JWT, which the
-- application does set: a device joins with the family code, gets an HttpOnly
-- session cookie, and exchanges it at /api/session/token for a short-lived
-- family-scoped token. service_role keeps BYPASSRLS, so the API routes and
-- cron jobs are unaffected.




-- Devices policy

-- People policy

-- Calendars policy

-- Events policy (through calendar)

-- Todos policy

-- Shopping items policy

-- Subjects policy

-- Schedules policy

-- Birthdays policy

-- Notes policy

-- OAuth credentials policy

-- Settings policy

-- ===================
-- TRIGGERS
-- ===================

-- Update timestamp trigger
CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER update_families_updated_at
    BEFORE UPDATE ON public.families
    FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER update_events_updated_at
    BEFORE UPDATE ON public.events
    FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER update_todos_updated_at
    BEFORE UPDATE ON public.todos
    FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER update_notes_updated_at
    BEFORE UPDATE ON public.notes
    FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER update_oauth_updated_at
    BEFORE UPDATE ON public.oauth_credentials
    FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER update_settings_updated_at
    BEFORE UPDATE ON public.settings
    FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER update_subjects_updated_at
    BEFORE UPDATE ON public.subjects
    FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- ===================
-- FUNCTIONS
-- ===================

-- Generate unique join code
CREATE OR REPLACE FUNCTION generate_join_code()
RETURNS TEXT AS $$
DECLARE
    chars TEXT := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    result TEXT := '';
    i INTEGER;
BEGIN
    FOR i IN 1..6 LOOP
        result := result || substr(chars, floor(random() * length(chars) + 1)::int, 1);
    END LOOP;
    RETURN result;
END;
$$ LANGUAGE plpgsql;

-- Get upcoming birthdays
CREATE OR REPLACE FUNCTION get_upcoming_birthdays(p_family_id UUID, p_days INTEGER DEFAULT 30)
RETURNS TABLE (
    id UUID,
    name TEXT,
    date DATE,
    days_until INTEGER,
    age INTEGER
) AS $$
BEGIN
    RETURN QUERY
    SELECT
        b.id,
        b.name,
        b.date,
        CASE
            WHEN make_date(EXTRACT(YEAR FROM CURRENT_DATE)::int, EXTRACT(MONTH FROM b.date)::int, EXTRACT(DAY FROM b.date)::int) >= CURRENT_DATE
            THEN make_date(EXTRACT(YEAR FROM CURRENT_DATE)::int, EXTRACT(MONTH FROM b.date)::int, EXTRACT(DAY FROM b.date)::int) - CURRENT_DATE
            ELSE make_date(EXTRACT(YEAR FROM CURRENT_DATE)::int + 1, EXTRACT(MONTH FROM b.date)::int, EXTRACT(DAY FROM b.date)::int) - CURRENT_DATE
        END AS days_until,
        EXTRACT(YEAR FROM age(b.date))::int + 1 AS age
    FROM public.birthdays b
    WHERE b.family_id = p_family_id
    ORDER BY days_until
    LIMIT p_days;
END;
$$ LANGUAGE plpgsql;

-- ===================
-- RECIPES & MEAL PLANNING TABLES
-- ===================

-- Recipes
CREATE TABLE IF NOT EXISTS public.recipes (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT,
    source_url TEXT,
    source_domain TEXT,
    image_url TEXT,
    servings INTEGER DEFAULT 4,
    prep_time_minutes INTEGER,
    cook_time_minutes INTEGER,
    total_time_minutes INTEGER,
    difficulty TEXT CHECK (difficulty IN ('einfach', 'mittel', 'schwer')),
    instructions JSONB NOT NULL DEFAULT '[]',
    is_favorite BOOLEAN DEFAULT false,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Recipe Ingredients
CREATE TABLE IF NOT EXISTS public.recipe_ingredients (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    recipe_id UUID NOT NULL REFERENCES public.recipes(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    quantity DECIMAL(10, 2),
    unit TEXT,
    group_name TEXT,
    notes TEXT,
    category TEXT,
    sort_order INTEGER DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Recipe Tags
CREATE TABLE IF NOT EXISTS public.recipe_tags (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    color TEXT DEFAULT '#6b7280',
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(family_id, name)
);

-- Recipe-Tag Junction
CREATE TABLE IF NOT EXISTS public.recipe_tag_assignments (
    recipe_id UUID NOT NULL REFERENCES public.recipes(id) ON DELETE CASCADE,
    tag_id UUID NOT NULL REFERENCES public.recipe_tags(id) ON DELETE CASCADE,
    PRIMARY KEY (recipe_id, tag_id)
);

-- Meal Plans (weekly container)
CREATE TABLE IF NOT EXISTS public.meal_plans (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    week_start DATE NOT NULL,
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(family_id, week_start)
);

-- Meal Plan Entries (individual meals)
CREATE TABLE IF NOT EXISTS public.meal_plan_entries (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    meal_plan_id UUID NOT NULL REFERENCES public.meal_plans(id) ON DELETE CASCADE,
    date DATE NOT NULL,
    meal_type TEXT NOT NULL CHECK (meal_type IN ('breakfast', 'lunch', 'dinner', 'snack')),
    recipe_id UUID REFERENCES public.recipes(id) ON DELETE SET NULL,
    note TEXT,
    servings INTEGER,
    attendees UUID[],
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ===================
-- ITEM CATALOG & ENHANCED SHOPPING
-- ===================

-- Item Catalog (for shopping autocomplete)
CREATE TABLE IF NOT EXISTS public.item_catalog (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID REFERENCES public.families(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    name_normalized TEXT NOT NULL,
    barcode TEXT,
    image_url TEXT,
    thumbnail_url TEXT,
    category TEXT,
    default_unit TEXT,
    default_quantity DECIMAL(10, 2),
    nutrition_json JSONB,
    source TEXT DEFAULT 'custom',
    popularity INTEGER DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(family_id, name_normalized)
);

-- Add new columns to shopping_items (if not exists)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'shopping_items' AND column_name = 'quantity') THEN
        ALTER TABLE public.shopping_items ADD COLUMN quantity DECIMAL(10, 2);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'shopping_items' AND column_name = 'unit') THEN
        ALTER TABLE public.shopping_items ADD COLUMN unit TEXT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'shopping_items' AND column_name = 'notes') THEN
        ALTER TABLE public.shopping_items ADD COLUMN notes TEXT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'shopping_items' AND column_name = 'image_url') THEN
        ALTER TABLE public.shopping_items ADD COLUMN image_url TEXT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'shopping_items' AND column_name = 'catalog_item_id') THEN
        ALTER TABLE public.shopping_items ADD COLUMN catalog_item_id UUID REFERENCES public.item_catalog(id) ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'shopping_items' AND column_name = 'recipe_id') THEN
        ALTER TABLE public.shopping_items ADD COLUMN recipe_id UUID REFERENCES public.recipes(id) ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'shopping_items' AND column_name = 'added_by') THEN
        ALTER TABLE public.shopping_items ADD COLUMN added_by UUID REFERENCES public.people(id) ON DELETE SET NULL;
    END IF;
END $$;

-- ===================
-- PUSH NOTIFICATIONS
-- ===================

-- Push Subscriptions
CREATE TABLE IF NOT EXISTS public.push_subscriptions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    device_id UUID NOT NULL REFERENCES public.devices(id) ON DELETE CASCADE,
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh_key TEXT NOT NULL,
    auth_key TEXT NOT NULL,
    user_agent TEXT,
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Notification Preferences
CREATE TABLE IF NOT EXISTS public.notification_preferences (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    device_id UUID REFERENCES public.devices(id) ON DELETE CASCADE,
    shopping_reminders BOOLEAN DEFAULT true,
    shopping_collaborative BOOLEAN DEFAULT true,
    calendar_reminders BOOLEAN DEFAULT true,
    meal_prep_reminders BOOLEAN DEFAULT true,
    birthday_reminders BOOLEAN DEFAULT true,
    default_event_reminder_minutes INTEGER DEFAULT 30,
    meal_prep_advance_minutes INTEGER DEFAULT 60,
    quiet_hours_enabled BOOLEAN DEFAULT false,
    quiet_hours_start TIME DEFAULT '22:00',
    quiet_hours_end TIME DEFAULT '07:00',
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(family_id, device_id)
);

-- Scheduled Notifications
CREATE TABLE IF NOT EXISTS public.scheduled_notifications (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    notification_type TEXT NOT NULL,
    scheduled_for TIMESTAMPTZ NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    data JSONB,
    related_entity_type TEXT,
    related_entity_id UUID,
    processed BOOLEAN DEFAULT false,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Notification Logs
CREATE TABLE IF NOT EXISTS public.notification_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    family_id UUID NOT NULL REFERENCES public.families(id) ON DELETE CASCADE,
    device_id UUID REFERENCES public.devices(id) ON DELETE SET NULL,
    notification_type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    data JSONB,
    status TEXT NOT NULL DEFAULT 'pending',
    error_message TEXT,
    sent_at TIMESTAMPTZ,
    clicked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- ===================
-- ADDITIONAL INDEXES
-- ===================

-- Recipes indexes
CREATE INDEX IF NOT EXISTS idx_recipes_family ON public.recipes(family_id);
CREATE INDEX IF NOT EXISTS idx_recipes_favorite ON public.recipes(family_id, is_favorite);
CREATE INDEX IF NOT EXISTS idx_recipes_difficulty ON public.recipes(family_id, difficulty);
CREATE INDEX IF NOT EXISTS idx_recipe_ingredients_recipe ON public.recipe_ingredients(recipe_id);
CREATE INDEX IF NOT EXISTS idx_recipe_tags_family ON public.recipe_tags(family_id);

-- Meal plan indexes
CREATE INDEX IF NOT EXISTS idx_meal_plans_family ON public.meal_plans(family_id);
CREATE INDEX IF NOT EXISTS idx_meal_plans_week ON public.meal_plans(week_start);
CREATE INDEX IF NOT EXISTS idx_meal_plan_entries_plan ON public.meal_plan_entries(meal_plan_id);
CREATE INDEX IF NOT EXISTS idx_meal_plan_entries_date ON public.meal_plan_entries(date);
CREATE INDEX IF NOT EXISTS idx_meal_plan_entries_recipe ON public.meal_plan_entries(recipe_id);

-- Item catalog indexes
CREATE INDEX IF NOT EXISTS idx_item_catalog_family ON public.item_catalog(family_id);
CREATE INDEX IF NOT EXISTS idx_item_catalog_name ON public.item_catalog(name_normalized);
CREATE INDEX IF NOT EXISTS idx_item_catalog_barcode ON public.item_catalog(barcode) WHERE barcode IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_item_catalog_popularity ON public.item_catalog(popularity DESC);

-- Push notification indexes
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_device ON public.push_subscriptions(device_id);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_family ON public.push_subscriptions(family_id);
CREATE INDEX IF NOT EXISTS idx_notification_prefs_family ON public.notification_preferences(family_id);
CREATE INDEX IF NOT EXISTS idx_scheduled_notifications_time ON public.scheduled_notifications(scheduled_for) WHERE NOT processed;
CREATE INDEX IF NOT EXISTS idx_notification_logs_family ON public.notification_logs(family_id);

-- ===================
-- ROW-LEVEL SECURITY
-- ===================
--
-- Not defined here. It lives in migrations/049_row_level_security.sql, which the entrypoint
-- applies on every boot, so there is exactly one definition of who can see
-- what.
--
-- This file used to carry 25 policies keyed on
-- `current_setting('app.current_family_id')` — a GUC nothing in the
-- application ever set — with RLS left disabled on almost every table so they
-- never ran. That combination is why an unauthenticated request from the
-- internet could read a family's join code on 2026-08-04: the browser talks
-- to PostgREST directly with the anon key, which is public by design, and
-- nothing in the database disagreed.
--
-- Do not add policies here. A policy defined in two places is a policy that
-- will disagree with itself, and permissive policies are OR'd — so the more
-- generous copy silently wins. That is exactly how a `USING (family_id IS NOT
-- NULL)` policy in migrations/037_server_notifications.sql leaked every
-- household's reminders to every other household.

CREATE TRIGGER update_recipes_updated_at
    BEFORE UPDATE ON public.recipes
    FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER update_meal_plans_updated_at
    BEFORE UPDATE ON public.meal_plans
    FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER update_meal_plan_entries_updated_at
    BEFORE UPDATE ON public.meal_plan_entries
    FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER update_push_subscriptions_updated_at
    BEFORE UPDATE ON public.push_subscriptions
    FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TRIGGER update_notification_prefs_updated_at
    BEFORE UPDATE ON public.notification_preferences
    FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- ===================
-- NOTIFICATION QUEUE TRIGGERS
-- ===================

-- Shopping item → scheduled_notifications on INSERT
CREATE OR REPLACE FUNCTION notify_shopping_item_inserted()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO public.scheduled_notifications (
    family_id, notification_type, scheduled_for, title, body,
    data, related_entity_type, related_entity_id, processed
  ) VALUES (
    NEW.family_id, 'shopping_collaborative', NOW(), 'Neuer Artikel', NEW.name,
    jsonb_build_object(
      'item_name', NEW.name,
      'source_device_id', COALESCE(NEW.source_device_id::text, '')
    ),
    'shopping_item', NEW.id, false
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Todo → scheduled_notifications on INSERT
CREATE OR REPLACE FUNCTION notify_todo_inserted()
RETURNS TRIGGER AS $$
DECLARE
  person_name TEXT;
BEGIN
  IF NEW.person_id IS NOT NULL THEN
    SELECT name INTO person_name FROM public.people WHERE id = NEW.person_id;
  END IF;

  INSERT INTO public.scheduled_notifications (
    family_id, notification_type, scheduled_for, title, body,
    data, related_entity_type, related_entity_id, processed
  ) VALUES (
    NEW.family_id,
    CASE WHEN NEW.person_id IS NOT NULL THEN 'todo_assigned' ELSE 'todo_created' END,
    NOW(),
    CASE WHEN NEW.person_id IS NOT NULL THEN 'Aufgabe zugewiesen' ELSE 'Neue Aufgabe' END,
    CASE
      WHEN NEW.person_id IS NOT NULL AND person_name IS NOT NULL
        THEN NEW.title || E' \u2192 ' || person_name
      ELSE NEW.title
    END,
    jsonb_build_object(
      'todo_title', NEW.title,
      'person_name', COALESCE(person_name, ''),
      'source_device_id', COALESCE(NEW.source_device_id::text, '')
    ),
    'todo', NEW.id, false
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_shopping_item_notify
  AFTER INSERT ON public.shopping_items
  FOR EACH ROW EXECUTE FUNCTION notify_shopping_item_inserted();

CREATE TRIGGER trg_todo_notify
  AFTER INSERT ON public.todos
  FOR EACH ROW EXECUTE FUNCTION notify_todo_inserted();

-- Index for efficient polling of unprocessed notifications
CREATE INDEX IF NOT EXISTS idx_scheduled_notifications_pending
  ON public.scheduled_notifications(scheduled_for) WHERE NOT processed;

-- ===================
-- REALTIME SUBSCRIPTIONS
-- ===================

-- Enable realtime for all tables
ALTER PUBLICATION supabase_realtime ADD TABLE public.families;
ALTER PUBLICATION supabase_realtime ADD TABLE public.devices;
ALTER PUBLICATION supabase_realtime ADD TABLE public.people;
ALTER PUBLICATION supabase_realtime ADD TABLE public.calendars;
ALTER PUBLICATION supabase_realtime ADD TABLE public.events;
ALTER PUBLICATION supabase_realtime ADD TABLE public.todos;
ALTER PUBLICATION supabase_realtime ADD TABLE public.shopping_items;
ALTER PUBLICATION supabase_realtime ADD TABLE public.subjects;
ALTER PUBLICATION supabase_realtime ADD TABLE public.schedules;
ALTER PUBLICATION supabase_realtime ADD TABLE public.birthdays;
ALTER PUBLICATION supabase_realtime ADD TABLE public.birthday_gift_ideas;
ALTER PUBLICATION supabase_realtime ADD TABLE public.notes;
ALTER PUBLICATION supabase_realtime ADD TABLE public.settings;
ALTER PUBLICATION supabase_realtime ADD TABLE public.recipes;
ALTER PUBLICATION supabase_realtime ADD TABLE public.recipe_ingredients;
ALTER PUBLICATION supabase_realtime ADD TABLE public.recipe_tags;
ALTER PUBLICATION supabase_realtime ADD TABLE public.meal_plans;
ALTER PUBLICATION supabase_realtime ADD TABLE public.meal_plan_entries;
ALTER PUBLICATION supabase_realtime ADD TABLE public.item_catalog;
ALTER PUBLICATION supabase_realtime ADD TABLE public.push_subscriptions;
ALTER PUBLICATION supabase_realtime ADD TABLE public.notification_preferences;

-- No demo data is created on first init. Self-hosters create their first
-- family from the in-app /join wizard. Apply seed-demo.sql separately if
-- you want a populated demo dataset for development.

-- ---------------------------------------------------------------------------
-- Hand ownership of everything above to `postgres`.
--
-- The image's entrypoint runs this file through /docker-entrypoint-initdb.d
-- as its bootstrap superuser, `supabase_admin`, so every table created here is
-- owned by supabase_admin. The webapp then applies migrations/*.sql as
-- `postgres`, which is deliberately NOT a superuser in the supabase image — so
-- the first `ALTER TABLE` in migrations/001_base.sql fails with:
--
--     ERROR: must be owner of table calendars
--
-- and the entrypoint refuses to start rather than run on a half-migrated
-- schema. The result is a boot loop that only affects FRESH installs; an
-- existing database is unaffected, because its tables were created by
-- migrations/001_base.sql itself and are already owned by postgres. That asymmetry is
-- why this survived until the image was bumped and CI booted a clean stack.
--
-- Idempotent: re-running finds nothing left to change.
DO $$
DECLARE
    obj record;
BEGIN
    -- Tables, partitions, views, materialised views, sequences.
    FOR obj IN
        SELECT c.relname, c.relkind
          FROM pg_class c
         WHERE c.relnamespace = 'public'::regnamespace
           AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
           AND pg_get_userbyid(c.relowner) <> 'postgres'
    LOOP
        EXECUTE format(
            'ALTER %s public.%I OWNER TO postgres',
            CASE obj.relkind
                WHEN 'r' THEN 'TABLE'
                WHEN 'p' THEN 'TABLE'
                WHEN 'v' THEN 'VIEW'
                WHEN 'm' THEN 'MATERIALIZED VIEW'
                WHEN 'S' THEN 'SEQUENCE'
            END,
            obj.relname
        );
    END LOOP;

    -- Functions, procedures and aggregates. migrations/037_server_notifications.sql
    -- does CREATE OR REPLACE on trigger functions this file already defined,
    -- and that needs ownership just as ALTER TABLE does.
    FOR obj IN
        SELECT p.oid::regprocedure::text AS signature, p.prokind
          FROM pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace
           AND pg_get_userbyid(p.proowner) <> 'postgres'
    LOOP
        EXECUTE format(
            'ALTER %s %s OWNER TO postgres',
            CASE obj.prokind
                WHEN 'p' THEN 'PROCEDURE'
                WHEN 'a' THEN 'AGGREGATE'
                ELSE 'FUNCTION'
            END,
            obj.signature
        );
    END LOOP;

    -- Standalone types: enums, domains, composites. A table's row type follows
    -- its table automatically, so those are already handled above.
    FOR obj IN
        SELECT t.oid::regtype::text AS type_name
          FROM pg_type t
         WHERE t.typnamespace = 'public'::regnamespace
           AND pg_get_userbyid(t.typowner) <> 'postgres'
           AND t.typtype IN ('e', 'd', 'r')
    LOOP
        EXECUTE format('ALTER TYPE %s OWNER TO postgres', obj.type_name);
    END LOOP;
END $$;
