#!/bin/sh
# db-ready: waits for PostgreSQL, then RFC-023's tiedenwerk-db-init, unchanged
# (RFC-024 §4.2.2): on an empty cluster the role bootstrap
# (stock-postgres-bootstrap.sql) and init.sql, each in one transaction; on
# every start the check of the roles isolation depends on and of safeupdate,
# which refuses rather than serves. Runs as PUID:PGID.
set -eu
. "$(dirname "$0")/common.sh"

# Crash recovery after a power cut can take a while on a Raspberry Pi.
i=0
until pg_isready -q -h "$POSTGRES_HOST" -p "$POSTGRES_PORT" -U supabase_admin -d postgres; do
  i=$((i + 1))
  if [ "$i" -gt 300 ]; then
    warn "PostgreSQL did not accept connections within 10 minutes; its log above says why."
    exit 1
  fi
  sleep 2
done

cd /app
# Then, an import cut off before its commit (the container killed, the power
# gone) is undone, before PostgREST and the webapp read the secrets it may
# have replaced (tiedenwerk-transfer.mjs resumeAtStart). That never stops a
# start: the next `tiedenwerk import` tries the same again. And what an export
# cut off by the stop left (a scheduled backup's, tiedenwerk-scheduled-backup.mjs):
# its copy of the keys in /tmp, its links to every photo beside the files.
# Each under its old name in a webapp image from before the rename (see
# init-secrets.sh).
app_file() { if [ -e "/app/tiedenwerk-$1" ]; then echo "/app/tiedenwerk-$1"; else echo "/app/kinboard-$1"; fi; }
TW_DB_INIT="$(app_file db-init.sh)" TW_TRANSFER="$(app_file transfer.mjs)" TW_SCHED_BACKUP="$(app_file scheduled-backup.mjs)"
export TW_DB_INIT TW_TRANSFER TW_SCHED_BACKUP
exec su-exec "$RUN_UID:$RUN_GID" sh -c 'sh "$TW_DB_INIT" || exit 1
  node "$TW_TRANSFER" resume || echo "[tiedenwerk-aio] could not check for an import cut off before its commit; the next tiedenwerk import does" >&2
  node "$TW_SCHED_BACKUP" --clean-exports || true'
