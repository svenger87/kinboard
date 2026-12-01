#!/usr/bin/env bash
# Tiedenwerk — unattended download with interactive first-run setup.
#
# Intended entrypoint:
#   curl -fsSL https://raw.githubusercontent.com/svenger87/tiedenwerk/main/install.sh | bash
#
# By default this is the one-file install (RFC-023 §4.9): it downloads the
# release's compose.yml into ./tiedenwerk and starts it: no git, no setup.sh,
# no Node and no secrets on the host (they create themselves on the first
# start). Options, each also an environment variable:
#   --one-file             TIEDENWERK_INSTALL_MODE=one-file   (the default)
#   --git                  TIEDENWERK_INSTALL_MODE=git        the git install (clone, setup.sh, start.sh)
#   --version X.Y.Z        TIEDENWERK_VERSION    that release's compose.yml, and its image
#   --port N               WEBAPP_PORT           the port families open (3001)
#   --data-dir PATH        TIEDENWERK_DATA_DIR   a host folder for the data, instead of
#                                                Docker volumes (the default)
# TIEDENWERK_DIR, TIEDENWERK_URL, TIEDENWERK_TAG and TIEDENWERK_IMAGE work as
# for the git install and compose.yml; TIEDENWERK_COMPOSE_URL fetches the file
# from elsewhere (a mirror, or file:// for a test). Each is read under its old
# KINBOARD_ name too, until 2.0. Update a one-file install with
#   cd tiedenwerk && docker compose pull && docker compose up -d
#
# Existing installations are deliberately out of scope. Refusing an existing
# target is what keeps this convenience installer from replacing local config,
# secrets, compose overlays, or persistent data.

set -euo pipefail

# TIEDENWERK_<X>, else the old KINBOARD_<X> (works until 2.0), else the default.
for key in REPOSITORY DIR URL INSTALL_MODE VERSION DATA_DIR TAG IMAGE COMPOSE_URL HEALTH_TIMEOUT; do
  old="KINBOARD_$key"; new="TIEDENWERK_$key"
  if [[ -z "${!new:-}" && -n "${!old:-}" ]]; then
    echo "note: $old is the old name for $new; it keeps working until 2.0." >&2
  fi
done
REPOSITORY="${TIEDENWERK_REPOSITORY:-${KINBOARD_REPOSITORY:-https://github.com/svenger87/tiedenwerk.git}}"
# A new install lives in ./tiedenwerk and its containers are tiedenwerk-*
# (PROJECT_NAME in .env.example). Installs from before the rename keep
# ./kinboard and kinboard-*; this script never touches them.
INSTALL_DIR="${TIEDENWERK_DIR:-${KINBOARD_DIR:-$PWD/tiedenwerk}}"
OLD_DEFAULT_DIR="$PWD/kinboard"
SITE_ADDRESS="${TIEDENWERK_URL:-${KINBOARD_URL:-}}"
ONE_FILE_TAG="${TIEDENWERK_TAG:-${KINBOARD_TAG:-}}"
ONE_FILE_IMAGE="${TIEDENWERK_IMAGE:-${KINBOARD_IMAGE:-}}"

fail() {
  echo "Tiedenwerk installer: $*" >&2
  exit 1
}

# ---------------------------------------------------------------- options

INSTALL_MODE="${TIEDENWERK_INSTALL_MODE:-${KINBOARD_INSTALL_MODE:-one-file}}"
ONE_FILE_VERSION="${TIEDENWERK_VERSION:-${KINBOARD_VERSION:-}}"
ONE_FILE_PORT="${WEBAPP_PORT:-}"
ONE_FILE_DATA_DIR="${TIEDENWERK_DATA_DIR:-${KINBOARD_DATA_DIR:-}}"
one_file_flags=()

option_value() {
  [[ $# -ge 2 && -n "$2" ]] || fail "$1 needs a value."
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --one-file) INSTALL_MODE=one-file; shift ;;
    --git) INSTALL_MODE=git; shift ;;
    --version) option_value "$@"; ONE_FILE_VERSION="$2"; one_file_flags+=("$1"); shift 2 ;;
    --version=*) ONE_FILE_VERSION="${1#*=}"; one_file_flags+=("${1%%=*}"); shift ;;
    --port) option_value "$@"; ONE_FILE_PORT="$2"; one_file_flags+=("$1"); shift 2 ;;
    --port=*) ONE_FILE_PORT="${1#*=}"; one_file_flags+=("${1%%=*}"); shift ;;
    --data-dir) option_value "$@"; ONE_FILE_DATA_DIR="$2"; one_file_flags+=("$1"); shift 2 ;;
    --data-dir=*) ONE_FILE_DATA_DIR="${1#*=}"; one_file_flags+=("${1%%=*}"); shift ;;
    -h|--help)
      sed -n '2,22p' "${BASH_SOURCE[0]}" 2>/dev/null | sed 's/^# \{0,1\}//' \
        || echo "See https://github.com/svenger87/tiedenwerk#install"
      exit 0
      ;;
    *) fail "unknown option '$1'. Run with --help to see the options." ;;
  esac
done

case "$INSTALL_MODE" in
  git|one-file) ;;
  *) fail "TIEDENWERK_INSTALL_MODE must be 'git' or 'one-file', not '$INSTALL_MODE'." ;;
esac

# The git install asks setup.sh for these, so one of these flags with --git
# is a mistake worth naming. (Only the flags: the environment variables keep
# meaning nothing to the git install, as before.)
if [[ "$INSTALL_MODE" != one-file && ${#one_file_flags[@]} -gt 0 ]]; then
  fail "${one_file_flags[0]} belongs to the one-file install, not the git install. Leave out --git (or TIEDENWERK_INSTALL_MODE=git), or leave out ${one_file_flags[0]}."
fi

# The refusal for an existing folder names the update command for the shape
# that is there, so nobody reinstalls to update.
refuse_existing() {
  local dir="$1"
  if [[ -f "$dir/webapp/docker/start.sh" ]]; then
    fail "$dir already exists. This installer never changes an existing installation. It is a git install; update it with:
  cd \"$dir\" && git pull && cd webapp/docker && ./start.sh up"
  elif [[ -f "$dir/compose.yml" ]]; then
    fail "$dir already exists. This installer never changes an existing installation. It is a one-file install; update it with:
  cd \"$dir\" && docker compose pull && docker compose up -d"
  else
    fail "$dir already exists. This installer never changes an existing installation. To install next to it, choose another folder with TIEDENWERK_DIR. To update an install there:
  git install:      cd \"$dir\" && git pull && cd webapp/docker && ./start.sh up
  one-file install: cd \"$dir\" && docker compose pull && docker compose up -d"
  fi
}

# ------------------------------------------------------- one-file install

# The first release whose image runs compose.yml (kinboard-init, #548).
ONE_FILE_MIN_MAJOR=1
ONE_FILE_MIN_MINOR=18
ONE_FILE_MIN="$ONE_FILE_MIN_MAJOR.$ONE_FILE_MIN_MINOR"

# 0 when $1 is a version (X.Y or X.Y.Z, with an optional v and suffix) older
# than 1.18; 1 when it is 1.18 or newer; 2 when it is not such a version
# (latest, next, main, sha-…, a bare major), which only the image can answer.
version_older_than_min() {
  local v="${1#v}"
  [[ "$v" =~ ^([0-9]+)\.([0-9]+)([.-].*)?$ ]] || return 2
  local major=$((10#${BASH_REMATCH[1]})) minor=$((10#${BASH_REMATCH[2]}))
  if (( major < ONE_FILE_MIN_MAJOR || (major == ONE_FILE_MIN_MAJOR && minor < ONE_FILE_MIN_MINOR) )); then
    return 0
  fi
  return 1
}

refuse_old() {
  fail "Tiedenwerk $1 is older than $ONE_FILE_MIN, the first release with the one-file install (compose.yml). Install it with --git, or choose $ONE_FILE_MIN or newer."
}

ask() {
  # ask <prompt> -> the answer on stdout; empty without a terminal.
  local answer=""
  if [[ $has_terminal -eq 1 ]]; then
    printf '%s' "$1" >/dev/tty
    IFS= read -r answer </dev/tty || answer=""
  fi
  printf '%s' "$answer"
}

install_one_file() {
  local command
  for command in docker curl; do
    command -v "$command" >/dev/null 2>&1 \
      || fail "'$command' is required. Install it, then run this command again."
  done
  docker compose version >/dev/null 2>&1 \
    || fail "Docker Compose v2 is required ('docker compose')."

  if [[ -e "$INSTALL_DIR" ]]; then
    refuse_existing "$INSTALL_DIR"
  fi

  # compose.yml fixes its container and volume names (RFC-023 §4.6), so a
  # second install on this machine would fail on the name, or start on the
  # first one's data. Under both names: tiedenwerk-* since the rename,
  # kinboard-* before it (whose data a new compose.yml would move into its
  # own volumes). Say so before anything is downloaded.
  local names running="" volumes="" prefix svc
  names="$(docker ps -a --format '{{.Names}}' 2>/dev/null || true)"
  for prefix in tiedenwerk kinboard; do
    for svc in init db db-init rest webapp go2rtc updater; do
      if grep -qx "$prefix-$svc" <<<"$names"; then running="$running $prefix-$svc"; fi
    done
  done
  if [[ -n "$running" ]]; then
    fail "Tiedenwerk (or Kinboard, its name before) already runs on this machine (found:$running). This installer never changes an existing installation. Update that one instead:
  git install:      cd <its folder> && git pull && cd webapp/docker && ./start.sh up
  one-file install: cd <its folder> && docker compose pull && docker compose up -d"
  fi

  has_terminal=0
  if [[ -t 1 ]] && [[ -r /dev/tty ]] && [[ -w /dev/tty ]]; then
    has_terminal=1
  fi

  # The release: the newest, or the one asked for.
  local version="${ONE_FILE_VERSION#v}" compose_url tag_default=""
  if [[ -n "$version" ]]; then
    local vrc=0
    version_older_than_min "$version" || vrc=$?
    if [[ $vrc -eq 0 ]]; then refuse_old "$version"; fi
    [[ $vrc -ne 2 ]] || fail "--version wants a release number such as $ONE_FILE_MIN.0, not '$ONE_FILE_VERSION'."
    compose_url="https://github.com/svenger87/tiedenwerk/releases/download/v$version/compose.yml"
    tag_default="$version"
  else
    compose_url="https://github.com/svenger87/tiedenwerk/releases/latest/download/compose.yml"
  fi
  compose_url="${TIEDENWERK_COMPOSE_URL:-${KINBOARD_COMPOSE_URL:-$compose_url}}"

  # A tag set by hand that is plainly too old is refused before any download.
  local tag="${ONE_FILE_TAG:-$tag_default}"
  if [[ -n "$tag" ]]; then
    local rc=0
    version_older_than_min "$tag" || rc=$?
    if [[ $rc -eq 0 ]]; then refuse_old "$tag"; fi
  fi

  # The questions the RFC lists, and no more: the port and where the data lives.
  local port="$ONE_FILE_PORT" data_dir="$ONE_FILE_DATA_DIR"
  if [[ -z "$port" ]]; then
    port="$(ask "Port for Tiedenwerk [3001]: ")"
    port="${port:-3001}"
  fi
  if ! [[ "$port" =~ ^[0-9]{1,5}$ ]] || (( 10#$port < 1 || 10#$port > 65535 )); then
    fail "the port must be a number from 1 to 65535, not '$port'."
  fi
  port=$((10#$port))
  if [[ -z "$ONE_FILE_DATA_DIR" ]]; then
    data_dir="$(ask "Where should Tiedenwerk keep its data? Enter for Docker volumes (tiedenwerk-db, tiedenwerk-storage, tiedenwerk-config), or a folder: ")"
  fi
  if [[ -n "$data_dir" ]]; then
    case "$data_dir" in
      \~) data_dir="$HOME" ;;
      \~/*) data_dir="$HOME/${data_dir#\~/}" ;;
      /*) ;;
      *) data_dir="$PWD/$data_dir" ;;
    esac
    data_dir="${data_dir%/}"
    [[ -n "$data_dir" ]] || fail "the data folder can't be / itself."
    local sub
    for sub in db storage config; do
      if [[ -e "$data_dir/$sub" ]] && [[ -n "$(ls -A "$data_dir/$sub" 2>/dev/null || echo x)" ]]; then
        fail "$data_dir/$sub already holds data. This installer never changes an existing installation. Choose an empty folder."
      fi
    done
  else
    # With Docker volumes: an earlier install's would become this one's
    # (compose.yml moves the old kinboard-* volumes' data into its own).
    local existing
    existing="$(docker volume ls -q 2>/dev/null || true)"
    for prefix in tiedenwerk kinboard; do
      for svc in db storage config; do
        if grep -qx "$prefix-$svc" <<<"$existing"; then volumes="$volumes $prefix-$svc"; fi
      done
    done
  fi
  if [[ -n "$volumes" ]]; then
    fail "the Docker volume(s)$volumes already exist: an earlier install's data and secrets (kinboard-* is Tiedenwerk's name before the rename). This installer never changes an existing installation. To start that install again, put a compose.yml in a folder and run 'docker compose up -d' there: the current file moves kinboard-* volumes to tiedenwerk-* by itself. To install with a folder instead, use --data-dir. Removing the volumes deletes that data for good."
  fi

  # Everything happens in a staging folder next to the target, which becomes
  # the install only once every check passed: a refusal leaves nothing behind.
  local parent staging
  parent="$(dirname "$INSTALL_DIR")"
  mkdir -p "$parent" || fail "can't create $parent."
  staging="$(mktemp -d "$parent/.tiedenwerk-install.XXXXXX")" || fail "can't write to $parent."
  # shellcheck disable=SC2064  # the path is fixed now, on purpose
  trap "rm -rf '$staging'" EXIT

  echo "Downloading compose.yml from $compose_url"
  if ! curl -fsSL --retry 2 -o "$staging/compose.yml" "$compose_url"; then
    if [[ -n "$version" ]]; then
      fail "couldn't download compose.yml for Tiedenwerk $version ($compose_url). Check the version number: the file exists for $ONE_FILE_MIN and newer."
    fi
    fail "couldn't download compose.yml ($compose_url). The one-file install needs $ONE_FILE_MIN or newer; if the newest release is older, install with --git."
  fi

  # The image the file runs, from its one image line (#555): since the rename
  # `x-tiedenwerk-image: &tiedenwerk-image ${TIEDENWERK_IMAGE:-${KINBOARD_IMAGE:-<repo>}}:${TIEDENWERK_TAG:-${KINBOARD_TAG:-<tag>}}`,
  # before it (a --version from then) `x-kinboard-image: &kinboard-image ${KINBOARD_IMAGE:-<repo>}:${KINBOARD_TAG:-<tag>}`.
  # A file of the new shape needs an image that moves the old volumes.
  local image_line image_repo image_tag image renamed=0
  image_line="$(grep -E '^x-(tiedenwerk|kinboard)-image: &(tiedenwerk|kinboard)-image ' "$staging/compose.yml" | head -n1 || true)"
  if [[ "$image_line" =~ ^x-tiedenwerk-image:\ \&tiedenwerk-image\ \$\{TIEDENWERK_IMAGE:-\$\{KINBOARD_IMAGE:-([^}]+)\}\}:\$\{TIEDENWERK_TAG:-\$\{KINBOARD_TAG:-([^}]+)\}\}$ ]]; then
    renamed=1
  elif [[ "$image_line" =~ ^x-kinboard-image:\ \&kinboard-image\ \$\{KINBOARD_IMAGE:-([^}]+)\}:\$\{KINBOARD_TAG:-([^}]+)\}$ ]]; then
    renamed=0
  else
    fail "$compose_url is not Tiedenwerk's compose.yml (no x-tiedenwerk-image line)."
  fi
  image_repo="${ONE_FILE_IMAGE:-${BASH_REMATCH[1]}}"
  image_tag="${ONE_FILE_TAG:-${tag_default:-${BASH_REMATCH[2]}}}"
  image="$image_repo:$image_tag"

  # The variables the file reads, and nothing secret: those create themselves.
  # Under the names the file reads: TIEDENWERK_* for the current one, the old
  # KINBOARD_* for a release's file from before the rename.
  local p=TIEDENWERK_
  [[ $renamed -eq 1 ]] || p=KINBOARD_
  {
    echo "# Written by install.sh. Every line is optional; compose.yml explains them."
    echo "WEBAPP_PORT=$port"
    if [[ -n "$tag_default" || -n "$ONE_FILE_TAG" ]]; then
      echo "# Remove ${p}TAG to follow the newest release with Pull, then Up."
      echo "${p}TAG=$image_tag"
    fi
    if [[ -n "$ONE_FILE_IMAGE" ]]; then echo "${p}IMAGE=$ONE_FILE_IMAGE"; fi
    if [[ -n "$SITE_ADDRESS" ]]; then echo "SITE_URL=$SITE_ADDRESS"; fi
    if [[ -n "$data_dir" ]]; then
      echo "${p}DB_DIR=$data_dir/db"
      echo "${p}STORAGE_DIR=$data_dir/storage"
      echo "${p}CONFIG_DIR=$data_dir/config"
    fi
    if [[ $renamed -eq 1 ]]; then
      # compose.yml also mounts the pre-rename kinboard-* volumes, to move an
      # old install's data once; Compose creates every volume a file mounts,
      # so a new install would get three empty ones. This one is new (the
      # checks above refused old volumes), so the old names point at the new
      # locations, which the move skips as "the same folder".
      local db="${data_dir:+$data_dir/db}" storage="${data_dir:+$data_dir/storage}" config="${data_dir:+$data_dir/config}"
      echo "# A new install: no kinboard-* volumes to move from (see compose.yml). Keep these three lines."
      echo "KINBOARD_DB_DIR=${db:-tiedenwerk-db}"
      echo "KINBOARD_STORAGE_DIR=${storage:-tiedenwerk-storage}"
      echo "KINBOARD_CONFIG_DIR=${config:-tiedenwerk-config}"
    fi
  } >"$staging/.env"

  echo "Pulling the images (Tiedenwerk: $image)"
  (cd "$staging" && docker compose -p tiedenwerk-install pull) \
    || fail "couldn't pull the images. Check the network, and that $image exists."

  # The image itself has the last word: its version label, then whether it
  # carries kinboard-init at all (a main or sha- build has no version number).
  local label rc=0
  label="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' "$image" 2>/dev/null || true)"
  version_older_than_min "$label" || rc=$?
  if [[ $rc -eq 0 ]]; then refuse_old "$label (image $image)"; fi
  docker run --rm --entrypoint /bin/sh "$image" -c 'test -x /usr/local/bin/kinboard-init' >/dev/null 2>&1 \
    || refuse_old "in $image"
  if [[ $renamed -eq 1 ]]; then
    docker run --rm --entrypoint /bin/sh "$image" -c 'test -x /usr/local/bin/tiedenwerk-volume-move' >/dev/null 2>&1 \
      || fail "the image $image is older than this compose.yml (it has no tiedenwerk-volume-move, 1.50). Choose a newer ${p}TAG, or leave it unset."
  fi

  if [[ -n "$data_dir" ]]; then
    mkdir -p "$data_dir" || fail "can't create $data_dir."
  fi
  mv "$staging" "$INSTALL_DIR" || fail "can't create $INSTALL_DIR."
  trap - EXIT
  chmod 755 "$INSTALL_DIR"

  echo "Installing Tiedenwerk in $INSTALL_DIR"
  if ! (cd "$INSTALL_DIR" && docker compose up -d); then
    (cd "$INSTALL_DIR" && docker compose logs --no-color --tail 20 init db-init 2>/dev/null) >&2 || true
    fail "the stack did not start; the lines above say why. The install is in $INSTALL_DIR: fix the cause, then run 'docker compose up -d' there."
  fi

  local timeout="${TIEDENWERK_HEALTH_TIMEOUT:-${KINBOARD_HEALTH_TIMEOUT:-300}}" waited=0
  echo "Waiting for Tiedenwerk to answer (up to ${timeout}s)"
  until curl -fsS -o /dev/null --max-time 5 "http://localhost:$port/api/health" 2>/dev/null; do
    if (( waited >= timeout )); then
      (cd "$INSTALL_DIR" && docker compose ps -a) >&2 || true
      fail "Tiedenwerk did not answer on port $port within ${timeout}s. See 'docker compose logs webapp' in $INSTALL_DIR."
    fi
    sleep 3
    waited=$((waited + 3))
  done

  local address="$SITE_ADDRESS" lan=""
  if [[ -z "$address" ]]; then
    lan="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
    address="http://${lan:-localhost}:$port"
  fi
  echo
  echo "Tiedenwerk is ready: $address"
  echo "Open it in a browser and create your family; that first page is the whole setup."
  echo "Installation directory: $INSTALL_DIR (compose.yml and its .env)"
  if [[ -n "$data_dir" ]]; then
    echo "Your data and secrets: $data_dir (db, storage, config). Back up all three and keep the backups private."
  else
    echo "Your data and secrets: the Docker volumes tiedenwerk-db, tiedenwerk-storage and tiedenwerk-config. Back up all three and keep the backups private."
  fi
  echo "Update: cd \"$INSTALL_DIR\" && docker compose pull && docker compose up -d"
}

if [[ "$INSTALL_MODE" == one-file ]]; then
  install_one_file
  exit 0
fi

# ------------------------------------------------------------ git install

for command in git docker openssl; do
  command -v "$command" >/dev/null 2>&1 \
    || fail "'$command' is required. Install it, then run this command again."
done

docker compose version >/dev/null 2>&1 \
  || fail "Docker Compose v2 is required ('docker compose')."

if [[ -e "$INSTALL_DIR" ]]; then
  refuse_existing "$INSTALL_DIR"
fi

# The folder installs used before the rename. Running this again next to one is
# far more often an attempt to update it than a wish for a second install, and
# a second one would compete with it for the same ports and network. That
# install keeps its name and its kinboard-* containers; it updates with its
# own command. Naming a folder explicitly is how to get a second one anyway.
if [[ -z "${TIEDENWERK_DIR:-}${KINBOARD_DIR:-}" && -e "$OLD_DEFAULT_DIR" ]]; then
  fail "$OLD_DEFAULT_DIR already exists: that is an installation from before the rename, and it stays as it is, names included. To update it: cd $OLD_DEFAULT_DIR && git pull --ff-only && ./setup.sh --non-interactive && cd webapp/docker && ./start.sh up. To install a second, separate copy anyway, name its folder: TIEDENWERK_DIR=$INSTALL_DIR (and give it other ports in its .env)."
fi

# A pipe consumes stdin, so setup.sh cannot use its normal terminal detection.
# Reattach it to the terminal for the optional integration prompts. Headless
# runs need nothing: every device reaches the API at the address it opened
# Tiedenwerk from (RFC-018). TIEDENWERK_URL, when set, names that address for
# links handed to other apps.
has_terminal=0
if [[ -t 1 ]] && [[ -r /dev/tty ]] && [[ -w /dev/tty ]]; then
  has_terminal=1
fi

echo "Installing Tiedenwerk in $INSTALL_DIR"
git clone --depth 1 "$REPOSITORY" "$INSTALL_DIR"

setup_args=()
if [[ -n "$SITE_ADDRESS" ]]; then
  setup_args+=(--url "$SITE_ADDRESS")
fi

if [[ $has_terminal -eq 1 ]]; then
  "$INSTALL_DIR/setup.sh" "${setup_args[@]}" </dev/tty
else
  "$INSTALL_DIR/setup.sh" --non-interactive "${setup_args[@]}"
fi

(
  cd "$INSTALL_DIR/webapp/docker"
  ./start.sh up
)

site_url=$(grep -E '^SITE_URL=' "$INSTALL_DIR/webapp/docker/.env" | head -n1 | cut -d= -f2-)
echo
echo "Tiedenwerk is ready: ${site_url:-http://localhost:3001}"
echo "Installation directory: $INSTALL_DIR"
echo "Keep that directory: it contains your configuration and upgrade tools."
