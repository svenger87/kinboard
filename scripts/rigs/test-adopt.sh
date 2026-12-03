#!/usr/bin/env bash
# test-adopt.sh: RFC-023 PR 9 on real containers.
#
#   setup     a fresh git install of this checkout, set up with no Node.js on
#             PATH: setup.sh makes the push (VAPID) keys through the image,
#             they are a real P-256 pair, the stack boots on them and
#             /api/health answers db:true
#   adopt     `./start.sh adopt` on a git install made from an older release
#             (LEGACY_REF, v1.51.0), filled (the demo family, a row in every
#             table, an uploaded file), then updated the documented way (git
#             pull, setup.sh) to this checkout:
#               - refusals (an overlay in COMPOSE_FILES, a root .env already
#                 there, the stack stopped, no --yes without a terminal):
#                 each changes nothing;
#               - the dry run changes nothing;
#               - two failed adopts (the new webapp not healthy in time; the
#                 new stack unable to start, go2rtc's port held): each puts
#                 the git stack back by itself, every table and file and
#                 webapp/docker/.env as before;
#               - the adopt: every table by row count and checksum (computed
#                 on both databases), every file by SHA-256, every secret
#                 "taken from .env", the push keys the same, the git stack's
#                 containers gone, `./start.sh up`/`down` refused;
#               - --rollback: the git stack back on the same data;
#               - adopting again after the rollback.
#
# Usage:
#   KINBOARD_RIG=1 scripts/rigs/test-adopt.sh
#   RIG_PHASES="setup adopt"   a subset
#   LEGACY_REF=v1.51.0         the release the adopted install starts from
#   KEEP_FAILED=1              leave everything after a failure
#
# Isolation: the git installs are clones of this checkout in a temporary
# folder; their compose projects and containers carry this run's id
# (kbadopt-<run>-…), on ports 39411-39424 and subnets 10.245-246.0.0/24.
# compose.yml's own names are fixed (tiedenwerk-*, project tiedenwerk, port
# 8555/udp), so the rig refuses to run while any of them exists, and removes
# only containers whose Compose labels name its own clone. Never a prune.
# This checkout is not changed.

set -uo pipefail

RIG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=rig-intent.sh
. "$RIG_DIR/rig-intent.sh"
rig_require_intent "$@"; set -- "${RIG_ARGS[@]}"
REPO_ROOT="$(cd "$RIG_DIR/../.." && pwd)"
SQL_DIR="$RIG_DIR/migration-aio"
SEED_SQL="$REPO_ROOT/webapp/docker/seed-demo.sql"

RIG_PHASES="${RIG_PHASES:-setup adopt}"
LEGACY_REF="${LEGACY_REF:-v1.51.0}"
KEEP_FAILED="${KEEP_FAILED:-0}"
RUN="r$(date +%H%M%S)$$"; RUN="${RUN:0:12}"
K="kbadopt-$RUN"
PS="$K-s"; PA="$K-a"
NEW_CONTAINERS=(tiedenwerk-init tiedenwerk-db tiedenwerk-db-init tiedenwerk-rest tiedenwerk-webapp tiedenwerk-go2rtc tiedenwerk-updater)
PROJECTS=()  # "<project>|<folder>", recorded at creation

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

WORK=""
GIT_BEFORE=""
HOLDER_PID=""

# ------------------------------------------------------------------ cleanup

our_new_container() {  # one of compose.yml's fixed names, made from a clone under $WORK
  local files; files="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$1" 2>/dev/null)"
  [[ -n "$WORK" && "$files" == "$WORK"/* ]]
}
cleanup_all() {
  local pr p d c
  [[ -n "$HOLDER_PID" ]] && kill "$HOLDER_PID" 2>/dev/null
  for pr in "${PROJECTS[@]}"; do
    p="${pr%%|*}"; d="${pr#*|}"
    [[ -d "$d" ]] && ( cd "$d" && docker compose -p "$p" down --remove-orphans >/dev/null 2>&1 )
  done
  for c in "${NEW_CONTAINERS[@]}"; do
    if our_new_container "$c"; then docker rm -f "$c" >/dev/null 2>&1; fi
  done
  # The new stack's network, when only this rig's containers used it.
  if docker network inspect tiedenwerk_tiedenwerk >/dev/null 2>&1 \
    && [[ -z "$(docker network inspect -f '{{range .Containers}}{{.Name}} {{end}}' tiedenwerk_tiedenwerk 2>/dev/null | tr -d ' ')" ]] \
    && [[ "$(docker network inspect -f '{{index .Labels "com.docker.compose.project"}}' tiedenwerk_tiedenwerk)" == tiedenwerk ]] \
    && [[ "${NEW_NET_OURS:-0}" == 1 ]]; then
    docker network rm tiedenwerk_tiedenwerk >/dev/null 2>&1
  fi
  return 0
}
on_exit() {
  local rc=$?
  trap - EXIT INT TERM
  if [[ "$KEEP_FAILED" == 1 && ${#FAILURES[@]} -gt 0 ]]; then
    red "KEEP_FAILED=1: $K-* left up; work folder $WORK"; WORK=""
  else
    cleanup_all
  fi
  if [[ -n "$WORK" ]]; then
    docker run --rm -v "$WORK:/w" alpine:3 sh -c 'rm -rf /w/* /w/.[!.]*' >/dev/null 2>&1 || true
    rm -rf "$WORK"
  fi
  if [[ -n "$GIT_BEFORE" && "$(git -C "$REPO_ROOT" status --porcelain=v1 2>/dev/null)" != "$GIT_BEFORE" ]]; then
    red "   the checkout changed during the run"; [[ "$rc" == 0 ]] && rc=1
  fi
  echo
  [[ ${#METRICS[@]} -gt 0 ]] && { say "numbers"; printf '   %s\n' "${METRICS[@]}"; }
  [[ ${#FAILURES[@]} -gt 0 ]] && { say "failed"; printf '   - %s\n' "${FAILURES[@]}"; }
  if [[ ${#FAILURES[@]} -eq 0 && "$rc" == 0 ]]; then grn "test-adopt: $CHECKS checks, all passed"; else red "test-adopt: $CHECKS checks, ${#FAILURES[@]} failed"; [[ "$rc" == 0 ]] && rc=1; fi
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# ---------------------------------------------------------------- preflight

say "./start.sh adopt and setup.sh without Node, on real containers"
for tool in docker curl jq git sha256sum ss python3; do command -v "$tool" >/dev/null || { red "needs $tool"; exit 1; }; done
for c in "${NEW_CONTAINERS[@]}"; do
  docker inspect "$c" >/dev/null 2>&1 && { red "a container called $c exists (a real one-file install?): this rig refuses to run beside it"; exit 1; }
done
[[ -n "$(docker ps -aq --filter label=com.docker.compose.project=tiedenwerk)" ]] && { red "a compose project called tiedenwerk exists: this rig refuses to run beside it"; exit 1; }
docker network inspect tiedenwerk_tiedenwerk >/dev/null 2>&1 && { red "the network tiedenwerk_tiedenwerk exists"; exit 1; }
NEW_NET_OURS=1
for p in 39411 39412 39413 39414 39421 39422 39423 39424; do
  grep -qE "[:.]${p}\$" < <(ss -lnt 2>/dev/null | awk '{print $4}') && { red "port $p is in use"; exit 1; }
done
grep -qE "[:.]8555\$" < <(ss -lnu 2>/dev/null | awk '{print $4}') && { red "8555/udp is in use (compose.yml's go2rtc needs it)"; exit 1; }
for sn in 10.245.0.0/24 10.246.0.0/24; do
  if grep -q "$sn" < <(docker network inspect $(docker network ls -q) -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' 2>/dev/null); then red "subnet $sn is taken"; exit 1; fi
done
git -C "$REPO_ROOT" cat-file -e "$LEGACY_REF^{commit}" 2>/dev/null || { red "no $LEGACY_REF here (git fetch --tags)"; exit 1; }
GIT_BEFORE="$(git -C "$REPO_ROOT" status --porcelain=v1 2>/dev/null)" || GIT_BEFORE=""
HEAD_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/kbadopt.XXXXXX")"; chmod 755 "$WORK"
step "this checkout ${HEAD_SHA:0:7}; work folder $WORK"

# ------------------------------------------------------------------ helpers

sql() { docker exec -i "$1" psql -X -q -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -tA "${@:2}"; }
checksums() { sql "$1" <"$SQL_DIR/table-checksums.sql"; }
APP_WRITTEN="system_heartbeats instance_settings scheduled_notifications notification_logs attention_items domain_events"
# tiedenwerk.server_identity: the server's own id, written once by the app on its first start after the update.
VOLATILE="^(public\.($(tr ' ' '|' <<<"$APP_WRITTEN"))|tiedenwerk\.server_identity) "
same_tables() {  # same_tables <label> <sums before> <db container>
  local a="$WORK/$1.a" b="$WORK/$1.b" n rows
  grep -vE "$VOLATILE" "$2" >"$a"; checksums "$3" | grep -vE "$VOLATILE" >"$b"
  n="$(wc -l <"$a")"; rows="$(awk '{s += $2} END {print s}' "$a")"
  if [[ "$n" -gt 50 ]] && diff "$a" "$b" >"$WORK/$1.diff"; then
    pass "$1: every table the same, rows and checksums ($n tables, $rows rows, computed on both databases)"
  else
    fail "$1: tables differ ($n tables)"; head -10 "$WORK/$1.diff" | sed 's/^/     /'
  fi
  metric "$1.tables" "$n"; metric "$1.rows" "$rows"
}
files_of() { docker run --rm -v "$1:/f:ro" alpine:3 sh -c 'cd /f && find . -type f -exec sha256sum {} +' | sort -k2; }
same_files() {
  local n; n="$(wc -l <"$2")"
  if [[ "$n" -gt 0 ]] && diff "$2" <(files_of "$3") >/dev/null; then pass "$1: every uploaded file byte for byte ($n files, SHA-256)"; else fail "$1: files differ"; fi
}
wait_http() { local i; for i in $(seq 1 150); do curl -sf -m 3 "$1/api/health" | jq -e '.db == true' >/dev/null 2>&1 && return 0; sleep 2; done; return 1; }
set_env() { if grep -q "^$2=" "$1"; then sed -i "s|^$2=.*|$2=$3|" "$1"; else echo "$2=$3" >>"$1"; fi; }
env_sum() { sha256sum "$1" | cut -d' ' -f1; }
# A PATH with everything in /usr/bin, /bin, /usr/local/bin except Node.
bare_path() {
  local bin="$WORK/bare-bin" d n
  [[ -d "$bin" ]] && { echo "$bin"; return; }
  mkdir -p "$bin"
  for d in /usr/local/bin /usr/bin /bin; do
    for n in "$d"/*; do
      case "${n##*/}" in node | nodejs | npx | npm | corepack) continue ;; esac
      [[ -e "$bin/${n##*/}" ]] || ln -s "$n" "$bin/${n##*/}"
    done
  done
  echo "$bin"
}

# clone <dir> <ref>; configure <dir> <project> <port base> <subnet> <tag>
clone() { git clone -q "$REPO_ROOT" "$1/tw" && git -C "$1/tw" checkout -q -B main "$2"; }
configure() {
  local e="$1/tw/webapp/docker/.env" project="$2" base="$3"
  set_env "$e" PROJECT_NAME "$project"; set_env "$e" COMPOSE_PROJECT_NAME "$project"; set_env "$e" DATA_DIR "$1/data"
  set_env "$e" TIEDENWERK_TAG "$5"; set_env "$e" WEBAPP_PORT "$base"; set_env "$e" POSTGRES_PORT "$((base + 1))"
  set_env "$e" NETWORK_SUBNET "$4"; set_env "$e" GO2RTC_HTTP_PORT "$((base + 2))"; set_env "$e" GO2RTC_WEBRTC_PORT "$((base + 3))"
  set_env "$e" SITE_URL "http://127.0.0.1:$base"
  # Two settings compose.yml has no place for: adopt must name them, never show them.
  set_env "$e" GOOGLE_CLIENT_ID "kbadopt-google-id"; set_env "$e" GOOGLE_CLIENT_SECRET "kbadopt-google-secret-value"
  PROJECTS+=("$project|$1/tw/webapp/docker")
}
start_sh() { local d="$1"; shift; ( cd "$d/tw/webapp/docker" && ./start.sh "$@" ) </dev/null; }
adopt() { local d="$1"; shift; ( cd "$d/tw/webapp/docker" && ./start.sh adopt "$@" ) </dev/null; }
phase_of() { sed -n 's/^phase=//p' "$1/tw/webapp/docker/.adopt/state" 2>/dev/null | tail -n1; }
untouched() {  # untouched <label>: the git stack healthy, its data and .env as recorded, nothing of the new stack
  local d="$A"
  check "$1: the git stack healthy" wait_http "$AURL"
  same_tables "$1" "$WORK/a-before.sums" "$PA-db"
  same_files "$1" "$WORK/a.files" "$d/data/storage"
  check "$1: webapp/docker/.env unchanged" test "$(env_sum "$d/tw/webapp/docker/.env")" = "$ENV_SUM"
  check "$1: no .env at the checkout's root" test ! -e "$d/tw/.env"
  check "$1: no config folder" test ! -e "$d/data/config"
  check "$1: no tiedenwerk-* container" test -z "$(docker ps -a --format '{{.Names}}' | grep -E '^tiedenwerk-' || true)"
}

# ================================================================== setup

if want setup; then
  say "setup: a fresh git install, set up without Node.js"
  S="$WORK/s"; SURL="http://127.0.0.1:39421"; mkdir -p "$S"
  clone "$S" "$HEAD_SHA" || fail "setup: clone"
  BARE="$(bare_path)"
  check "setup: no node or npx on the PATH setup.sh gets" bash -c "! PATH='$BARE' command -v node && ! PATH='$BARE' command -v npx"
  t0=$SECONDS
  ( cd "$S/tw" && env PATH="$BARE" HOME="$HOME" ./setup.sh --non-interactive ) >"$S/setup.log" 2>&1; rc=$?
  metric "setup.seconds" "$((SECONDS - t0))"
  check "setup: setup.sh exits 0" test "$rc" = 0
  check "setup: the keys were made with the image" grep -q '→ generating VAPID keys (web-push) with ghcr.io/svenger87/tiedenwerk:' "$S/setup.log"
  check "setup: no 'push notifications are OFF'" bash -c "! grep -q 'Push notifications are OFF' '$S/setup.log'"
  E="$S/tw/webapp/docker/.env"
  PUB="$(sed -n 's/^VAPID_PUBLIC_KEY=//p' "$E" | head -n1)"; PRIV="$(sed -n 's/^VAPID_PRIVATE_KEY=//p' "$E" | head -n1)"
  check "setup: VAPID_PUBLIC_KEY is 65 bytes, base64url" bash -c "[[ '$PUB' =~ ^B[A-Za-z0-9_-]{86}\$ ]]"
  check "setup: VAPID_PRIVATE_KEY is 32 bytes, base64url" bash -c "[[ '$PRIV' =~ ^[A-Za-z0-9_-]{43}\$ ]]"
  check "setup: no key in setup's output" bash -c "! grep -qF -- '$PRIV' '$S/setup.log'"
  # The pair belongs together: the image's own Node derives the public key from the private one.
  derived="$(docker run --rm --network none --entrypoint node ghcr.io/svenger87/tiedenwerk:latest -e \
    'const e=require("node:crypto").createECDH("prime256v1");e.setPrivateKey(Buffer.from(process.argv[1],"base64url"));console.log(e.getPublicKey().toString("base64url"))' "$PRIV")"
  check "setup: the public key belongs to the private one" test "$derived" = "$PUB"
  configure "$S" "$PS" 39421 10.246.0.0/24 latest
  if start_sh "$S" up >"$S/up.log" 2>&1 && wait_http "$SURL"; then
    pass "setup: the stack boots ($(curl -s "$SURL/api/health" | jq -c '{version,db}'))"
  else
    fail "setup: the stack did not come up"; tail -15 "$S/up.log" | sed 's/^/     /'
  fi
  check "setup: the webapp runs with those keys" test "$(docker exec "$PS-webapp" printenv VAPID_PUBLIC_KEY 2>/dev/null)" = "$PUB"
  start_sh "$S" down >/dev/null 2>&1
fi

# ================================================================== adopt

A="$WORK/a"; AURL="http://127.0.0.1:39411"; mkdir -p "$A"
if want adopt; then
  say "adopt: a git install from $LEGACY_REF"
  clone "$A" "$LEGACY_REF" || fail "adopt: clone"
  PROJECTS+=("tiedenwerk|$A/tw")
  ( cd "$A/tw" && ./setup.sh --non-interactive ) >"$A/setup.log" 2>&1 || { fail "adopt: setup.sh of $LEGACY_REF"; tail -5 "$A/setup.log"; }
  configure "$A" "$PA" 39411 10.245.0.0/24 "${LEGACY_REF#v}"
  if start_sh "$A" up >"$A/up.log" 2>&1 && wait_http "$AURL"; then
    pass "adopt: $LEGACY_REF up ($(curl -s "$AURL/api/health" | jq -c '{version,db}'))"
  else
    fail "adopt: $LEGACY_REF did not come up"; tail -15 "$A/up.log" | sed 's/^/     /'
  fi
  docker exec -i "$PA-db" psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 <"$SEED_SQL" >/dev/null && sql "$PA-db" <"$SQL_DIR/fill-every-table.sql" >/dev/null
  check "adopt: the demo family and a row in every table" test "$(sql "$PA-db" -c "SELECT count(*) FROM families")" -ge 1
  docker exec -u 0 "$PA-webapp" sh -c 'mkdir -p /var/lib/storage/files/kbadopt && head -c 300000 /dev/urandom >/var/lib/storage/files/kbadopt/photo.jpg && printf "ä\tb\n" >/var/lib/storage/files/kbadopt/note.txt'

  say "adopt: updated the documented way (git pull, setup.sh) to ${HEAD_SHA:0:7}"
  git -C "$A/tw" fetch -q origin "$HEAD_SHA" 2>/dev/null || git -C "$A/tw" fetch -q "$REPO_ROOT" "$HEAD_SHA"
  git -C "$A/tw" merge -q --ff-only "$HEAD_SHA" || git -C "$A/tw" checkout -q -B main "$HEAD_SHA"
  ( cd "$A/tw" && ./setup.sh --non-interactive ) >"$A/setup2.log" 2>&1 || fail "adopt: setup.sh after the pull"
  check "adopt: the checkout has compose.yml and adopt.sh" test -f "$A/tw/compose.yml" -a -f "$A/tw/webapp/docker/adopt.sh"
  wait_http "$AURL" || fail "adopt: the git stack is not healthy after the pull"
  ENV_SUM="$(env_sum "$A/tw/webapp/docker/.env")"
  checksums "$PA-db" >"$WORK/a-before.sums"
  files_of "$A/data/storage" >"$WORK/a.files"
  step "$(wc -l <"$WORK/a-before.sums") tables, $(wc -l <"$WORK/a.files") files"

  say "adopt: refusals change nothing"
  ( cd "$A/tw/webapp/docker" && COMPOSE_FILES="-f docker-compose.yml -f docker-compose.traefik.yml" ./start.sh adopt --yes ) </dev/null >"$WORK/r1.log" 2>&1; rc=$?
  check "refused: an overlay in COMPOSE_FILES (exit $rc)" bash -c "[ $rc -ne 0 ] && grep -q 'overlays adopt doesn.t carry over: docker-compose.traefik.yml' '$WORK/r1.log' && grep -q 'Nothing was changed' '$WORK/r1.log'"
  echo "SOMETHING=else" >"$A/tw/.env"
  adopt "$A" --yes >"$WORK/r2.log" 2>&1; rc=$?
  check "refused: a .env at the checkout's root (exit $rc)" bash -c "[ $rc -ne 0 ] && grep -q '/.env already exists' '$WORK/r2.log'"
  check "refused: that .env left as it was" test "$(cat "$A/tw/.env")" = "SOMETHING=else"
  rm -f "$A/tw/.env"
  ( cd "$A/tw/webapp/docker" && docker compose -p "$PA" stop webapp ) >/dev/null 2>&1
  adopt "$A" --yes >"$WORK/r3.log" 2>&1; rc=$?
  check "refused: the git stack not running (exit $rc)" bash -c "[ $rc -ne 0 ] && grep -q 'the git stack is not running' '$WORK/r3.log'"
  ( cd "$A/tw/webapp/docker" && docker compose -p "$PA" start webapp ) >/dev/null 2>&1
  wait_http "$AURL"
  adopt "$A" >"$WORK/r4.log" 2>&1; rc=$?
  check "refused: no --yes and no terminal (exit $rc)" bash -c "[ $rc -ne 0 ] && grep -q 'Run it again with --yes' '$WORK/r4.log'"
  check "refused: no value of a setting in any output" bash -c "! grep -qE 'kbadopt-google-secret-value|$(sed -n 's/^POSTGRES_PASSWORD=//p' "$A/tw/webapp/docker/.env")' '$WORK'/r*.log"
  untouched "after the refusals"

  say "adopt: the dry run"
  adopt "$A" --dry-run >"$WORK/dry.log" 2>&1; rc=$?
  check "dry run: passes (exit $rc)" bash -c "[ $rc -eq 0 ] && grep -q 'Dry run: every check passed' '$WORK/dry.log'"
  check "dry run: names what is not carried, never its value" bash -c "grep -q 'GOOGLE_CLIENT_SECRET' '$WORK/dry.log' && ! grep -q 'kbadopt-google-secret-value' '$WORK/dry.log'"
  check "dry run: no phase recorded" test -z "$(phase_of "$A")"
  untouched "after the dry run"

  say "adopt: a new webapp that is not healthy in time"
  ( cd "$A/tw/webapp/docker" && TIEDENWERK_ADOPT_HEALTH_TIMEOUT=1 ./start.sh adopt --yes ) </dev/null >"$WORK/f1.log" 2>&1; rc=$?
  check "failed adopt (health): exits non-zero and rolls back (exit $rc)" bash -c "[ $rc -ne 0 ] && grep -q 'putting the git stack back (the new webapp was not healthy)' '$WORK/f1.log' && grep -q 'the git stack is back and healthy' '$WORK/f1.log'"
  check "failed adopt (health): phase rolled-back" test "$(phase_of "$A")" = rolled-back
  untouched "after the failed adopt (health)"
  check "failed adopt (health): ./start.sh up is not refused" start_sh "$A" status

  say "adopt: a new stack that cannot start (8555/udp held)"
  python3 -c 'import socket,time; s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM); s.bind(("0.0.0.0",8555)); time.sleep(900)' &
  HOLDER_PID=$!; sleep 1
  adopt "$A" --yes >"$WORK/f2.log" 2>&1; rc=$?
  kill "$HOLDER_PID" 2>/dev/null; wait "$HOLDER_PID" 2>/dev/null; HOLDER_PID=""
  check "failed adopt (start): exits non-zero and rolls back (exit $rc)" bash -c "[ $rc -ne 0 ] && grep -q 'putting the git stack back (the new stack did not start)' '$WORK/f2.log' && grep -q 'the git stack is back and healthy' '$WORK/f2.log'"
  untouched "after the failed adopt (start)"

  say "adopt: the adopt"
  t0=$SECONDS
  adopt "$A" --yes >"$WORK/adopt.log" 2>&1; rc=$?
  metric "adopt.seconds" "$((SECONDS - t0))"
  check "adopt: exits 0 (exit $rc)" test "$rc" = 0
  [[ "$rc" == 0 ]] || tail -25 "$WORK/adopt.log" | sed 's/^/     /'
  check "adopt: healthy on the same port" wait_http "$AURL"
  step "$(curl -s "$AURL/api/health" | jq -c '{version,db}')"
  same_tables "adopted" "$WORK/a-before.sums" tiedenwerk-db
  same_files "adopted" "$WORK/a.files" "$A/data/storage"
  n_taken="$(docker logs tiedenwerk-init 2>&1 | grep -c 'taken from .env' || true)"
  check "adopted: every secret in .env taken from it ($n_taken lines)" test "$n_taken" -ge 6
  check "adopted: the push keys the same" test "$(docker exec tiedenwerk-webapp cat /tiedenwerk/secrets/vapid_public_key 2>/dev/null)" = "$(sed -n 's/^VAPID_PUBLIC_KEY=//p' "$A/tw/webapp/docker/.env" | head -n1)"
  check "adopted: the database password the same" test "$(docker exec tiedenwerk-webapp cat /tiedenwerk/secrets/postgres_password 2>/dev/null)" = "$(sed -n 's/^POSTGRES_PASSWORD=//p' "$A/tw/webapp/docker/.env" | head -n1)"
  check "adopted: the database is the same folder" test "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Source}}{{end}}{{end}}' tiedenwerk-db)" = "$A/data/db"
  check "adopted: the root .env is 0600" test "$(stat -c %a "$A/tw/.env")" = 600
  check "adopted: no secret in adopt's output" bash -c "! grep -qE 'kbadopt-google-secret-value|$(sed -n 's/^POSTGRES_PASSWORD=//p' "$A/tw/webapp/docker/.env")' '$WORK/adopt.log'"
  check "adopted: the git stack's containers are gone" test -z "$(docker ps -a --format '{{.Names}}' | grep -E "^$PA-" || true)"
  check "adopted: no named volume made (kinboard-*/tiedenwerk-*)" test -z "$(docker volume ls -q | grep -E '^(kinboard|tiedenwerk)-(db|storage|config)$' || true)"
  check "adopted: webapp/docker/.env unchanged" test "$(env_sum "$A/tw/webapp/docker/.env")" = "$ENV_SUM"
  start_sh "$A" up >"$WORK/up-refused.log" 2>&1; rc=$?
  check "adopted: ./start.sh up refuses" bash -c "[ $rc -ne 0 ] && grep -q 'this install was adopted' '$WORK/up-refused.log'"
  start_sh "$A" down >/dev/null 2>&1; rc=$?
  check "adopted: ./start.sh down refuses, and the new stack keeps running" bash -c "[ $rc -ne 0 ] && curl -sf -m 5 '$AURL/api/health' >/dev/null"
  check "adopted: plain docker compose at the root sees the stack" bash -c "cd '$A/tw' && docker compose ps -q webapp | grep -q ."
  check "adopted: --status says so" bash -c "cd '$A/tw/webapp/docker' && ./start.sh adopt --status | grep -q '^Adopted on'"
  checksums tiedenwerk-db >"$WORK/a-adopted.sums"

  say "adopt: --rollback"
  adopt "$A" --rollback --yes >"$WORK/rb.log" 2>&1; rc=$?
  check "rollback: exits 0 (exit $rc)" test "$rc" = 0
  check "rollback: the git stack healthy" wait_http "$AURL"
  same_tables "rolled back" "$WORK/a-adopted.sums" "$PA-db"
  same_files "rolled back" "$WORK/a.files" "$A/data/storage"
  check "rollback: no root .env, no config folder" test ! -e "$A/tw/.env" -a ! -e "$A/data/config"
  check "rollback: no tiedenwerk-* container" test -z "$(docker ps -a --format '{{.Names}}' | grep -E '^tiedenwerk-' || true)"

  say "adopt: again, after the rollback"
  adopt "$A" --yes >"$WORK/adopt2.log" 2>&1; rc=$?
  check "adopt again: exits 0 (exit $rc)" test "$rc" = 0
  check "adopt again: healthy" wait_http "$AURL"
  same_tables "adopted again" "$WORK/a-adopted.sums" tiedenwerk-db
fi
