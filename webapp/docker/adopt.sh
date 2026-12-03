#!/usr/bin/env bash
# ./start.sh adopt: makes this git install a one-file install (RFC-023 §5.2,
# steps 2-5), on the same data folders, with a way back.
#
# Run it through start.sh, which hands it the stack's compose files, project
# name and data folder, and its .env reader; on its own it refuses. Usage:
# ./start.sh adopt --help.
#
# What it does is the wiki's manual move (Compose UIs, "Moving a git install to
# this file"), in a terminal, checked at every step:
#
#   1. checks everything first and changes nothing when a check fails: the
#      running install is this checkout's and healthy, its data folders are
#      bind mounts, the new stack's names are free, no overlay it cannot carry;
#   2. writes the new stack's .env (next to the checkout's compose.yml) into a
#      staging file and reads every value back;
#   3. pulls the new stack's images while the old stack still runs;
#   4. stops the old webapp and scheduler, takes a database dump (verified)
#      and counts every table, then stops the old stack (`down`, the data
#      stays);
#   5. puts the .env in place and brings compose.yml up: tiedenwerk-init takes
#      every secret from that .env ("taken from .env"), the database opens
#      with its password, the webapp must answer healthy within the limit;
#   6. compares the tables with the counts from step 4.
#
# Anything that fails after step 4 puts the old stack back by itself: the new
# stack goes (`down`, never -v), the new .env is set aside, a config folder it
# created is removed, and the old stack comes up as it was. `--rollback` does
# the same after a successful adopt.
#
# The decisions, where RFC-023 §5.2 leaves room (the conservative reading):
#   - the new stack's .env is the checkout root's .env, next to compose.yml,
#     the layout the self-update already understands (§4.11.2);
#   - the data stays where it is: KINBOARD_DB_DIR, _STORAGE_DIR and
#     _CONFIG_DIR (and their TIEDENWERK_ names) point at DATA_DIR's db,
#     storage and a new config folder, as absolute paths, so compose.yml's
#     one-time move from the kinboard-* volumes has nothing to do;
#   - overlays in COMPOSE_FILES (Traefik, Diun, a source build, demo, your
#     own) are refused, not translated: compose.yml has its own way for each
#     and a guess could lose a route or start a second updater;
#   - webapp/docker/.env is not changed or moved: it is the way back.
#     `./start.sh up`, `down`, `restart`, `migrate`, `seed-demo` and
#     `move-to-aio` refuse while the install is adopted, so nothing starts the
#     old stack next to the new one from habit.
#
# Never prints a secret's value: the settings carried over are named, never
# shown; the .env is written 0600.

# shellcheck disable=SC2086  # $COMPOSE and $COMPOSE_FILES are word lists on purpose.
set -uo pipefail

if [[ "${TIEDENWERK_ADOPT_FROM_START:-}" != 1 ]] || ! declare -F env_file_value >/dev/null; then
  echo "error: run this as ./start.sh adopt (in webapp/docker)." >&2
  exit 2
fi
: "${COMPOSE:?}" "${COMPOSE_FILES:?}" "${PROJECT_NAME:?}"

SCRIPT_DIR="$(pwd -P)"
CHECKOUT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd -P)"
LEGACY_ENV="$SCRIPT_DIR/.env"
ROOT_COMPOSE="$CHECKOUT_DIR/compose.yml"
ROOT_ENV="$CHECKOUT_DIR/.env"
NEW_PROJECT=tiedenwerk
NEW_CONTAINERS=(tiedenwerk-init tiedenwerk-db tiedenwerk-db-init tiedenwerk-rest tiedenwerk-webapp tiedenwerk-go2rtc tiedenwerk-updater)
HEALTH_TIMEOUT="${TIEDENWERK_ADOPT_HEALTH_TIMEOUT:-600}"
WIKI="https://github.com/svenger87/tiedenwerk/wiki/Compose-UIs#moving-a-git-install-to-this-file"

STATE_DIR="$SCRIPT_DIR/.adopt"
STATE="$STATE_DIR/state"
LOG="$STATE_DIR/adopt.log"
LOCK="$STATE_DIR/lock"
STAGED="$STATE_DIR/root-env.staged"

OLD_WEBAPP="$PROJECT_NAME-webapp"
OLD_DB="$PROJECT_NAME-db"

# Settings compose.yml reads, carried from webapp/docker/.env when set there.
# Plain ones keep their name; the product's own are read under either name
# and written under TIEDENWERK_ (the new name wins, env-names.sh).
PLAIN_KEYS=(WEBAPP_PORT TZ SITE_URL WEBRTC_LAN_IP PUID PGID INSTANCE_ADMIN_FAMILY_ID)
PRODUCT_KEYS=(TAG ALLOW_NEW_FAMILIES TRUSTED_PROXIES ALLOW_INSECURE_WAN)
# The secrets, from their git-install names to TIEDENWERK_<name>; compose.yml
# reads them only under the product's names (so a UI's shared POSTGRES_PASSWORD
# can't reach it).
SECRET_KEYS=(POSTGRES_PASSWORD JWT_SECRET CRON_SECRET PRESENCE_SENSOR_TOKEN VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY ANON_KEY SERVICE_ROLE_KEY)
# The git stack's own wiring: meaningless to compose.yml, so not "left behind".
PLUMBING_KEYS=" PROJECT_NAME COMPOSE_PROJECT_NAME COMPOSE_FILES DATA_DIR POSTGRES_PORT POSTGRES_HOST POSTGRES_DB POSTGRES_USER NETWORK_SUBNET
GO2RTC_HTTP_PORT GO2RTC_WEBRTC_PORT DIUN_WEBHOOK_SECRET TIEDENWERK_PROJECT_DIR KINBOARD_PROJECT_DIR BUILD_REVISION TIEDENWERK_RIG KINBOARD_RIG "
PLUMBING_KEYS="${PLUMBING_KEYS//$'\n'/ }"
# Written by the app on its own while it runs: their row counts may move.
VOLATILE_TABLES=" system_heartbeats instance_settings scheduled_notifications notification_logs attention_items domain_events "

usage() {
  cat <<'USAGE'
./start.sh adopt [options]

Makes this git install a one-file install: the checkout's compose.yml, run
from the checkout's root with a .env there, on the same data folders. The
data stays where it is; every secret is carried over, so the database keeps
its password, devices stay signed in and push keeps working. Run without
options, it checks everything, prints the plan and asks before it changes
anything.

  --dry-run    check everything and print the plan; change nothing
  --yes        don't ask; do what the plan says
  --status     whether this install was adopted, and what runs
  --rollback   back to the git stack (webapp/docker/docker-compose.yml) on the
               same data: what was saved since stays. The new .env is set
               aside in webapp/docker/.adopt/, the config folder adopt made
               is removed.

Needs the git stack running (./start.sh up), Tiedenwerk 1.50 or newer, and
no overlays in COMPOSE_FILES. The wiki has the manual steps for anything else:
https://github.com/svenger87/tiedenwerk/wiki/Compose-UIs#moving-a-git-install-to-this-file
USAGE
}

# --- output and state ----------------------------------------------------------

log_line() { [[ -d "$STATE_DIR" ]] && printf '%s %s\n' "$(date '+%F %T')" "$*" >>"$LOG" 2>/dev/null; return 0; }
say() { printf '%s\n' "$*"; log_line "$*"; }
step() { printf '\n== %s  %s\n' "$(date +%T)" "$*"; log_line "== $*"; }
warn() { printf 'warning: %s\n' "$*" >&2; log_line "warning: $*"; }
err() { printf 'error: %s\n' "$*" >&2; log_line "error: $*"; }
die() { err "$*"; exit 1; }

state_dir() { mkdir -p "$STATE_DIR" && chmod 700 "$STATE_DIR"; }
state_get() { [[ -f "$STATE" ]] && sed -n "s/^$1=//p" "$STATE" | tail -n 1; return 0; }
state_set() {
  state_dir
  local tmp="$STATE.tmp.$$" k v
  { [[ -f "$STATE" ]] && cat "$STATE"; } >"$tmp" 2>/dev/null || : >"$tmp"
  while [[ $# -ge 2 ]]; do
    k="$1"; v="${2//$'\n'/ }"; shift 2
    grep -v "^$k=" "$tmp" >"$tmp.2" || true
    printf '%s=%s\n' "$k" "$v" >>"$tmp.2"
    mv "$tmp.2" "$tmp"
  done
  mv "$tmp" "$STATE"
}

take_lock() {
  state_dir
  if ! mkdir "$LOCK" 2>/dev/null; then
    local pid; pid="$(cat "$LOCK/pid" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      die "another ./start.sh adopt is running (process $pid)."
    fi
    rm -rf "$LOCK"; mkdir "$LOCK" || die "cannot take $LOCK"
  fi
  echo $$ >"$LOCK/pid"
  LOCKED=1
}
drop_lock() { [[ "${LOCKED:-0}" == 1 ]] && rm -rf "$LOCK"; LOCKED=0; return 0; }

confirm() {
  local answer=""
  [[ "${YES:-0}" == 1 ]] && return 0
  if [[ ! -t 0 ]]; then
    say "Nothing was changed. Run it again with --yes to go ahead without this question."
    return 1
  fi
  read -r -p "$1 [yes/no] " answer
  [[ "$answer" == yes || "$answer" == y ]]
}

# --- docker --------------------------------------------------------------------

dk() { timeout "${DK_TIMEOUT:-120}" docker "$@"; }
inspect() { dk inspect -f "$2" "$1" 2>/dev/null; }
exists() { timeout 30 docker inspect -f '{{.Id}}' "$1" >/dev/null 2>&1; }
running() { [[ "$(inspect "$1" '{{.State.Running}}')" == true ]]; }
# The folder a container mounts at $2 (a bind mount's source), or nothing.
mount_source() {
  inspect "$1" "{{range .Mounts}}{{if eq .Destination \"$2\"}}{{.Type}} {{.Source}}{{end}}{{end}}"
}
# Whether container $1 belongs to this checkout's git stack (its Compose labels).
ours_legacy() {
  local wd files
  wd="$(inspect "$1" '{{index .Config.Labels "com.docker.compose.project.working_dir"}}')"
  files="$(inspect "$1" '{{index .Config.Labels "com.docker.compose.project.config_files"}}')"
  [[ -n "$wd" && "$(cd "$wd" 2>/dev/null && pwd -P)" == "$SCRIPT_DIR" && "$files" != *"/compose.yml"* ]]
}
# Whether container $1 belongs to the adopted stack: compose.yml in this checkout.
ours_new() {
  local files
  files="$(inspect "$1" '{{index .Config.Labels "com.docker.compose.project.config_files"}}')"
  [[ ",$files," == *",$ROOT_COMPOSE,"* ]]
}

old_compose() { $COMPOSE $COMPOSE_FILES "$@"; }
new_compose() { docker compose -p "$NEW_PROJECT" --project-directory "$CHECKOUT_DIR" --env-file "${NEW_ENV_FILE:-$ROOT_ENV}" -f "$ROOT_COMPOSE" "$@"; }

health_in() { timeout 15 docker exec "$1" curl -s -m 5 http://127.0.0.1:3000/api/health 2>/dev/null; }
healthy() { [[ "$(health_in "$1")" == *'"db":true'* ]]; }
wait_healthy() { # wait_healthy <container> <seconds>
  local end=$((SECONDS + $2))
  while ((SECONDS < end)); do
    healthy "$1" && return 0
    if exists "$1" && [[ "$(inspect "$1" '{{.State.Status}}')" == exited ]]; then return 1; fi
    sleep 3
  done
  return 1
}

# Every public table and its row count, "name count" per line, sorted.
COUNT_SQL="SELECT table_name || ' ' || (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM public.%I', table_name), false, true, '')))[1]::text
FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1;"
table_counts() { timeout 300 docker exec -i "$1" psql -X -q -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -tA -c "$COUNT_SQL" </dev/null; }

# compare_counts <before> <after>: every table that was there still is, with
# no fewer rows (exactly as many for families and devices); the app's own
# bookkeeping tables may move. Prints what differs.
compare_counts() {
  awk -v volatile="$VOLATILE_TABLES" '
    NR == FNR { before[$1] = $2; next }
    { after[$1] = $2 }
    END {
      bad = 0
      for (t in before) {
        if (!(t in after)) { print "  " t ": missing (had " before[t] " rows)"; bad = 1; continue }
        if (index(volatile, " " t " ")) continue
        if (after[t] + 0 < before[t] + 0 || ((t == "families" || t == "devices") && after[t] != before[t])) {
          print "  " t ": " before[t] " rows before, " after[t] " after"; bad = 1
        }
      }
      exit bad
    }' "$1" "$2"
}

# --- reading the git install ---------------------------------------------------

env_value() { env_file_value "$1" "$LEGACY_ENV" 2>/dev/null; }

abspath() {
  local p="$1"
  [[ "$p" == /* ]] || p="$SCRIPT_DIR/$p"
  local d; d="$(cd "$(dirname "$p")" 2>/dev/null && pwd -P)" || { printf '%s\n' "$p"; return; }
  printf '%s/%s\n' "$d" "$(basename "$p")"
}

# The files COMPOSE_FILES names (-f, --file), one per line, as written.
cf_files() {
  local -a words
  read -r -a words <<<"$COMPOSE_FILES"
  local i=0
  while ((i < ${#words[@]})); do
    case "${words[i]}" in
      -f | --file) ((i + 1 < ${#words[@]})) && printf '%s\n' "${words[i + 1]}"; i=$((i + 2)) ;;
      --file=*) printf '%s\n' "${words[i]#--file=}"; i=$((i + 1)) ;;
      *) i=$((i + 1)) ;;
    esac
  done
}

PROBLEMS=()
problem() { PROBLEMS+=("$*"); }

# Fills CARRY (KEY=value lines for the new .env, in order), CARRIED_NAMES,
# LEFT_BEHIND and the folders; collects every refusal in PROBLEMS. Changes
# nothing.
preflight() {
  PROBLEMS=()
  local f

  if [[ ! -f "$ROOT_COMPOSE" ]] || ! grep -qE '^x-tiedenwerk-image: ' "$ROOT_COMPOSE"; then problem "$ROOT_COMPOSE is missing or older than this script: update the checkout first (git pull --ff-only), then run ./start.sh adopt again."; fi
  if [[ -e "$ROOT_ENV" || -L "$ROOT_ENV" ]]; then
    problem "$ROOT_ENV already exists. adopt writes that file and never replaces one; if it is from an earlier attempt, move it away first."
  fi
  if [[ -f "$SCRIPT_DIR/.move-to-aio/state" ]]; then
    problem "this install has a move to the all-in-one image on record (./start.sh move-to-aio --status); adopt it only after a --rollback of that, and remove webapp/docker/.move-to-aio."
  fi
  if [[ "$COMPOSE" != "docker compose" ]]; then
    problem "adopt needs the Docker Compose plugin (\`docker compose\`), not $COMPOSE."
  fi

  # Only the base file (and the retired image overlay, which changes nothing).
  local extra=()
  while IFS= read -r f; do
    case "${f##*/}" in docker-compose.yml | docker-compose.image.yml) ;; *) extra+=("$f") ;; esac
  done < <(cf_files)
  if ((${#extra[@]} > 0)); then
    problem "COMPOSE_FILES names overlays adopt doesn't carry over: ${extra[*]}. compose.yml does each its own way: Traefik's labels go into the file (wiki: Compose UIs, Behind Traefik), automatic updates are COMPOSE_PROFILES=autoupdate, a source build or your own overlay has no place in a one-file install. Take them out of COMPOSE_FILES (./start.sh up still works without them) to adopt, or move by hand: $WIKI"
  fi

  # The running stack is this checkout's and healthy: it proves the secrets
  # in .env are the ones the database took, and it is what the dump comes from.
  if ! running "$OLD_WEBAPP" || ! running "$OLD_DB"; then
    problem "the git stack is not running ($OLD_WEBAPP, $OLD_DB). Start it with ./start.sh up first: adopt takes its backup from the running install and checks it before stopping it."
  elif ! ours_legacy "$OLD_WEBAPP"; then
    problem "$OLD_WEBAPP runs, but not from this checkout's webapp/docker (its Compose labels say otherwise); nothing here belongs to it."
  elif ! healthy "$OLD_WEBAPP"; then
    problem "$OLD_WEBAPP does not answer healthy (/api/health with db:true). Fix that first: adopting a stack that doesn't work moves the problem along."
  fi

  # Where the data is: what the running containers mount, not what .env says.
  DB_DIR="" STORAGE_DIR="" CONFIG_DIR=""
  if running "$OLD_DB" && running "$OLD_WEBAPP"; then
    local db_m st_m
    db_m="$(mount_source "$OLD_DB" /var/lib/postgresql/data)"
    st_m="$(mount_source "$OLD_WEBAPP" /var/lib/storage)"
    if [[ "$db_m" != bind\ /* || "$st_m" != bind\ /* ]]; then
      problem "the database or the files are not in host folders (${db_m:-nothing} / ${st_m:-nothing}); adopt carries DATA_DIR's folders only. Move by hand: $WIKI"
    else
      DB_DIR="${db_m#bind }" STORAGE_DIR="${st_m#bind }"
      local want_db want_st
      want_db="$(abspath "${DATA_DIR:-./data}/db")"; want_st="$(abspath "${DATA_DIR:-./data}/storage")"
      if [[ "$DB_DIR" != "$want_db" || "$STORAGE_DIR" != "$want_st" ]]; then
        problem "the running stack's folders ($DB_DIR, $STORAGE_DIR) are not DATA_DIR's ($want_db, $want_st): .env changed since it started? Run ./start.sh up so the two agree."
      fi
      CONFIG_DIR="$(dirname "$DB_DIR")/config"
      if [[ -e "$CONFIG_DIR" && ( ! -d "$CONFIG_DIR" || -n "$(ls -A "$CONFIG_DIR" 2>/dev/null || echo unreadable)" ) ]]; then
        problem "$CONFIG_DIR already exists and is not empty. The new stack keeps its secrets there and must start from the ones in .env; move it away (it may be from an earlier attempt), then run adopt again."
      fi
      for f in "$DB_DIR" "$STORAGE_DIR" "$CONFIG_DIR"; do
        if [[ "$f" =~ [[:space:]\'\"\$\`\\#] ]]; then
          problem "the folder $f has a character a .env can't carry safely (space, quote, \$, backslash or #). Move by hand: $WIKI"
        fi
      done
    fi
  fi

  # The new stack's names: free, or this git stack's own (PROJECT_NAME=tiedenwerk).
  local c
  for c in "${NEW_CONTAINERS[@]}"; do
    if exists "$c" && ! ours_legacy "$c"; then
      problem "a container called $c exists and is not this git stack's: another Tiedenwerk on this machine? compose.yml's names are fixed, so the two can't run side by side."
    fi
  done

  # The values.
  CARRY=() CARRIED_NAMES=() LEFT_BEHIND=()
  local k v name
  add() { # add <new name> <value> <source name>
    if [[ "$2" == *"'"* || "$2" == *$'\n'* || "$2" == *$'\r'* ]]; then
      problem "$3 in .env holds a quote or a line break, which adopt can't write to the new .env exactly. Move by hand: $WIKI"
      return
    fi
    CARRY+=("$1=$2"); CARRIED_NAMES+=("$1${3:+ (from $3)}")
  }
  for k in "${SECRET_KEYS[@]}"; do
    v="$(env_value "TIEDENWERK_$k" || true)"; name="TIEDENWERK_$k"
    [[ -n "$v" ]] || { v="$(env_value "$k" || true)"; name="$k"; }
    if [[ -z "$v" ]]; then
      case "$k" in
        POSTGRES_PASSWORD | JWT_SECRET) problem "$k is not set in .env; the running stack can't be using it. Nothing to carry over." ;;
      esac
      continue
    fi
    add "TIEDENWERK_$k" "$v" "$name"
  done
  for k in "${PLAIN_KEYS[@]}"; do
    v="$(env_value "$k" || true)"
    [[ -n "$v" ]] || continue
    if [[ "$k" == SITE_URL && "$v" == "http://localhost:3001" ]]; then continue; fi # setup.sh's placeholder
    add "$k" "$v" ""
  done
  for k in "${PRODUCT_KEYS[@]}"; do
    v="$(env_value "TIEDENWERK_$k" || true)"; name="TIEDENWERK_$k"
    [[ -n "$v" ]] || { v="$(env_value "KINBOARD_$k" || true)"; name="KINBOARD_$k"; }
    [[ -n "$v" ]] && add "TIEDENWERK_$k" "$v" "$name"
  done
  # What .env sets that compose.yml has no place for: named, so nobody is surprised.
  local all
  all="$(sed -n 's/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}\([A-Za-z_][A-Za-z0-9_]*\)[[:space:]]*=.*/\2/p' "$LEGACY_ENV" | sort -u)"
  for k in $all; do
    [[ -n "$(env_value "$k" || true)" ]] || continue
    case "$PLUMBING_KEYS" in *" $k "*) continue ;; esac
    local hit=0 n
    for n in "${SECRET_KEYS[@]}"; do [[ "$k" == "$n" || "$k" == "TIEDENWERK_$n" || "$k" == "KINBOARD_$n" ]] && hit=1; done
    for n in "${PLAIN_KEYS[@]}"; do [[ "$k" == "$n" ]] && hit=1; done
    for n in "${PRODUCT_KEYS[@]}"; do [[ "$k" == "TIEDENWERK_$n" || "$k" == "KINBOARD_$n" ]] && hit=1; done
    ((hit)) || LEFT_BEHIND+=("$k")
  done
  WEBAPP_PORT_NEW="$(env_value WEBAPP_PORT || true)"; WEBAPP_PORT_NEW="${WEBAPP_PORT_NEW:-3001}"
}

# The new .env, staged (0600), every value read back the way Compose reads it.
write_staged() {
  state_dir
  local tmp="$STAGED.tmp.$$" line k v back
  (
    umask 077
    {
      echo "# Written by ./start.sh adopt on $(date -u '+%F %T') UTC: this git install runs compose.yml"
      echo "# (next to this file) since then. Every line is optional except the folders and"
      echo "# secrets below; compose.yml explains them. The old stack's settings stay in"
      echo "# webapp/docker/.env, which is the way back (./start.sh adopt --rollback)."
      echo "COMPOSE_PROJECT_NAME=$NEW_PROJECT"
      echo "# The data, where the git install kept it. The KINBOARD_ names too, so"
      echo "# compose.yml's move from the kinboard-* volumes has nothing to do."
      for k in DB STORAGE CONFIG; do
        case "$k" in DB) v="$DB_DIR" ;; STORAGE) v="$STORAGE_DIR" ;; CONFIG) v="$CONFIG_DIR" ;; esac
        echo "TIEDENWERK_${k}_DIR=$v"
        echo "KINBOARD_${k}_DIR=$v"
      done
      echo "# Carried over from webapp/docker/.env."
      for line in "${CARRY[@]}"; do
        echo "${line%%=*}='${line#*=}'"
      done
    } >"$tmp"
  ) || return 1
  for line in "${CARRY[@]}" "TIEDENWERK_DB_DIR=$DB_DIR" "TIEDENWERK_STORAGE_DIR=$STORAGE_DIR" "TIEDENWERK_CONFIG_DIR=$CONFIG_DIR" \
    "KINBOARD_DB_DIR=$DB_DIR" "KINBOARD_STORAGE_DIR=$STORAGE_DIR" "KINBOARD_CONFIG_DIR=$CONFIG_DIR"; do
    k="${line%%=*}"; v="${line#*=}"
    back="$(env -i PATH="$PATH" bash -c "$(declare -f env_file_value); env_file_value \"\$1\" \"\$2\"" _ "$k" "$tmp" 2>/dev/null)" || back="<unset>"
    if [[ "$back" != "$v" ]]; then
      rm -f "$tmp"; err "the new .env would not give $k back as written; nothing was changed."; return 1
    fi
  done
  mv -f "$tmp" "$STAGED"
}

print_plan() {
  say ""
  say "The plan:"
  say "  the git stack (project ${OLD_PROJECT:-?}, $OLD_WEBAPP …) stops; its containers go, its data stays."
  say "  compose.yml from $CHECKOUT_DIR starts as Compose project $NEW_PROJECT (tiedenwerk-* containers),"
  say "  with $ROOT_ENV (new, 0600) and the same folders:"
  say "    database        $DB_DIR"
  say "    uploaded files  $STORAGE_DIR"
  say "    secrets         $CONFIG_DIR (new; tiedenwerk-init fills it from the .env)"
  say "  on port $WEBAPP_PORT_NEW, image $(new_image)."
  say "  carried over:    ${CARRIED_NAMES[*]:-nothing}"
  if ((${#LEFT_BEHIND[@]} > 0)); then
    say "  NOT carried (compose.yml has no place for them; API keys such as Google's or"
    say "  OpenWeatherMap's go into Settings, per family):"
    say "                   ${LEFT_BEHIND[*]}"
  fi
  say "  what changes besides: the scheduled jobs run inside the webapp (no cron container);"
  say "  the database port and go2rtc's 1984 are no longer published; go2rtc.yaml's"
  say "  example streams are gone (add cameras in Settings)."
  say "  backup first:    $(backup_dir)/before-adopt-<time>.sql.gz (pg_dumpall, verified;"
  say "                   webapp/docker/.adopt/backups/ when that folder isn't writable)"
  say "  way back:        ./start.sh adopt --rollback"
}

new_image() {
  local tag="" k
  for k in "${CARRY[@]}"; do [[ "$k" == TIEDENWERK_TAG=* ]] && tag="${k#*=}"; done
  echo "ghcr.io/svenger87/tiedenwerk:${tag:-latest}"
}
backup_dir() { echo "$(dirname "${DB_DIR:-$SCRIPT_DIR/data/db}")/backups"; }

# --- the way back ----------------------------------------------------------------

# Puts the git stack back: the new stack down, the new .env aside, the config
# folder adopt created removed, the old stack up and healthy. $1: why.
roll_back() {
  local why="$1" t; t="$(date -u +%Y%m%dT%H%M%SZ)"
  step "putting the git stack back ($why)"
  if [[ -f "$ROOT_ENV" ]]; then
    NEW_ENV_FILE="$ROOT_ENV" new_compose down --timeout 60 >>"$LOG" 2>&1 || warn "the new stack's down reported an error (see $LOG)"
  elif [[ -f "$STAGED" ]]; then
    NEW_ENV_FILE="$STAGED" new_compose down --timeout 60 >>"$LOG" 2>&1 || true
  fi
  local c
  for c in "${NEW_CONTAINERS[@]}"; do
    if exists "$c" && ours_new "$c"; then dk rm -f "$c" >/dev/null 2>&1 || true; fi
  done
  if [[ -f "$ROOT_ENV" && "$(state_get root_env_written)" == 1 ]]; then
    mv -f "$ROOT_ENV" "$STATE_DIR/root-env.set-aside-$t" && chmod 600 "$STATE_DIR/root-env.set-aside-$t"
    say "  $ROOT_ENV set aside as $STATE_DIR/root-env.set-aside-$t"
  fi
  local cfg; cfg="$(state_get config_dir)"
  if [[ -n "$cfg" && "$(state_get config_created)" == 1 && -e "$cfg" ]]; then
    # Written by tiedenwerk-init as root: removed the same way, by its exact
    # path (a folder that did not exist before adopt; checked then).
    dk run --rm --network none -v "$(dirname "$cfg"):/p" --entrypoint rm "$(state_get image)" -rf -- "/p/$(basename "$cfg")" >>"$LOG" 2>&1 \
      || rm -rf -- "$cfg" 2>/dev/null || true
    if [[ -e "$cfg" ]]; then warn "could not remove $cfg; move it away before the next adopt."; else say "  removed $cfg (adopt made it)"; fi
  fi
  say "  starting the git stack again"
  if ! old_compose up -d --remove-orphans >>"$LOG" 2>&1; then
    err "the git stack did not start: see $LOG and run ./start.sh up."
    state_set phase failed
    return 1
  fi
  if wait_healthy "$OLD_WEBAPP" 300; then
    say "  the git stack is back and healthy."
  else
    warn "the git stack started but $OLD_WEBAPP has not answered healthy within 5 minutes: docker logs $OLD_WEBAPP"
  fi
  rm -f "$STAGED"
  state_set phase rolled-back rolled_back_at "$(date '+%F %T')"
  return 0
}

# --- the commands --------------------------------------------------------------

cmd_status() {
  local phase; phase="$(state_get phase)"
  case "$phase" in
    "") say "Not adopted: this install runs webapp/docker/docker-compose.yml (./start.sh up)." ;;
    done) say "Adopted on $(state_get adopted_at): compose.yml in $CHECKOUT_DIR, with its .env, runs this install." ;;
    rolled-back) say "Adopted, then rolled back on $(state_get rolled_back_at): the git stack runs this install again." ;;
    *) say "An adopt stopped part-way ($phase, $(state_get phase_at)). ./start.sh adopt --rollback puts the git stack back." ;;
  esac
  local c
  for c in "$OLD_WEBAPP" tiedenwerk-webapp; do
    if exists "$c"; then say "  $c: $(inspect "$c" '{{.State.Status}}')"; fi
  done
  return 0
}

cmd_rollback() {
  local phase; phase="$(state_get phase)"
  case "$phase" in
    "" | rolled-back) die "nothing to roll back: this install was not adopted (./start.sh adopt --status)." ;;
  esac
  take_lock
  YES="${YES:-0}"
  say "This stops the compose.yml stack and starts the git stack again on the same data."
  say "Everything saved since the adopt stays (it is the same database)."
  confirm "Go back to the git stack?" || { drop_lock; exit 1; }
  roll_back "--rollback"; local rc=$?
  drop_lock
  return "$rc"
}

cmd_adopt() {
  local dry="$1"
  case "$(state_get phase)" in
    done) die "this install is adopted already ($(state_get adopted_at)): ./start.sh adopt --status, or --rollback to go back." ;;
    "" | rolled-back) ;;
    *) die "an earlier adopt stopped part-way ($(state_get phase)): ./start.sh adopt --rollback puts the git stack back first." ;;
  esac
  OLD_PROJECT="$(inspect "$OLD_WEBAPP" '{{index .Config.Labels "com.docker.compose.project"}}' || true)"
  step "checking"
  preflight
  if ((${#PROBLEMS[@]} > 0)); then
    say ""
    local p
    for p in "${PROBLEMS[@]}"; do err "$p"; done
    say ""
    say "Nothing was changed."
    exit 1
  fi
  # Staged and read back before anything else: a dry run checks it too.
  [[ "$dry" == 1 ]] || take_lock
  write_staged || { drop_lock; exit 1; }
  if ! NEW_ENV_FILE="$STAGED" new_compose config -q >>"$LOG" 2>&1; then
    rm -f "$STAGED"; drop_lock
    die "docker compose does not accept compose.yml with the new .env (see $LOG); nothing was changed."
  fi
  print_plan
  if [[ "$dry" == 1 ]]; then
    rm -f "$STAGED"
    say ""
    say "Dry run: every check passed; nothing was changed. ./start.sh adopt does it."
    return 0
  fi
  say ""
  if ! confirm "Adopt now? The family's screens are offline for about a minute."; then
    rm -f "$STAGED"; drop_lock; exit 1
  fi

  local image; image="$(new_image)"
  local config_created=0; [[ -e "$CONFIG_DIR" ]] || config_created=1
  state_set phase starting phase_at "$(date '+%F %T')" config_dir "$CONFIG_DIR" config_created "$config_created" \
    root_env_written 0 image "$image" old_project "$OLD_PROJECT"

  step "pulling the new stack's images (the git stack keeps running)"
  if ! NEW_ENV_FILE="$STAGED" new_compose pull --quiet 2>&1 | tee -a "$LOG"; then
    rm -f "$STAGED" "$STATE"; drop_lock
    die "could not pull the images (offline? no such tag?); nothing was changed."
  fi
  if ! dk run --rm --network none --entrypoint sh "$image" -c 'test -x /usr/local/bin/tiedenwerk-init' >/dev/null 2>&1; then
    rm -f "$STAGED" "$STATE"; drop_lock
    die "$image has no tiedenwerk-init: compose.yml needs Tiedenwerk 1.50 or newer (TIEDENWERK_TAG in .env). Nothing was changed."
  fi

  step "stopping the webapp and the scheduler; backup and table counts"
  old_compose stop webapp cron >>"$LOG" 2>&1 || true
  local bdir t dump; bdir="$(backup_dir)"; t="$(date -u +%Y%m%dT%H%M%SZ)"
  # DATA_DIR's folders are often root's (Docker made them); then beside this script, 0700.
  if ! (umask 077; mkdir -p "$bdir" 2>/dev/null && [[ -w "$bdir" ]]); then
    bdir="$STATE_DIR/backups"
    say "  $(backup_dir) is not writable by $(id -un); the backup goes to $bdir"
  fi
  dump="$bdir/before-adopt-$t.sql.gz"
  if ! (umask 077; mkdir -p "$bdir" && timeout 1800 docker exec "$OLD_DB" pg_dumpall -U supabase_admin 2>>"$LOG" | gzip >"$dump.tmp") \
    || ! gzip -t "$dump.tmp" 2>/dev/null || ! zcat "$dump.tmp" | grep 'CREATE TABLE public.families' >/dev/null; then
    # (grep reads to the end, no -q: under pipefail, zcat dying of SIGPIPE would read as a bad dump)
    rm -f "$dump.tmp"
    err "the backup failed or does not hold the families table (see $LOG); starting the webapp again."
    old_compose up -d >>"$LOG" 2>&1 || true
    rm -f "$STAGED" "$STATE"; drop_lock; exit 1
  fi
  mv -f "$dump.tmp" "$dump"
  say "  $dump ($(du -h "$dump" | cut -f1))"
  if ! table_counts "$OLD_DB" >"$STATE_DIR/counts.before" 2>>"$LOG" || [[ ! -s "$STATE_DIR/counts.before" ]]; then
    err "could not count the tables; starting the webapp again."
    old_compose up -d >>"$LOG" 2>&1 || true
    rm -f "$STAGED" "$STATE"; drop_lock; exit 1
  fi
  say "  $(wc -l <"$STATE_DIR/counts.before") tables, $(awk '{s += $2} END {print s + 0}' "$STATE_DIR/counts.before") rows"
  state_set backup "$dump"

  # From here on, a failure puts the git stack back.
  trap 'roll_back "interrupted"; drop_lock; exit 130' INT TERM
  step "stopping the git stack (the data stays)"
  state_set phase stopping phase_at "$(date '+%F %T')"
  if ! old_compose down --timeout 60 >>"$LOG" 2>&1; then
    err "docker compose down failed (see $LOG)."; roll_back "down failed"; drop_lock; exit 1
  fi

  step "starting compose.yml"
  (umask 077; cp "$STAGED" "$ROOT_ENV.adopt-tmp") && chmod 600 "$ROOT_ENV.adopt-tmp"
  if [[ "$(id -u)" == 0 ]]; then chown "$(stat -c '%u:%g' "$CHECKOUT_DIR")" "$ROOT_ENV.adopt-tmp" 2>/dev/null || true; fi
  mv -f "$ROOT_ENV.adopt-tmp" "$ROOT_ENV" && sync
  state_set phase starting-new phase_at "$(date '+%F %T')" root_env_written 1
  rm -f "$STAGED"
  if ! new_compose up -d 2>&1 | tee -a "$LOG"; then
    err "compose.yml did not start:"
    timeout 30 docker logs tiedenwerk-init 2>&1 | tail -n 15 >&2 || true
    roll_back "the new stack did not start"; drop_lock; exit 1
  fi
  if ! wait_healthy tiedenwerk-webapp "$HEALTH_TIMEOUT"; then
    err "tiedenwerk-webapp did not answer healthy within ${HEALTH_TIMEOUT}s:"
    timeout 30 docker logs --tail 20 tiedenwerk-webapp 2>&1 >&2 || true
    roll_back "the new webapp was not healthy"; drop_lock; exit 1
  fi
  local init_log; init_log="$(timeout 30 docker logs tiedenwerk-init 2>&1 | grep -E '\] secret ' || true)"
  [[ -z "$init_log" ]] || say "  ${init_log//$'\n'/$'\n'  }"

  step "comparing the data"
  if ! table_counts tiedenwerk-db >"$STATE_DIR/counts.after" 2>>"$LOG"; then
    roll_back "could not count the tables on the new stack"; drop_lock; exit 1
  fi
  local diff
  if ! diff="$(compare_counts "$STATE_DIR/counts.before" "$STATE_DIR/counts.after")"; then
    err "the tables differ from before:"; printf '%s\n' "$diff" >&2
    roll_back "the data differed"; drop_lock; exit 1
  fi
  say "  every table there, $(wc -l <"$STATE_DIR/counts.after") tables, $(awk '{s += $2} END {print s + 0}' "$STATE_DIR/counts.after") rows"
  if command -v curl >/dev/null 2>&1 && ! curl -sf -m 5 "http://127.0.0.1:$WEBAPP_PORT_NEW/api/health" >/dev/null 2>&1; then
    warn "port $WEBAPP_PORT_NEW does not answer from this machine, though the webapp is healthy inside: a firewall, or WEBAPP_PORT bound elsewhere?"
  fi
  trap - INT TERM
  state_set phase "done" adopted_at "$(date '+%F %T')"
  drop_lock

  say ""
  say "Done: this install runs compose.yml now, on the same data."
  say "  Check: the version at the bottom of Settings, a join from a new device, a test notification."
  say "  Update it with:   cd $CHECKOUT_DIR && docker compose pull && docker compose up -d"
  say "  (git pull updates compose.yml itself; or turn on automatic updates: COMPOSE_PROFILES=autoupdate in $ROOT_ENV)"
  say "  ./start.sh up/down/restart refuse from now on. Way back: ./start.sh adopt --rollback"
  say "  The secret lines in $ROOT_ENV may stay (they win) or go (config/secrets holds them now)."
  ((${#LEFT_BEHIND[@]} == 0)) || say "  Not carried over: ${LEFT_BEHIND[*]} (keys go into Settings)."
}

DRY=0 YES=0 ACTION=adopt
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --yes | -y) YES=1 ;;
    --status) ACTION=status ;;
    --rollback) ACTION=rollback ;;
    --help | -h) usage; exit 0 ;;
    *) echo "error: unknown option $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

case "$ACTION" in
  status) cmd_status ;;
  rollback) cmd_rollback ;;
  adopt) cmd_adopt "$DRY" ;;
esac
