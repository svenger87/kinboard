#!/bin/sh
# migrate.sh — the one migration runner.
#
# Applies webapp/docker/migrations/NNN_*.sql in numeric order and records each
# file in tiedenwerk.schema_migrations with its checksum. Run by the webapp
# container on every start (webapp-entrypoint.sh) and by `./start.sh migrate`
# from the host; both go through this file, so there is one opinion on what the
# schema should be.
#
# What is applied:
#   - a file with no row in schema_migrations,
#   - a file whose checksum differs from the recorded one, AND every file after
#     it. Migrations here have always been edited in place and re-applied on
#     the next boot, when every boot re-ran every file in order — so a later
#     file that amends what an earlier one sets up (056's soft-delete policies
#     on top of 049's row-level security) always ran after it again. Re-running
#     only the edited file would let it quietly undo those amendments.
#     That is why every migration must stay idempotent.
#   Everything else is skipped. A boot with nothing new runs no migration SQL.
#
# Upgrading an install that predates the table: nothing is recorded yet, so the
# first run applies every file — exactly what every boot did before — and
# records them. No mapping from the old migration_zzz_*.sql names is needed.
#
# The numbered names replace the alphabetical `migration_zzzz_` convention. The
# container's glob sorted bytewise and a host shell under en_US did not, so the
# two applied the same files in different orders and the host run failed a
# dozen of them on a fresh database. Numbers sort the same everywhere.
#
# Env:
#   MIGRATIONS_DIR  directory holding NNN_*.sql (default: next to this script)
#   PSQL            command that runs psql against the database, reading SQL
#                   from stdin. Default: psql with POSTGRES_HOST/PORT/USER/DB.
#                   start.sh passes `docker exec -i <db> psql -U postgres ...`.
#
#   MIGRATE_FAILED_FILE  when set, the name of a file that failed is written
#                   there (the all-in-one image's start record, RFC-024 §4.7)
#
#   --pending       apply nothing: print the name of every file this run would
#                   apply, one per line, and exit 0. The all-in-one image asks
#                   this before it takes a verified dump (RFC-024 §4.7). It
#                   creates (or, from before the rename, moves) the
#                   bookkeeping table if missing, nothing else.
#
# Exit status: 0 when every pending file applied, 1 on the first failure (the
# failed file stays pending, so the next run retries it).

set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
MIGRATIONS_DIR="${MIGRATIONS_DIR:-$SCRIPT_DIR/migrations}"
PSQL="${PSQL:-psql -h ${POSTGRES_HOST:-db} -p ${POSTGRES_PORT:-5432} -U ${POSTGRES_USER:-postgres} -d ${POSTGRES_DB:-postgres}}"

PENDING_ONLY=0
case "${1:-}" in
  --pending) PENDING_ONLY=1 ;;
  "") ;;
  *) echo "[migrate] unknown argument: $1" >&2; exit 2 ;;
esac

log() { [ "$PENDING_ONLY" = 1 ] || echo "[migrate] $*"; }

# shellcheck disable=SC2086
sql() { $PSQL -X -q -v ON_ERROR_STOP=1 "$@"; }

if [ ! -d "$MIGRATIONS_DIR" ]; then
  log "no migrations directory at $MIGRATIONS_DIR; nothing to do"
  exit 0
fi

# A schema of its own, so PostgREST (which serves public) never exposes it and
# the row-level-security coverage of public tables is not its concern.
#
# The schema was called `kinboard` before the rename. A database from then has
# its record there: it moves, rows and all, and `kinboard.schema_migrations`
# becomes a view of it until 2.0, so an older migrate.sh started on this
# database (a rollback) still finds, reads and records into it (its CREATE
# TABLE IF NOT EXISTS skips a view of that name; a simple view takes INSERT
# … ON CONFLICT). The rest of the old schema moves in
# migrations/100_tiedenwerk_schema.sql; this one has to move here, before
# anything is read from it. One transaction under a lock, so the entrypoint
# and `./start.sh migrate` running at once can't both move it.
sql <<'SQL'
DO $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('tiedenwerk.schema-rename'));

  CREATE SCHEMA IF NOT EXISTS tiedenwerk;
  REVOKE ALL ON SCHEMA tiedenwerk FROM PUBLIC;

  IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'kinboard' AND c.relname = 'schema_migrations' AND c.relkind = 'r') THEN
    IF to_regclass('tiedenwerk.schema_migrations') IS NULL THEN
      ALTER TABLE kinboard.schema_migrations SET SCHEMA tiedenwerk;
    ELSE
      -- Both are tables: something from before the rename made the old one
      -- again. Its rows fill in what the new one lacks; it stays, unread.
      INSERT INTO tiedenwerk.schema_migrations (name, checksum, applied_at)
      SELECT name, checksum, applied_at FROM kinboard.schema_migrations
      ON CONFLICT (name) DO NOTHING;
    END IF;
  END IF;

  CREATE TABLE IF NOT EXISTS tiedenwerk.schema_migrations (
    name       text PRIMARY KEY,
    checksum   text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  );

  -- until 2.0: the old name, for an older migrate.sh and anyone's own query.
  CREATE SCHEMA IF NOT EXISTS kinboard;
  REVOKE ALL ON SCHEMA kinboard FROM PUBLIC;
  IF to_regclass('kinboard.schema_migrations') IS NULL THEN
    CREATE VIEW kinboard.schema_migrations AS
      SELECT name, checksum, applied_at FROM tiedenwerk.schema_migrations;
  END IF;
END $$;
SQL

# Everything recorded, in one round trip: "name checksum" per line.
recorded="$(sql -tA -F ' ' <<'SQL'
SELECT name, checksum FROM tiedenwerk.schema_migrations;
SQL
)"

applied=0
skipped=0
cascade=""
for file in "$MIGRATIONS_DIR"/[0-9]*.sql; do
  [ -f "$file" ] || continue
  name="$(basename "$file")"
  case "$name" in
    *[!a-z0-9_.]*) log "refusing $name: migration names are [a-z0-9_] only" >&2; exit 1 ;;
  esac
  sum="$(sha256sum "$file" | cut -c1-64)"

  if [ -z "$cascade" ] && printf '%s\n' "$recorded" | grep -qxF "$name $sum"; then
    skipped=$((skipped + 1))
    continue
  fi

  if [ -n "$cascade" ] && printf '%s\n' "$recorded" | grep -qxF "$name $sum"; then
    log "re-applying $name (after $cascade changed)"
  elif printf '%s\n' "$recorded" | grep -q "^$name "; then
    log "re-applying $name (changed since it was recorded)"
    cascade="$name"
  else
    log "applying $name"
  fi

  if [ "$PENDING_ONLY" = 1 ]; then
    printf '%s\n' "$name"
    applied=$((applied + 1))
    continue
  fi

  if ! sql < "$file"; then
    log "FAILED: $name" >&2
    if [ -n "${MIGRATE_FAILED_FILE:-}" ]; then printf '%s\n' "$name" >"$MIGRATE_FAILED_FILE" 2>/dev/null || true; fi
    exit 1
  fi

  # Recorded only after it applied. The name and checksum are ours (digits,
  # lowercase, underscores; hex), never user input, so plain interpolation is
  # safe here.
  sql <<SQL
INSERT INTO tiedenwerk.schema_migrations (name, checksum) VALUES ('$name', '$sum')
ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now();
SQL
  applied=$((applied + 1))
done

[ "$PENDING_ONLY" = 1 ] && exit 0

# PostgREST caches the schema; a new column is not queryable until it reloads.
if [ "$applied" -gt 0 ]; then
  sql -c "NOTIFY pgrst, 'reload schema';" >/dev/null 2>&1 || true
fi

log "done: $applied applied, $skipped already up to date"
