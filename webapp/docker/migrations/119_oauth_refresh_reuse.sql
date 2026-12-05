-- 119: notice a refresh token that is used again after it was replaced.
--
-- An assistant's connection (an integration_tokens row with an OAuth refresh
-- token) gets a new refresh token each time it refreshes. The one it
-- replaced is kept here, by its hash, with the time of the replacement, so
-- that if it is presented again later the connection can be revoked
-- (lib/oauth/grants.ts, refreshAccessToken). Only the one before the
-- current is kept.
--
-- Additive: two nullable columns and a partial index. No grant changes:
-- integration_tokens is not readable by the browser roles.

ALTER TABLE public.integration_tokens
  ADD COLUMN IF NOT EXISTS previous_refresh_token_hash TEXT,
  ADD COLUMN IF NOT EXISTS refresh_rotated_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_integration_tokens_previous_refresh
  ON public.integration_tokens (previous_refresh_token_hash)
  WHERE previous_refresh_token_hash IS NOT NULL;
