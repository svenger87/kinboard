#!/usr/bin/env bash
# 9-teardown.sh — stop the demo stack and remove what it left behind.
#
#   scripts/9-teardown.sh          containers, network, webapp/.env.development.local
#   scripts/9-teardown.sh --purge  also the database volume (DATA_DIR) and the
#                                  prod dump (DUMP_DIR) — do this when done
#
# Stop the webapp (5b-webapp.sh) first.

set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_demo_env

dc --profile disabled down --remove-orphans
rm -f "$REPO_ROOT/webapp/.env.development.local" "$SCREENSHOT_ROOT/playwright/storageState.json"

if [[ "${1:-}" == "--purge" ]]; then
  # The volume is owned by the container's postgres user: remove it from a container.
  if [[ -d "$DATA_DIR" ]]; then
    docker run --rm -v "$DATA_DIR:/d" alpine sh -c 'rm -rf /d/* /d/.[!.]*' && rmdir "$DATA_DIR"
  fi
  if [[ -d "$DUMP_DIR" ]]; then
    rm -f "$DUMP_DIR"/prod-dump.sql.gz && rmdir "$DUMP_DIR" 2>/dev/null || true
  fi
  echo "Purged $DATA_DIR and $DUMP_DIR."
fi
echo "Demo stack down."
