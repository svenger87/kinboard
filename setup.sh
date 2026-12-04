#!/usr/bin/env bash
# Tiedenwerk — first-run bootstrap.
#
# Generates random secrets, populates webapp/docker/.env from .env.example,
# generates VAPID push notification keys, and walks you through optional
# integration keys (OpenWeatherMap, Google Calendar, etc.).
#
# Idempotent: re-running won't overwrite existing values. Already-set keys
# show "already set, skipping" and are left alone.
#
# Flags:
#   --url <URL>         the address you'll open Tiedenwerk at, e.g.
#                       https://tiedenwerk.example.com or http://192.168.1.50:3001.
#                       Optional: every device reaches the API at the address it
#                       opened Tiedenwerk from, so this is only used for links
#                       handed to other apps. Also settable via TIEDENWERK_URL
#                       (the old name KINBOARD_URL works until 2.0).
#   --api-url <URL>     accepted and ignored since 1.15: the API is always on
#                       the address Tiedenwerk was opened from.
#   --force, -f         regenerate everything from scratch (re-prompts for keys).
#                       New passwords too: an existing database refuses them,
#                       so it stops when there is one, unless --new-passwords
#   --new-passwords     make a new .env (or --force) beside an existing database
#                       anyway; the database then needs the new password, see
#                       the wiki's Troubleshooting
#   --non-interactive   never prompt; useful for CI / Docker entrypoint use
#   --advanced          also prompt for the go2rtc example cameras
#   --help, -h          show this help

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOCKER_ENV_EXAMPLE="$REPO_ROOT/webapp/docker/.env.example"
DOCKER_ENV="$REPO_ROOT/webapp/docker/.env"
WEBAPP_ENV_EXAMPLE="$REPO_ROOT/webapp/.env.example"
WEBAPP_ENV="$REPO_ROOT/webapp/.env.local"

force=0
new_passwords=0
non_interactive=0
advanced=0
cli_url="${TIEDENWERK_URL:-${KINBOARD_URL:-}}"
if [[ -z "${TIEDENWERK_URL:-}" && -n "${KINBOARD_URL:-}" ]]; then
  echo "note: KINBOARD_URL is the old name for TIEDENWERK_URL; it keeps working until 2.0." >&2
fi
while [[ $# -gt 0 ]]; do
  case "$1" in
    --force|-f) force=1 ;;
    --new-passwords) new_passwords=1 ;;
    --non-interactive) non_interactive=1 ;;
    --advanced) advanced=1 ;;
    --url=*) cli_url="${1#*=}" ;;
    --url) cli_url="${2:-}"; shift || true ;;
    --api-url=*) echo "note: --api-url is ignored since 1.15 (the API is on the app's own address)" >&2 ;;
    --api-url) echo "note: --api-url is ignored since 1.15 (the API is on the app's own address)" >&2; shift || true ;;
    --help|-h)
      sed -n '3,26p' "$0"
      exit 0
      ;;
  esac
  shift || true
done
# Strip a trailing slash so SITE_URL derivation is consistent.
cli_url="${cli_url%/}"

require() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "error: \`$1\` is required but not on PATH" >&2
    return 1
  }
}

require openssl

# ----------------------------------------------------------------------
# 0. How this script writes files
# ----------------------------------------------------------------------
# .env holds every secret an install has, so a write must never lose one.
# Until this was tightened, three things could (#539):
#
#   - every change went through one shared name (`awk … > .env.tmp && mv`),
#     so two runs at once — the self-update's and one started by hand —
#     wrote into the same temp file and one renamed the other's half-written
#     copy over .env;
#   - the copy was a new file owned by whoever ran this. The self-update runs
#     it as root inside the webhook container, so after every update .env
#     belonged to root, mode 0644, and the household could no longer edit it;
#   - nothing checked the result: an empty or cut-short copy replaced .env
#     as readily as a good one.
#
# So: one run at a time (the lock below); every write goes to its own temp
# file next to the target, gets the target's owner, group and mode, is synced
# and renamed over it; and a result that is empty, shorter, or missing a key
# the file had is refused — the original stays and the script exits non-zero.
# A file that does not exist yet belongs to whoever owns its folder (the
# checkout's owner, also when root runs this) and is created 0600.

DOCKER_DIR="$REPO_ROOT/webapp/docker"
TEMP_FILES=()
LOCK_DIR_HELD=""
cleanup() {
  local f
  for f in "${TEMP_FILES[@]}"; do rm -f "$f" 2>/dev/null || true; done
  [[ -z "$LOCK_DIR_HELD" ]] || rm -rf "$LOCK_DIR_HELD" 2>/dev/null || true
}
trap cleanup EXIT

die() {
  echo "error: $*" >&2
  exit 1
}

# "uid gid mode" of a file or folder. GNU and busybox stat take -c, BSD -f.
file_meta() {
  stat -c '%u %g %a' "$1" 2>/dev/null || stat -f '%u %g %Lp' "$1" 2>/dev/null
}

# A new temp file next to $1 (same filesystem, so the rename is atomic), in
# NEW_TEMP — not printed, so it is recorded here rather than in a subshell
# and the exit trap removes it. mktemp creates it 0600, so a secret is never
# readable by others, not even for a moment. Next to .env its name matches
# .env.*, which git ignores.
new_temp() {
  NEW_TEMP="$(mktemp "$1.XXXXXX")" || die "could not create a temporary file next to $1"
  TEMP_FILES+=("$NEW_TEMP")
}

# KEY= names in a file, one per line.
env_keys() {
  { grep -oE '^[A-Za-z_][A-Za-z0-9_]*=' "$1" 2>/dev/null || true; } | sort -u
}

# commit_file TARGET TEMP [replace]
# Puts TEMP in TARGET's place, keeping TARGET's owner, group and mode. Unless
# the third argument is "replace" (--force starting over from .env.example),
# TEMP must keep every line and every KEY= that TARGET has.
commit_file() {
  local target="$1" tmp="$2" how="${3:-}"
  local uid gid mode lost tu tg

  if [[ -f "$target" && "$how" != replace ]]; then
    if [[ -s "$target" && ! -s "$tmp" ]]; then
      die "the new $target came out empty; kept the original and stopped"
    fi
    if (( $(wc -l < "$tmp") < $(wc -l < "$target") )); then
      die "the new $target came out shorter than the original ($(wc -l < "$tmp") < $(wc -l < "$target") lines); kept the original and stopped"
    fi
    lost="$(env_keys "$target" | grep -vxF -f <(env_keys "$tmp") || true)"
    if [[ -n "$lost" ]]; then
      die "the new $target lacks $(echo $lost | tr -d =); kept the original and stopped"
    fi
  fi

  if [[ -e "$target" ]]; then
    read -r uid gid mode < <(file_meta "$target") || true
  else
    read -r uid gid _ < <(file_meta "$(dirname "$target")") || true
    mode=600
  fi

  if [[ -n "${uid:-}" && -n "${gid:-}" ]] \
     && ! { read -r tu tg _ < <(file_meta "$tmp") && [[ "$tu" == "$uid" && "$tg" == "$gid" ]]; } \
     && ! chown "$uid:$gid" "$tmp" 2>/dev/null; then
    # Not root, or a filesystem that refuses chown. Writing into the file
    # itself keeps who owns it; it is not atomic, but the lock keeps other
    # runs of this script out, and the content was checked above.
    if [[ -f "$target" && -w "$target" ]]; then
      cat "$tmp" > "$target"
      sync "$target" 2>/dev/null || true
      rm -f "$tmp"
      return 0
    fi
    echo "  note: could not give $target its owner back ($uid:$gid); it now belongs to $(id -un 2>/dev/null || id -u)" >&2
  fi
  [[ -z "${mode:-}" ]] || chmod "$mode" "$tmp"
  # Flush the data before the rename, so a crash leaves the old file or the
  # new one, never an empty one. `sync FILE` syncs that file (GNU, busybox);
  # where it takes no argument, plain sync.
  sync "$tmp" 2>/dev/null || sync 2>/dev/null || true
  mv -f "$tmp" "$target"
  sync "$(dirname "$target")" 2>/dev/null || true
}

# A symlinked file is written where the link points, and the link stays:
# replacing the link would also take stat's answer for the link itself
# (mode 0777) as the mode to give a file full of secrets.
real_path() {
  if [[ -L "$1" ]]; then
    readlink -f "$1" 2>/dev/null || die "could not resolve the link $1"
  else
    printf '%s\n' "$1"
  fi
}

# rewrite FILE CMD ARGS… — FILE becomes what CMD prints reading it on stdin.
rewrite() {
  local target tmp
  target="$(real_path "$1")"
  shift
  new_temp "$target"; tmp="$NEW_TEMP"
  "$@" < "$target" > "$tmp" || die "could not rewrite $target; kept the original"
  commit_file "$target" "$tmp"
}

# install_from SOURCE TARGET [replace] — TARGET becomes a copy of SOURCE.
install_from() {
  local target tmp
  target="$(real_path "$2")"
  new_temp "$target"; tmp="$NEW_TEMP"
  cat "$1" > "$tmp" || die "could not copy $1"
  commit_file "$target" "$tmp" "${3:-}"
}

# env_set FILE KEY VALUE — every KEY= line gets VALUE; added when missing.
env_set() {
  # shellcheck disable=SC2016
  rewrite "$1" awk -v k="$2" -v v="$3" '
    $0 ~ "^"k"=" { print k"="v; found = 1; next }
    { print }
    END { if (!found) print k"="v }
  '
}

# One setup.sh at a time. flock where there is one (util-linux, busybox in
# the webhook image), released by the kernel when a run dies; otherwise a
# lock folder, taken over once it is older than the wait. The lock file is
# opened read-only, so one that root created still works for everyone. This
# is not the self-update's lock (.git/tiedenwerk-update.lock, which it holds
# while it runs this): a different file, so neither waits on the other.
SETUP_LOCK="$DOCKER_DIR/.env.lock"   # .env.* is gitignored
take_lock() {
  local wait="${TIEDENWERK_SETUP_LOCK_WAIT:-${KINBOARD_SETUP_LOCK_WAIT:-600}}" end said=0 age
  end=$(( $(date +%s) + wait ))
  if command -v flock >/dev/null 2>&1; then
    if [[ ! -e "$SETUP_LOCK" ]] && : >> "$SETUP_LOCK" 2>/dev/null; then
      chmod 0644 "$SETUP_LOCK" 2>/dev/null || true
      read -r lu lg _ < <(file_meta "$DOCKER_DIR") && chown "$lu:$lg" "$SETUP_LOCK" 2>/dev/null || true
    fi
    if [[ -r "$SETUP_LOCK" ]]; then
      exec 7<"$SETUP_LOCK"
      while ! flock -n 7; do
        [[ $said -eq 1 ]] || { echo "→ another setup.sh is running; waiting for it (up to ${wait}s)"; said=1; }
        (( $(date +%s) < end )) || die "another setup.sh still runs after ${wait}s (one waiting for answers in a terminal?); nothing was changed"
        sleep 1
      done
      return 0
    fi
  fi
  while ! mkdir "$SETUP_LOCK.d" 2>/dev/null; do
    age=$(( $(date +%s) - $(stat -c %Y "$SETUP_LOCK.d" 2>/dev/null || stat -f %m "$SETUP_LOCK.d" 2>/dev/null || date +%s) ))
    if (( age > wait )); then
      echo "  note: $SETUP_LOCK.d is ${age}s old; taking it over" >&2
      rm -rf "$SETUP_LOCK.d"
      continue
    fi
    [[ $said -eq 1 ]] || { echo "→ another setup.sh is running; waiting for it (up to ${wait}s)"; said=1; }
    (( $(date +%s) < end )) || die "another setup.sh still runs after ${wait}s; nothing was changed. If none is, remove $SETUP_LOCK.d"
    sleep 1
  done
  LOCK_DIR_HELD="$SETUP_LOCK.d"
}

# ----------------------------------------------------------------------
# 0b. Not over an existing database
# ----------------------------------------------------------------------
# A new .env (none there, or --force) gets a new POSTGRES_PASSWORD, JWT
# secret and so on. The database keeps the password it was created with, so
# beside an existing one the install stops at kinboard-db-init ("password
# authentication failed for user supabase_admin") with the family's data
# intact but out of reach. #539: .env vanished (OpenMediaVault's Compose
# plugin deletes it in a folder it manages), and running this script was the
# obvious next step; until now it was also what the push-key hint below
# suggested, as --force. So it stops first and says how to get .env back.
#
# Only DATA_DIR's db folder counts: from the environment or .env (--force),
# else the default ./data. It runs before the lock and reads only, so a
# refusal writes nothing and never waits on another run. A folder this user can't look into (PostgreSQL
# makes it 0700 for its own uid) counts as a database; an empty one doesn't.
existing_database() {
  # As Compose resolves it: the environment wins over .env. An unquoted
  # value ends at " #"; an `export ` in front is allowed.
  local data_dir="./data" line
  if [[ -n "${DATA_DIR:-}" ]]; then
    data_dir="$DATA_DIR"
  elif [[ -f "$DOCKER_ENV" ]]; then
    line=$({ grep -E '^(export[[:space:]]+)?DATA_DIR=' "$DOCKER_ENV" || true; } | tail -n1 | cut -d= -f2- | tr -d '\r')
    case "$line" in
      \"*) line="${line#\"}"; line="${line%%\"*}" ;;
      \'*) line="${line#\'}"; line="${line%%\'*}" ;;
      *) line="${line%% #*}"; line="${line%"${line##*[![:space:]]}"}" ;;
    esac
    [[ -z "$line" ]] || data_dir="$line"
  fi
  [[ "$data_dir" == /* ]] || data_dir="$REPO_ROOT/webapp/docker/${data_dir#./}"
  local db="${data_dir%/}/db"
  [[ -d "$db" ]] || return 1
  if [[ ! -r "$db" || ! -x "$db" ]]; then
    echo "$db"
    return 0
  fi
  if [[ -e "$db/PG_VERSION" || -n "$(ls -A "$db" 2>/dev/null)" ]]; then
    echo "$db"
    return 0
  fi
  return 1
}

if { [[ ! -f "$DOCKER_ENV" ]] || [[ $force -eq 1 ]]; } && [[ $new_passwords -eq 0 ]] \
  && db_dir="$(existing_database)"; then
  # Copies a household may have (.env.keep, .env.before-fix, backups next to
  # it): anything named .env.* that holds a POSTGRES_PASSWORD line.
  copies=""
  for f in "$(dirname "$DOCKER_ENV")"/.env.* "$(dirname "$DOCKER_ENV")"/env-*; do
    [[ -f "$f" && "$f" != "$DOCKER_ENV_EXAMPLE" ]] || continue
    grep -qE '^POSTGRES_PASSWORD=.' "$f" 2>/dev/null && copies="$copies
           $f"
  done
  if [[ $force -eq 1 && -f "$DOCKER_ENV" ]]; then
    cat >&2 <<MSG
error: --force makes new passwords for everything, but $db_dir
       already holds this install's database, which only accepts the password
       it was created with. Tiedenwerk would stop at kinboard-db-init. Nothing
       was changed.

       To fill in only what is missing (push keys, a new key from a newer
       release), run ./setup.sh without --force.
       To start over with new passwords on purpose: ./setup.sh --force --new-passwords,
       then give the database the new password: wiki, Troubleshooting,
       "./start.sh up says .env is missing".
MSG
  else
    cat >&2 <<MSG
error: $DOCKER_ENV is missing, but
       $db_dir already holds this install's database.
       A new .env would get new passwords, and the database only accepts the
       one it was created with: Tiedenwerk would stop at kinboard-db-init. Your
       data is fine. Nothing was changed.

       Put your copy of .env back, if you have one:
         cp <your copy> $DOCKER_ENV${copies:+
       These look like copies:$copies}

       Without a copy: ./setup.sh --new-passwords, then give the database the
       new password (wiki, Troubleshooting, "./start.sh up says .env is missing").

       Why it went: on OpenMediaVault, the Compose plugin deletes .env in a
       folder it manages (wiki, Compose UIs, "A git install and the Compose
       plugin"). Tiedenwerk's own scripts don't.
MSG
  fi
  exit 1
fi

take_lock

# The push (VAPID) keys are made by the Tiedenwerk image itself (RFC-023
# PR 9): `docker run` of the image this install runs, with the image's own
# Node, so the host needs no Node.js. Node + npx on the host remain the
# fallback for when Docker can't be used from here (not installed, or this
# user not allowed to reach it). Without either, setup still completes;
# push notifications just stay disabled until a later ./setup.sh makes them.
HAVE_NODE=0
vapid_skipped=""
if command -v node >/dev/null 2>&1 && command -v npx >/dev/null 2>&1; then
  HAVE_NODE=1
fi

# The image the git install runs: docker-compose.yml's
# ghcr.io/svenger87/tiedenwerk:${TIEDENWERK_TAG:-${KINBOARD_TAG:-latest}}, the
# tag taken the same way (the shell, then .env; the new name first).
vapid_image() {
  local tag="${TIEDENWERK_TAG:-${KINBOARD_TAG:-}}"
  [[ -n "$tag" ]] || tag="$(env_get TIEDENWERK_TAG)"
  [[ -n "$tag" ]] || tag="$(env_get KINBOARD_TAG)"
  echo "ghcr.io/svenger87/tiedenwerk:${tag:-latest}"
}

# What tiedenwerk-init's generateVapid does (webapp/image/tiedenwerk-init.mjs):
# a P-256 pair, the public key uncompressed (65 bytes) and the private scalar
# (32 bytes), both unpadded base64url, the format `web-push
# generate-vapid-keys` prints. Inline rather than a command of the image, so
# every published image can run it, the ones from before this change too.
VAPID_NODE_SCRIPT='const c=require("node:crypto");const e=c.createECDH("prime256v1");e.generateKeys();let p=e.getPrivateKey();if(p.length<32)p=Buffer.concat([Buffer.alloc(32-p.length),p]);console.log(e.getPublicKey().toString("base64url"));console.log(p.toString("base64url"));'

# Sets vapid_pub and vapid_priv from the image, or vapid_why to the reason it
# could not, and returns 1. Nothing it prints is a secret: the keys go into
# variables only.
vapid_from_image() {
  local image out
  vapid_pub="" vapid_priv="" vapid_why=""
  if ! command -v docker >/dev/null 2>&1; then
    vapid_why="Docker is not installed (no \`docker\` on PATH)"
    return 1
  fi
  if ! docker info >/dev/null 2>&1; then
    vapid_why="Docker is installed but not reachable from this user (is the daemon running? is $(id -un) in the docker group?)"
    return 1
  fi
  image="$(vapid_image)"
  echo "→ generating VAPID keys (web-push) with $image"
  # --pull missing: the image start.sh up fetches anyway (its progress shows
  # on stderr); no network inside. Only the keys reach stdout.
  if ! out="$(docker run --rm --pull missing --network none --entrypoint node "$image" -e "$VAPID_NODE_SCRIPT")"; then
    vapid_why="\`docker run $image\` failed (offline, or no such tag?)"
    return 1
  fi
  vapid_pub="$(sed -n 1p <<<"$out")"
  vapid_priv="$(sed -n 2p <<<"$out")"
  if [[ ! "$vapid_pub" =~ ^B[A-Za-z0-9_-]{86}$ || ! "$vapid_priv" =~ ^[A-Za-z0-9_-]{43}$ ]]; then
    vapid_pub="" vapid_priv=""
    vapid_why="$image did not print a key pair"
    return 1
  fi
  return 0
}

# ----------------------------------------------------------------------
# 1. Bootstrap the docker stack .env
# ----------------------------------------------------------------------
# A new install (or --force) starts from .env.example. An existing .env keeps
# what it has; later steps only add what is missing.
#
# The install's names are the exception to --force. PROJECT_NAME (the
# container prefix) and COMPOSE_PROJECT_NAME (the compose project, and with it
# the network) decide which containers compose treats as this install's own.
# .env.example names a new install `tiedenwerk`; an install from before the
# rename is `kinboard` (no PROJECT_NAME line means the same), and bringing it
# up under the new names would start a second stack next to the first. So
# --force carries both over from the .env it replaces, an absent
# COMPOSE_PROJECT_NAME included.
fresh_env=0
if [[ ! -f "$DOCKER_ENV" ]] || [[ $force -eq 1 ]]; then
  keep_names=0
  if [[ -f "$DOCKER_ENV" ]]; then
    keep_names=1
    kept_project="$(grep -E '^PROJECT_NAME=' "$DOCKER_ENV" | tail -n1 | cut -d= -f2- || true)"
    kept_project="${kept_project:-kinboard}"
    kept_compose_line="$(grep -E '^COMPOSE_PROJECT_NAME=' "$DOCKER_ENV" | tail -n1 || true)"
  fi
  echo "→ creating $DOCKER_ENV from .env.example"
  if [[ $keep_names -eq 1 ]]; then
    # The example with this install's names, installed in one go: .env keeps
    # its owner and mode, and is never left half-written (install_from), and
    # no line of the old .env's names is lost to a later rewrite.
    names_tmp="$(umask 077 && mktemp "$DOCKER_DIR/.env.names.XXXXXX")"
    awk -v project="$kept_project" -v compose_line="$kept_compose_line" '
      /^PROJECT_NAME=/ { print "PROJECT_NAME=" project; next }
      /^COMPOSE_PROJECT_NAME=/ { if (compose_line != "") print compose_line; next }
      { print }
    ' "$DOCKER_ENV_EXAMPLE" > "$names_tmp" || { rm -f "$names_tmp"; die "could not prepare $DOCKER_ENV"; }
    install_from "$names_tmp" "$DOCKER_ENV" replace
    rm -f "$names_tmp"
    echo "  kept this install's names: PROJECT_NAME=$kept_project, ${kept_compose_line:-no COMPOSE_PROJECT_NAME}"
  else
    install_from "$DOCKER_ENV_EXAMPLE" "$DOCKER_ENV" replace
  fi
  fresh_env=1
fi

# An existing .env without a PROJECT_NAME runs under the compose files'
# fallback, kinboard: its containers are kinboard-db, kinboard-webapp and so
# on, and proxies, tunnels and the scheduler find them by those names. The
# fallback stays until 2.0, but this install should not depend on it, so the
# name it runs under now is written down, once, at the end of the file; no
# other line changes. A PROJECT_NAME set in the environment is the name that
# shell ran it under, and is written instead.
if [[ $fresh_env -eq 0 ]] && ! grep -qE '^[[:space:]]*(export[[:space:]]+)?PROJECT_NAME=[^[:space:]#]' "$DOCKER_ENV"; then
  pinned_project="${PROJECT_NAME:-kinboard}"
  if [[ "$pinned_project" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; then
    # shellcheck disable=SC2016
    rewrite "$DOCKER_ENV" awk -v v="$pinned_project" '
      /^[[:space:]]*PROJECT_NAME=[[:space:]]*$/ { print "PROJECT_NAME=" v; found = 1; next }
      { print }
      END {
        if (found) exit
        print ""
        print "# The container prefix this install ran under when setup.sh found no"
        print "# PROJECT_NAME here (the old default). Keep it: changing it renames"
        print "# every container."
        print "PROJECT_NAME=" v
      }
    '
    echo "  PROJECT_NAME was not set; wrote down the one this install runs under: PROJECT_NAME=$pinned_project"
  fi
fi

# ----------------------------------------------------------------------
# 1b. The address
# ----------------------------------------------------------------------
# Every device reaches Tiedenwerk — app and API alike, one container — at
# whatever address it opened it from: the LAN address at home, a domain or a
# tunnel outside. SITE_URL is only the address handed to other apps (calendar
# feed links, OAuth metadata), so it is suggested rather than asked.
#
# Until 1.13 this step asked where Tiedenwerk would be opened and baked the
# answer into every browser call; a wrong answer loaded the page and then sent
# every call nowhere (Discussion #277). Until 1.15 it also managed
# API_EXTERNAL_URL, Kong's address. Kong is gone, and so is that setting: a
# line left in .env is ignored.
#
# Which address to suggest. Arguments are the detected facts, so the decision
# can be tested without a network: public IP, this machine's own addresses,
# the source address of the default route, and whether this is WSL (1/0).
# Prints "url|reason".
suggest_site_url() {
  local public_ip="$1" own_ips="$2" route_ip="$3" is_wsl="$4"

  # WSL2 sits behind its own NAT. Its addresses are the VM's — nothing on the
  # LAN reaches them and they change on restart — while the Windows browser on
  # the same PC reaches the stack through localhost forwarding.
  if [[ "$is_wsl" == "1" ]]; then
    echo "http://localhost:3001|WSL: works from this PC's browser; phones and tablets need WSL mirrored networking — see the wiki"
    return
  fi

  # A public IP only counts when it is on one of this machine's interfaces,
  # which is what a VPS looks like. Behind a home router the public address
  # belongs to the router, and offering it would mean a port forward.
  if [[ -n "$public_ip" ]] && printf '%s\n' $own_ips | grep -qxF "$public_ip"; then
    echo "http://${public_ip}:3001|this machine's public IP"
    return
  fi

  # The address the default route leaves from, rather than whichever
  # `hostname -I` lists first — on a Docker host that can be the docker0
  # bridge.
  local lan_ip="$route_ip"
  [[ -n "$lan_ip" ]] || lan_ip=$(printf '%s\n' $own_ips | head -n1)
  if [[ -n "$lan_ip" && "$lan_ip" != 127.* ]]; then
    echo "http://${lan_ip}:3001|this machine's LAN IP"
  else
    echo "http://localhost:3001|localhost only — won't work from other devices"
  fi
}

env_get() {
  grep -E "^$1=" "$DOCKER_ENV" | tail -n1 | cut -d= -f2- | tr -d '\r"' || true
}

# The first value of KEY in an .env file ($2, default $DOCKER_ENV), with a
# Windows line ending stripped; empty when the file doesn't have the key.
# Every read of an existing key goes through here: under `set -euo pipefail`
# a bare `$(grep -E "^KEY=" … | head …)` ends the script, without a word,
# when the key is missing — and the self-update, which runs this script
# before it touches a container, then stops on every check.
env_first() {
  { grep -E "^$1=" "${2:-$DOCKER_ENV}" || true; } | head -n1 | cut -d= -f2- | tr -d '\r'
}

# An address typed with Kong's old port (the habit the pre-1.13 prompt taught)
# names the API; the family opens the same host on the webapp port.
site_url_for() {
  local u="${1%/}"
  if [[ "$u" == *:8100 || "$u" == *:8100/* ]]; then
    echo "$u" | sed -E 's|:8100|:3001|; s|/$||'
  else
    echo "$u"
  fi
}

existing_site_url="$(env_get SITE_URL)"
cli_url="${cli_url%/}"

if [[ -n "$cli_url" ]]; then
  site_url="$(site_url_for "$cli_url")"
elif [[ $fresh_env -eq 0 && -n "$existing_site_url" ]]; then
  # A re-run keeps the address; --url is how it changes.
  site_url="${existing_site_url%/}"
elif [[ -t 0 && $non_interactive -eq 0 ]]; then
  # No question: a suggestion, said out loud, that --url changes later.
  detected_public_ip=$(curl -s --max-time 3 https://api.ipify.org 2>/dev/null || true)
  detected_own_ips=$(hostname -I 2>/dev/null || true)
  detected_route_ip=$(ip route get 1.1.1.1 2>/dev/null \
    | awk '{for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit }}' || true)
  detected_wsl=0
  grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null && detected_wsl=1
  IFS='|' read -r site_url suggestion_reason <<< \
    "$(suggest_site_url "$detected_public_ip" "$detected_own_ips" "$detected_route_ip" "$detected_wsl")"
  echo "→ Tiedenwerk will answer at ${site_url} (${suggestion_reason})."
  echo "  Every device can use whichever address reaches this machine — the LAN"
  echo "  address, a domain, a tunnel. This one is only used for links handed to"
  echo "  other apps; change it with ./setup.sh --url <address>."
else
  site_url="http://localhost:3001"
fi
site_url="${site_url%/}"

# Force-update on idempotent re-runs. awk, so any character is safe; a key
# the file does not have yet is appended.
env_set "$DOCKER_ENV" SITE_URL "$site_url"
echo "  SITE_URL=$site_url"

# ----------------------------------------------------------------------
# 2. Fill in secrets that are still empty
# ----------------------------------------------------------------------
fill_secret() {
  local key="$1"
  local value="$2"
  local file="$3"
  local current

  # A key the file doesn't have at all yet (an existing self-hoster's .env
  # predating a key a later release introduced) counts as empty; env_set
  # appends it.
  # Strip trailing \r in case the .env was edited on Windows (CRLF)
  current=$(env_first "$key" "$file")
  if [[ -z "$current" ]] || [[ $force -eq 1 ]]; then
    env_set "$file" "$key" "$value"
    echo "  set $key"
  else
    echo "  $key already set, leaving alone"
  fi
}

# Use hex (alphanumeric-only) for any secret that lands inside a URL —
# base64 emits +/= which break URL parsing inside connection strings.
# gotrue's URL parser nil-pointer-panics on URLs where the password
# component contains an unencoded `/`.
POSTGRES_PASSWORD=$(openssl rand -hex 32)
JWT_SECRET=$(openssl rand -hex 32)
CRON_SECRET=$(openssl rand -hex 32)
# Optional sensor uses its own credential; generate it eagerly so an existing
# install gets one when setup is re-run, without sharing the cron credential.
PRESENCE_SENSOR_TOKEN=$(openssl rand -hex 32)
# Used only when the docker-compose.diun.yml auto-update overlay is
# enabled. Harmless to generate eagerly — costs nothing if unused.
DIUN_WEBHOOK_SECRET=$(openssl rand -hex 32)

echo "→ filling random secrets in $DOCKER_ENV"
fill_secret POSTGRES_PASSWORD "$POSTGRES_PASSWORD" "$DOCKER_ENV"
fill_secret JWT_SECRET "$JWT_SECRET" "$DOCKER_ENV"
fill_secret CRON_SECRET "$CRON_SECRET" "$DOCKER_ENV"
fill_secret PRESENCE_SENSOR_TOKEN "$PRESENCE_SENSOR_TOKEN" "$DOCKER_ENV"
fill_secret DIUN_WEBHOOK_SECRET "$DIUN_WEBHOOK_SECRET" "$DOCKER_ENV"
# Auto-detect the project's host path from setup.sh's own location.
# Used by the Diun overlay's webhook bind-mount; see .env.example.
#
# An install from before the rename has it as KINBOARD_PROJECT_DIR, which
# compose still reads. Adding TIEDENWERK_PROJECT_DIR next to it would put the
# same setting in .env twice — and, with this script run from another path to
# the same directory (/mnt/cache vs /mnt/user on Unraid), a second value that
# wins and changes the webhook's mounts. So it is left alone; the rename is
# `./start.sh migrate-env`, on request.
if [[ -n "$(env_get KINBOARD_PROJECT_DIR)" && -z "$(env_get TIEDENWERK_PROJECT_DIR)" ]]; then
  echo "  KINBOARD_PROJECT_DIR already set (old name, still read), leaving alone"
else
  fill_secret TIEDENWERK_PROJECT_DIR "$REPO_ROOT" "$DOCKER_ENV"
fi

# ----------------------------------------------------------------------
# 2b. Generate Supabase ANON_KEY + SERVICE_ROLE_KEY locally
# ----------------------------------------------------------------------
# These are JWTs signed with JWT_SECRET — purely local cryptography, no
# need to "issue" them at supabase.com. The browser uses ANON_KEY for its
# PostgREST queries until it has a family token; server-side code uses
# SERVICE_ROLE_KEY. The names here stay as they are: docker-compose.yml
# hands SERVICE_ROLE_KEY to the webapp as SUPABASE_SERVICE_ROLE_KEY, which
# the webapp reads as the older name of KINBOARD_SERVICE_ROLE_KEY.
#
# Reuse the JWT_SECRET we just generated (or that was already in .env).
JWT_SECRET_NOW=$(env_first JWT_SECRET)

# Read existing keys to preserve them on idempotent re-runs
existing_anon=$(env_first ANON_KEY)
existing_service=$(env_first SERVICE_ROLE_KEY)

if [[ -z "$existing_anon" ]] || [[ -z "$existing_service" ]] || [[ $force -eq 1 ]]; then
  echo "→ minting Supabase ANON_KEY + SERVICE_ROLE_KEY (HS256-signed JWTs)"

  # base64url helpers (no padding)
  b64url() {
    openssl base64 -A | tr '+/' '-_' | tr -d '='
  }
  jwt_sign() {
    # $1 = role
    local role="$1"
    local header payload sig
    header=$(printf '{"alg":"HS256","typ":"JWT"}' | b64url)
    # iat: now; exp: 10 years out (matches supabase docs example)
    local iat exp
    iat=$(date -u +%s)
    exp=$((iat + 10 * 365 * 24 * 3600))
    payload=$(printf '{"role":"%s","iss":"supabase","iat":%s,"exp":%s}' "$role" "$iat" "$exp" | b64url)
    sig=$(printf '%s' "${header}.${payload}" \
      | openssl dgst -sha256 -hmac "$JWT_SECRET_NOW" -binary \
      | b64url)
    printf '%s.%s.%s' "$header" "$payload" "$sig"
  }

  ANON_KEY=$(jwt_sign "anon")
  SERVICE_ROLE_KEY=$(jwt_sign "service_role")

  fill_secret ANON_KEY "$ANON_KEY" "$DOCKER_ENV"
  fill_secret SERVICE_ROLE_KEY "$SERVICE_ROLE_KEY" "$DOCKER_ENV"
else
  echo "→ ANON_KEY + SERVICE_ROLE_KEY already set, leaving alone"
fi

# ----------------------------------------------------------------------
# 3. Generate VAPID keys for web-push
# ----------------------------------------------------------------------
existing_vapid_pub=$(env_first VAPID_PUBLIC_KEY)
if [[ -z "$existing_vapid_pub" ]] || [[ $force -eq 1 ]]; then
  if vapid_from_image; then
    fill_secret VAPID_PUBLIC_KEY "$vapid_pub" "$DOCKER_ENV"
    fill_secret VAPID_PRIVATE_KEY "$vapid_priv" "$DOCKER_ENV"
  elif [[ $HAVE_NODE -eq 1 ]]; then
    echo "→ generating VAPID keys (web-push) with npx: $vapid_why"
    vapid_output=$(npx --yes web-push generate-vapid-keys --json 2>/dev/null)
    vapid_pub=$(echo "$vapid_output" | node -e "const i=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(i.publicKey)")
    vapid_priv=$(echo "$vapid_output" | node -e "const i=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(i.privateKey)")
    fill_secret VAPID_PUBLIC_KEY "$vapid_pub" "$DOCKER_ENV"
    fill_secret VAPID_PRIVATE_KEY "$vapid_priv" "$DOCKER_ENV"
  else
    echo "⚠ skipping VAPID key generation: $vapid_why, and no Node.js either"
    echo "  Push notifications will be disabled until you generate keys."
    echo "  To enable later: make Docker work for this user, then re-run ./setup.sh"
    echo "  (without --force, which would make new passwords too)."
    vapid_skipped="$vapid_why"
  fi
else
  echo "→ VAPID keys already set, leaving alone"
fi

# ----------------------------------------------------------------------
# 3b. Interactive prompts for optional integration keys
# ----------------------------------------------------------------------
# Walks the user through API keys that need to live in .env (server-side
# only — keys that have a per-family in-app UI like Home Assistant URL
# are handled in /settings/* instead and aren't prompted for here).
#
# Idempotent: each prompt skips if the key is already set in .env. Pass
# --force to re-prompt. Pass --non-interactive to skip the entire block
# (useful for CI / Docker entrypoint). Pass --advanced to also prompt
# for the camera credentials go2rtc's example streams use.
#
# The OpenWeatherMap key and the Google client asked for here are the
# install-wide defaults; a family can also set its own in Settings, which
# wins (RFC-023 §4.4). Immich, Bring! and the SMTP server settings are no
# longer asked for: nothing reads them (they are marked unused in
# .env.example). SMTP_ADMIN_EMAIL still is: it is the address VAPID_SUBJECT,
# the contact push services see, is mirrored from.

prompt_for_key() {
  # $1 = .env key name
  # $2 = human-readable label / question
  # $3 = optional URL or hint shown above the input prompt
  local key="$1"
  local label="$2"
  local hint="${3:-}"

  local current
  current=$(env_first "$key")
  # Strip surrounding double quotes so `KEY=""` (empty quoted) is treated
  # as empty rather than a 2-char value.
  current="${current%\"}"; current="${current#\"}"

  if [[ -n "$current" ]] && [[ $force -eq 0 ]]; then
    echo "  $key already set, skipping"
    return
  fi

  echo
  echo "  $label"
  if [[ -n "$hint" ]]; then
    echo "  $hint"
  fi
  local value
  read -r -p "  $key (Enter to skip): " value
  if [[ -n "$value" ]]; then
    env_set "$DOCKER_ENV" "$key" "$value"
    echo "  ✓ $key set"
  else
    echo "  → $key skipped"
  fi
}

if [[ -t 0 ]] && [[ $non_interactive -eq 0 ]]; then
  cat <<EOF

==============================================================
  Optional integration keys
==============================================================

  Press Enter to skip any field. You can add or change keys in
  webapp/docker/.env later and re-run ./setup.sh to fill in
  what's still empty.

EOF

  prompt_for_key SMTP_ADMIN_EMAIL \
    "Maintainer email — used for VAPID push compliance + supabase admin notifications"

  # Sync VAPID_SUBJECT from SMTP_ADMIN_EMAIL when the email was just set
  # AND VAPID_SUBJECT is still the .env.example default. Avoids stomping
  # a custom mailto: the user might have set themselves.
  smtp_admin=$(env_first SMTP_ADMIN_EMAIL)
  vapid_subject=$(env_first VAPID_SUBJECT)
  if [[ -n "$smtp_admin" ]] \
     && [[ "$smtp_admin" != "admin@example.com" ]] \
     && { [[ "$vapid_subject" == "mailto:admin@example.com" ]] || [[ -z "$vapid_subject" ]]; }; then
    env_set "$DOCKER_ENV" VAPID_SUBJECT "mailto:$smtp_admin"
    echo "  ✓ VAPID_SUBJECT mirrored to mailto:$smtp_admin"
  fi

  prompt_for_key OPENWEATHERMAP_API_KEY \
    "OpenWeatherMap API key — for the weather widget (or set it later in Settings -> Weather)" \
    "Free tier: https://openweathermap.org/api  (sign up, copy from dashboard)"

  echo
  echo "  Google Calendar OAuth credentials"
  echo "  Get a CLIENT_ID + CLIENT_SECRET from a Google Cloud project:"
  echo "    https://console.cloud.google.com/apis/credentials → Create OAuth client ID"
  echo "  Walkthrough: https://github.com/svenger87/tiedenwerk/wiki/Google-Calendar"
  echo "  Skip both fields to leave it to Settings -> Google Calendar, per family."
  prompt_for_key GOOGLE_CLIENT_ID "Google OAuth client ID"
  prompt_for_key GOOGLE_CLIENT_SECRET "Google OAuth client secret"

  if [[ $advanced -eq 1 ]]; then
    cat <<EOF

  ── advanced ──
  Credentials for the example camera streams in go2rtc.yaml. Cameras
  you add in Settings -> Cameras keep their own.

EOF
    prompt_for_key CAMERA_USER \
      "Default RTSP camera username — used by go2rtc.yaml's camera entries"
    prompt_for_key CAMERA_PASS \
      "Default RTSP camera password" \
      "URL-encode special chars: '#' → '%23', '@' → '%40'"
    prompt_for_key HIKVISION_HOST "Hikvision camera host (LAN IP)"
    prompt_for_key AMCREST_HOST "Amcrest/Dahua camera host (LAN IP)"
  fi

elif [[ $non_interactive -eq 1 ]]; then
  echo "→ skipping interactive prompts (--non-interactive)"
fi

# ----------------------------------------------------------------------
# 4. Bootstrap the webapp dev .env (for `npm run dev`)
# ----------------------------------------------------------------------
if [[ ! -f "$WEBAPP_ENV" ]]; then
  echo "→ creating $WEBAPP_ENV from .env.example"
  install_from "$WEBAPP_ENV_EXAMPLE" "$WEBAPP_ENV"
  echo "  edit it after Supabase keys are issued"
fi

# kong.yml is no longer touched (1.15: Kong is gone). The file stays tracked
# and an install's copy keeps its keys: deleting or changing it upstream would
# stop `git pull --ff-only`, and with it the self-update, on every install
# whose copy setup.sh once filled in.

# ----------------------------------------------------------------------
# 5b. Substitute DIUN_WEBHOOK_SECRET into diun.yml. Diun doesn't evaluate Go-template env-var refs in
# header values, so the secret has to be substituted in at setup time.
# Re-running with a changed secret re-writes the live diun.yml; the
# diun container needs a restart afterward to pick up the new config
# (`docker compose $CF restart diun`).
#
# The same pass points Diun at the webhook by its compose service name, and
# at the hook by its new id. The shipped file names the container,
# kinboard-webhook, which is what an install from before the rename has; a
# new install's is tiedenwerk-webhook. The service name `webhook` reaches
# either. The hook was kinboard-update before the rename; the webhook serves
# both ids until 2.0 (diun/hooks.yaml), so an install whose copy already has
# its secret keeps the old id and keeps working. It is done here rather than
# in the shipped file because every install's copy is already changed by the
# secret above, and a change upstream would stop `git pull --ff-only`.
# ----------------------------------------------------------------------
DIUN_YML="$REPO_ROOT/webapp/docker/diun/diun.yml"
if [[ -f "$DIUN_YML" ]]; then
  diun_secret=$(env_first DIUN_WEBHOOK_SECRET)
  if [[ -n "$diun_secret" ]]; then
    if grep -q "REPLACE_WITH_DIUN_WEBHOOK_SECRET\|X-Diun-Token: '{{ env " "$DIUN_YML"; then
      echo "→ substituting DIUN_WEBHOOK_SECRET into diun.yml"
      rewrite "$DIUN_YML" awk -v s="$diun_secret" '
        {
          gsub(/REPLACE_WITH_DIUN_WEBHOOK_SECRET/, s);
          # Recover stacks that still have the old broken Go-template syntax.
          gsub(/X-Diun-Token: '\''\{\{ env "DIUN_WEBHOOK_SECRET" \}\}'\''/, "X-Diun-Token: " s);
          gsub(/http:\/\/kinboard-webhook:9000\//, "http://webhook:9000/");
          gsub(/\/hooks\/kinboard-update/, "/hooks/tiedenwerk-update");
          print
        }
      '
    fi
  fi
fi

# ----------------------------------------------------------------------
# 6. Next steps
# ----------------------------------------------------------------------
# Summarize which optional keys are still empty so the user knows what
# they can come back and fill in.
unset_keys=()
for key in OPENWEATHERMAP_API_KEY GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET; do
  value=$(env_first "$key")
  value="${value%\"}"; value="${value#\"}"
  [[ -z "$value" ]] && unset_keys+=("$key")
done

cat <<EOF

Setup complete. All required secrets are generated.

Next steps:
EOF

if [[ ${#unset_keys[@]} -gt 0 ]]; then
  cat <<EOF
  1. (Optional) Fill in the keys you skipped — in Tiedenwerk's Settings
     (Weather, Google Calendar) once it runs, or in webapp/docker/.env
     (edit it, or re-run ./setup.sh to be prompted again):
EOF
  for key in "${unset_keys[@]}"; do
    case "$key" in
      OPENWEATHERMAP_API_KEY) echo "       $key  (weather widget)" ;;
      GOOGLE_CLIENT_ID)       echo "       $key       (Google Calendar sync)" ;;
      GOOGLE_CLIENT_SECRET)   echo "       $key   (Google Calendar sync)" ;;
    esac
  done
  echo
  echo "  2. Bring the stack up:"
else
  echo "  1. Bring the stack up:"
fi

cat <<EOF
       cd webapp/docker
       ./start.sh up

  $([ ${#unset_keys[@]} -gt 0 ] && echo "3" || echo "2"). Open ${site_url} and create your first family.

EOF

# Push-notification status — call it out at the very end so a missing
# VAPID key (e.g. Docker was not usable at setup time) doesn't get lost
# in the scrollback. Without these, calendar reminders + other push alerts
# stay silently disabled.
vapid_pub_now=$(env_first VAPID_PUBLIC_KEY)
if [[ -z "$vapid_pub_now" ]]; then
  cat <<EOF
⚠ Push notifications are OFF — no VAPID keys are set${vapid_skipped:+ (${vapid_skipped})}.
  Calendar reminders and other push alerts stay disabled until you add them.
  Tiedenwerk's image makes them, so Docker is all it takes: once
  \`docker info\` works for this user, re-run:  ./setup.sh

EOF
fi
