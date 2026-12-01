#!/usr/bin/env bash
# ./start.sh migrate-env: rename the old KINBOARD_<X> settings in .env to
# TIEDENWERK_<X>, after a backup copy. Optional, and only when asked: both
# names keep working until 2.0, and nothing else ever rewrites .env (start.sh
# itself never writes it, #539). Run it after updating to a release that knows
# the new names; an older release's compose files read only the old ones.
#
# Which keys: env-names.sh's TW_ENV_USER_KEYS, the settings a household sets
# itself. Prints the names it changed, never a value (several are secrets).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
[[ -f .env ]] || { echo "error: no .env in $SCRIPT_DIR; nothing to rename." >&2; exit 1; }
# shellcheck source=env-names.sh
. ./env-names.sh
RENAMED_ENV_KEYS="$(printf '%s' "$TW_ENV_USER_KEYS" | tr '\n' ' ')"

# Rename KINBOARD_<X>= lines in .env to TIEDENWERK_<X>=, after a backup copy.
# A key whose new name is already in the file is commented out instead, so the
# file never holds the same setting twice. Prints every line it changed.
migrate_env() {
  local backup changed=0 key
  backup=".env.pre-migrate-env-$(date +%Y%m%d-%H%M%S)"
  for key in $RENAMED_ENV_KEYS; do
    if grep -qE "^[[:space:]]*KINBOARD_${key}=" .env; then changed=1; fi
  done
  if [[ $changed -eq 0 ]]; then
    echo "→ .env has no KINBOARD_* settings to rename; nothing changed."
    return 0
  fi
  # .env holds every secret of the install, so neither copy of it may be
  # readable by more people than .env itself: the backup is created under
  # umask 077 and then given .env's own mode and owner (cp -p), and the
  # working copy comes from mktemp (0600), in this directory so the write-back
  # below stays on one filesystem. The trap removes the working copy on every
  # way out, an error under set -e included.
  local tmp
  (umask 077 && cp -p .env "$backup")
  echo "→ backup (same owner and mode as .env): $SCRIPT_DIR/$backup"
  tmp="$(umask 077 && mktemp .env.migrate-env.XXXXXX)"
  # Expanded now, not at exit: $tmp is local to this function.
  # shellcheck disable=SC2064
  trap "rm -f '$tmp'" EXIT
  # Only key names are printed: PRESENCE_TOKEN is a secret.
  if ! awk -v keys="$RENAMED_ENV_KEYS" '
    BEGIN { n = split(keys, k, " ") }
    # First pass: which new names the file already sets.
    # A new name with an empty value does not count: the old line has the
    # value, and the empty one is dropped so it cannot shadow it.
    NR == FNR {
      for (i = 1; i <= n; i++) {
        if ($0 ~ "^[ \t]*TIEDENWERK_" k[i] "=.") has[k[i]] = 1
        if ($0 ~ "^[ \t]*KINBOARD_" k[i] "=.") oldval[k[i]] = 1
      }
      next
    }
    {
      line = $0
      for (i = 1; i <= n; i++) {
        if (line ~ "^[ \t]*TIEDENWERK_" k[i] "=[ \t]*$" && oldval[k[i]] && !has[k[i]]) {
          line = ""
          print "  TIEDENWERK_" k[i] "  ->  empty line removed (the old line has the value)" > "/dev/stderr"
          break
        }
        if (line ~ "^[ \t]*KINBOARD_" k[i] "=") {
          if (has[k[i]]) {
            line = "# " line "   # superseded by TIEDENWERK_" k[i] " (start.sh migrate-env)"
            print "  KINBOARD_" k[i] "  ->  commented out (TIEDENWERK_" k[i] " is already set)" > "/dev/stderr"
          } else {
            sub("KINBOARD_" k[i] "=", "TIEDENWERK_" k[i] "=", line)
            has[k[i]] = 1
            print "  KINBOARD_" k[i] "  ->  TIEDENWERK_" k[i] > "/dev/stderr"
          }
          break
        }
      }
      if (line != "" || $0 == "") print line
    }
  ' .env .env > "$tmp"; then
    echo "ERROR: rename failed; .env is unchanged (backup: $SCRIPT_DIR/$backup)" >&2
    exit 1
  fi
  # Written over, not moved over: .env keeps its owner and permissions.
  if ! cat "$tmp" > .env; then
    echo "ERROR: could not write .env; it may be incomplete. Restore it: cp -p $SCRIPT_DIR/$backup $SCRIPT_DIR/.env" >&2
    exit 1
  fi
  rm -f "$tmp"
  trap - EXIT
  echo "→ renamed. Recreate the stack to use it: ./start.sh up"
}

migrate_env
