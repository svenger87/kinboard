#!/usr/bin/env bash
# 3-restore.sh — build the schema from the migrations, then load the prod dump.
#
# Pre-reqs: 1-clone-prod-db.sh (dump exists) and 2-bringup.sh (db up).
# Destructive on the DEMO database only: it truncates every public table
# before restoring, so a re-run gives a clean copy.
#
# The schema comes from migrate.sh (the one runner since 1.15, recording
# tiedenwerk.schema_migrations; one pass is enough). The data-only dump is then
# loaded as supabase_admin with session_replication_role=replica, so triggers
# (the change feed, soft-delete bookkeeping) and foreign-key checks stay out
# of the way of the dump's table order.

set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_demo_env

DUMP="$DUMP_DIR/prod-dump.sql.gz"
[[ -f "$DUMP" ]] || { echo "error: $DUMP missing — run scripts/1-clone-prod-db.sh first." >&2; exit 1; }
docker ps --format '{{.Names}}' | grep -qx "$DB_CONTAINER" || { echo "error: $DB_CONTAINER not running — run scripts/2-bringup.sh first." >&2; exit 1; }

echo "Applying migrations (migrate.sh)…"
PSQL="docker exec -i $DB_CONTAINER psql -U postgres -d postgres" "$DOCKER_DIR/migrate.sh" | tail -3

echo ""
echo "Truncating demo public tables…"
docker exec -i "$DB_CONTAINER" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q <<'SQL'
SET client_min_messages = warning;
-- A pre-1.15 install still carries the old public.schema_migrations, which a
-- data-only dump includes; give its INSERTs somewhere harmless to land.
CREATE TABLE IF NOT EXISTS public.schema_migrations (version TEXT PRIMARY KEY);
-- Real data is coming in: the database is no longer anonymized.
DROP TABLE IF EXISTS tiedenwerk.screenshot_demo;
-- The mark's name before the rename, so no old mark survives a restore.
DROP TABLE IF EXISTS kinboard.screenshot_demo;
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('TRUNCATE TABLE public.%I CASCADE', r.tablename);
  END LOOP;
END $$;
SQL

echo "Restoring $(du -h "$DUMP" | cut -f1) of compressed dump…"
RESTORE_LOG=$(mktemp)
{
  echo "SET session_replication_role = replica;"
  echo "BEGIN;"
  # A newer pg_dump (the all-in-one image's) sets transaction_timeout, which
  # the demo's older Postgres doesn't know; it is a session default, not data.
  gunzip -c "$DUMP" | sed '/^SET transaction_timeout = /d'
  echo "COMMIT;"
} | docker exec -i "$DB_CONTAINER" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q >"$RESTORE_LOG" 2>&1 || {
  echo "error: restore failed (rolled back):" >&2
  grep -m5 "ERROR" "$RESTORE_LOG" >&2 || tail -5 "$RESTORE_LOG" >&2
  rm -f "$RESTORE_LOG"
  exit 2
}
rm -f "$RESTORE_LOG"

echo ""
echo "Restored. Row counts (non-empty tables):"
docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -tA <<'SQL' | awk -F'|' '$2>0 {printf "  %-36s %s\n", $1, $2}'
SELECT relname, n_live_tup FROM pg_stat_user_tables WHERE schemaname='public' ORDER BY relname;
SQL
echo "  (n_live_tup is an estimate; ANALYZE refreshes it)"
echo ""
echo "Next: node scripts/4-anonymize.mjs   (scrub PII before any screenshots)"
echo ""
echo "  ⚠ Until anonymized, this DB has REAL PRODUCTION DATA."
echo "    Do not start the webapp, capture, or share anything before step 4."
