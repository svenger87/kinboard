#!/usr/bin/env bash
# ./start.sh move-to-aio: moves this git install (docker-compose.yml) to the
# all-in-one image on the same machine, guided, with a way back.
#
# Run it through start.sh, which hands it the stack's compose files and
# project name; on its own it refuses. Usage: ./start.sh move-to-aio --help.
#
# What it does is what worked on a real household (RFC-024 §4.4; the wiki's
# All-in-one, "Moving between the compose file and the all-in-one image"):
# export from the running install, import into a fresh all-in-one container,
# and only then give the new container the old address. It is built around the
# lessons of that first move:
#   - every curl and docker call that waits on something has a timeout (a curl
#     without one held a request open through Traefik for ten minutes);
#   - a dry run imports the real data into a throwaway container first, so an
#     archive the import refuses (#605: column order of an install that grew
#     through the migrations) is found with the household still running;
#   - the new container stays out of everyone's reach until the import is
#     done: no network at all, no port, no proxy labels (it is checked with
#     `docker exec`). A screen that loads a page from an empty install signs
#     itself out, and nobody can create a family in it that the import would
#     then have to deal with;
#   - anything that fails after the old stack is stopped puts the old stack
#     back by itself, including the proxy network the fence took it off
#     (`docker compose up -d` does not reconnect it).
#
# Never prints a setting's value: the settings carried over are named, and
# their values go to Docker through this process's environment (`-e NAME`),
# not on a command line `ps` could show.
#
# Unraid is not handled here: its containers belong to its Docker page and
# templates. The wiki has the guide.

# The compose file list is a word list on purpose (`-f a -f b`).
# shellcheck disable=SC2086
set -uo pipefail

if ((BASH_VERSINFO[0] < 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] < 4))); then
  echo "error: ./start.sh move-to-aio needs bash 4.4 or newer (this is $BASH_VERSION)." >&2
  exit 2
fi

# The renamed settings (env-names.sh, next to this file): a TIEDENWERK_<X>
# that is set wins over KINBOARD_<X>, and an old name set alone is copied to
# the new one, which everything below reads.
# shellcheck source=env-names.sh
. "$(dirname "${BASH_SOURCE[0]}")/env-names.sh"
tw_env_alias

# The old name is a start.sh from before the rename.
if [[ "${TIEDENWERK_MOVE_FROM_START:-}" != 1 ]]; then
  echo "error: run this as ./start.sh move-to-aio (in webapp/docker)." >&2
  exit 2
fi

: "${COMPOSE:?}" "${COMPOSE_FILES:?}" "${PROJECT_NAME:?}"
TIEDENWERK_TAG="${TIEDENWERK_TAG:-}"
DATA_DIR="${DATA_DIR:-./data}"
SCRIPT_DIR="$(pwd -P)"
CHECKOUT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd -P)"

# The new names; each image is published under its old one as well until 2.0.
AIO_PUBLISHED=ghcr.io/svenger87/tiedenwerk-aio
UPDATER_PUBLISHED=ghcr.io/svenger87/tiedenwerk-updater
# The first version whose import takes an archive from an install that grew
# through the migrations (#605), with `kinboard export` in the compose image.
MIN_VERSION=1.18.0-rc.2
WIKI=https://github.com/svenger87/tiedenwerk/wiki/All-in-one#moving-between-the-compose-file-and-the-all-in-one-image
UNRAID_VERSION_FILE="${TIEDENWERK_UNRAID_VERSION_FILE:-/etc/unraid-version}"
DRY_RUN_MAX_AGE=$((24 * 3600))

STATE_DIR="$SCRIPT_DIR/.move-to-aio"
STATE="$STATE_DIR/state"
DRY_RECORD="$STATE_DIR/dry-run"
LOG="$STATE_DIR/move.log"
LOCK="$STATE_DIR/lock"

WEBAPP="$PROJECT_NAME-webapp"
DB="$PROJECT_NAME-db"
CRON="$PROJECT_NAME-cron"
G2_LEGACY="$PROJECT_NAME-go2rtc"
# What this script writes on everything it creates, and looks for to know its
# own: the new label, or the old one on what a move from before the rename
# created (until 2.0).
MOVE_LABEL=app.tiedenwerk.move
MOVE_LABEL_OLD=app.kinboard.move

usage() {
  cat <<'USAGE'
./start.sh move-to-aio [options]

Moves this git install to the all-in-one image (one container, one data
folder) on this machine. Run without options, it checks everything, prints
the plan and asks before it changes anything: first for a dry run, then, once
a dry run has passed, for the move.

  --dry-run          export, import into a throwaway container with no
                     network, check, remove it all. No downtime.
  --yes              don't ask; do what the plan says
  --skip-dry-run     move without a dry run of this version in the last 24 h
  --status           where things are: the move, the old stack, the new container
  --rollback         back to the old stack (after a move, or an interrupted one).
                     Anything saved on the all-in-one container since is NOT
                     carried back; its folder is kept.
  --resume           finish an interrupted move

  --data DIR         the all-in-one data folder (empty or absent)
  --name NAME        the all-in-one container's name (default: PROJECT_NAME)
  --image REF        the all-in-one image (default: tiedenwerk-aio:<TIEDENWERK_TAG>)
  --archive-dir DIR  where the export goes (default: <data>-move, mode 0700)
  --no-go2rtc        don't carry go2rtc over (no RTSP cameras)

Not for Unraid (its Docker page owns the containers), Synology's Container
Manager UI, or a reverse proxy other than Traefik with labels: the wiki's
manual guide covers those.
USAGE
}

# --- output ------------------------------------------------------------------

log_line() { [[ -d "$STATE_DIR" ]] && printf '%s %s\n' "$(date '+%F %T')" "$*" >>"$LOG" 2>/dev/null; return 0; }
say() { printf '%s\n' "$*"; log_line "$*"; }
step() { printf '\n== %s  %s\n' "$(date +%T)" "$*"; log_line "== $*"; }
warn() { printf 'warning: %s\n' "$*" >&2; log_line "warning: $*"; }
err() { printf 'error: %s\n' "$*" >&2; log_line "error: $*"; }
die() { err "$*"; exit 1; }

# --- small helpers -----------------------------------------------------------

# Credentials in URLs (rtsp://user:pass@host) masked, for log lines shown.
redact() { sed -E 's#(://)[^@/[:space:]]*@#\1***@#g'; }
dk() { timeout "${DK_TIMEOUT:-120}" docker "$@"; }
inspect() { dk inspect -f "$2" "$1" 2>/dev/null; }
exists() { timeout 30 docker inspect -f '{{.Id}}' "$1" >/dev/null 2>&1; }
running() { [[ "$(inspect "$1" '{{.State.Running}}')" == true ]]; }
ours() { [[ -n "$(inspect "$1" "{{index .Config.Labels \"$MOVE_LABEL\"}}{{index .Config.Labels \"$MOVE_LABEL_OLD\"}}")" ]]; }

abspath() {
  local p="$1"
  [[ "$p" == /* ]] || p="$SCRIPT_DIR/$p"
  # Normalise ./ and ../ without requiring the path to exist.
  local out=() part
  IFS=/ read -ra parts <<<"$p"
  for part in "${parts[@]}"; do
    case "$part" in
      "" | .) ;;
      ..) [[ ${#out[@]} -gt 0 ]] && unset 'out[${#out[@]}-1]' ;;
      *) out+=("$part") ;;
    esac
  done
  local IFS=/
  printf '/%s\n' "${out[*]}"
}

inside() { [[ "$1/" == "$2/"* ]]; }

# $1 >= $2, versions as x.y.z[-pre.n].
version_ge() {
  local a="$1" b="$2" ac bc ap="" bp="" i x y
  ac="${a%%-*}"; bc="${b%%-*}"
  [[ "$a" == *-* ]] && ap="${a#*-}"
  [[ "$b" == *-* ]] && bp="${b#*-}"
  local IFS=.
  read -ra x <<<"$ac"; read -ra y <<<"$bc"
  for i in 0 1 2; do
    [[ "${x[i]:-0}" =~ ^[0-9]+$ && "${y[i]:-0}" =~ ^[0-9]+$ ]] || return 1
    ((10#${x[i]:-0} > 10#${y[i]:-0})) && return 0
    ((10#${x[i]:-0} < 10#${y[i]:-0})) && return 1
  done
  [[ -z "$ap" && -z "$bp" ]] && return 0
  [[ -z "$ap" ]] && return 0
  [[ -z "$bp" ]] && return 1
  read -ra x <<<"$ap"; read -ra y <<<"$bp"
  for ((i = 0; i < ${#x[@]} || i < ${#y[@]}; i++)); do
    [[ -z "${x[i]:-}" ]] && return 1
    [[ -z "${y[i]:-}" ]] && return 0
    if [[ "${x[i]}" =~ ^[0-9]+$ && "${y[i]}" =~ ^[0-9]+$ ]]; then
      ((10#${x[i]} > 10#${y[i]})) && return 0
      ((10#${x[i]} < 10#${y[i]})) && return 1
    else
      [[ "${x[i]}" > "${y[i]}" ]] && return 0
      [[ "${x[i]}" < "${y[i]}" ]] && return 1
    fi
  done
  return 0
}

# Free kB on the filesystem that holds $1 (or its nearest existing parent),
# and that filesystem's mount point.
nearest() { local p="$1"; while [[ ! -e "$p" && "$p" != / ]]; do p="$(dirname "$p")"; done; printf '%s\n' "$p"; }
avail_kb() { df -Pk "$(nearest "$1")" 2>/dev/null | awk 'NR==2 {print $4}'; }
mount_of() { df -Pk "$(nearest "$1")" 2>/dev/null | awk 'NR==2 {print $6}'; }
mb() { echo "$(((${1:-0} + 1023) / 1024)) MB"; }

confirm() {
  local question="$1" answer=""
  if [[ "${YES:-0}" == 1 ]]; then return 0; fi
  if [[ ! -t 0 ]]; then
    say "Nothing was changed. Run it again with --yes to go ahead without this question."
    return 1
  fi
  read -r -p "$question [yes/no] " answer
  [[ "$answer" == yes || "$answer" == y ]]
}

# --- the state file: key=value, no secrets -----------------------------------

state_get() { [[ -f "$STATE" ]] && sed -n "s/^$1=//p" "$STATE" | tail -n 1; return 0; }
state_set() {
  mkdir -p "$STATE_DIR" && chmod 700 "$STATE_DIR"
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

PHASES=(starting prepared backup fenced exported stopped go2rtc aio imported final "done")
phase_no() { local i; for i in "${!PHASES[@]}"; do [[ "${PHASES[i]}" == "$1" ]] && { echo "$i"; return; }; done; echo -1; }
set_phase() { PHASE="$1"; state_set phase "$1" phase_at "$(date '+%F %T')"; }
in_progress() { local n; n="$(phase_no "${1:-}")"; [[ "$n" -ge 0 && "${1:-}" != "done" ]]; }

take_lock() {
  mkdir -p "$STATE_DIR" && chmod 700 "$STATE_DIR"
  if ! mkdir "$LOCK" 2>/dev/null; then
    local pid; pid="$(cat "$LOCK/pid" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      die "another ./start.sh move-to-aio is running (process $pid)."
    fi
    rm -rf "$LOCK"; mkdir "$LOCK" || die "cannot take $LOCK"
  fi
  echo $$ >"$LOCK/pid"
  LOCKED=1
}
drop_lock() { [[ "${LOCKED:-0}" == 1 ]] && rm -rf "$LOCK"; LOCKED=0; }

# --- what the running install is ---------------------------------------------

# Settings the all-in-one container needs that the archive does not carry.
# The login key, the push key pair, the cron secret and the presence token
# travel IN the archive (an environment value would override the imported
# one, and the import warns about exactly that); the database password never
# travels, each install keeps its own.
CARRIED_NAMES=(TZ SITE_URL VAPID_SUBJECT GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET GOOGLE_REDIRECT_URI
  OPENWEATHERMAP_API_KEY OPENWEATHERMAP_BASE_URL PHOTON_URL PUID PGID SCHOOL_HOLIDAY_SYNC
  INSTANCE_ADMIN_FAMILY_ID TIEDENWERK_DEMO_FAMILY_CODE KINBOARD_DEMO_FAMILY_CODE SESSION_RATE_LIMIT_PER_MINUTE)

# CARRY: NAME=value for each of the names above the running webapp has set,
# read from the container (what it really runs with: .env, compose defaults
# and all), never printed.
read_carried() {
  CARRY=(); CARRY_NAMES=()
  local kv name want
  while IFS= read -r -d '' kv; do
    name="${kv%%=*}"
    [[ -n "${kv#*=}" ]] || continue
    for want in "${CARRIED_NAMES[@]}"; do
      if [[ "$name" == "$want" ]]; then CARRY+=("$kv"); CARRY_NAMES+=("$name"); fi
    done
  done < <(docker inspect -f '{{range .Config.Env}}{{.}}{{"\x00"}}{{end}}' "$WEBAPP" 2>/dev/null)
}

# Port bindings of $1's container port $2 (e.g. 3000/tcp), one "ip port" per line.
port_bindings() {
  docker inspect -f "{{range \$p, \$b := .HostConfig.PortBindings}}{{if eq \$p \"$2\"}}{{range \$b}}{{.HostIp}} {{.HostPort}}{{\"\\n\"}}{{end}}{{end}}{{end}}" "$1" 2>/dev/null | sed '/^ *$/d'
}
# All published ports of $1: "containerport/proto ip hostport" per line.
all_bindings() {
  docker inspect -f '{{range $p, $b := .HostConfig.PortBindings}}{{range $b}}{{$p}} {{.HostIp}} {{.HostPort}}{{"\n"}}{{end}}{{end}}' "$1" 2>/dev/null | sed '/^ *$/d'
}
bind_str() { local ip="${1% *}"; if [[ -n "$ip" ]]; then echo "$ip:${1##* }"; else echo "${1##* }"; fi; }
publish_arg() { # ip hostport containerport/proto -> -p value
  local ip="$1" hp="$2" cp="$3"
  if [[ -z "$ip" ]]; then printf '%s:%s\n' "$hp" "$cp"
  elif [[ "$ip" == *:* ]]; then printf '[%s]:%s:%s\n' "$ip" "$hp" "$cp"
  else printf '%s:%s:%s\n' "$ip" "$hp" "$cp"; fi
}

labels_of() { docker inspect -f '{{range $k, $v := .Config.Labels}}{{$k}}{{"\x1f"}}{{$v}}{{"\x00"}}{{end}}' "$1" 2>/dev/null; }
networks_of() { docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' "$1" 2>/dev/null | sed '/^$/d'; }
aliases_on() {
  docker inspect -f "{{with index .NetworkSettings.Networks \"$2\"}}{{range .Aliases}}{{.}} {{end}}{{end}}" "$1" 2>/dev/null
}

# Reverse proxy in front: Traefik labels on the webapp and the network it
# shares with Traefik. Sets PROXY_NET (empty: none), PROXY_LABELS (k=v),
# PROXY_HOST (from the router rule), PROXY_PROBLEM.
detect_proxy() {
  PROXY_NET=""; PROXY_LABELS=(); PROXY_HOST=""; PROXY_PROBLEM=""
  local project default k v kv extra=() n tnet="" others=()
  project="$(inspect "$WEBAPP" '{{index .Config.Labels "com.docker.compose.project"}}')"
  default="${project}_kinboard"
  while IFS= read -r -d '' kv; do
    k="${kv%%$'\x1f'*}"; v="${kv#*$'\x1f'}"
    case "$k" in
      traefik.*)
        PROXY_LABELS+=("$k=$v")
        [[ "$k" == traefik.docker.network ]] && tnet="$v"
        if [[ "$k" == traefik.http.routers.*.rule && -z "$PROXY_HOST" && "$v" =~ Host\(\`([^\`]+)\`\) ]]; then
          PROXY_HOST="${BASH_REMATCH[1]}"
        fi
        ;;
      caddy* | com.github.jrcs.letsencrypt_nginx_proxy_companion.* | nginx-proxy.*) others+=("$k") ;;
    esac
  done < <(labels_of "$WEBAPP")
  if docker inspect -f '{{range .Config.Env}}{{.}}{{"\n"}}{{end}}' "$WEBAPP" 2>/dev/null | grep -qE '^(VIRTUAL_HOST|LETSENCRYPT_HOST)='; then
    others+=(VIRTUAL_HOST)
  fi
  while IFS= read -r n; do [[ "$n" == "$default" ]] || extra+=("$n"); done < <(networks_of "$WEBAPP")
  if [[ ${#others[@]} -gt 0 ]]; then
    PROXY_PROBLEM="the webapp carries settings for a reverse proxy other than Traefik (${others[*]}); this command translates only Traefik's labels"
    return
  fi
  local enabled=false l
  for l in "${PROXY_LABELS[@]}"; do [[ "$l" == traefik.enable=true ]] && enabled=true; done
  if [[ "$enabled" != true ]]; then
    PROXY_LABELS=()
    if [[ ${#extra[@]} -gt 0 ]]; then
      PROXY_PROBLEM="the webapp is also on the network(s) ${extra[*]} without Traefik labels, so something else (another proxy?) reaches it there by name; this command can't carry that over"
    fi
    return
  fi
  if [[ -n "$tnet" ]]; then
    for n in "${extra[@]}"; do [[ "$n" == "$tnet" ]] && PROXY_NET="$n"; done
    [[ -n "$PROXY_NET" ]] || PROXY_PROBLEM="traefik.docker.network names $tnet, but the webapp is not on it"
  elif [[ ${#extra[@]} -eq 1 ]]; then
    PROXY_NET="${extra[0]}"
  elif [[ ${#extra[@]} -eq 0 ]]; then
    PROXY_PROBLEM="the webapp has Traefik labels but shares no network with Traefik other than the stack's own"
  else
    PROXY_PROBLEM="the webapp is on several networks besides the stack's own (${extra[*]}) and no traefik.docker.network label says which is Traefik's"
  fi
}

# The webapp's Traefik labels for the all-in-one container: the same routers
# and services, pointed at the new container's name (port 3000 on both).
translated_labels() {
  local l k v
  for l in "${PROXY_LABELS[@]}"; do
    k="${l%%=*}"; v="${l#*=}"
    v="${v//:\/\/$WEBAPP:/:\/\/$AIO_NAME:}"
    v="${v//:\/\/webapp:/:\/\/$AIO_NAME:}"
    printf '%s=%s\n' "$k" "$v"
  done
}

# Traefik's container on PROXY_NET and the host port its HTTPS (else HTTP)
# entrypoint is published on: "scheme port", or nothing.
traefik_endpoint() {
  [[ -n "$PROXY_NET" && -n "$PROXY_HOST" ]] || return 0
  local c img b
  for c in $(timeout 30 docker network inspect -f '{{range .Containers}}{{.Name}} {{end}}' "$PROXY_NET" 2>/dev/null); do
    img="$(inspect "$c" '{{.Config.Image}}')"
    [[ "$img" == *traefik* ]] || continue
    b="$(port_bindings "$c" 443/tcp | head -n1)"
    [[ -n "$b" ]] && { echo "https ${b##* }"; return 0; }
    b="$(port_bindings "$c" 80/tcp | head -n1)"
    [[ -n "$b" ]] && { echo "http ${b##* }"; return 0; }
  done
}
# GET $1 through Traefik, by its host name, at this machine's published port.
via_proxy() {
  local ep scheme port
  ep="$(traefik_endpoint)"; [[ -n "$ep" ]] || return 2
  scheme="${ep% *}"; port="${ep#* }"
  curl -sk -m 5 --resolve "$PROXY_HOST:$port:127.0.0.1" "$scheme://$PROXY_HOST:$port$1" 2>/dev/null
}

# --- the all-in-one container --------------------------------------------------

# GET $2 on the all-in-one container $1 from inside it: works with no network
# and with no port published.
aio_get() { timeout 15 docker exec "$1" curl -s -m 5 "http://127.0.0.1:3000$2" 2>/dev/null; }

# Waits up to $2 s for the app in container $1 to answer with its database.
wait_aio() {
  local c="$1" end=$((SECONDS + $2)) body
  while ((SECONDS < end)); do
    if ! running "$c"; then
      err "$c stopped. Its last log lines:"
      # The terminal only, never move.log, and URL credentials masked.
      timeout 30 docker logs --tail 15 "$c" 2>&1 | redact | sed 's/^/    /' >&2
      return 1
    fi
    body="$(aio_get "$c" /api/health)"
    [[ "$body" == *'"db":true'* ]] && return 0
    sleep 2
  done
  err "$c did not answer with its database within $2 s."
  return 1
}
# /api/setup/status answers true when it can't ask the database, so the
# database must answer too.
has_families() {
  [[ "$(aio_get "$1" /api/health)" == *'"db":true'* && "$(aio_get "$1" /api/setup/status)" == *'"hasFamilies":true'* ]]
}
no_families() { [[ "$(aio_get "$1" /api/setup/status)" == *'"hasFamilies":false'* ]]; }

# Waits up to $2 s for $1 (a URL on this machine) to report the database up.
wait_url() {
  local end=$((SECONDS + $2)) body
  while ((SECONDS < end)); do
    body="$(curl -s -m 5 "$1" 2>/dev/null)"
    [[ "$body" == *'"db":true'* ]] && return 0
    sleep 2
  done
  return 1
}

# Removes a folder whose contents belong to the container's user (PostgreSQL's
# files are 0700, not ours to delete), as root in a throwaway container.
wipe_dir() {
  local d="$1"
  [[ -d "$d" ]] || return 0
  rm -rf "$d" 2>/dev/null && return 0
  dk run --rm --network none --entrypoint sh -v "$d":/x "$AIO_IMAGE" -c 'rm -rf /x/* /x/.[!.]* /x/..?*' >/dev/null 2>&1
  rm -rf "$d" 2>/dev/null || rmdir "$d" 2>/dev/null
  [[ ! -e "$d" ]]
}

# docker create/run for the all-in-one container: $1 create|run, then extra
# arguments. The carried settings reach Docker through the environment of
# this one call (`-e NAME`), never on its command line.
aio_create() {
  local mode="$1"; shift
  local args=(--name "$AIO_NAME" --label "$MOVE_LABEL=aio" --stop-timeout 60 -v "$AIO_DATA:/data")
  local kv
  for kv in "${CARRY[@]}"; do args+=(-e "${kv%%=*}"); done
  [[ -n "$G2_NAME" ]] && args+=(-e "GO2RTC_URL=http://$G2_NAME:1984")
  (
    for kv in "${CARRY[@]}"; do export "${kv?}"; done
    DK_TIMEOUT=60 dk "$mode" "${args[@]}" "$@" "$AIO_IMAGE" >/dev/null
  )
}

# --- preflight -----------------------------------------------------------------

PROBLEMS=()
problem() { PROBLEMS+=("$*"); }

# Sets everything the plan and the steps use. $1: dry-run | move.
preflight() {
  local mode="$1"
  PROBLEMS=()

  if [[ -e "$UNRAID_VERSION_FILE" ]]; then
    err "this is Unraid. Its containers belong to its Docker page and templates, so this command doesn't move them."
    say "       Follow the wiki's guide instead (All-in-one, \"Moving between the compose file and"
    say "       the all-in-one image\", and its Unraid section): $WIKI"
    exit 1
  fi

  if ! timeout 20 docker info >/dev/null 2>&1; then
    die "Docker does not answer here (is it running, and may this user use it? Try: docker info)."
  fi

  if ! exists "$WEBAPP"; then
    die "there is no container $WEBAPP. This command moves a running git install (PROJECT_NAME=$PROJECT_NAME in .env); start it with ./start.sh up first."
  fi
  local wd
  wd="$(inspect "$WEBAPP" '{{index .Config.Labels "com.docker.compose.project.working_dir"}}')"
  if [[ -n "$wd" && "$(cd "$wd" 2>/dev/null && pwd -P)" != "$SCRIPT_DIR" ]]; then
    die "$WEBAPP was started from $wd, not from this checkout ($SCRIPT_DIR). Run ./start.sh move-to-aio in that folder."
  fi
  running "$WEBAPP" || die "$WEBAPP is not running. Start the install (./start.sh up), then run this again."

  # The compose project, as the webapp's own label names it: every compose
  # call here passes it with -p, so it can only ever act on this install.
  # Two git installs in folders of the same name share a default project
  # name (the folder's: "docker"); then a stop or an up here would reach the
  # other install's containers too, so that is refused.
  CPROJ="$(inspect "$WEBAPP" '{{index .Config.Labels "com.docker.compose.project"}}')"
  [[ -n "$CPROJ" ]] || die "$WEBAPP was not started by docker compose; this command moves a git install's compose stack."
  local name wdir others=()
  while IFS=$'\t' read -r name wdir; do
    [[ -n "$name" ]] || continue
    if [[ "$(cd "$wdir" 2>/dev/null && pwd -P)" != "$SCRIPT_DIR" ]]; then others+=("$name (from ${wdir:-?})"); fi
  done < <(timeout 30 docker ps -a --filter "label=com.docker.compose.project=$CPROJ" --format '{{.Names}}\t{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null)
  if [[ ${#others[@]} -gt 0 ]]; then
    die "the compose project '$CPROJ' also holds containers of another install: ${others[*]}. Stopping or starting this stack would reach them too. Give this install a project name of its own (COMPOSE_PROJECT_NAME in .env, then ./start.sh up), and run this again."
  fi

  # The image both sides run.
  local tag="${TIEDENWERK_TAG:-latest}"
  AIO_IMAGE="${OPT_IMAGE:-$AIO_PUBLISHED:$tag}"
  LEGACY_VERSION="$(inspect "$WEBAPP" '{{index .Config.Labels "org.opencontainers.image.version"}}')"
  LEGACY_REVISION="$(inspect "$WEBAPP" '{{index .Config.Labels "org.opencontainers.image.revision"}}')"
  local fix="in webapp/docker/.env set TIEDENWERK_TAG=next (or the version the all-in-one image runs), then run
           git pull
           ./start.sh up
       and run ./start.sh move-to-aio again."
  if [[ -z "$LEGACY_VERSION" || -z "$LEGACY_REVISION" ]]; then
    problem "the webapp runs an image without a version label ($(inspect "$WEBAPP" '{{.Config.Image}}'); a build from source?). The move needs the published image, the same build as the all-in-one image: drop docker-compose.build.yml from COMPOSE_FILES, $fix"
  elif ! version_ge "$LEGACY_VERSION" "$MIN_VERSION"; then
    problem "the webapp runs Tiedenwerk $LEGACY_VERSION; the move needs $MIN_VERSION or newer on both sides. To get there: $fix"
  fi
  say "→ fetching $AIO_IMAGE (nothing else is changed)"
  if ! DK_TIMEOUT=900 dk pull -q "$AIO_IMAGE" >/dev/null 2>&1 && ! docker image inspect "$AIO_IMAGE" >/dev/null 2>&1; then
    if [[ "$tag" == latest && -z "$OPT_IMAGE" ]]; then
      problem "there is no $AIO_IMAGE yet: the all-in-one image is published as \`latest\` from the stable 1.52.0 on, and for release candidates only before it. Wait for it, or put this install on the RC channel first: $fix"
    else
      problem "could not fetch $AIO_IMAGE (offline? a tag that doesn't exist?)."
    fi
  fi
  AIO_VERSION="$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$AIO_IMAGE" 2>/dev/null)"
  AIO_REVISION="$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$AIO_IMAGE" 2>/dev/null)"
  if [[ -n "$AIO_REVISION" && -n "$LEGACY_REVISION" && "$AIO_REVISION" != "$LEGACY_REVISION" ]]; then
    problem "the two sides are different builds: $WEBAPP runs $LEGACY_VERSION (${LEGACY_REVISION:0:7}), $AIO_IMAGE is $AIO_VERSION (${AIO_REVISION:0:7}). The import refuses an archive from another build. Put the old install on the same one: $fix"
  fi

  # Names and folders.
  AIO_NAME="${OPT_NAME:-$PROJECT_NAME}"
  local data_abs; data_abs="$(abspath "$DATA_DIR")"
  if [[ -n "$OPT_DATA" ]]; then
    AIO_DATA="$(abspath "$OPT_DATA")"
  elif inside "$data_abs" "$CHECKOUT_DIR"; then
    AIO_DATA="$(dirname "$CHECKOUT_DIR")/$(basename "$CHECKOUT_DIR")-aio"
  else
    AIO_DATA="$data_abs-aio"
  fi
  ARCHIVE_DIR="$(abspath "${OPT_ARCHIVE_DIR:-$AIO_DATA-move}")"
  AIO_NET="$AIO_NAME-aio"
  if inside "$AIO_DATA" "$CHECKOUT_DIR"; then
    problem "the data folder $AIO_DATA is inside this git checkout: retiring the checkout later would delete it. Choose one outside it with --data."
  fi
  local w
  for w in "$AIO_DATA" "$data_abs" "$CHECKOUT_DIR"; do
    if inside "$ARCHIVE_DIR" "$w" || inside "$w" "$ARCHIVE_DIR"; then
      problem "the archive folder $ARCHIVE_DIR overlaps $w. Choose another with --archive-dir (the export goes there, apart from both installs and the checkout)."
    fi
  done
  if inside "$AIO_DATA" "$data_abs" || inside "$data_abs" "$AIO_DATA"; then
    problem "the data folder $AIO_DATA overlaps the old install's ($data_abs). Choose another with --data."
  fi
  if [[ -e "$AIO_DATA" ]]; then
    if [[ ! -d "$AIO_DATA" ]]; then
      problem "$AIO_DATA exists and is not a folder."
    elif [[ -n "$(ls -A "$AIO_DATA" 2>/dev/null)" ]]; then
      problem "the data folder $AIO_DATA is not empty. The move starts the all-in-one image on an empty folder; choose another with --data, or empty this one if you are sure it holds nothing you need."
    fi
  fi
  [[ "$AIO_NAME" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || problem "--name: '$AIO_NAME' is not a valid container name."
  if exists "$AIO_NAME"; then problem "a container named $AIO_NAME already exists. Remove it, or choose another name with --name."; fi
  if exists "$AIO_NAME-dryrun" && ! ours "$AIO_NAME-dryrun"; then problem "a container named $AIO_NAME-dryrun exists and isn't this command's."; fi

  # Cameras.
  G2_NAME=""; G2_DIR=""
  if [[ "${OPT_NO_GO2RTC:-0}" != 1 ]] && exists "$G2_LEGACY" && running "$G2_LEGACY"; then
    G2_NAME="$AIO_NAME-aio-go2rtc"
    G2_DIR="$AIO_DATA-go2rtc"
    if exists "$G2_NAME"; then problem "a container named $G2_NAME already exists (go2rtc's new name). Remove it, or choose another --name."; fi
    if [[ -e "$G2_DIR" && -n "$(ls -A "$G2_DIR" 2>/dev/null)" ]]; then problem "go2rtc's new folder $G2_DIR is not empty."; fi
  fi

  # The address: the webapp's published port(s), taken over after the stop.
  mapfile -t WEB_BINDS < <(port_bindings "$WEBAPP" 3000/tcp)
  [[ ${#WEB_BINDS[@]} -gt 0 ]] || problem "$WEBAPP publishes no port for 3000/tcp; nothing to take over."
  # Those ports, and go2rtc's, are freed by the stop and taken by the new
  # containers. Another container publishing one of them too (on another
  # address) would make that fail half-way, with the household down.
  local want=() b cp ip hp name ports w
  for b in "${WEB_BINDS[@]}"; do want+=("${b##* }/tcp"); done
  if [[ -n "$G2_NAME" ]]; then
    while read -r cp ip hp; do [[ -n "$hp" ]] || hp="$ip"; [[ -n "$hp" ]] && want+=("$hp/${cp##*/}"); done < <(all_bindings "$G2_LEGACY")
  fi
  while IFS=$'\t' read -r name ports; do
    [[ "$name" == "$WEBAPP" || "$name" == "$G2_LEGACY" ]] && continue
    for w in "${want[@]}"; do
      if [[ "$ports" =~ :${w%/*}-\>[0-9]+/${w#*/} ]]; then
        problem "port ${w%/*} (${w#*/}) is also published by the container $name; the new install takes it over from $WEBAPP${G2_NAME:+ and $G2_LEGACY}. Stop $name or change its port first."
      fi
    done
  done < <(timeout 30 docker ps --format '{{.Names}}\t{{.Ports}}' 2>/dev/null)

  # Proxy.
  detect_proxy
  [[ -z "$PROXY_PROBLEM" ]] || problem "$PROXY_PROBLEM. Follow the wiki's manual guide: $WIKI"

  # Settings.
  read_carried

  # Disk: room for the archive, and three times the database plus the files
  # for the new install (the import's own estimate, #580).
  DB_KB=""; FILES_KB=""
  if running "$DB"; then
    local bytes
    bytes="$(timeout 60 docker exec "$DB" psql -U postgres -d postgres -tAc 'SELECT pg_database_size(current_database())' 2>/dev/null | tr -cd '0-9')"
    [[ -n "$bytes" ]] && DB_KB=$((bytes / 1024))
  fi
  FILES_KB="$(timeout 300 docker exec "$WEBAPP" du -sk /var/lib/storage/files 2>/dev/null | awk '{print $1}')"
  if [[ -z "$DB_KB" ]]; then
    problem "could not measure the database ($DB running?)."
  elif [[ -z "$FILES_KB" ]]; then
    problem "could not measure the uploaded files in $WEBAPP."
  else
    local -A need=() where=()
    local m
    add_need() { m="$(mount_of "$1")"; need[$m]=$((${need[$m]:-0} + $2)); where[$m]="${where[$m]:+${where[$m]}, }$3"; }
    add_need "$ARCHIVE_DIR" $((DB_KB + FILES_KB)) "the archive"
    if [[ "$mode" == dry-run ]]; then
      add_need "$ARCHIVE_DIR" $((3 * DB_KB + FILES_KB)) "the throwaway install"
    else
      add_need "$AIO_DATA" $((3 * DB_KB + FILES_KB)) "the new install"
      add_need "$ARCHIVE_DIR" "$DB_KB" "the dump while it is checked"
      add_need "$(backup_dir)" $((DB_KB + FILES_KB)) "the backup"
    fi
    for m in "${!need[@]}"; do
      local free; free="$(avail_kb "$m")"
      if [[ -n "$free" && "$free" -lt "${need[$m]}" ]]; then
        problem "not enough room on $m: it has $(mb "$free") free and needs about $(mb "${need[$m]}") (${where[$m]}). Free some space, or put the data elsewhere with --data / --archive-dir."
      fi
    done
  fi

  # The archive folder: ours, private.
  if [[ -e "$ARCHIVE_DIR" && ! -d "$ARCHIVE_DIR" ]]; then problem "$ARCHIVE_DIR exists and is not a folder."; fi
  local probe_dir; probe_dir="$(nearest "$ARCHIVE_DIR")"
  [[ -w "$probe_dir" ]] || problem "can't write to $probe_dir (for $ARCHIVE_DIR). Run as the user who owns it, or choose --archive-dir."
  probe_dir="$(nearest "$AIO_DATA")"
  [[ -w "$probe_dir" ]] || problem "can't write to $probe_dir (for $AIO_DATA). Run as the user who owns it, or choose --data."

  if [[ ${#PROBLEMS[@]} -gt 0 ]]; then
    printf '\n' >&2
    err "the move can't start; nothing was changed:"
    local p
    for p in "${PROBLEMS[@]}"; do printf '  - %s\n' "$p" >&2; log_line "  - $p"; done
    exit 1
  fi
}

backup_dir() {
  local src
  src="$(inspect "$WEBAPP" '{{range .Mounts}}{{if eq .Destination "/var/lib/storage"}}{{.Source}}{{end}}{{end}}')"
  src="${src%/}"
  case "$src" in
    */storage) echo "${src%/storage}/backups" ;;
    /*) echo "$src-backups" ;;
    *) echo "$(abspath "$DATA_DIR")/backups" ;;
  esac
}

print_plan() {
  local mode="$1" b l
  say ""
  say "Tiedenwerk: move to the all-in-one image$([[ "$mode" == dry-run ]] && echo ", DRY RUN")"
  say ""
  say "Now:   $WEBAPP, Tiedenwerk $LEGACY_VERSION (${LEGACY_REVISION:0:7}), from $(abspath "$DATA_DIR")"
  for b in "${WEB_BINDS[@]}"; do say "       port $(bind_str "$b")"; done
  say "       database $(mb "$DB_KB"), uploaded files $(mb "$FILES_KB")"
  if [[ -n "$PROXY_NET" ]]; then
    say "       Traefik in front: network $PROXY_NET${PROXY_HOST:+, Host $PROXY_HOST}, ${#PROXY_LABELS[@]} labels"
  else
    say "       no reverse proxy found in front (Traefik labels)"
  fi
  [[ -n "$G2_NAME" ]] && say "       cameras: $G2_LEGACY ($(inspect "$G2_LEGACY" '{{.Config.Image}}'))"
  say ""
  if [[ "$mode" == dry-run ]]; then
    say "Dry run: export from the running install, import into a throwaway"
    say "       $AIO_IMAGE with no network and a temporary folder under"
    say "       $ARCHIVE_DIR, check it, then remove all of it. The household"
    say "       keeps running; nothing of the install is changed."
    return
  fi
  say "After: container $AIO_NAME, $AIO_IMAGE ($AIO_VERSION, ${AIO_REVISION:0:7})"
  for b in "${WEB_BINDS[@]}"; do say "       port $(bind_str "$b") (the old one), restart unless-stopped"; done
  say "       data in $AIO_DATA"
  [[ -n "$PROXY_NET" ]] && say "       on $PROXY_NET with the webapp's Traefik labels, pointed at $AIO_NAME:3000"
  [[ -n "$G2_NAME" ]] && say "       go2rtc as $G2_NAME (same image, settings, devices, ports), its config copied to $G2_DIR"
  say "       settings carried over: ${CARRY_NAMES[*]:-none}"
  say "       (the login and push keys travel in the archive, as the import expects)"
  say ""
  say "Steps: 0 create $AIO_NAME out of reach (no network, no port) and wait for it: no downtime"
  say "       1 a checked backup of the database and files into $(backup_dir)"
  say "       2 fence: $([[ -n "$PROXY_NET" ]] && echo "take $WEBAPP off $PROXY_NET, ")stop the scheduler, auto-update and $WEBAPP"
  say "       3 export (a one-off container, as in the dry run) into $ARCHIVE_DIR (readable by you only)"
  say "       4 stop the old stack (docker compose stop: nothing removed)"
  [[ -n "$G2_NAME" ]] && say "       5 start go2rtc as $G2_NAME"
  say "       6-7 import into $AIO_NAME and check every table"
  say "       8 recreate $AIO_NAME on the old port$([[ -n "$PROXY_NET" ]] && echo " and behind Traefik")"
  say "       9 check health and the family$([[ -n "$PROXY_NET" ]] && echo ", also through Traefik")"
  say ""
  say "Down:  from step 2 to step 9, about a minute on a PC (longer on a Pi or slow disks)."
  say "Back:  any failure from step 4 on puts the old stack back by itself."
  say "       Later: ./start.sh move-to-aio --rollback."
}

# --- the dry run ------------------------------------------------------------------

# One-off export: `kinboard export` in a container of the webapp's very own
# image (by id), on the stack's network, with the webapp's volumes, user and
# the settings it was given (those that differ from the image's own: never
# PATH, HOME or the like, which would reach the docker command here). The
# dry run and the move use the same, so the dry run rehearses exactly what
# runs with the household down; it only reads, so the webapp may run too.
# The settings reach Docker by name, their values through this call's
# environment. $1: the archive, $2: its stderr.
export_to() {
  local dest="$1" errf="$2" image net user kv ie env=() imgenv=() args=() skip
  image="$(inspect "$WEBAPP" '{{.Image}}')"
  net="$(networks_of "$DB" | head -n 1)"
  user="$(inspect "$WEBAPP" '{{.Config.User}}')"
  [[ -n "$image" && -n "$net" ]] || { echo "could not read the webapp's image or the stack's network" >"$errf"; return 1; }
  mapfile -t imgenv < <(timeout 30 docker image inspect -f '{{range .Config.Env}}{{.}}{{"\n"}}{{end}}' "$image" 2>/dev/null)
  while IFS= read -r -d '' kv; do
    skip=0
    case "${kv%%=*}" in PATH | HOME | HOSTNAME | TERM | PWD | SHLVL | _ | DOCKER_* | COMPOSE_*) skip=1 ;; esac
    for ie in "${imgenv[@]}"; do [[ "$kv" == "$ie" ]] && skip=1; done
    [[ $skip == 1 ]] || env+=("$kv")
  done < <(timeout 30 docker inspect -f '{{range .Config.Env}}{{.}}{{"\x00"}}{{end}}' "$WEBAPP" 2>/dev/null)
  for kv in "${env[@]}"; do args+=(-e "${kv%%=*}"); done
  [[ -n "$user" ]] && args+=(--user "$user")
  exists "$PROJECT_NAME-move-export" && ours "$PROJECT_NAME-move-export" && dk rm -f "$PROJECT_NAME-move-export" >/dev/null 2>&1
  (
    umask 077
    for kv in "${env[@]}"; do export "${kv?}"; done
    timeout 900 docker run --rm --name "$PROJECT_NAME-move-export" --label "$MOVE_LABEL=export" --network "$net" \
      --volumes-from "$WEBAPP" "${args[@]}" "$image" kinboard export - >"$dest" 2>"$errf"
  )
}

dry_run() {
  local tmp archive c="$AIO_NAME-dryrun" rc out
  { mkdir -p "$ARCHIVE_DIR" && chmod 700 "$ARCHIVE_DIR"; } || die "cannot create $ARCHIVE_DIR"
  tmp="$(mktemp -d "$ARCHIVE_DIR/dry-run.XXXXXX")" || die "cannot create a temporary folder in $ARCHIVE_DIR"
  archive="$tmp/export.tar.gz"
  DRY_TMP="$tmp"; DRY_C="$c"
  trap 'dry_cleanup; drop_lock; exit 130' INT TERM HUP

  step "dry run 1/4: export from $WEBAPP's database (a one-off container of its image, as the move does)"
  local t0=$SECONDS
  export_to "$archive" "$tmp/export.err"
  rc=$?
  grep -E '\[(kinboard|tiedenwerk)\] exported' "$tmp/export.err" | sed 's/^/    /'
  if [[ $rc -ne 0 ]]; then
    err "the export failed (exit $rc):"; sed 's/^/    /' "$tmp/export.err" | tail -n 10 >&2
    dry_cleanup; exit 1
  fi
  say "    $(stat -c %s "$archive") bytes in $((SECONDS - t0)) s"

  step "dry run 2/4: a throwaway $AIO_IMAGE with no network"
  mkdir -p "$tmp/data"
  exists "$c" && ours "$c" && dk rm -f "$c" >/dev/null 2>&1
  local args=(--name "$c" --label "$MOVE_LABEL=dry-run" --network none -v "$tmp/data:/data") kv
  for kv in "${CARRY[@]}"; do args+=(-e "${kv%%=*}"); done
  if ! (for kv in "${CARRY[@]}"; do export "${kv?}"; done; DK_TIMEOUT=60 dk run -d "${args[@]}" "$AIO_IMAGE" >/dev/null); then
    err "could not start the throwaway container."; dry_cleanup; exit 1
  fi
  t0=$SECONDS
  wait_aio "$c" 900 || { dry_cleanup; exit 1; }
  say "    up in $((SECONDS - t0)) s, empty: $(aio_get "$c" /api/setup/status)"

  step "dry run 3/4: import"
  out="$(timeout 1800 docker exec -i "$c" kinboard import - <"$archive" 2>&1)"
  rc=$?
  printf '%s\n' "$out" | grep -E 'imported|leaving out|refus|warning' | sed 's/^/    /'
  if [[ $rc -ne 0 || "$out" != *"every table's count and checksum verified"* ]]; then
    err "the import refused this install's data (exit $rc). Nothing of the household was changed. Its output:"
    printf '%s\n' "$out" | tail -n 20 | sed 's/^/    /' >&2
    dry_cleanup; exit 1
  fi
  # Either name: the image on the other side may be from before the rename.
  local summary; summary="$(printf '%s\n' "$out" | grep -m1 -oE 'imported (Kinboard|Tiedenwerk) .*')"

  step "dry run 4/4: check, then remove everything"
  if ! wait_aio "$c" 300 || ! has_families "$c"; then
    err "after the import the throwaway install did not come back with the family."
    dry_cleanup; exit 1
  fi
  say "    $(aio_get "$c" /api/setup/status)"
  dry_cleanup
  mkdir -p "$STATE_DIR" && chmod 700 "$STATE_DIR"
  {
    echo "revision=$AIO_REVISION"
    echo "version=$AIO_VERSION"
    echo "image=$AIO_IMAGE"
    echo "at=$(date +%s)"
    echo "when=$(date '+%F %T')"
    echo "summary=$summary"
  } >"$DRY_RECORD"
  say ""
  say "Dry run passed: $summary"
  say "The household was not touched. To move: ./start.sh move-to-aio"
}

dry_cleanup() {
  trap - INT TERM HUP
  [[ -n "${DRY_C:-}" ]] && exists "$DRY_C" && ours "$DRY_C" && dk rm -f "$DRY_C" >/dev/null 2>&1
  if [[ -n "${DRY_TMP:-}" ]]; then
    rm -f "$DRY_TMP/export.tar.gz"
    wipe_dir "$DRY_TMP" || warn "could not remove $DRY_TMP; it holds a copy of the data and the keys: delete it (sudo rm -rf '$DRY_TMP')."
  fi
  DRY_C=""; DRY_TMP=""
}

dry_run_ok() {
  [[ -f "$DRY_RECORD" ]] || return 1
  local rev at
  rev="$(sed -n 's/^revision=//p' "$DRY_RECORD")"; at="$(sed -n 's/^at=//p' "$DRY_RECORD")"
  [[ "$rev" == "$AIO_REVISION" && "$at" =~ ^[0-9]+$ ]] && (($(date +%s) - at < DRY_RUN_MAX_AGE))
}

# --- the move ---------------------------------------------------------------------

# Recorded at the start so a resume or a later rollback doesn't depend on
# what the (by then fenced or stopped) old stack looks like.
record_plan() {
  state_set started_at "$(date '+%F %T')" aio_name "$AIO_NAME" aio_data "$AIO_DATA" aio_image "$AIO_IMAGE" \
    aio_version "$AIO_VERSION" aio_revision "$AIO_REVISION" aio_net "$AIO_NET" \
    go2rtc_name "$G2_NAME" go2rtc_dir "$G2_DIR" proxy_net "$PROXY_NET" proxy_host "$PROXY_HOST" \
    archive_dir "$ARCHIVE_DIR" legacy_webapp "$WEBAPP" compose_project "$CPROJ" legacy_version "$LEGACY_VERSION" \
    web_binds "$(printf '%s;' "${WEB_BINDS[@]}")" archive "" backup "" moved_at "" rolled_back_at "" \
    fence_stopped "" proxy_aliases "" proxy_ok_before "" downtime_s ""
}

load_plan() {
  AIO_NAME="$(state_get aio_name)"; AIO_DATA="$(state_get aio_data)"; AIO_IMAGE="$(state_get aio_image)"
  AIO_VERSION="$(state_get aio_version)"; AIO_REVISION="$(state_get aio_revision)"; AIO_NET="$(state_get aio_net)"
  G2_NAME="$(state_get go2rtc_name)"; G2_DIR="$(state_get go2rtc_dir)"
  PROXY_NET="$(state_get proxy_net)"; PROXY_HOST="$(state_get proxy_host)"; ARCHIVE_DIR="$(state_get archive_dir)"
  ARCHIVE="$(state_get archive)"; PHASE="$(state_get phase)"; CPROJ="$(state_get compose_project)"
  local wb; wb="$(state_get web_binds)"; IFS=';' read -ra WEB_BINDS <<<"${wb%;}"
  PROXY_LABELS=()
  if [[ -n "$PROXY_NET" ]]; then
    local kv
    while IFS= read -r -d '' kv; do
      [[ "${kv%%$'\x1f'*}" == traefik.* ]] && PROXY_LABELS+=("${kv%%$'\x1f'*}=${kv#*$'\x1f'}")
    done < <(labels_of "$WEBAPP")
  fi
  read_carried
}

# Step 0: the new container, created and started while the household still
# runs on the old one, so its first start (initdb, every migration: about
# half a minute) is not part of the downtime. Out of reach: 127.0.0.1 on a
# spare port, no proxy labels, not on the proxy's network.
prepare() {
  step "0  $AIO_NAME, out of reach (no network, no port)"
  mkdir -p "$AIO_DATA" || return 1
  { mkdir -p "$ARCHIVE_DIR" && chmod 700 "$ARCHIVE_DIR"; } || return 1
  if ! timeout 30 docker network inspect "$AIO_NET" >/dev/null 2>&1; then
    dk network create --label "$MOVE_LABEL=net" "$AIO_NET" >/dev/null || return 1
    state_set aio_net_created 1
  fi
  if [[ -n "$G2_NAME" ]]; then
    copy_go2rtc_config || return 1
  fi
  exists "$AIO_NAME" && ours "$AIO_NAME" && dk rm -f "$AIO_NAME" >/dev/null 2>&1
  aio_create run -d --network none || return 1
  local t0=$SECONDS
  wait_aio "$AIO_NAME" 900 || return 1
  no_families "$AIO_NAME" || { err "$AIO_NAME is not empty after its first start."; return 1; }
  say "    healthy and empty after $((SECONDS - t0)) s"
  set_phase prepared
}

# go2rtc's mounts: a file or folder from this checkout (go2rtc.yaml) is
# copied into its own folder, so a later `git pull` or retiring the checkout
# doesn't change the cameras; anything else is mounted as it was.
G2_MOUNTS=()
RUN_FILES=()
copy_go2rtc_config() {
  G2_MOUNTS=()
  local type src dst rw name rec target
  mkdir -p "$G2_DIR" || return 1
  while IFS=$'\x1f' read -r -d '' type src dst rw name; do
    [[ -n "$dst" ]] || continue
    if [[ "$type" == bind ]] && inside "$src" "$CHECKOUT_DIR"; then
      target="$G2_DIR/$(basename "$src")"
      if [[ ! -e "$target" ]]; then cp -a "$src" "$target" || return 1; fi
      src="$target"
    elif [[ "$type" == volume ]]; then
      src="$name"
    fi
    rec="$src:$dst"; [[ "$rw" == true ]] || rec="$rec:ro"
    G2_MOUNTS+=("$rec")
  done < <(docker inspect -f '{{range .Mounts}}{{.Type}}{{"\x1f"}}{{.Source}}{{"\x1f"}}{{.Destination}}{{"\x1f"}}{{.RW}}{{"\x1f"}}{{.Name}}{{"\x00"}}{{end}}' "$G2_LEGACY")
  return 0
}

step_backup() {
  step "1  backup"
  local dir stamp helper tmp tables storage_src files on_disk
  dir="$(backup_dir)"; stamp="$(date -u +%Y%m%d-%H%M%S)"
  helper="$(inspect "$DB" '{{.Config.Image}}')"
  { [[ -n "$helper" ]] && running "$DB"; } || { err "$DB is not running: no backup, no move."; return 1; }
  tmp="$ARCHIVE_DIR/pre-move-$stamp.sql"
  RUN_FILES+=("$tmp" "$tmp.err")
  state_set dump_pending "$tmp"
  # To a file and its exit status checked, never piped into gzip: a pipeline
  # reports gzip's status and a failed dump would look like a backup.
  if ! (umask 077; timeout 1800 docker exec "$DB" pg_dumpall -U supabase_admin >"$tmp" 2>"$tmp.err"); then
    err "pg_dumpall failed: $(tail -n 3 "$tmp.err")"; rm -f "$tmp" "$tmp.err"; return 1
  fi
  rm -f "$tmp.err"
  tables="$(grep -cE '^CREATE TABLE' "$tmp" || true)"
  if ! grep -qm1 '^CREATE TABLE public\.families (' "$tmp" || [[ "${tables:-0}" -lt 50 ]]; then
    err "the dump is not a backup of Tiedenwerk (families table missing, or only ${tables:-0} tables)."; rm -f "$tmp"; return 1
  fi
  if ! gzip -c "$tmp" | DK_TIMEOUT=1800 dk run --rm -i --user 0:0 --entrypoint sh -v "$dir":/out "$helper" \
      -c "umask 077; mkdir -p /out && cat > /out/pre-move-$stamp.sql.gz && gzip -t /out/pre-move-$stamp.sql.gz"; then
    err "could not write or check the dump in $dir."; rm -f "$tmp"; return 1
  fi
  rm -f "$tmp"
  say "    $dir/pre-move-$stamp.sql.gz ($tables tables, gzip checked)"
  storage_src="$(inspect "$WEBAPP" '{{range .Mounts}}{{if eq .Destination "/var/lib/storage"}}{{.Source}}{{end}}{{end}}')"
  if [[ -n "$storage_src" ]]; then
    if ! DK_TIMEOUT=3600 dk run --rm --user 0:0 --entrypoint sh -v "$storage_src":/data/storage:ro -v "$dir":/out "$helper" \
        -c "umask 077; tar -czf /out/pre-move-$stamp-storage.tar.gz -C /data storage" >/dev/null 2>&1; then
      err "could not archive the uploaded files."; return 1
    fi
    files="$(DK_TIMEOUT=600 dk run --rm --user 0:0 --entrypoint sh -v "$dir":/out:ro "$helper" -c "tar -tzf /out/pre-move-$stamp-storage.tar.gz | grep -vc '/\$' || true" 2>/dev/null)"
    on_disk="$(DK_TIMEOUT=600 dk run --rm --user 0:0 --entrypoint sh -v "$storage_src":/data/storage:ro "$helper" -c 'find /data/storage -type f | wc -l' 2>/dev/null)"
    if [[ "${files:-0}" -lt "${on_disk:-0}" ]]; then
      err "the files archive holds ${files:-0} file(s), the folder ${on_disk:-?}."; return 1
    fi
    say "    $dir/pre-move-$stamp-storage.tar.gz (${files:-0} file(s), all there)"
  fi
  state_set backup "$dir/pre-move-$stamp.sql.gz"
  set_phase backup
}

# Step 2: nothing may write after the export. Off the proxy's network (the
# screens behind it see their offline state), the scheduler stopped, Diun
# and its webhook (which would run `up -d` behind our back), and the webapp
# itself: the export then runs in a one-off container (step 3).
step_fence() {
  step "2  fence"
  local stopped=() c
  if [[ -n "$PROXY_NET" ]]; then
    state_set proxy_aliases "$(aliases_on "$WEBAPP" "$PROXY_NET")"
    if networks_of "$WEBAPP" | grep -qx "$PROXY_NET"; then
      dk network disconnect "$PROXY_NET" "$WEBAPP" || return 1
    fi
    say "    $WEBAPP off $PROXY_NET"
  fi
  # The webapp last: it serves the LAN directly as well (no proxy there),
  # and the export reads the database after it, so whatever a screen saved
  # up to here is in the archive and nothing can be saved after it. Each one
  # recorded as soon as it is stopped, so an undo starts exactly those again.
  for c in "$CRON" "$PROJECT_NAME-diun" "$PROJECT_NAME-webhook" "$WEBAPP"; do
    if exists "$c" && running "$c"; then
      dk stop -t 30 "$c" >/dev/null || return 1
      stopped+=("$c")
      state_set fence_stopped "${stopped[*]}"
    fi
  done
  say "    stopped: ${stopped[*]:-nothing to stop}"
  state_set fenced_at_epoch "$(date +%s)"
  set_phase fenced
}

unfence() {
  local c aliases a args=()
  if [[ -n "$PROXY_NET" ]] && exists "$WEBAPP" && ! networks_of "$WEBAPP" | grep -qx "$PROXY_NET"; then
    aliases="$(state_get proxy_aliases)"
    for a in $aliases; do [[ "$a" == "$WEBAPP" || "$a" =~ ^[0-9a-f]{12}$ ]] || args+=(--alias "$a"); done
    dk network connect "${args[@]}" "$PROXY_NET" "$WEBAPP" >/dev/null 2>&1 && say "    $WEBAPP back on $PROXY_NET"
  fi
  # In reverse: the webapp before the scheduler, which reads its jobs from
  # the webapp's labels when it starts.
  local list=() i
  read -ra list <<<"$(state_get fence_stopped)"
  for ((i = ${#list[@]} - 1; i >= 0; i--)); do
    c="${list[i]}"
    if dk start "$c" >/dev/null 2>&1; then say "    $c started again"; else warn "$c did not start again"; fi
  done
}

step_export() {
  step "3  export"
  local a rc t0=$SECONDS fams
  # The families the old install has, as count and hash of their ids: what
  # the new one must hold after the import (verify_import). Not secret, and
  # only the hash is kept.
  fams="$(timeout 60 docker exec "$DB" psql -X -U supabase_admin -d postgres -tAc "$FAMILIES_SQL" 2>/dev/null | tr -d '[:space:]')"
  [[ "$fams" =~ ^[0-9]+:[0-9a-f]{32}$ && "${fams%%:*}" -gt 0 ]] || { err "could not read the old install's families ($DB)."; return 1; }
  state_set families "$fams"
  a="$ARCHIVE_DIR/tiedenwerk-export-$(date +%Y%m%d-%H%M%S).tar.gz"
  RUN_FILES+=("$a" "$a.err")
  # The webapp is stopped (the fence): the same one-off export as the dry run.
  state_set archive_pending "$a"
  export_to "$a" "$a.err"
  rc=$?
  grep -E '\[(kinboard|tiedenwerk)\] exported' "$a.err" | sed 's/^/    /'
  if [[ $rc -ne 0 || ! -s "$a" ]]; then
    err "the export failed (exit $rc): $(tail -n 3 "$a.err")"; rm -f "$a" "$a.err"; return 1
  fi
  rm -f "$a.err"
  say "    $a ($(stat -c %s "$a") bytes, mode $(stat -c %a "$a"), $((SECONDS - t0)) s)"
  ARCHIVE="$a"
  state_set archive "$a" archive_sha256 "$(sha256sum "$a" | cut -d' ' -f1)" import_started "" import_done ""
  set_phase exported
}

step_stop() {
  step "4  stop the old stack (nothing is removed)"
  # (The webapp is already stopped: the fence.)
  if ! timeout 300 $COMPOSE -p "$CPROJ" $COMPOSE_FILES stop >>"$LOG" 2>&1; then
    err "docker compose stop failed."; return 1
  fi
  local c left=()
  for c in $($COMPOSE -p "$CPROJ" $COMPOSE_FILES ps -q 2>/dev/null); do running "$c" && left+=("$c"); done
  [[ ${#left[@]} -eq 0 ]] || { err "still running after the stop: ${left[*]}"; return 1; }
  say "    $($COMPOSE -p "$CPROJ" $COMPOSE_FILES ps -a --format '{{.Name}}={{.State}}' 2>/dev/null | tr '\n' ' ')"
  set_phase stopped
}

step_go2rtc() {
  [[ -n "$G2_NAME" ]] || { set_phase go2rtc; return 0; }
  step "5  go2rtc as $G2_NAME"
  exists "$G2_NAME" && ours "$G2_NAME" && dk rm -f "$G2_NAME" >/dev/null 2>&1
  [[ ${#G2_MOUNTS[@]} -gt 0 ]] || copy_go2rtc_config || return 1
  local image args=() kv name b d g imgenv=()
  image="$(inspect "$G2_LEGACY" '{{.Config.Image}}')"
  mapfile -t imgenv < <(docker image inspect -f '{{range .Config.Env}}{{.}}{{"\n"}}{{end}}' "$image" 2>/dev/null)
  local env=()
  while IFS= read -r -d '' kv; do
    local skip=0 ie
    for ie in "${imgenv[@]}"; do [[ "$kv" == "$ie" ]] && skip=1; done
    [[ $skip == 1 ]] || env+=("$kv")
  done < <(docker inspect -f '{{range .Config.Env}}{{.}}{{"\x00"}}{{end}}' "$G2_LEGACY")
  # `go2rtc` as well as its own name: the old stack's webapp reached it as
  # http://go2rtc:1984, and a camera saved in Settings as rtsp://go2rtc:8554/…
  # keeps working.
  args=(--name "$G2_NAME" --label "$MOVE_LABEL=go2rtc" --restart unless-stopped --network "$AIO_NET" --network-alias go2rtc)
  for kv in "${env[@]}"; do args+=(-e "${kv%%=*}"); done
  local cp ip hp
  while read -r cp ip hp; do
    [[ -n "$hp" ]] || { hp="$ip"; ip=""; }
    [[ -n "$hp" ]] && args+=(-p "$(publish_arg "$ip" "$hp" "$cp")")
  done < <(all_bindings "$G2_LEGACY")
  while IFS= read -r d; do [[ -n "$d" ]] && args+=(--device "$d"); done < <(docker inspect -f '{{range .HostConfig.Devices}}{{.PathOnHost}}:{{.PathInContainer}}:{{.CgroupPermissions}}{{"\n"}}{{end}}' "$G2_LEGACY")
  while IFS= read -r g; do [[ -n "$g" ]] && args+=(--group-add "$g"); done < <(docker inspect -f '{{range .HostConfig.GroupAdd}}{{.}}{{"\n"}}{{end}}' "$G2_LEGACY")
  for b in "${G2_MOUNTS[@]}"; do args+=(-v "$b"); done
  if ! (for kv in "${env[@]}"; do export "${kv?}"; done; DK_TIMEOUT=60 dk run -d "${args[@]}" "$image" >/dev/null); then
    err "go2rtc did not start."; return 1
  fi
  sleep 2
  if ! running "$G2_NAME"; then
    err "$G2_NAME stopped. Its last log lines:"
    timeout 30 docker logs --tail 5 "$G2_NAME" 2>&1 | redact | sed 's/^/    /' >&2
    return 1
  fi
  say "    running on $AIO_NET ($(timeout 30 docker logs "$G2_NAME" 2>&1 | grep -oE '\[api\] listen addr=[^ ]*' | head -n1))"
  set_phase go2rtc
}

step_aio() {
  step "6  $AIO_NAME, still out of reach"
  if ! exists "$AIO_NAME"; then
    aio_create run -d --network none || return 1
  elif ! running "$AIO_NAME"; then
    dk start "$AIO_NAME" >/dev/null || return 1
  fi
  wait_aio "$AIO_NAME" 900 || return 1
  say "    ready: $(aio_get "$AIO_NAME" /api/setup/status)"
  set_phase aio
}

FAMILIES_SQL="SELECT count(*) || ':' || md5(coalesce(string_agg(id::text, ',' ORDER BY id), '')) FROM public.families"

# Tables the app writes to by itself as soon as it runs (heartbeats, the
# notification and attention runs, the import's own nonce): the new install
# may hold more rows there than the archive, never fewer.
APP_WRITTEN_RE='^public\.(system_heartbeats|instance_settings|scheduled_notifications|notification_logs|attention_items|domain_events) '

# Did the import really bring the old install over? Checked against two things
# recorded before the import, never against what the new install reports
# about itself (/api/setup/status says true when it can't ask the database):
#   - the old install's families, count and ids (step 3, from its database);
#   - every table's row count in the archive's manifest (the archive this
#     move wrote, its checksum recorded in step 3), against a count in the
#     new database: the same for every table, at least as many for those the
#     app writes to by itself. A table the import leaves out (an old
#     install's public.schema_migrations) is not in the new database.
verify_import() {
  local c="$AIO_NAME" fams want have bad
  [[ "$(sha256sum "$ARCHIVE" 2>/dev/null | cut -d' ' -f1)" == "$(state_get archive_sha256)" ]] \
    || { err "the archive $ARCHIVE is not the one this move exported."; return 1; }
  has_families "$c" || { err "$c reports no family, or its database doesn't answer."; return 1; }
  fams="$(timeout 60 docker exec "$c" psql -X -U supabase_admin -d postgres -tAc "$FAMILIES_SQL" 2>/dev/null | tr -d '[:space:]')"
  if [[ "$fams" != "$(state_get families)" ]]; then
    err "$c holds other families than the old install (${fams%%:*} there, $(state_get families | cut -d: -f1) before the move)."
    return 1
  fi
  # shellcheck disable=SC2016 # JavaScript, not shell
  want="$(tar -xzOf "$ARCHIVE" manifest.json 2>/dev/null | timeout 60 docker exec -i "$c" node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      for (const t of JSON.parse(s).tables) console.log(`${t.schema}.${t.table} ${t.rows}`);
    });' 2>/dev/null)"
  have="$(timeout 120 docker exec "$c" psql -X -U supabase_admin -d postgres -tA -c "
    SELECT format('%s.%s', n.nspname, c.relname) || ' ' ||
           (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND n.nspname IN ('public', 'tiedenwerk', 'kinboard')" 2>/dev/null)"
  [[ -n "$want" && -n "$have" ]] || { err "could not compare $c's tables with the archive."; return 1; }
  bad="$(awk -v re="$APP_WRITTEN_RE" '
    NR == FNR { have[$1] = $2; next }
    !($1 in have) { if ($1 != "public.schema_migrations") print $1 " missing"; next }
    ($0 ~ re) ? (have[$1] + 0 < $2 + 0) : (have[$1] + 0 != $2 + 0) { print $1 " " have[$1] " rows, the archive " $2 }
  ' <(printf '%s\n' "$have") <(printf '%s\n' "$want") | head -n 5)"
  if [[ -n "$bad" ]]; then
    err "$c's tables don't match the archive:"; printf '    %s\n' "$bad" >&2
    return 1
  fi
  say "    verified: $(printf '%s\n' "$want" | wc -l) tables against the archive, ${fams%%:*} famil$([[ "${fams%%:*}" == 1 ]] && echo y || echo ies) as on the old install"
}

step_import() {
  step "7  import"
  [[ -s "$ARCHIVE" ]] || { err "the archive $ARCHIVE is missing."; return 1; }
  local sha; sha="$(sha256sum "$ARCHIVE" | cut -d' ' -f1)"
  if [[ "${RESUMING:-0}" == 1 && "$(state_get import_started)" == "$sha" ]] && has_families "$AIO_NAME"; then
    # Resumed after an import of this very archive was started: done only if
    # it holds what the archive holds.
    say "    an earlier run started importing this archive; checking what arrived"
    verify_import || { err "what is in $AIO_NAME is not this archive's data."; return 1; }
    state_set import_done 1
    set_phase imported
    return 0
  fi
  # Anything else must be empty: a family in it now did not come from this
  # move, and importing would be refused, or worse, skipped.
  if ! no_families "$AIO_NAME"; then
    err "$AIO_NAME is not an empty install before the import (a family in it, or its database not answering). It did not come from this move."
    return 1
  fi
  local out rc t0=$SECONDS
  state_set import_started "$sha" import_done ""
  out="$(timeout 1800 docker exec -i "$AIO_NAME" kinboard import - <"$ARCHIVE" 2>&1)"
  rc=$?
  printf '%s\n' "$out" | grep -E 'imported|leaving out|refus|warning' | sed 's/^/    /'
  if [[ $rc -ne 0 || "$out" != *"every table's count and checksum verified"* ]]; then
    err "the import failed (exit $rc):"; printf '%s\n' "$out" | tail -n 15 | sed 's/^/    /' >&2
    return 1
  fi
  wait_aio "$AIO_NAME" 300 || return 1
  verify_import || return 1
  state_set import_done 1
  say "    imported and back in $((SECONDS - t0)) s"
  set_phase imported
}

# Step 8: the same container on the same data, now with the old address.
step_final() {
  step "8  $AIO_NAME on the old address"
  local b args=(--restart unless-stopped --network "$AIO_NET") l
  for b in "${WEB_BINDS[@]}"; do args+=(-p "$(publish_arg "${b% *}" "${b##* }" 3000/tcp)"); done
  while IFS= read -r l; do [[ -n "$l" ]] && args+=(--label "$l"); done < <(translated_labels)
  if exists "$AIO_NAME"; then
    ours "$AIO_NAME" || { err "$AIO_NAME is not a container this move created; leaving it alone."; return 1; }
    dk stop -t 60 "$AIO_NAME" >/dev/null 2>&1
    dk rm "$AIO_NAME" >/dev/null || return 1
  fi
  aio_create create "${args[@]}" || return 1
  if [[ -n "$PROXY_NET" ]]; then
    dk network connect "$PROXY_NET" "$AIO_NAME" || return 1
  fi
  dk start "$AIO_NAME" >/dev/null || return 1
  local t0=$SECONDS
  wait_aio "$AIO_NAME" 600 || return 1
  say "    up in $((SECONDS - t0)) s"
  set_phase final
}

local_url() {
  local b="${WEB_BINDS[0]}" ip host
  ip="${b% *}"
  case "$ip" in "" | 0.0.0.0 | ::) host=127.0.0.1 ;; *:*) host="[$ip]" ;; *) host="$ip" ;; esac
  echo "http://$host:${b##* }"
}

step_check() {
  step "9  checks"
  local url; url="$(local_url)"
  wait_url "$url/api/health" 120 || { err "$url/api/health does not report the database."; return 1; }
  say "    $url/api/health: $(curl -s -m 5 "$url/api/health")"
  local fam; fam="$(curl -s -m 5 "$url/api/setup/status")"
  [[ "$fam" == *'"hasFamilies":true'* ]] || { err "$url/api/setup/status: $fam"; return 1; }
  say "    $url/api/setup/status: $fam"
  if [[ -n "$PROXY_NET" ]]; then
    if [[ "$(state_get proxy_ok_before)" == 1 ]]; then
      # Traefik routes to a container with a health check only once Docker
      # has seen it healthy, at its first probe after the start.
      local end=$((SECONDS + 120)) body=""
      while ((SECONDS < end)); do
        body="$(via_proxy /api/setup/status)"
        [[ "$body" == *'"hasFamilies":true'* ]] && break
        sleep 2
      done
      [[ "$body" == *'"hasFamilies":true'* ]] || { err "through Traefik ($PROXY_HOST) the family is not there: ${body:-no answer}"; return 1; }
      say "    through Traefik, $PROXY_HOST: $body"
    else
      say "    through Traefik: not checked (it couldn't be reached from here before the move either); open https://$PROXY_HOST yourself"
    fi
  fi
  set_phase "done"
}

# --- the way back -----------------------------------------------------------------

# Puts the old stack back: the new containers stopped and removed (their
# folders kept where they hold data), `compose up -d`, the proxy network
# reconnected, health checked. $1: why.
rollback() {
  ROLLING_BACK=1
  trap '' INT TERM HUP
  step "ROLLBACK: $1"
  local ok=1 n; n="$(phase_no "${PHASE:-}")"
  if [[ -n "$G2_NAME" ]] && exists "$G2_NAME" && ours "$G2_NAME"; then
    dk rm -f "$G2_NAME" >/dev/null 2>&1 && say "    $G2_NAME removed"
  fi
  if exists "$AIO_NAME" && ours "$AIO_NAME"; then
    dk stop -t 60 "$AIO_NAME" >/dev/null 2>&1
    dk rm -f "$AIO_NAME" >/dev/null 2>&1 && say "    $AIO_NAME stopped and removed"
  fi
  if exists "$AIO_NAME"; then ok=0; err "$AIO_NAME is still there."; fi
  # The new folder: kept aside once an import may have put the family in
  # it (it may hold what was saved since); otherwise it holds an empty
  # install and goes.
  if [[ -d "$AIO_DATA" && -n "$(ls -A "$AIO_DATA" 2>/dev/null)" ]]; then
    if [[ "${ALWAYS_KEEP:-0}" == 1 || "$n" -ge "$(phase_no aio)" || -n "$(state_get import_started)" ]]; then
      local aside; aside="$AIO_DATA.rolled-back-$(date +%Y%m%d-%H%M%S)"
      if mv "$AIO_DATA" "$aside"; then
        say "    the new install's folder kept as $aside"; state_set kept_aside "$aside"
      else
        warn "could not rename $AIO_DATA (a mount point?); it is left as it is. Empty it before moving again."
      fi
    else
      wipe_dir "$AIO_DATA" && say "    the empty new install's folder removed"
    fi
  fi
  # go2rtc's copied config: set aside too (it may have been edited since),
  # so a later move starts from an empty folder again.
  if [[ -n "$G2_DIR" && -d "$G2_DIR" && -n "$(ls -A "$G2_DIR" 2>/dev/null)" ]]; then
    local g2aside; g2aside="$G2_DIR.rolled-back-$(date +%Y%m%d-%H%M%S)"
    if mv "$G2_DIR" "$g2aside"; then say "    go2rtc's folder kept as $g2aside"; else warn "could not rename $G2_DIR; empty it before moving again."; fi
  fi
  if [[ "$n" -ge "$(phase_no stopped)" || "${FORCE_UP:-0}" == 1 || "${STEP_STOP_STARTED:-0}" == 1 ]]; then
    say "    docker compose up -d"
    if ! timeout 300 $COMPOSE -p "$CPROJ" $COMPOSE_FILES up -d >>"$LOG" 2>&1; then
      ok=0; err "docker compose up -d failed; see $LOG"
    fi
  fi
  unfence
  if [[ "$(state_get aio_net_created)" == 1 ]] && timeout 30 docker network inspect "$AIO_NET" >/dev/null 2>&1; then
    dk network rm "$AIO_NET" >/dev/null 2>&1
  fi
  local url; url="$(local_url)"
  if wait_url "$url/api/health" 180; then
    say "    $WEBAPP answers at $url: $(curl -s -m 5 "$url/api/health")"
    if [[ -n "$PROXY_NET" && "$(state_get proxy_ok_before)" == 1 ]]; then
      local end=$((SECONDS + 60)) body=""
      while ((SECONDS < end)); do body="$(via_proxy /api/health)"; [[ "$body" == *'"db":true'* ]] && break; sleep 2; done
      if [[ "$body" == *'"db":true'* ]]; then say "    and through Traefik ($PROXY_HOST)"; else ok=0; err "Traefik ($PROXY_HOST) does not reach $WEBAPP: ${body:-no answer}"; fi
    fi
  else
    ok=0; err "$WEBAPP does not answer at $url."
  fi
  if [[ $ok == 1 ]]; then
    state_set rolled_back_at "$(date '+%F %T')"
    set_phase rolled-back
    say ""
    say "The old install is back and running, with its data as it was at the export."
  else
    set_phase rollback-failed
    say ""
    err "the rollback did not finish. To put the old install back by hand:"
    say "         docker rm -f $AIO_NAME ${G2_NAME}"
    say "         cd $SCRIPT_DIR && docker compose -p $CPROJ $COMPOSE_FILES up -d"
    [[ -n "$PROXY_NET" ]] && say "         docker network connect $PROXY_NET $WEBAPP"
    say "       Nothing of the old install was deleted: its database and files are where they were."
  fi
  show_containers
  [[ -n "${ARCHIVE:-}" && -f "$ARCHIVE" ]] && say "The export is still in $ARCHIVE (it holds the keys: delete it when you no longer need it)."
  drop_lock
  [[ $ok == 1 ]]
}

show_containers() {
  say ""
  say "Containers now:"
  local c
  for c in $($COMPOSE -p "$CPROJ" $COMPOSE_FILES ps -aq 2>/dev/null) "$AIO_NAME" ${G2_NAME:+"$G2_NAME"}; do
    exists "$c" || continue
    say "    $(inspect "$c" '{{.Name}}' | sed 's#^/##'): $(inspect "$c" '{{.State.Status}}{{if .State.Health}} ({{.State.Health.Status}}){{end}}')"
  done
}

# Failure or a signal during the move. Before the stop: undo the fence and
# remove what step 0 created. From the stop on: the full rollback.
on_failure() {
  local why="$1" n
  [[ "${ROLLING_BACK:-0}" == 1 ]] && return 1
  n="$(phase_no "${PHASE:-}")"
  if [[ "$n" -ge "$(phase_no exported)" && "${STEP_STOP_STARTED:-0}" == 1 ]] || [[ "$n" -ge "$(phase_no stopped)" ]]; then
    rollback "$why"
    exit 1
  fi
  ROLLING_BACK=1
  trap '' INT TERM HUP
  step "stopping: $why"
  unfence
  if exists "$AIO_NAME" && ours "$AIO_NAME"; then dk rm -f "$AIO_NAME" >/dev/null 2>&1; fi
  [[ -n "$G2_NAME" ]] && exists "$G2_NAME" && ours "$G2_NAME" && dk rm -f "$G2_NAME" >/dev/null 2>&1
  wipe_dir "$AIO_DATA" >/dev/null 2>&1
  [[ -n "$G2_DIR" ]] && rm -rf "$G2_DIR"
  [[ -n "${ARCHIVE:-}" ]] && rm -f "$ARCHIVE"
  # This run's own half-written files (a dump or an export cut off by a
  # signal): they hold the data and the keys.
  local f
  for f in "${RUN_FILES[@]}" "$(state_get dump_pending)" "$(state_get dump_pending).err" \
      "$(state_get archive_pending)" "$(state_get archive_pending).err"; do
    [[ -n "$f" && "$f" == "$ARCHIVE_DIR"/* ]] && rm -f "$f"
  done
  exists "$PROJECT_NAME-move-export" && ours "$PROJECT_NAME-move-export" && dk rm -f "$PROJECT_NAME-move-export" >/dev/null 2>&1
  if [[ "$(state_get aio_net_created)" == 1 ]]; then dk network rm "$AIO_NET" >/dev/null 2>&1; fi
  # The fence stopped the webapp: it must answer again before this counts
  # as undone.
  local url ok=1 body=""; url="$(local_url)"
  if [[ -n "$(state_get fence_stopped)" ]]; then
    if wait_url "$url/api/health" 180; then
      say "    $WEBAPP answers at $url"
      if [[ -n "$PROXY_NET" && "$(state_get proxy_ok_before)" == 1 ]]; then
        local end=$((SECONDS + 120))
        while ((SECONDS < end)); do body="$(via_proxy /api/health)"; [[ "$body" == *'"db":true'* ]] && break; sleep 2; done
        if [[ "$body" == *'"db":true'* ]]; then say "    and through Traefik ($PROXY_HOST)"; else ok=0; err "Traefik ($PROXY_HOST) does not reach $WEBAPP: ${body:-no answer}"; fi
      fi
    else
      ok=0; err "$WEBAPP does not answer at $url."
    fi
  fi
  if [[ $ok != 1 ]]; then
    set_phase rollback-failed
    err "the old install did not come back by itself. To start it: cd $SCRIPT_DIR && docker compose -p $CPROJ $COMPOSE_FILES up -d${PROXY_NET:+, then docker network connect $PROXY_NET $WEBAPP}"
    show_containers; drop_lock; exit 1
  fi
  set_phase aborted
  say "The old install runs again, as it was; what this run created is removed."
  show_containers
  drop_lock
  exit 1
}

run_steps() {
  local s
  trap 'on_failure "interrupted"' INT TERM HUP
  for s in backup fence export stop go2rtc aio import final check; do
    case "$s" in
      backup) [[ "$(phase_no "$PHASE")" -lt "$(phase_no backup)" ]] || continue; step_backup || on_failure "the backup failed" ;;
      fence) [[ "$(phase_no "$PHASE")" -lt "$(phase_no fenced)" ]] || continue; step_fence || on_failure "the fence failed" ;;
      export) [[ "$(phase_no "$PHASE")" -lt "$(phase_no exported)" ]] || continue; step_export || on_failure "the export failed" ;;
      stop) [[ "$(phase_no "$PHASE")" -lt "$(phase_no stopped)" ]] || continue; STEP_STOP_STARTED=1; step_stop || on_failure "the old stack did not stop" ;;
      go2rtc) [[ "$(phase_no "$PHASE")" -lt "$(phase_no go2rtc)" ]] || continue; step_go2rtc || on_failure "go2rtc did not start" ;;
      aio) [[ "$(phase_no "$PHASE")" -lt "$(phase_no aio)" ]] || continue; step_aio || on_failure "$AIO_NAME did not come up" ;;
      import) [[ "$(phase_no "$PHASE")" -lt "$(phase_no imported)" ]] || continue; step_import || on_failure "the import failed" ;;
      final) [[ "$(phase_no "$PHASE")" -lt "$(phase_no final)" ]] || continue; step_final || on_failure "$AIO_NAME did not come up on the old address" ;;
      check) [[ "$(phase_no "$PHASE")" -lt "$(phase_no "done")" ]] || continue; step_check || on_failure "the checks failed" ;;
    esac
  done
  trap - INT TERM HUP
}

after_move() {
  local fenced_at down
  fenced_at="$(state_get fenced_at_epoch)"
  if [[ "$fenced_at" =~ ^[0-9]+$ ]]; then
    down=$(($(date +%s) - fenced_at))
    state_set downtime_s "$down"
  fi
  state_set moved_at "$(date '+%F %T')"
  drop_lock
  say ""
  say "Moved. Tiedenwerk runs as $AIO_NAME ($AIO_IMAGE) at $(local_url)${PROXY_HOST:+ and https://$PROXY_HOST}."
  [[ -n "${down:-}" ]] && say "The screens were without Tiedenwerk for about $down s (fence to checks)."
  say ""
  say "What now:"
  say "  - Screens stay signed in (same host name or address). Check one."
  say "  - The export $ARCHIVE holds every family's data and the keys that sign their logins."
  say "  - The old stack is stopped, not removed: it is the way back"
  say "      ./start.sh move-to-aio --rollback   (what was saved on $AIO_NAME since is NOT carried back)"
  say "    and ./start.sh up refuses to start it while $AIO_NAME runs. After a week or so, retire it:"
  say "      cd $SCRIPT_DIR && docker compose -p $CPROJ $COMPOSE_FILES down     (no -v)"
  say "    then delete its data folder ($(abspath "$DATA_DIR")) when you are sure."
  say "  - Backups: switch on the scheduled backups in Settings (Backups), or see the wiki: All-in-one, Backups."
  # The old names on purpose, until 2.0: they work in every updater image,
  # and one under a tag from before the rename knows no other.
  say "  - Automatic updates (optional), a second small container:"
  say "      docker run -d --name $AIO_NAME-updater --restart unless-stopped \\"
  say "        -v /var/run/docker.sock:/var/run/docker.sock -v $AIO_NAME-updater:/kinboard \\"
  say "        -e KINBOARD_UPDATER=1 -e KINBOARD_AIO_CONTAINER=$AIO_NAME \\"
  say "        --entrypoint kinboard-updater $UPDATER_PUBLISHED:${AIO_IMAGE##*:}"
  [[ -n "$G2_NAME" ]] && say "  - Cameras: go2rtc runs as $G2_NAME with its config in $G2_DIR; check the camera page."
  say ""
  if [[ -f "$ARCHIVE" ]]; then
    if [[ "${YES:-0}" != 1 && -t 0 ]]; then
      local a=""
      read -r -p "Delete the export $ARCHIVE now? [yes/no] " a
      if [[ "$a" == yes || "$a" == y ]]; then rm -f "$ARCHIVE" && say "Deleted." && state_set archive ""; return; fi
    fi
    say "Delete the export once you are happy:  rm '$ARCHIVE'"
  fi
}

# --- status -------------------------------------------------------------------------

status() {
  if [[ ! -f "$STATE" ]]; then
    say "No move recorded here."
    if [[ -f "$DRY_RECORD" ]]; then say "Last dry run: $(sed -n 's/^when=//p' "$DRY_RECORD"), $(sed -n 's/^summary=//p' "$DRY_RECORD")"; fi
    return 0
  fi
  load_plan
  local phase; phase="$(state_get phase)"
  say "Move to the all-in-one image ($STATE):"
  say "  state:       $phase (since $(state_get phase_at))"
  case "$phase" in
    "done") say "  moved:       $(state_get moved_at), downtime about $(state_get downtime_s) s" ;;
    rolled-back) say "  rolled back: $(state_get rolled_back_at)" ;;
    aborted) say "  undone before the old stack was stopped: it runs as before; nothing to do" ;;
    rollback-failed) say "  the rollback did not finish: ./start.sh move-to-aio --rollback tries again" ;;
    *)
      if in_progress "$phase"; then
        local pid; pid="$(cat "$LOCK/pid" 2>/dev/null || true)"
        if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then say "  running now (process $pid)"
        else say "  INTERRUPTED. ./start.sh move-to-aio --resume finishes it, --rollback goes back."; fi
      fi
      ;;
  esac
  say "  new:         $AIO_NAME ($AIO_IMAGE), data $AIO_DATA"
  [[ -n "$G2_NAME" ]] && say "  go2rtc:      $G2_NAME, config $G2_DIR"
  [[ -n "$PROXY_NET" ]] && say "  proxy:       Traefik on $PROXY_NET${PROXY_HOST:+, $PROXY_HOST}"
  local a; a="$(state_get archive)"; [[ -n "$a" && -f "$a" ]] && say "  export:      $a (still there: delete it when you're done)"
  local k; k="$(state_get backup)"; [[ -n "$k" ]] && say "  backup:      $k"
  k="$(state_get kept_aside)"; [[ -n "$k" && -d "$k" ]] && say "  kept aside:  $k"
  [[ -f "$DRY_RECORD" ]] && say "  dry run:     $(sed -n 's/^when=//p' "$DRY_RECORD") ($(sed -n 's/^version=//p' "$DRY_RECORD"))"
  show_containers
}

# --- main ---------------------------------------------------------------------------

OPT_DRY=0; OPT_SKIP_DRY=0; OPT_STATUS=0; OPT_ROLLBACK=0; OPT_RESUME=0; YES=0
OPT_DATA=""; OPT_NAME=""; OPT_IMAGE=""; OPT_ARCHIVE_DIR=""; OPT_NO_GO2RTC=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) OPT_DRY=1 ;;
    --yes | -y) YES=1 ;;
    --skip-dry-run) OPT_SKIP_DRY=1 ;;
    --status) OPT_STATUS=1 ;;
    --rollback) OPT_ROLLBACK=1 ;;
    --resume) OPT_RESUME=1 ;;
    --no-go2rtc) OPT_NO_GO2RTC=1 ;;
    --data | --name | --image | --archive-dir)
      [[ $# -ge 2 && -n "$2" ]] || { err "$1 needs a value."; exit 2; }
      case "$1" in
        --data) OPT_DATA="$2" ;; --name) OPT_NAME="$2" ;; --image) OPT_IMAGE="$2" ;;
        --archive-dir) OPT_ARCHIVE_DIR="$2" ;;
      esac
      shift ;;
    --data=* | --name=* | --image=* | --archive-dir=*)
      v="${1#*=}"
      case "$1" in
        --data=*) OPT_DATA="$v" ;; --name=*) OPT_NAME="$v" ;; --image=*) OPT_IMAGE="$v" ;;
        --archive-dir=*) OPT_ARCHIVE_DIR="$v" ;;
      esac ;;
    -h | --help) usage; exit 0 ;;
    *) err "unknown option: $1"; usage >&2; exit 2 ;;
  esac
  shift
done

if [[ $OPT_STATUS == 1 ]]; then status; exit 0; fi

PHASE="$(state_get phase)"

if [[ $OPT_ROLLBACK == 1 ]]; then
  [[ -f "$STATE" ]] || die "no move recorded here; nothing to roll back."
  case "$PHASE" in
    rolled-back | aborted) say "The move was already undone ($PHASE, $(state_get phase_at)). Nothing to do."; exit 0 ;;
  esac
  take_lock
  load_plan
  timeout 20 docker info >/dev/null 2>&1 || die "Docker does not answer here."
  say "This stops $AIO_NAME${G2_NAME:+ and $G2_NAME} and starts the old stack again."
  if [[ "$PHASE" == "done" || "$(phase_no "$PHASE")" -ge "$(phase_no aio)" ]]; then
    say ""
    say "WARNING: anything saved on $AIO_NAME since the move ($(state_get moved_at)) is NOT in the old"
    say "stack, which comes back as it was at the export. $AIO_NAME's folder is kept (renamed), so"
    say "nothing is deleted; to carry newer data back, export it from there instead (wiki: All-in-one,"
    say "\"Back, from the all-in-one image to a fresh compose install\")."
  fi
  confirm "Go back to the old stack?" || { drop_lock; exit 1; }
  ALWAYS_KEEP=1 FORCE_UP=1 rollback "asked for (--rollback)"
  exit $?
fi

if in_progress "$PHASE"; then
  pid="$(cat "$LOCK/pid" 2>/dev/null || true)"
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    die "a move is running right now (process $pid). ./start.sh move-to-aio --status shows where."
  fi
  if [[ $OPT_RESUME != 1 ]]; then
    say "A move was interrupted at step: $PHASE ($(state_get phase_at))."
    status
    say ""
    if [[ "$YES" != 1 && -t 0 ]]; then
      read -r -p "Resume it (r), roll back to the old stack (b), or leave it (anything else)? " a
      case "$a" in
        r | resume) OPT_RESUME=1 ;;
        b | back | rollback) exec bash "$0" --rollback --yes ;;
        *) exit 1 ;;
      esac
    else
      say "Run ./start.sh move-to-aio --resume to finish it, or --rollback to go back to the old stack."
      exit 1
    fi
  fi
  take_lock
  load_plan
  timeout 20 docker info >/dev/null 2>&1 || die "Docker does not answer here."
  n="$(phase_no "$PHASE")"
  if [[ "$n" -lt "$(phase_no fenced)" ]] || { [[ "$n" -lt "$(phase_no stopped)" ]] && running "$WEBAPP"; }; then
    # Interrupted before the fence held (or the webapp was started again
    # since, and may have taken writes): the old stack is the household's.
    # Undo what this move did and start over, rather than go on.
    say "The old stack was not stopped for good. Undoing the fence and cleaning up; then run the move again."
    on_failure "resumed before the stop"
  fi
  if [[ "$n" -ge "$(phase_no stopped)" ]] && { running "$WEBAPP" || running "$DB"; }; then
    # Someone (a `docker compose up`, a restart policy) started the old stack
    # after the stop: what it took since is not in the archive.
    die "the old stack runs again ($WEBAPP or $DB) since this move stopped it, so it may hold changes the export doesn't. Don't resume: go back with ./start.sh move-to-aio --rollback, then move again."
  fi
  [[ -n "$G2_NAME" ]] && copy_go2rtc_config
  say "Resuming after: $PHASE"
  RESUMING=1
  if [[ "$(phase_no "$PHASE")" -ge "$(phase_no aio)" && "$(phase_no "$PHASE")" -lt "$(phase_no imported)" ]] && exists "$AIO_NAME"; then
    # An import cut off in the middle is undone by the container's next start.
    dk restart -t 60 "$AIO_NAME" >/dev/null 2>&1
    PHASE=go2rtc
  fi
  run_steps
  after_move
  exit 0
fi

if [[ "$PHASE" == rollback-failed ]]; then
  die "the last rollback did not finish. Run ./start.sh move-to-aio --rollback again (--status shows where things are)."
fi

if [[ "$PHASE" == "done" ]]; then
  load_plan
  say "This install already moved to $AIO_NAME ($(state_get moved_at))."
  say "./start.sh move-to-aio --status shows where things are; --rollback goes back."
  exit 0
fi

MODE=move
if [[ $OPT_DRY == 1 ]]; then MODE=dry-run; fi
preflight "$MODE"
if [[ $MODE == move ]] && ! dry_run_ok && [[ $OPT_SKIP_DRY != 1 ]]; then
  if [[ -f "$DRY_RECORD" ]]; then
    say "The last dry run ($(sed -n 's/^when=//p' "$DRY_RECORD"), $(sed -n 's/^version=//p' "$DRY_RECORD")) is older than 24 hours or for another build."
  else
    say "No dry run yet."
  fi
  say "A dry run imports this install's data into a throwaway container first, without downtime."
  MODE=dry-run
  if [[ $YES == 1 ]]; then
    err "the move needs a dry run of $AIO_VERSION (${AIO_REVISION:0:7}) from the last 24 hours. Run ./start.sh move-to-aio --dry-run first (or, knowing why, --skip-dry-run)."
    exit 1
  fi
fi
print_plan "$MODE"
say ""
if [[ $MODE == dry-run ]]; then
  confirm "Run the dry run now?" || exit 1
  take_lock
  dry_run
  drop_lock
  exit 0
fi

confirm "Move now? The screens will be without Tiedenwerk for about a minute." || exit 1
take_lock
rm -f "$STATE"
record_plan
state_set phase_at "$(date '+%F %T')"
PHASE=""
# Can Traefik be reached from here? Then step 9 must reach it again after the move.
if [[ -n "$PROXY_NET" ]]; then
  [[ "$(via_proxy /api/setup/status)" == *'"hasFamilies":true'* ]] && state_set proxy_ok_before 1
fi
trap 'on_failure "interrupted"' INT TERM HUP
set_phase starting
prepare || on_failure "$AIO_NAME did not start out of reach"
run_steps
after_move
