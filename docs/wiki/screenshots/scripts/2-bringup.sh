#!/usr/bin/env bash
# 2-bringup.sh — bring up the demo database stack (db, db-init, rest).
#
# - Generates demo.env on first run with random, demo-only secrets.
# - Starts the 1.15 slim stack's database services under their own compose
#   project (PROJECT_NAME, default kinboard-demo) and ports (POSTGRES_PORT,
#   POSTGREST_PORT), with the volume in DATA_DIR outside the checkout.
# - The webapp is not containerised here: 5b-webapp.sh runs `next dev`.
#
# Re-runnable; idempotent.

set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
cd "$SCREENSHOT_ROOT"

if [[ ! -f demo.env ]]; then
  echo "Generating demo.env (one-time setup)…"
  command -v openssl >/dev/null || { echo "error: openssl not on PATH." >&2; exit 1; }

  POSTGRES_PASSWORD=$(openssl rand -hex 16)
  JWT_SECRET=$(openssl rand -hex 32)
  b64url() { base64 -w0 | tr '+/' '-_' | tr -d '='; }
  header=$(printf '{"alg":"HS256","typ":"JWT"}' | b64url)
  token() {
    local payload sig
    payload=$(printf '{"role":"%s","iss":"kinboard-demo","iat":1700000000,"exp":2000000000}' "$1" | b64url)
    sig=$(printf '%s' "$header.$payload" | openssl dgst -sha256 -hmac "$JWT_SECRET" -binary | b64url)
    printf '%s.%s.%s' "$header" "$payload" "$sig"
  }
  ANON_KEY=$(token anon)
  SERVICE_ROLE_KEY=$(token service_role)

  cp demo.env.example demo.env
  chmod 600 demo.env
  for kv in "POSTGRES_PASSWORD=$POSTGRES_PASSWORD" "JWT_SECRET=$JWT_SECRET" \
            "ANON_KEY=$ANON_KEY" "SERVICE_ROLE_KEY=$SERVICE_ROLE_KEY"; do
    sed -i "s|^${kv%%=*}=.*|${kv}|" demo.env
  done
  echo "  Generated demo.env."
else
  echo "demo.env already present — using as-is."
fi

load_demo_env
mkdir -p "$DATA_DIR/db" "$DATA_DIR/storage"
chmod 700 "$DATA_DIR"

echo ""
echo "Bringing up demo stack (project: $PROJECT_NAME, Postgres :$POSTGRES_PORT, PostgREST 127.0.0.1:$POSTGREST_PORT)…"
dc up -d db db-init rest

echo ""
wait_for 120 "postgres" docker exec "$DB_CONTAINER" pg_isready -U postgres
wait_for 120 "postgrest" curl -sf "http://127.0.0.1:${POSTGREST_PORT}/"

echo ""
docker ps --filter "name=${PROJECT_NAME}-" --format "  {{.Names}}\t{{.Status}}"
echo ""
echo "Next: scripts/3-restore.sh"
