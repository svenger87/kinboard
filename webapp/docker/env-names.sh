# env-names.sh: the renamed settings, for every shell script that reads them.
#
# Sourced (POSIX sh: busybox ash, dash, bash), never run. Every setting that
# carried the product's name was KINBOARD_<X> and is TIEDENWERK_<X> now. Both
# work until 2.0: the new name wins, the old one is read when the new one is
# unset or empty, and nobody's .env is rewritten for them (`./start.sh
# migrate-env` does it on request). webapp/src/lib/env.ts applies the same
# rule inside the app.
#
# One rule, applied once at the top of each script: tw_env_alias makes the two
# names of every setting agree, in the environment. A TIEDENWERK_<X> that is
# set wins and is copied over KINBOARD_<X>; a KINBOARD_<X> set alone is copied
# to TIEDENWERK_<X>. Everything after it reads TIEDENWERK_<X> and gets the
# value whichever name the household used; every process it starts gets both,
# so an older script or image that reads only KINBOARD_<X> keeps working.
# A script that decides a value itself and hands it on (a one-off tag for a
# child, say) sets it with tw_env_set, which sets both. At 2.0 the old half
# of each function goes, and nothing that reads a setting has to change.
#
# Where this file lives: webapp/docker/ for a git install (start.sh,
# kinboard-self-update.sh, move-to-aio.sh, kinboard-updater.sh source it from
# their own folder), /scripts/ in the webhook and updater image, and
# /usr/local/lib/env-names.sh in the webapp and all-in-one images (the
# entrypoint and every s6 step). One file, copied; e2e/env-rename.spec.ts
# holds the copies to it.

TW_ENV_NEW=TIEDENWERK_
TW_ENV_OLD=KINBOARD_

# The settings a household sets itself, by the part after the prefix: the ones
# the documentation and templates name. Only these are announced when the old
# name is the one in use; the rest are the images' and the rigs' own wiring,
# which keep their names.
TW_ENV_USER_KEYS="TAG PROJECT_DIR DEMO_FAMILY_CODE BACKUP_DIR IMAGE_SEARCH PRESENCE_TOKEN URL DIR REPOSITORY
IMAGE UPDATER_IMAGE POSTGRES_IMAGE POSTGRES_TAG WEBHOOK_IMAGE WEBHOOK_TAG
DB_DIR STORAGE_DIR CONFIG_DIR
POSTGRES_PASSWORD JWT_SECRET CRON_SECRET PRESENCE_SENSOR_TOKEN VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY ANON_KEY SERVICE_ROLE_KEY
UPDATE_TICK TICK_INTERVAL HEALTH_TIMEOUT HEALTH_POLL SMOKE_TIMEOUT REGISTRY_TIMEOUT INSECURE_REGISTRIES LOG_MAX
AIO_CONTAINER PG_UPGRADE PG_UPGRADE_TIMEOUT PG_ROLLBACK PG_ROLLBACK_WINDOW
BACKUP_SCHEDULE BACKUP_TIME BACKUP_DAY BACKUP_KEEP BACKUP_PATH"

# Names (after the prefix) that were read under the old name only; set by
# tw_env_alias for tw_env_note_legacy.
TW_ENV_LEGACY=""

# The part after TIEDENWERK_ of every such variable in the environment, one
# per line. `env` prints a value with a newline in it over several lines; a
# line that only looks like NAME=… is filtered to a valid name, so the worst
# it can do is name a variable that is not set, which changes nothing.
tw_env_names() {
  env 2>/dev/null | sed -n "s/^$1\([A-Za-z0-9_][A-Za-z0-9_]*\)=.*/\1/p" | sort -u
}

# Copy every TIEDENWERK_<X> that is set and not empty over KINBOARD_<X>, and
# every KINBOARD_<X> that is the only one of the two set to TIEDENWERK_<X>,
# noting it. Both exported. Idempotent.
tw_env_alias() {
  for _tw_k in $(tw_env_names "$TW_ENV_NEW"); do
    eval "_tw_v=\${$TW_ENV_NEW$_tw_k:-}"
    if [ -n "$_tw_v" ]; then
      eval "$TW_ENV_OLD$_tw_k=\$_tw_v"
      export "$TW_ENV_OLD$_tw_k"
    fi
  done
  for _tw_k in $(tw_env_names "$TW_ENV_OLD"); do
    eval "_tw_n=\${$TW_ENV_NEW$_tw_k:-}"
    eval "_tw_o=\${$TW_ENV_OLD$_tw_k:-}"
    if [ -z "$_tw_n" ] && [ -n "$_tw_o" ]; then
      eval "$TW_ENV_NEW$_tw_k=\$_tw_o"
      export "$TW_ENV_NEW$_tw_k"
      case " $TW_ENV_LEGACY " in *" $_tw_k "*) ;; *) TW_ENV_LEGACY="${TW_ENV_LEGACY:+$TW_ENV_LEGACY }$_tw_k" ;; esac
    fi
  done
  unset _tw_k _tw_v _tw_n _tw_o
  return 0
}

# tw_env_pick X…: the same for the named settings only (the part after the
# prefix), on shell variables whether exported or not, for a script that
# loads chosen keys from .env into variables of its own (start.sh). Exports
# nothing it did not find exported.
tw_env_pick() {
  for _tw_k in "$@"; do
    eval "_tw_n=\${$TW_ENV_NEW$_tw_k:-}"
    eval "_tw_o=\${$TW_ENV_OLD$_tw_k:-}"
    if [ -n "$_tw_n" ]; then
      eval "$TW_ENV_OLD$_tw_k=\$_tw_n"
    elif [ -n "$_tw_o" ]; then
      eval "$TW_ENV_NEW$_tw_k=\$_tw_o"
      case " $TW_ENV_LEGACY " in *" $_tw_k "*) ;; *) TW_ENV_LEGACY="${TW_ENV_LEGACY:+$TW_ENV_LEGACY }$_tw_k" ;; esac
    fi
  done
  unset _tw_k _tw_n _tw_o
  return 0
}

# tw_env_note_legacy_file FILE [SAY]: the same note for every user-facing
# setting that FILE (a .env) sets only under its old name. Names only.
tw_env_note_legacy_file() {
  for _tw_k in $TW_ENV_USER_KEYS; do
    grep -qE "^[[:space:]]*$TW_ENV_OLD$_tw_k=.+" "$1" 2>/dev/null || continue
    ! grep -qE "^[[:space:]]*$TW_ENV_NEW$_tw_k=.+" "$1" 2>/dev/null || continue
    _tw_line="note: $TW_ENV_OLD$_tw_k is the old name for $TW_ENV_NEW$_tw_k; it keeps working until 2.0."
    if [ -n "${2:-}" ]; then "$2" "$_tw_line"; else echo "$_tw_line" >&2; fi
  done
  unset _tw_k _tw_line
  return 0
}

# tw_env_set X VALUE: set and export TIEDENWERK_X and KINBOARD_X both, for a
# value this script decides (and hands to Compose or a child) itself.
tw_env_set() {
  eval "$TW_ENV_NEW$1=\$2; $TW_ENV_OLD$1=\$2"
  export "$TW_ENV_NEW$1" "$TW_ENV_OLD$1"
}

# tw_env_is_user X: whether X (after the prefix) is one a household sets.
tw_env_is_user() {
  for _tw_u in $TW_ENV_USER_KEYS; do
    if [ "$_tw_u" = "$1" ]; then unset _tw_u; return 0; fi
  done
  unset _tw_u
  return 1
}

# One line per user-facing setting read under its old name, through $1 (a
# function or command that takes the line; default: stderr). Names only, never
# a value: several of them are secrets.
tw_env_note_legacy() {
  for _tw_k in $TW_ENV_LEGACY; do
    tw_env_is_user "$_tw_k" || continue
    _tw_line="note: $TW_ENV_OLD$_tw_k is the old name for $TW_ENV_NEW$_tw_k; it keeps working until 2.0."
    if [ -n "${1:-}" ]; then "$1" "$_tw_line"; else echo "$_tw_line" >&2; fi
  done
  unset _tw_k _tw_line
  return 0
}

# tw_env_file_value FILE NAME: NAME's value in a .env-style FILE as written
# there (quotes removed), the new name's line first: for NAME KINBOARD_X (or
# TIEDENWERK_X), TIEDENWERK_X= if the file has it with a value, else
# KINBOARD_X=. Any other NAME is read as it is. Nothing when neither is there.
tw_env_file_value() {
  case "$2" in
    "$TW_ENV_NEW"*) _tw_r="${2#"$TW_ENV_NEW"}" ;;
    "$TW_ENV_OLD"*) _tw_r="${2#"$TW_ENV_OLD"}" ;;
    *) _tw_r="" ;;
  esac
  if [ -n "$_tw_r" ]; then
    _tw_v="$(grep -E "^$TW_ENV_NEW$_tw_r=" "$1" 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '"' || true)"
    [ -n "$_tw_v" ] || _tw_v="$(grep -E "^$TW_ENV_OLD$_tw_r=" "$1" 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '"' || true)"
  else
    _tw_v="$(grep -E "^$2=" "$1" 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '"' || true)"
  fi
  printf '%s\n' "$_tw_v"
  unset _tw_r _tw_v
}
