#!/bin/sh
# cron-call.sh <route>: what every scheduled job runs (`docker exec`, from
# ofelia's labels): POST /api/cron/<route> with the cron secret.
#
# The secret: $CRON_SECRET from the container's configured environment, as
# always; when that is empty, the secrets store's cron_secret, by the same
# rules the entrypoint uses (secrets-store.mjs --get). `docker exec` never
# sees the entrypoint's exports, so on a stack whose secret lives only in the
# store (RFC-023 §4.1) every job would otherwise send an empty token and be
# refused with 401.
set -eu

route="${1:?usage: cron-call.sh <route>}"
secret="${CRON_SECRET:-}"
if [ -z "$secret" ]; then
  secret="$(node "${TIEDENWERK_SECRETS_READER:-${KINBOARD_SECRETS_READER:-/app/secrets-store.mjs}}" --get CRON_SECRET)" || {
    echo "cron-call: no CRON_SECRET in the environment or the secrets store; not calling $route" >&2
    exit 1
  }
fi

# --fail-with-body: a 401 or 500 is a failed job (exit 22), with the route's
# answer still printed for the job log; without it curl exits 0 on any status
# and ofelia records success. --max-time: the internal scheduler's
# CALL_TIMEOUT_MS (lib/schedule/start.ts), 30 minutes, so a hung route frees
# its job the same way on either path. Alpine's curl is 8.x; --fail-with-body
# needs 7.76.
exec curl -sS --fail-with-body --max-time 1800 -X POST -H "Authorization: Bearer $secret" "${TIEDENWERK_CRON_BASE:-${KINBOARD_CRON_BASE:-http://localhost:3000}}/api/cron/$route"
