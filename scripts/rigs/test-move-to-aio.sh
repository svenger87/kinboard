#!/usr/bin/env bash
# test-move-to-aio.sh: `./start.sh move-to-aio` on real containers, the way a
# household runs it on a plain Docker host (webapp/docker/move-to-aio.sh).
#
#   plain     (a) a git install at KINBOARD_TAG=next, onboarded in the browser
#             (a family, a todo, an item, a note, a photo, a second device),
#             the demo family and every table filled: the dry run (nothing
#             left behind), then the move. Every table by row count and
#             checksum (computed on both databases), every file by SHA-256,
#             the devices signed in before still signed in at the same host
#             and port; `./start.sh up` refuses; --status. Downtime measured.
#   rollback  (e) --rollback after that move: the old stack back, healthy, its
#             data as before the move, the devices signed in
#   kill      (f) the move SIGKILLed after the old stack stopped (an import
#             held back by a docker shim): a re-run finds the half state,
#             `./start.sh up` refuses; --resume finishes it; then --rollback
#   guard     the import is never skipped on trust: a family planted in the
#             new container before the import (refused, rolled back); a move
#             killed after its import committed, resumed (skipped only after
#             checking the families and every table against the archive); the
#             same with a family added in between (refused, rolled back)
#   fail      (d) the import fails (a docker shim cuts the archive short on its
#             way in): the automatic rollback, the old stack back and healthy,
#             nothing lost
#   proxy     (b) a second install behind Traefik (labels, network ${NPROXY})
#             with go2rtc serving a test pattern: dry run, move; downtime
#             through Traefik; after it the family through Traefik, the
#             devices signed in there, a camera snapshot through the app and
#             Traefik, and go2rtc's own frame
#   grown     (c) an install that grew through the migrations (v1.17.0, then
#             columns moved to the end and a public.schema_migrations, as
#             #605's rig does), updated the documented way: dry run and move
#
# Usage:
#   KINBOARD_RIG=1 scripts/rigs/test-move-to-aio.sh
#   RIG_PHASES="plain rollback kill fail proxy grown"   a subset
#   MOVE_SCRIPT_REF=<git ref>  run another commit's move-to-aio.sh (to prove a check red)
#   MOVE_TAG=next          the tag both images run (the published ones)
#   LEGACY_TAG=v1.17.0     where the grown install starts
#   KEEP_FAILED=1          leave everything after a failure
#
# Isolation: every name carries this run's id (kbmove-<run>-…): the compose
# projects (COMPOSE_PROJECT_NAME set explicitly: a git install's default is
# its folder's name, "docker", which every other git install shares), the
# containers, the networks (subnets 10.241-244.0.0/24), on ports 39311-39335
# and 39443. Cleanup takes down only the compose projects it recorded at
# creation and removes only the containers and networks it created, by name:
# never a prefix match, never a prune. It refuses to run while a compose
# project called `docker` or `kinboard` exists on the host (a real install's
# default names), so it can never touch one. A decoy compose project (same
# service names, a folder also called webapp/docker) must be untouched by
# every move, rollback and failed move. The git installs are clones of this
# checkout's HEAD in a temporary folder; this checkout is not changed.

set -uo pipefail

RIG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=rig-intent.sh
. "$RIG_DIR/rig-intent.sh"
rig_require_intent "$@"; set -- "${RIG_ARGS[@]}"
REPO_ROOT="$(cd "$RIG_DIR/../.." && pwd)"
WEBAPP="$REPO_ROOT/webapp"
HERE="$RIG_DIR/migration-aio"
SEED_SQL="$REPO_ROOT/webapp/docker/seed-demo.sql"

RIG_PHASES="${RIG_PHASES:-plain rollback kill guard fail proxy grown}"
MOVE_SCRIPT_REF="${MOVE_SCRIPT_REF:-}"
MOVE_TAG="${MOVE_TAG:-next}"
LEGACY_TAG="${LEGACY_TAG:-v1.17.0}"
KEEP_FAILED="${KEEP_FAILED:-0}"
PIN=2468
PORTS=(39311 39312 39313 39314 39315 39321 39322 39323 39324 39325 39331 39332 39333 39334 39335 39443)
TRAEFIK_IMAGE="${TRAEFIK_IMAGE:-traefik:v3.7.14}"
# Traefik routes Host(`127.0.0.1`): the browser needs no resolver rule for it.
HOST=127.0.0.1
RUN="r$(date +%H%M%S)$$"; RUN="${RUN:0:12}"
K="kbmove-$RUN"
PA="$K-a"; PB="$K-b"; PC="$K-c"; PD="$K-decoy"
NPROXY="$K-proxy"; TRAEFIK_C="$K-traefik"
RIG_LABEL="kb.rig=move-to-aio-$RUN"
PROJECTS=()      # "<compose project>|<folder with its compose files>", recorded at creation
MADE_CONTAINERS=(); MADE_NETWORKS=()

red()  { printf '\033[31m%s\033[0m\n' "$*"; }
grn()  { printf '\033[32m%s\033[0m\n' "$*"; }
say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
step() { printf '   %s\n' "$*"; }
FAILURES=(); CHECKS=0; METRICS=()
fail() { red "   FAIL: $*"; FAILURES+=("$*"); CHECKS=$((CHECKS + 1)); }
pass() { grn "   ok:   $*"; CHECKS=$((CHECKS + 1)); }
check() { local what="$1"; shift; if "$@"; then pass "$what"; else fail "$what"; fi; }
metric() { METRICS+=("$1=$2"); step "metric $1=$2"; }
want() { case " $RIG_PHASES " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
SLOT=(); command -v kinboard-heavy-slot >/dev/null && SLOT=(kinboard-heavy-slot)
now() { date +%s.%N; }
since() { printf '%.1f' "$(echo "$(now) - $1" | bc)"; }

WORK=""
GIT_BEFORE=""

# ------------------------------------------------------------------ cleanup

cleanup_all() {
  local pr p d c n
  for pr in "${PROJECTS[@]}"; do
    p="${pr%%|*}"; d="${pr#*|}"
    [ -d "$d" ] && ( cd "$d" && docker compose -p "$p" down --remove-orphans >/dev/null 2>&1 )
  done
  # What a move made, by its exact names (the move's containers carry its label too).
  for p in "$PA" "$PB" "$PC"; do MADE_CONTAINERS+=("$p" "$p-aio-go2rtc" "$p-dryrun" "$p-move-export"); MADE_NETWORKS+=("$p-aio"); done
  for c in "${MADE_CONTAINERS[@]}"; do docker inspect "$c" >/dev/null 2>&1 && docker rm -f "$c" >/dev/null 2>&1; done
  for n in "${MADE_NETWORKS[@]}"; do docker network inspect "$n" >/dev/null 2>&1 && docker network rm "$n" >/dev/null 2>&1; done
  return 0
}
on_exit() {
  local rc=$?
  trap - EXIT INT TERM
  if [ "$KEEP_FAILED" = 1 ] && [ ${#FAILURES[@]} -gt 0 ]; then
    red "KEEP_FAILED=1: $K-* left up; work folder $WORK"; WORK=""
  else
    cleanup_all
  fi
  if [ -n "$WORK" ]; then
    docker run --rm -v "$WORK:/w" alpine:3 sh -c 'rm -rf /w/* /w/.[!.]*' >/dev/null 2>&1 || true
    rm -rf "$WORK"
  fi
  if [ -n "$GIT_BEFORE" ] && [ "$(git -C "$REPO_ROOT" status --porcelain=v1 2>/dev/null)" != "$GIT_BEFORE" ]; then
    red "   the checkout changed during the run"; [ "$rc" = 0 ] && rc=1
  fi
  echo
  [ ${#METRICS[@]} -gt 0 ] && { say "numbers"; printf '   %s\n' "${METRICS[@]}"; }
  [ ${#FAILURES[@]} -gt 0 ] && { say "failed"; printf '   - %s\n' "${FAILURES[@]}"; }
  if [ ${#FAILURES[@]} -eq 0 ] && [ "$rc" = 0 ]; then grn "test-move-to-aio: $CHECKS checks, all passed"; else red "test-move-to-aio: $CHECKS checks, ${#FAILURES[@]} failed"; [ "$rc" = 0 ] && rc=1; fi
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# ---------------------------------------------------------------- preflight

say "./start.sh move-to-aio on real containers"
for tool in docker curl jq git bc sha256sum ss setsid; do command -v "$tool" >/dev/null || { red "needs $tool"; exit 1; }; done
[ -x "$WEBAPP/node_modules/.bin/playwright" ] || { red "needs the webapp's node_modules"; exit 1; }
for p in docker kinboard; do
  if [ -n "$(docker ps -aq --filter "label=com.docker.compose.project=$p")" ]; then
    red "a compose project called '$p' exists on this host (a git install's default name): this rig refuses to run beside it"; exit 1
  fi
done
for p in "${PORTS[@]}"; do
  grep -qE "[:.]${p}\$" < <(ss -lnt 2>/dev/null | awk '{print $4}') && { red "port $p is in use"; exit 1; }
done
for sn in 10.241.0.0/24 10.242.0.0/24 10.243.0.0/24 10.244.0.0/24; do
  if grep -q "$sn" < <(docker network inspect $(docker network ls -q) -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' 2>/dev/null); then red "subnet $sn is taken"; exit 1; fi
done
GIT_BEFORE="$(git -C "$REPO_ROOT" status --porcelain=v1 2>/dev/null)" || GIT_BEFORE=""
HEAD_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/kbmove.XXXXXX")"; chmod 755 "$WORK"
STATE="$WORK/browser"; mkdir -p "$STATE"
for i in kinboard kinboard-aio; do docker pull -q "ghcr.io/svenger87/$i:$MOVE_TAG" >/dev/null || { red "cannot pull $i:$MOVE_TAG"; exit 1; }; done
REV="$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "ghcr.io/svenger87/tiedenwerk:$MOVE_TAG")"
# The decoy: another compose project on this host, in a folder also called
# webapp/docker, with the stack's own service names (webapp, db). Nothing a
# move does may reach it.
mkdir -p "$WORK/decoy/webapp/docker"
cat >"$WORK/decoy/webapp/docker/docker-compose.yml" <<'YML'
services:
  webapp:
    image: alpine:3
    command: ["sleep", "infinity"]
    restart: unless-stopped
  db:
    image: alpine:3
    command: ["sleep", "infinity"]
    restart: unless-stopped
YML
PROJECTS+=("$PD|$WORK/decoy/webapp/docker")
( cd "$WORK/decoy/webapp/docker" && docker compose -p "$PD" up -d ) >/dev/null 2>&1 || { red "the decoy project did not start"; exit 1; }
decoy_sig() { docker ps -a -q --filter "label=com.docker.compose.project=$PD" | xargs -r docker inspect -f '{{.Name}} {{.Id}} {{.State.Status}} {{.State.StartedAt}}' | sort; }
DECOY0="$(decoy_sig)"
decoy_untouched() { check "the decoy compose project ($PD: webapp, db) is untouched after $1" test "$(decoy_sig)" = "$DECOY0"; }
step "images: kinboard:$MOVE_TAG and kinboard-aio:$MOVE_TAG, revision ${REV:0:7}; move-to-aio.sh from ${HEAD_SHA:0:7}"

# ------------------------------------------------------------------ helpers

sql() { local c="$1"; shift; docker exec -i "$c" psql -X -q -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -tA "$@"; }
checksums() { sql "$1" <"$HERE/table-checksums.sql"; }
APP_WRITTEN="system_heartbeats instance_settings scheduled_notifications notification_logs attention_items domain_events"
VOLATILE="^public\.($(tr ' ' '|' <<<"$APP_WRITTEN")) "
same_tables() {  # same_tables <label> <sums file> <db container>
  local a="$WORK/$1.a" b="$WORK/$1.b" n rows
  grep -vE "$VOLATILE" "$2" | grep -v '^public\.schema_migrations ' >"$a"; checksums "$3" | grep -vE "$VOLATILE" >"$b"
  n="$(wc -l <"$a")"; rows="$(awk '{s += $2} END {print s}' "$a")"
  if [ "$n" -gt 50 ] && diff "$a" "$b" >"$WORK/$1.diff"; then
    pass "$1: every table the same, rows and checksums ($n tables, $rows rows, computed on both databases)"
  else
    fail "$1: tables differ ($n tables)"; head -10 "$WORK/$1.diff" | sed 's/^/     /'
  fi
  metric "$1.tables" "$n"; metric "$1.rows" "$rows"
}
files_in_container() { docker exec "$1" sh -c "cd '$2' && find . -type f ! -path './.kinboard-*' -exec sha256sum {} +" | sort -k2; }
files_in_folder() { docker run --rm -v "$1:/f:ro" alpine:3 sh -c 'cd /f && find . -type f ! -path "./.kinboard-*" -exec sha256sum {} +' | sort -k2; }
same_files() {  # same_files <label> <listing a> <listing b>
  local n; n="$(wc -l <"$2")"
  if [ "$n" -gt 0 ] && diff "$2" "$3" >/dev/null; then pass "$1: every uploaded file byte for byte ($n files, SHA-256)"; else fail "$1: files differ ($n vs $(wc -l <"$3"))"; fi
}
pw() {  # pw <phase> <base> <label> [ENV=value...]: e2e/migration-aio.spec.ts, Chromium
  local phase="$1" base="$2" label="$3"; shift 3
  local log="$WORK/pw-$phase-$label.log"
  ( cd "$WEBAPP" && env KBMIG_PHASE="$phase" KBMIG_BASE_URL="$base" KBMIG_STATE_DIR="$STATE" KBMIG_LABEL="$label" KBMIG_PIN="$PIN" \
      PLAYWRIGHT_AUTOSTART_DEV= "$@" "${SLOT[@]}" ./node_modules/.bin/playwright test e2e/migration-aio.spec.ts \
      --project=desktop --reporter=line --output="$WORK/pw-results-$phase-$label" ) >"$log" 2>&1
  local rc=$?
  [ $rc -ne 0 ] && sed 's/\x1b\[[0-9;]*[A-Za-z]//g' "$log" | grep -E '^\s+(Error|Expected|Received)' | head -10 | sed 's/^/     /'
  return $rc
}
fam_of() { jq -r ".$2" "$STATE/family-$1.json"; }
session_cookie() { jq -r '.cookies[] | select(.name == "tiedenwerk_session" or .name == "kinboard_session") | "\(.name)=\(.value)"' "$1"; }
wait_http() { local i; for i in $(seq 1 120); do curl -sf -m 3 "$1/api/health" | jq -e '.db == true' >/dev/null 2>&1 && return 0; sleep 2; done; return 1; }
# A poller: $1 every 0.5 s (curl args after it); up = 200 with hasFamilies true.
poll_start() {
  local out="$1"; shift
  ( trap exit TERM; while :; do r="$(curl -sk -m 2 -w ' %{http_code}' "$@" 2>/dev/null)"; echo "$(now) ${r##* } $(jq -r '.hasFamilies // "x"' <<<"${r% *}" 2>/dev/null)"; sleep 0.5; done ) >"$out" 2>/dev/null &
  echo $! >"$out.pid"
}
poll_stop() { kill "$(cat "$1.pid")" 2>/dev/null; wait "$(cat "$1.pid")" 2>/dev/null; rm -f "$1.pid"; }
outage() { awk '{ok=($2=="200" && $3=="true")} !ok && !down {s=$1; down=1} ok && down {d=$1-s; if (d>m) m=d; down=0} END {if (down) {d=$1-s; if (d>m) m=d} printf "%.1f", m}' "$1"; }

# install <dir> <project> <port base> <subnet> <tag> [git ref]: a git install,
# cloned, setup.sh, its own .env, ./start.sh up.
install() {
  local dir="$1" project="$2" base="$3" subnet="$4" tag="$5" ref="${6:-$HEAD_SHA}"
  git clone -q "$REPO_ROOT" "$dir/kinboard" && git -C "$dir/kinboard" checkout -q -B main "$ref" || return 1
  if [ -n "$MOVE_SCRIPT_REF" ]; then
    git -C "$REPO_ROOT" show "$MOVE_SCRIPT_REF:webapp/docker/move-to-aio.sh" >"$dir/kinboard/webapp/docker/move-to-aio.sh" || return 1
    step "move-to-aio.sh from $MOVE_SCRIPT_REF"
  fi
  ( cd "$dir/kinboard" && ./setup.sh --non-interactive >"$dir/setup.log" 2>&1 ) || { tail -5 "$dir/setup.log"; return 1; }
  local e="$dir/kinboard/webapp/docker/.env"
  set_env "$e" PROJECT_NAME "$project"; set_env "$e" DATA_DIR "$dir/data"; set_env "$e" KINBOARD_TAG "$tag"
  set_env "$e" WEBAPP_PORT "$base"; set_env "$e" POSTGRES_PORT "$((base + 1))"; set_env "$e" NETWORK_SUBNET "$subnet"
  set_env "$e" GO2RTC_HTTP_PORT "$((base + 2))"; set_env "$e" GO2RTC_WEBRTC_PORT "$((base + 3))"
  set_env "$e" SESSION_RATE_LIMIT_PER_MINUTE 1000; set_env "$e" SITE_URL "http://127.0.0.1:$base"
  set_env "$e" GOOGLE_CLIENT_ID "kbmove-google-id"; set_env "$e" GOOGLE_CLIENT_SECRET "kbmove-google-secret-value"
  # Not the weather key: a fake one makes /api/weather answer 500, which the
  # browser spec counts as a console error.
  set_env "$e" VAPID_SUBJECT "mailto:kbmove@example.invalid"
  set_env "$e" COMPOSE_PROJECT_NAME "$project"
  PROJECTS+=("$project|$dir/kinboard/webapp/docker")
}
set_env() { if grep -q "^$2=" "$1"; then sed -i "s|^$2=.*|$2=$3|" "$1"; else echo "$2=$3" >>"$1"; fi; }
up() { ( cd "$1/kinboard/webapp/docker" && ./start.sh up ) >"$1/up.log" 2>&1; }
mv_aio() { ( cd "$1/kinboard/webapp/docker" && shift && ./start.sh move-to-aio "$@" ) </dev/null; }
fill_tables() {  # fill_tables <db container> [tables allowed to be empty, a regex]
  local allow="${2:-^$}"
  docker exec -i "$1" psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 <"$SEED_SQL" >/dev/null && sql "$1" <"$HERE/fill-every-table.sql" >/dev/null
  local empty; empty="$(checksums "$1" | awk '$2 == 0 {print $1}' | grep -vE "$allow" | tr '\n' ' ')"
  check "every table holds rows ($(checksums "$1" | wc -l) tables${empty:+; empty: $empty})" test -z "$empty"
}
# A docker on PATH in front of the real one: $1 import-cut (the archive cut
# short on its way into `kinboard import`), import-hold (the import held back
# 120 s, so a SIGKILL lands while the old stack is stopped), import-then-hang
# (the import runs, then the call hangs: killed after the commit; the shim's
# folder gets a file `imported`), plant (after `compose stop`, a family is
# put into the container KBMOVE_PLANT_INTO, before any import).
shim() {
  local d="$WORK/shim-$1"; mkdir -p "$d"
  local real; real="$(command -v docker)"
  cat >"$d/docker" <<SH
#!/bin/bash
if [ "\$1" = exec ] && [ "\$2" = -i ] && [ "\$4 \$5" = "kinboard import" ]; then
  case "$1" in
    import-cut) head -c 4096 | exec "$real" "\$@" ;;
    import-hold) touch "$d/holding"; sleep 120; exit 1 ;;
    import-then-hang) "$real" "\$@"; touch "$d/imported"; sleep 300; exit 1 ;;
  esac
fi
if [ "$1" = plant ] && [ "\$1" = compose ] && [ "\${*: -1}" = stop ]; then
  "$real" "\$@"; rc=\$?
  "$real" exec -i "\$KBMOVE_PLANT_INTO" psql -X -q -U supabase_admin -d postgres -c "INSERT INTO families (name, join_code) VALUES ('kbmove planted', 'PLANT1')" >/dev/null 2>&1
  exit \$rc
fi
exec "$real" "\$@"
SH
  chmod +x "$d/docker"; echo "$d"
}
# kill_when <install> <file> <command...>: run it in its own session, SIGKILL it once <file> exists.
kill_when() {
  local dir="$1" file="$2"; shift 2
  ( cd "$dir/kinboard/webapp/docker" && exec setsid "$@" </dev/null ) >"$WORK/kill_when.log" 2>&1 &
  local bg=$! i
  for i in $(seq 1 600); do [ -e "$file" ] && break; sleep 0.5; done
  sleep 1
  kill -9 -- "-$bg" 2>/dev/null; wait "$bg" 2>/dev/null
  [ -e "$file" ]
}
phase_of() { sed -n 's/^phase=//p' "$1/kinboard/webapp/docker/.move-to-aio/state" 2>/dev/null | tail -n1; }

# ================================================================== A: plain

A="$WORK/a"; AURL="http://127.0.0.1:39311"; mkdir -p "$A"
if want plain || want rollback || want kill || want guard || want fail; then
  say "A: a plain git install at $MOVE_TAG"
  if install "$A" ${PA} 39311 10.241.0.0/24 "$MOVE_TAG" && up "$A" && wait_http "$AURL"; then
    pass "A: up ($(curl -s "$AURL/api/health" | jq -c '{version,db}'))"
  else
    fail "A: install"; tail -15 "$A/up.log" | sed 's/^/     /'
  fi
  check "A: onboarding in the browser (a family, todo, item, note, photo, a second device)" pw onboard "$AURL" a
  fill_tables ${PA}-db
fi

if want plain; then
  say "A: the dry run"
  check "A: no dry run yet: the move without --skip-dry-run refuses under --yes" bash -c "! ( cd '$A/kinboard/webapp/docker' && ./start.sh move-to-aio --yes ) >'$WORK/a-nodry.log' 2>&1 && grep -q 'needs a dry run' '$WORK/a-nodry.log'"
  t0=$(now)
  mv_aio "$A" --dry-run --yes >"$WORK/a-dry.log" 2>&1; rc=$?
  metric "A.dry_run_s" "$(since "$t0")"
  check "A: dry run passed ($(grep -oE 'imported (Kinboard|Tiedenwerk) [^:]*: [0-9]+ tables, [0-9]+ rows' "$WORK/a-dry.log" | head -1))" test "$rc" = 0
  check "A: the dry run left no container" test -z "$(docker ps -a --format '{{.Names}}' | grep -E "^${PA}(-dryrun|-aio-go2rtc)?\$")"
  check "A: the dry run left no archive or temporary folder" test -z "$(ls -A "$A/data-aio-move" 2>/dev/null)"
  check "A: the dry run left the data folder untouched (absent)" test ! -e "$A/data-aio"
  check "A: the old install kept running" curl -sf -m 5 "$AURL/api/health"
  check "A: no setting's value in the output" bash -c "! grep -qE 'kbmove-google-secret-value|kbmove0000' '$WORK/a-dry.log'"

  say "A: the move"
  checksums ${PA}-db >"$WORK/a-before.sums"
  files_in_folder "$A/data/storage/files" >"$WORK/a.files"
  poll_start "$WORK/a-poll" "$AURL/api/setup/status"
  t0=$(now)
  mv_aio "$A" --yes >"$WORK/a-move.log" 2>&1; rc=$?
  metric "A.move_s" "$(since "$t0")"
  sleep 3; poll_stop "$WORK/a-poll"
  metric "A.downtime_s" "$(outage "$WORK/a-poll")"
  if ! check "A: the move finished (exit $rc)" test "$rc" = 0; then sed 's/^/     /' "$WORK/a-move.log" | tail -30; fi
  check "A: the move printed no setting's value" bash -c "! grep -qE 'kbmove-google-secret-value|kbmove0000' '$WORK/a-move.log'"
  check "A: ${PA} (all-in-one) runs on the old port, restart unless-stopped" \
    test "$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}} {{json .HostConfig.PortBindings}}' ${PA} 2>/dev/null)" = 'unless-stopped {"3000/tcp":[{"HostIp":"","HostPort":"39311"}]}'
  check "A: the settings travelled as environment (names), not the keys" bash -c \
    "docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' ${PA} | grep -q '^GOOGLE_CLIENT_SECRET=kbmove-google-secret-value' && docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' ${PA} | grep -q '^VAPID_SUBJECT=mailto:kbmove@example.invalid' && ! docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' ${PA} | grep -qE '^(JWT_SECRET|VAPID_PRIVATE_KEY|POSTGRES_PASSWORD)='"
  same_tables "A move" "$WORK/a-before.sums" ${PA}
  files_in_container ${PA} /data/storage/files >"$WORK/a-after.files"
  same_files "A move" "$WORK/a.files" "$WORK/a-after.files"
  check "A: the devices signed in before are signed in at the same host and port; data, join code, PIN, live updates" \
    pw verify "$AURL" a KBMIG_EXPECT_SESSIONS=kept
  check "A: the old stack is stopped, not removed" test "$(docker inspect -f '{{.State.Status}}' ${PA}-webapp ${PA}-db | sort -u)" = exited
  ( cd "$A/kinboard/webapp/docker" && ./start.sh up ) >"$WORK/a-up-refused.log" 2>&1; rc=$?
  check "A: ./start.sh up refuses while ${PA} runs (exit $rc)" bash -c "[ $rc != 0 ] && grep -q 'moved to the all-in-one container ${PA}' '$WORK/a-up-refused.log'"
  check "A: ... and started nothing" test "$(docker inspect -f '{{.State.Status}}' ${PA}-webapp)" = exited
  mv_aio "$A" --status >"$WORK/a-status.log" 2>&1
  check "A: --status says done, with the downtime" grep -q 'state:       done' "$WORK/a-status.log"
  check "A: the export is mode 0600 in a 0700 folder" bash -c "f=\$(ls '$A'/data-aio-move/tiedenwerk-export-*.tar.gz); [ \"\$(stat -c %a \"\$f\")\" = 600 ] && [ \"\$(stat -c %a '$A/data-aio-move')\" = 700 ]"
  decoy_untouched "the move"
  check "A: a checked backup was taken first" bash -c "ls '$A'/data/backups/pre-move-*.sql.gz '$A'/data/backups/pre-move-*-storage.tar.gz >/dev/null"
fi

if want rollback; then
  say "A: --rollback after the move"
  poll_start "$WORK/a-rb-poll" "$AURL/api/setup/status"
  t0=$(now)
  mv_aio "$A" --rollback --yes >"$WORK/a-rb.log" 2>&1; rc=$?
  metric "A.rollback_s" "$(since "$t0")"; sleep 2; poll_stop "$WORK/a-rb-poll"; metric "A.rollback_downtime_s" "$(outage "$WORK/a-rb-poll")"
  if ! check "A: --rollback finished (exit $rc)" test "$rc" = 0; then tail -20 "$WORK/a-rb.log" | sed 's/^/     /'; fi
  check "A: the warning about data saved since was shown" grep -q 'NOT in the old' "$WORK/a-rb.log"
  check "A: the old webapp answers" wait_http "$AURL"
  check "A: ${PA} is gone, its folder kept aside" bash -c "! docker inspect ${PA} >/dev/null 2>&1 && ls -d '$A'/data-aio.rolled-back-* >/dev/null"
  check "A: go2rtc's copied folder set aside too, so a next move starts clean" bash -c "ls -d '$A'/data-aio-go2rtc.rolled-back-* >/dev/null && [ ! -e '$A/data-aio-go2rtc' ]"
  same_tables "A rollback" "$WORK/a-before.sums" ${PA}-db
  check "A: the devices are signed in on the old stack again" pw verify "$AURL" a KBMIG_EXPECT_SESSIONS=kept
  decoy_untouched "--rollback"
  check "A: ./start.sh up is allowed again" bash -c "( cd '$A/kinboard/webapp/docker' && ./start.sh up ) >'$WORK/a-up-again.log' 2>&1"
fi

if want kill; then
  say "A: the move killed after the old stack stopped"
  checksums ${PA}-db >"$WORK/a-kill-before.sums"
  S="$(shim import-hold)"
  kill_when "$A" "$S/holding" env PATH="$S:$PATH" ./start.sh move-to-aio --yes --skip-dry-run
  check "A: killed at phase aio, the old stack stopped" test "$(phase_of "$A") $(docker inspect -f '{{.State.Status}}' ${PA}-webapp)" = "aio exited"
  mv_aio "$A" >"$WORK/a-rerun.log" 2>&1; rc=$?
  check "A: a re-run finds the interrupted move and offers --resume or --rollback (exit $rc)" bash -c "[ $rc != 0 ] && grep -q 'was interrupted' '$WORK/a-rerun.log' && grep -q -- '--resume' '$WORK/a-rerun.log'"
  ( cd "$A/kinboard/webapp/docker" && ./start.sh up ) >"$WORK/a-up-half.log" 2>&1; rc=$?
  check "A: ./start.sh up refuses in the half state (exit $rc)" bash -c "[ $rc != 0 ] && grep -q 'was interrupted' '$WORK/a-up-half.log'"
  t0=$(now)
  mv_aio "$A" --resume --yes >"$WORK/a-resume.log" 2>&1; rc=$?
  metric "A.resume_s" "$(since "$t0")"
  if ! check "A: --resume finished the move (exit $rc)" test "$rc" = 0; then tail -25 "$WORK/a-resume.log" | sed 's/^/     /'; fi
  same_tables "A resumed" "$WORK/a-kill-before.sums" ${PA}
  check "A: resumed: the devices signed in" pw verify "$AURL" a KBMIG_EXPECT_SESSIONS=kept
  mv_aio "$A" --rollback --yes >"$WORK/a-rb2.log" 2>&1
  check "A: and back again (--rollback)" wait_http "$AURL"
  decoy_untouched "a killed move, --resume and --rollback"
fi

families_in() { sql "$1" -c "SELECT count(*) FROM families"; }

if want guard; then
  say "A: the import is never skipped on trust"
  checksums ${PA}-db >"$WORK/a-guard-before.sums"
  legacy_fams="$(families_in ${PA}-db)"
  # 1. A family planted in the new container after the stop, before the import.
  S="$(shim plant)"
  ( cd "$A/kinboard/webapp/docker" && PATH="$S:$PATH" KBMOVE_PLANT_INTO=${PA} ./start.sh move-to-aio --yes --skip-dry-run --no-go2rtc </dev/null ) >"$WORK/a-plant.log" 2>&1; rc=$?
  check "guard 1: a family planted before the import: the move fails (exit $rc) and rolls back" \
    bash -c "[ $rc != 0 ] && grep -q 'not an empty install before the import' '$WORK/a-plant.log' && grep -q 'The old install is back' '$WORK/a-plant.log'"
  check "guard 1: the old webapp answers, its tables as before" wait_http "$AURL"
  same_tables "guard 1" "$WORK/a-guard-before.sums" ${PA}-db
  # 2. Killed after the import committed; --resume skips it only after checking.
  S="$(shim import-then-hang)"
  check "guard 2: the move killed after its import committed" kill_when "$A" "$S/imported" env PATH="$S:$PATH" ./start.sh move-to-aio --yes --skip-dry-run --no-go2rtc
  mv_aio "$A" --resume --yes >"$WORK/a-resume-done.log" 2>&1; rc=$?
  check "guard 2: --resume (exit $rc) skips the import only after verifying it against the archive and the old families" \
    bash -c "[ $rc = 0 ] && grep -q 'checking what arrived' '$WORK/a-resume-done.log' && grep -q 'verified: [0-9]* tables against the archive' '$WORK/a-resume-done.log'"
  same_tables "guard 2" "$WORK/a-guard-before.sums" ${PA}
  check "guard 2: the families are the old install's ($legacy_fams)" test "$(families_in ${PA} 2>/dev/null)" = "$legacy_fams"
  mv_aio "$A" --rollback --yes >"$WORK/a-guard-rb.log" 2>&1
  check "guard 2: back on the old stack" wait_http "$AURL"
  # 3. The same, with a family added to the new container before the resume.
  S="$(shim import-then-hang)"; rm -f "$S/imported"
  check "guard 3: the move killed after its import committed" kill_when "$A" "$S/imported" env PATH="$S:$PATH" ./start.sh move-to-aio --yes --skip-dry-run --no-go2rtc
  sql ${PA} -c "INSERT INTO families (name, join_code) VALUES ('kbmove extra', 'EXTRA1')" >/dev/null
  mv_aio "$A" --resume --yes >"$WORK/a-resume-bad.log" 2>&1; rc=$?
  check "guard 3: --resume with a family that isn't the old install's fails (exit $rc) and rolls back" \
    bash -c "[ $rc != 0 ] && grep -q 'holds other families than the old install' '$WORK/a-resume-bad.log' && grep -q 'The old install is back' '$WORK/a-resume-bad.log'"
  check "guard 3: the old webapp answers" wait_http "$AURL"
  same_tables "guard 3" "$WORK/a-guard-before.sums" ${PA}-db
  decoy_untouched "the refused imports and their rollbacks"
fi

if want fail; then
  say "A: an import that fails"
  checksums ${PA}-db >"$WORK/a-fail-before.sums"
  S="$(shim import-cut)"
  t0=$(now)
  ( cd "$A/kinboard/webapp/docker" && PATH="$S:$PATH" ./start.sh move-to-aio --yes --skip-dry-run </dev/null ) >"$WORK/a-fail.log" 2>&1; rc=$?
  metric "A.failed_move_s" "$(since "$t0")"
  check "A: the move failed (exit $rc) and rolled back by itself" bash -c "[ $rc != 0 ] && grep -q 'ROLLBACK: the import failed' '$WORK/a-fail.log' && grep -q 'The old install is back' '$WORK/a-fail.log'"
  check "A: the state says rolled-back" test "$(phase_of "$A")" = rolled-back
  check "A: the old webapp answers" wait_http "$AURL"
  check "A: no ${PA} container left" bash -c "! docker inspect ${PA} >/dev/null 2>&1"
  same_tables "A after a failed import" "$WORK/a-fail-before.sums" ${PA}-db
  check "A: the devices signed in" pw verify "$AURL" a KBMIG_EXPECT_SESSIONS=kept
  decoy_untouched "a failed move"
fi
[ -d "$A/kinboard" ] && { ( cd "$A/kinboard/webapp/docker" && docker compose -p "$PA" down --remove-orphans >/dev/null 2>&1 ); docker rm -f ${PA} ${PA}-aio-go2rtc >/dev/null 2>&1; }

# ================================================================== B: proxy

B="$WORK/b"; mkdir -p "$B"
if want proxy; then
  say "B: behind Traefik, with go2rtc"
  docker network create --label "$RIG_LABEL" --subnet 10.244.0.0/24 "$NPROXY" >/dev/null; MADE_NETWORKS+=("$NPROXY")
  mkdir -p "$B/traefik"
  cat >"$B/traefik/traefik.yml" <<YML
entryPoints:
  websecure:
    address: ":443"
providers:
  docker:
    exposedByDefault: false
    network: ${NPROXY}
log:
  level: ERROR
YML
  MADE_CONTAINERS+=("$TRAEFIK_C")
  docker run -d --name "$TRAEFIK_C" --label "$RIG_LABEL" --network "$NPROXY" -p 127.0.0.1:39443:443 \
    -v /var/run/docker.sock:/var/run/docker.sock:ro -v "$B/traefik/traefik.yml:/etc/traefik/traefik.yml:ro" "$TRAEFIK_IMAGE" >/dev/null
  BURL="https://$HOST:39443"
  via() { curl -sk -m 5 --resolve "$HOST:39443:127.0.0.1" "$BURL$1"; }
  if install "$B" ${PB} 39321 10.242.0.0/24 "$MOVE_TAG"; then
    e="$B/kinboard/webapp/docker/.env"
    set_env "$e" COMPOSE_FILES '"-f docker-compose.yml -f docker-compose.traefik.yml"'
    set_env "$e" DOMAIN "$HOST"; set_env "$e" TRAEFIK_NETWORK ${NPROXY}; set_env "$e" TRAEFIK_CERT_RESOLVER kbmove
    set_env "$e" SITE_URL "$BURL"; set_env "$e" CAMERA_PASS 'kbmove-camera-secret'
    # One test-pattern stream next to the tracked examples.
    printf '  testpattern:\n    - exec:ffmpeg -hide_banner -re -f lavfi -i testsrc=size=640x360:rate=10 -c:v libx264 -preset ultrafast -tune zerolatency -g 10 -f rtsp {output}\n' >"$B/stream.yml"
    sed -i "/^streams:/r $B/stream.yml" "$B/kinboard/webapp/docker/go2rtc.yaml"
  fi
  # Traefik routes to a container with a health check only once Docker saw it healthy.
  via_ok() { local i; for i in $(seq 1 60); do [ "$(via /api/health 2>/dev/null | jq -r .db 2>/dev/null)" = true ] && return 0; sleep 2; done; return 1; }
  if up "$B" && wait_http "http://127.0.0.1:39321" && via_ok; then
    pass "B: up behind Traefik ($(via /api/health | jq -c '{version,db}'))"
  else
    fail "B: install"; tail -15 "$B/up.log" | sed 's/^/     /'
  fi
  # Traefik's own certificate: Chromium refuses to register the service worker
  # over it whatever ignoreHTTPSErrors says; the spec counts that apart.
  check "B: onboarding through Traefik" pw onboard "$BURL" b KBMIG_IGNORE_HTTPS_ERRORS=1
  BFAM="$(fam_of b id)"
  # A camera in Settings: go2rtc's own RTSP of the test pattern, by the name the stack gives it.
  sql ${PB}-db -c "INSERT INTO settings (family_id, key, value) VALUES ('$BFAM', 'cameras', '{\"cameras\":[{\"id\":\"kbmove-cam\",\"name\":\"Test\",\"stream_type\":\"rtsp\",\"stream_url\":\"rtsp://go2rtc:8554/testpattern\",\"enabled\":true}]}') ON CONFLICT (family_id, key) DO UPDATE SET value = EXCLUDED.value" >/dev/null
  BCOOKIE="$(session_cookie "$STATE/device-b-chromium-1.json")"
  snap() { curl -sk -m 20 --resolve "$HOST:39443:127.0.0.1" -b "$BCOOKIE" -o "$WORK/snap.jpg" -w '%{http_code} %{content_type}' "$BURL/api/cameras?family_id=$BFAM&camera_id=kbmove-cam&type=snapshot"; }
  sleep 5
  check "B: before: a camera snapshot through Traefik and the app ($(snap))" bash -c "[[ \"\$(curl -sk -m 20 --resolve '$HOST:39443:127.0.0.1' -b '$BCOOKIE' -o /dev/null -w '%{http_code} %{content_type}' '$BURL/api/cameras?family_id=$BFAM&camera_id=kbmove-cam&type=snapshot')\" == '200 image/jpeg'* ]]"
  checksums ${PB}-db >"$WORK/b-before.sums"
  files_in_folder "$B/data/storage/files" >"$WORK/b.files"

  mv_aio "$B" --dry-run --yes >"$WORK/b-dry.log" 2>&1; rc=$?
  check "B: dry run (exit $rc)" test "$rc" = 0
  check "B: the dry run never touched Traefik's routing" test "$(via /api/setup/status | jq -r .hasFamilies)" = true
  poll_start "$WORK/b-poll" --resolve "$HOST:39443:127.0.0.1" "$BURL/api/setup/status"
  t0=$(now)
  mv_aio "$B" --yes >"$WORK/b-move.log" 2>&1; rc=$?
  metric "B.move_s" "$(since "$t0")"; sleep 3; poll_stop "$WORK/b-poll"; metric "B.downtime_through_traefik_s" "$(outage "$WORK/b-poll")"
  if ! check "B: the move finished (exit $rc)" test "$rc" = 0; then tail -30 "$WORK/b-move.log" | sed 's/^/     /'; fi
  check "B: the move printed no setting's value" bash -c "! grep -qE 'kbmove-google-secret-value|kbmove-camera-secret|kbmove0000' '$WORK/b-move.log'"
  check "B: the move checked the family through Traefik" grep -q 'through Traefik, 127.0.0.1' "$WORK/b-move.log"
  check "B: Traefik routes to the all-in-one container (${PB})" bash -c "docker inspect -f '{{index .Config.Labels \"traefik.http.services.${PB}-webapp.loadbalancer.server.url\"}}' ${PB} | grep -qx 'http://${PB}:3000' && [ \"\$(curl -sk -m 5 --resolve '$HOST:39443:127.0.0.1' '$BURL/api/setup/status' | jq -r .hasFamilies)\" = true ]"
  check "B: the old webapp is stopped and ${PB} is on ${NPROXY}" bash -c "[ \"\$(docker inspect -f '{{.State.Status}}' ${PB}-webapp)\" = exited ] && docker inspect -f '{{range \$k,\$v := .NetworkSettings.Networks}}{{\$k}} {{end}}' ${PB} | grep -qw ${NPROXY}"
  same_tables "B move" "$WORK/b-before.sums" ${PB}
  files_in_container ${PB} /data/storage/files >"$WORK/b-after.files"
  same_files "B move" "$WORK/b.files" "$WORK/b-after.files"
  check "B: the devices signed in before are signed in through Traefik" pw verify "$BURL" b KBMIG_EXPECT_SESSIONS=kept KBMIG_IGNORE_HTTPS_ERRORS=1
  check "B: go2rtc runs as ${PB}-aio-go2rtc with the camera password from the old stack's environment (not printed)" \
    bash -c "docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' ${PB}-aio-go2rtc | grep -qx 'CAMERA_PASS=kbmove-camera-secret'"
  check "B: go2rtc's config is a copy outside the checkout" cmp -s "$B/kinboard/webapp/docker/go2rtc.yaml" "$B/data-aio-go2rtc/go2rtc.yaml"
  code="$(docker exec ${PB} curl -s -m 20 -o /dev/null -w '%{http_code} %{content_type}' 'http://go2rtc:1984/api/frame.jpeg?src=testpattern')"
  check "B: the all-in-one reaches go2rtc's test pattern ($code)" bash -c "[[ '$code' == '200 image/jpeg'* ]]"
  check "B: after: a camera snapshot through Traefik and the app ($(snap))" bash -c "[[ \"\$(curl -sk -m 20 --resolve '$HOST:39443:127.0.0.1' -b '$BCOOKIE' -o /dev/null -w '%{http_code} %{content_type}' '$BURL/api/cameras?family_id=$BFAM&camera_id=kbmove-cam&type=snapshot')\" == '200 image/jpeg'* ]]"
  decoy_untouched "the move behind Traefik"
  ( cd "$B/kinboard/webapp/docker" && docker compose -p "$PB" down --remove-orphans >/dev/null 2>&1 )
  docker rm -f ${PB} ${PB}-aio-go2rtc ${TRAEFIK_C} >/dev/null 2>&1
  docker network rm ${PB}-aio ${NPROXY} >/dev/null 2>&1
fi

# ================================================================== C: grown

C="$WORK/c"; mkdir -p "$C"
if want grown; then
  say "C: an install that grew through the migrations ($LEGACY_TAG, columns moved), updated"
  if install "$C" ${PC} 39331 10.243.0.0/24 "${LEGACY_TAG#v}" "$LEGACY_TAG" && up "$C" && wait_http "http://127.0.0.1:39331"; then
    pass "C: $LEGACY_TAG up"
  else
    fail "C: install"; tail -15 "$C/up.log" | sed 's/^/     /'
  fi
  # No browser here: no device session yet, and the scheduler has not run.
  fill_tables ${PC}-db '^public\.(device_sessions|system_heartbeats)$'
  sql ${PC}-db >/dev/null <<'SQL'
SET session_replication_role = replica;
CREATE FUNCTION pg_temp.move_to_end(t regclass, col text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE typ text; nn boolean; def text;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid) INTO typ, nn, def
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attrelid = t AND a.attname = col AND NOT a.attisdropped;
  EXECUTE format('ALTER TABLE %s RENAME COLUMN %I TO %I', t, col, col || '_moving');
  EXECUTE format('ALTER TABLE %s ADD COLUMN %I %s', t, col, typ);
  EXECUTE format('UPDATE %s SET %I = %I', t, col, col || '_moving');
  EXECUTE format('ALTER TABLE %s DROP COLUMN %I', t, col || '_moving');
  IF def IS NOT NULL THEN EXECUTE format('ALTER TABLE %s ALTER COLUMN %I SET DEFAULT %s', t, col, def); END IF;
  IF nn THEN EXECUTE format('ALTER TABLE %s ALTER COLUMN %I SET NOT NULL', t, col); END IF;
END $$;
SELECT pg_temp.move_to_end('public.todos', 'created_at'), pg_temp.move_to_end('public.todos', 'show_in_events'),
       pg_temp.move_to_end('public.shopping_items', 'source_device_id'), pg_temp.move_to_end('public.families', 'join_code_expires_at');
CREATE TABLE public.schema_migrations (version character varying(14) PRIMARY KEY);
INSERT INTO public.schema_migrations VALUES ('20210101000000'), ('20210102000000'), ('20210103000000');
SQL
  check "C: the columns are in a grown install's order (todos.created_at last)" test "$(sql ${PC}-db -c "SELECT attname FROM pg_attribute WHERE attrelid='public.todos'::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum DESC LIMIT 2" | tr '\n' ' ')" = "show_in_events created_at "
  # `git pull` done, the image still $LEGACY_TAG: the command is there, and refuses.
  ( cd "$C/kinboard" && git checkout -q -B main "$HEAD_SHA" )
  if [ -n "$MOVE_SCRIPT_REF" ]; then git -C "$REPO_ROOT" show "$MOVE_SCRIPT_REF:webapp/docker/move-to-aio.sh" >"$C/kinboard/webapp/docker/move-to-aio.sh"; fi
  mv_aio "$C" --dry-run --yes >"$WORK/c-old.log" 2>&1; rc=$?
  check "C: with the image still on $LEGACY_TAG the command refuses and says how to get to $MOVE_TAG (exit $rc)" bash -c "[ $rc = 1 ] && grep -q 'needs 1.18.0-rc.2 or newer' '$WORK/c-old.log' && grep -q 'KINBOARD_TAG=next' '$WORK/c-old.log' && grep -q './start.sh up' '$WORK/c-old.log'"
  set_env "$C/kinboard/webapp/docker/.env" KINBOARD_TAG "$MOVE_TAG"
  if up "$C" && wait_http "http://127.0.0.1:39331"; then pass "C: updated to $MOVE_TAG the documented way"; else fail "C: update"; fi
  checksums ${PC}-db >"$WORK/c-before.sums"
  mv_aio "$C" --dry-run --yes >"$WORK/c-dry.log" 2>&1; rc=$?
  check "C: dry run of the grown install ($(grep -oE 'leaving out [^:]*' "$WORK/c-dry.log" | head -1))" test "$rc" = 0
  mv_aio "$C" --yes >"$WORK/c-move.log" 2>&1; rc=$?
  if ! check "C: the move (exit $rc)" test "$rc" = 0; then tail -25 "$WORK/c-move.log" | sed 's/^/     /'; fi
  same_tables "C move" "$WORK/c-before.sums" ${PC}
  decoy_untouched "the grown install's move"
  ( cd "$C/kinboard/webapp/docker" && docker compose -p "$PC" down --remove-orphans >/dev/null 2>&1 ); docker rm -f ${PC} ${PC}-aio-go2rtc >/dev/null 2>&1
fi
