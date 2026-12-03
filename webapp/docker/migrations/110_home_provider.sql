-- migrations/110_home_provider.sql — every catalogue device says which smart
-- home it lives in. RFC-013 §4.4 (openHAB as a second home provider).
--
-- A family picks Home Assistant or openHAB (RFC-013 §5, the `home_provider`
-- setting; absent means Home Assistant). A catalogue row keeps the id the
-- provider gave it, so the provider has to be stored beside it: the same
-- string can name a device in both, and a family that switches keeps the
-- other provider's rows, shown as unavailable, instead of losing them.
--
--   provider   'ha' or 'openhab'. Every existing row is Home Assistant's, so
--              the default fills them in and nothing is rewritten: an
--              existing row keeps its entity_id byte for byte.
--
-- The one-row-per-device rule becomes one row per device per provider. The
-- old index is dropped only once the new one exists, inside one transaction,
-- so there is no moment without the rule.
--
-- Safe to run more than once.

BEGIN;

ALTER TABLE public.catalogue_items
  ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'ha'
  CHECK (provider IN ('ha', 'openhab'));

CREATE UNIQUE INDEX IF NOT EXISTS catalogue_items_family_provider_entity_idx
  ON public.catalogue_items (family_id, provider, entity_id) WHERE entity_id IS NOT NULL;

DROP INDEX IF EXISTS public.catalogue_items_family_entity_idx;

COMMIT;
