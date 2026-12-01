#!/usr/bin/env bash
# 5-bringup-app.sh — start the mock servers and point the webapp at the demo.
#
# Pre-reqs: 2-bringup.sh, 3-restore.sh, 4-anonymize.mjs (PII scrubbed),
# 4b-seed-extras.mjs.
#
# - Starts mock HA, Tesla, go2rtc and OpenWeatherMap (published on 127.0.0.1).
# - Writes webapp/.env.development.local, which `next dev` reads ahead of
#   .env.local: the demo's PostgREST, Postgres, keys, port and mocks. The
#   developer's own .env.local is left alone; 9-teardown.sh removes the file.
#
# Then run the webapp itself in the foreground: scripts/5b-webapp.sh.

set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_demo_env
cd "$SCREENSHOT_ROOT"

# Refuse to serve real data: 4-anonymize.mjs marks the database only after its
# check passed, and 3-restore.sh removes the mark with every restore.
if [[ "$(docker exec "$DB_CONTAINER" psql -U supabase_admin -d postgres -tAc \
      "SELECT count(*) FROM tiedenwerk.screenshot_demo" 2>/dev/null)" != "1" ]]; then
  echo "error: the demo database is not marked anonymized — run scripts/4-anonymize.mjs first." >&2
  exit 1
fi

for mock in mocks/ha mocks/tesla; do
  if [[ ! -d "$mock/node_modules" && -f "$mock/package.json" ]]; then
    echo "Installing deps for $mock…"
    (cd "$mock" && npm install --silent --no-audit --no-fund)
  fi
done

echo "Starting mock servers…"
dc up -d mock-ha mock-tesla mock-go2rtc mock-weather
wait_for 60 "mock HA" curl -sf "http://127.0.0.1:8123/api/" -H "Authorization: Bearer demo"
wait_for 60 "mock weather" curl -sf "http://127.0.0.1:8125/weather?q=Berlin"

ENV_FILE="$REPO_ROOT/webapp/.env.development.local"
mkdir -p "$DATA_DIR/files"
cat > "$ENV_FILE" <<EOF
# Written by docs/wiki/screenshots/scripts/5-bringup-app.sh for the screenshot
# demo stack; removed by 9-teardown.sh. Overrides .env.local under next dev.
SITE_URL=http://localhost:${WEBAPP_PORT}
INTERNAL_BASE_URL=http://localhost:${WEBAPP_PORT}
NEXT_PUBLIC_SUPABASE_ANON_KEY=${ANON_KEY}
SUPABASE_SERVICE_ROLE_KEY=${SERVICE_ROLE_KEY}
JWT_SECRET=${JWT_SECRET}
PGRST_JWT_SECRET=${JWT_SECRET}
POSTGREST_URL=http://127.0.0.1:${POSTGREST_PORT}
POSTGRES_HOST=127.0.0.1
POSTGRES_PORT=${POSTGRES_PORT}
POSTGRES_USER=postgres
POSTGRES_DB=postgres
POSTGRES_PASSWORD=${POSTGRES_PASSWORD}
FILES_DIR=${DATA_DIR}/files
CRON_SECRET=${CRON_SECRET}
OPENWEATHERMAP_BASE_URL=http://${MOCK_HOST}:8125
OPENWEATHERMAP_API_KEY=demo-not-real
GO2RTC_URL=http://${MOCK_HOST}:1984
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REDIRECT_URI=
IMMICH_API_URL=
IMMICH_API_KEY=
TZ=${TZ:-Europe/Berlin}
EOF
chmod 600 "$ENV_FILE"
echo "Wrote ${ENV_FILE#$REPO_ROOT/}."

echo ""
echo "Next: scripts/5b-webapp.sh (foreground; next dev on :${WEBAPP_PORT}), then npm run capture"
echo "  Demo join code: $(docker exec "$DB_CONTAINER" psql -U postgres -d postgres -tAc 'SELECT join_code FROM public.families LIMIT 1')"
