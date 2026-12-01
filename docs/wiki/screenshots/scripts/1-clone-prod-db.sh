#!/usr/bin/env bash
# 1-clone-prod-db.sh — pull a data-only dump of prod's public schema.
#
# Output: $DUMP_DIR/prod-dump.sql.gz — REAL family data. DUMP_DIR defaults to
# ~/.cache/kinboard-screenshots/dump, outside the checkout; delete the file
# when the screenshots are done.
#
# Read-only on prod: one pg_dump as supabase_admin over ssh, nothing else.
# SSH details come from the environment (or demo.env), with no default host:
#   SCREENSHOT_SSH_HOST  host, or a Host alias from ~/.ssh/config (required;
#                        demo.env's older SSH_TARGET is read when it is unset)
#   SCREENSHOT_SSH_PORT  port (default 22, or what ~/.ssh/config says for the alias)
#   SCREENSHOT_SSH_USER  user (default: ~/.ssh/config's)
#   SCREENSHOT_SSH_KEY   identity file (default: ~/.ssh/config's)
#   PROD_DB_CONTAINER    prod's database container (default kinboard-db)
# No -t on docker exec: a TTY would mangle the gzip stream.

set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

if [[ -f "$SCREENSHOT_ROOT/demo.env" ]]; then load_demo_env; else
  DUMP_DIR="${DUMP_DIR:-$HOME/.cache/kinboard-screenshots/dump}"
fi
HOST="${SCREENSHOT_SSH_HOST:-${SSH_TARGET:-}}"
PROD_DB_CONTAINER="${PROD_DB_CONTAINER:-kinboard-db}"
if [[ -z "$HOST" ]]; then
  echo "error: SCREENSHOT_SSH_HOST is not set." >&2
  echo "       Set it to the host that runs the stack to copy (or a Host alias from ~/.ssh/config)," >&2
  echo "       plus SCREENSHOT_SSH_PORT / SCREENSHOT_SSH_USER / SCREENSHOT_SSH_KEY if ~/.ssh/config doesn't say." >&2
  exit 1
fi

OUT="$DUMP_DIR/prod-dump.sql.gz"
mkdir -p "$DUMP_DIR"
chmod 700 "$DUMP_DIR"

echo "Cloning prod DB"
echo "  Source:      $HOST (container: $PROD_DB_CONTAINER)"
echo "  Destination: $OUT"

SSH_ARGS=(-o BatchMode=yes)
[[ -n "${SCREENSHOT_SSH_PORT:-}" ]] && SSH_ARGS+=(-p "$SCREENSHOT_SSH_PORT")
[[ -n "${SCREENSHOT_SSH_KEY:-}" ]] && SSH_ARGS+=(-i "$SCREENSHOT_SSH_KEY")
[[ -n "${SCREENSHOT_SSH_USER:-}" ]] && SSH_ARGS+=(-l "$SCREENSHOT_SSH_USER")

# Data only, public schema: the demo builds its schema from the migrations.
# --column-inserts keeps the restore tolerant of column-order differences.
ssh "${SSH_ARGS[@]}" "$HOST" "docker exec $PROD_DB_CONTAINER pg_dump \
  -U supabase_admin -d postgres \
  --schema=public --data-only --column-inserts \
  --exclude-table=public.schema_migrations \
  --no-owner --no-privileges | gzip" < /dev/null > "$OUT"

if ! gunzip -t "$OUT" 2>/dev/null || [[ $(gunzip -c "$OUT" | grep -c "^INSERT INTO" || true) -eq 0 ]]; then
  echo "error: the dump is empty or not valid gzip — did pg_dump succeed?" >&2
  rm -f "$OUT"
  exit 2
fi
chmod 600 "$OUT"

echo ""
echo "Done: $(du -h "$OUT" | cut -f1), ~$(gunzip -c "$OUT" | grep -c "^INSERT INTO") INSERT statements."
echo "Next: scripts/2-bringup.sh, then scripts/3-restore.sh"
