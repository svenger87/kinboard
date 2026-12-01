# lib.sh — shared by the numbered scripts. Source it; do not run it.
#
# Loads demo.env, fills in defaults, and defines `dc` (docker compose with the
# demo's files, env and project name) and `wait_for` (a polling wait that
# always gives up).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[1]}")" && pwd)"
SCREENSHOT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$SCREENSHOT_ROOT/../../.." && pwd)"
DOCKER_DIR="$REPO_ROOT/webapp/docker"

load_demo_env() {
  if [[ ! -f "$SCREENSHOT_ROOT/demo.env" ]]; then
    echo "error: demo.env missing — run scripts/2-bringup.sh first." >&2
    exit 1
  fi
  set -a
  # shellcheck disable=SC1091
  source "$SCREENSHOT_ROOT/demo.env"
  set +a
  PROJECT_NAME="${PROJECT_NAME:-kinboard-demo}"
  POSTGRES_PORT="${POSTGRES_PORT:-5472}"
  POSTGREST_PORT="${POSTGREST_PORT:-3211}"
  WEBAPP_PORT="${WEBAPP_PORT:-3201}"
  MOCK_HOST="${MOCK_HOST:-localhost}"
  # Real prod data lives here until anonymized: default outside the checkout.
  DATA_DIR="${DATA_DIR:-$HOME/.cache/kinboard-screenshots/data}"
  DUMP_DIR="${DUMP_DIR:-$HOME/.cache/kinboard-screenshots/dump}"
  case "$DATA_DIR/" in "$REPO_ROOT"/*) echo "error: DATA_DIR is inside the checkout ($DATA_DIR)." >&2; exit 1 ;; esac
  case "$DUMP_DIR/" in "$REPO_ROOT"/*) echo "error: DUMP_DIR is inside the checkout ($DUMP_DIR)." >&2; exit 1 ;; esac
  DB_CONTAINER="${PROJECT_NAME}-db"
  export PROJECT_NAME POSTGRES_PORT POSTGREST_PORT WEBAPP_PORT MOCK_HOST DATA_DIR DUMP_DIR
  export SCREENSHOT_ROOT REPO_ROOT
}

dc() {
  docker compose \
    -f "$DOCKER_DIR/docker-compose.yml" \
    -f "$REPO_ROOT/scripts/dev/docker-compose.dev.yml" \
    -f "$SCREENSHOT_ROOT/docker-compose.override.yml" \
    --env-file "$SCREENSHOT_ROOT/demo.env" \
    --project-directory "$DOCKER_DIR" \
    --project-name "$PROJECT_NAME" \
    "$@"
}

# wait_for <seconds> <description> <command...> — polls every 2 s.
wait_for() {
  local limit="$1" what="$2"; shift 2
  local start=$SECONDS
  until "$@" >/dev/null 2>&1; do
    if (( SECONDS - start >= limit )); then
      echo "  timeout after ${limit}s: $what" >&2
      return 1
    fi
    sleep 2
  done
  echo "  $what: ready ($((SECONDS - start))s)"
}
