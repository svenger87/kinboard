#!/bin/sh
# tiedenwerk-volume-move: the one-time move of a one-file install's data from
# its kinboard-* volumes to the tiedenwerk-* ones (compose.yml, from the
# release that renamed them). POSIX sh; runs in BusyBox (the webapp image,
# Alpine) and in the database images (supabase/postgres and
# tiedenwerk-postgres, both BusyBox too).
#
#   tiedenwerk-volume-move KIND NEW OLD [-- COMMAND...]
#
#   KIND  db, storage or config: what the volume holds, which decides what
#         counts as data in it and, for db, the check for a running database.
#         db-precheck: only that check, run by init before anything moves
#         (NEW may be read-only there); see below.
#   NEW   where the new volume (or folder) is mounted, read-write.
#   OLD   where the old one is mounted, read-write; not there at all when the
#         compose file names no old volume (nothing to do).
#   COMMAND  exec'd once the move is done or not needed. Nothing is exec'd
#         when anything is refused: the exit status is 1 and the reason is in
#         the log.
#
# Who calls it, and why there (compose.yml): `init` first runs db-precheck
# (a database still running on the old volume stops everything before the
# config moves), then moves the config; the new `db` container moves the
# database before PostgreSQL starts; the new `webapp` moves the uploaded
# files before its server starts. Compose stops every old container before
# it starts the first new one, so nothing writes what is copied. init
# installs this file into the config volume (/tiedenwerk/bin/), because the
# database image is not ours.
#
# The states, recorded in NEW/.tiedenwerk-move (state=…), written last at each
# step, each through a temporary name and a rename:
#
#   copying   the copy started. Only what this script put there: the next
#             start clears NEW (but for an updater's log in a config) and
#             copies again.
#   copied    the copy is complete. OLD is still where the data lives: if the
#             next start finds OLD whole, it copies again (OLD may have been
#             used in between), so NEW is never trusted before the next step.
#   (aside)   OLD's content is renamed into OLD/moved-to-tiedenwerk/. From the
#             moment that folder exists, NEW is where the data lives; a start
#             that finds the folder with state=copied finishes the renames.
#   moved     done. From now on: nothing to do, unless OLD has data again (an
#             old compose file was started on it after the move): then both
#             have data and this refuses rather than pick one.
#   same      NEW and OLD are one folder (both names set to it); for db, the
#             running-database check was done once.
#
# After a move, OLD holds the aside folder and a note, MOVED-TO-TIEDENWERK.txt
# (written again if OLD was emptied or removed and recreated). An old compose
# file's PostgreSQL then finds a data folder that is not empty and holds no
# database, and refuses to start instead of running on an empty or last
# week's database.
#
# Never deleted or overwritten: anything in OLD; anything in NEW that this
# script did not put there.
#
# Refused (exit 1), each with what to do, and with both sides' size and last
# change where both hold data:
#   - NEW holds data that this script did not put there while OLD holds data
#     too (two installs' data; which one is meant is the household's call);
#   - state=moved and OLD has data again (an old compose file ran after the
#     move);
#   - db: a PostgreSQL may still be running on OLD (another stack), see
#     live_check below;
#   - not enough free space for the copy;
#   - a copy cut short whose source has since gone.
set -eu

MARK=.tiedenwerk-move
ASIDE=moved-to-tiedenwerk
NOTE=MOVED-TO-TIEDENWERK.txt
# The atime the live check sets on postmaster.pid: 2000-01-01, before any
# read a running PostgreSQL could make.
PROBE_STAMP="2000-01-01 00:00:00"
# Where init records a passed check, so that the db container doesn't wait a
# second time (the config volume: written by init, read-only in db).
CHECK_RECORD="${TIEDENWERK_MOVE_CHECK_RECORD:-/tiedenwerk/bin/.db-checked}"

kind="${1:-}"
new="${2:-}"
old="${3:-}"
[ "$#" -ge 3 ] && shift 3 || shift "$#"
if [ "${1:-}" = "--" ]; then shift; fi

tag="[tiedenwerk-volume-move $kind]"
log() { printf '%s %s\n' "$tag" "$*" >&2; }
refuse() {
  log "REFUSED: $*"
  log "This step deleted nothing. Start again once that is sorted out."
  exit 1
}
done_() {
  if [ "$#" -gt 0 ]; then exec "$@"; fi
  exit 0
}
usage() { log "usage: tiedenwerk-volume-move db|storage|config|db-precheck NEW OLD [-- COMMAND...]"; exit 2; }

case "$kind" in
  db | storage | config | db-precheck) ;;
  *) usage ;;
esac
[ -n "$new" ] && [ -n "$old" ] || usage

# The old volume isn't mounted: this compose file names none (a store listing,
# or a file that dropped the old names).
if [ ! -d "$old" ]; then
  done_ "$@"
fi
[ -d "$new" ] || refuse "$new is not a folder; mount the new volume there"

same=""
if [ "$(stat -L -c '%d:%i' "$new")" = "$(stat -L -c '%d:%i' "$old")" ]; then same=1; fi

# The entries of a folder, one per line, without . and ..; lost+found (the root
# of a disk) never counts.
entries() {
  find "$1" -mindepth 1 -maxdepth 1 ! -name lost+found
}

# What of OLD this kind moves: the config only its secrets and the updater's
# state (never a folder that happens to sit inside it); the others all of it.
# Never the aside folders or the note.
moved_entries() {
  entries "$old" | while IFS= read -r e; do
    n="${e##*/}"
    case "$n" in "$ASIDE" | "$ASIDE".* | "$NOTE") continue ;; esac
    if [ "$kind" = config ]; then
      case "$n" in secrets | updater) ;; *) continue ;; esac
    fi
    printf '%s\n' "$e"
  done
}

state() {
  sed -n 's/^state=//p' "$new/$MARK" 2>/dev/null | head -n 1
}

set_state() {
  printf 'state=%s\nfrom=%s\nkind=%s\nat=%s\n' "$1" "$old" "$kind" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" >"$new/$MARK.tmp"
  sync
  mv -f "$new/$MARK.tmp" "$new/$MARK"
  sync
}

# Whether OLD holds data, outside the folder its content is moved aside into.
old_has_data() {
  case "$kind" in
    # A cluster: the file PostgreSQL itself treats as "initialised".
    db | db-precheck) [ -f "$old/PG_VERSION" ] ;;
    # The secrets; an updater from an old compose file that is still running
    # may write its log (updater/) there, which is not data to move again.
    config) [ -d "$old/secrets" ] && [ -n "$(entries "$old/secrets")" ] ;;
    storage) [ -n "$(moved_entries)" ] ;;
  esac
}

# Whether NEW holds anything besides what this script and init put there
# (the marker, the move script and init's check record in bin/, an updater's
# log in updater/ from an updater that started before init).
new_foreign() {
  entries "$new" | while IFS= read -r e; do
    case "${e##*/}" in
      "$MARK" | "$MARK.tmp") continue ;;
    esac
    if [ "$kind" = config ]; then
      case "${e##*/}" in bin | updater) continue ;; esac
    fi
    printf '%s\n' "$e"
  done
}
new_has_data() { [ -n "$(new_foreign)" ]; }

# "12 MB, last changed 2026-11-28 21:04" for a refusal: which side is the
# household's is theirs to decide, with this in hand.
describe() {
  kb="$(du -sk "$1" 2>/dev/null | cut -f1)"
  newest="$(find "$1" -type f ! -name "$MARK" -exec stat -c '%Y' {} + 2>/dev/null | sort -n | tail -n 1)"
  when="never"
  [ -n "$newest" ] && when="$(date -u -d "@$newest" '+%Y-%m-%d %H:%M UTC' 2>/dev/null || echo "$newest")"
  printf '%s: %s MB, last changed %s' "$1" "$(( ${kb:-0} / 1024 ))" "$when"
}

# The note in OLD that keeps an old compose file's database from starting on
# it after the move (and says where the data went).
write_note() {
  [ -e "$old/$NOTE" ] && return 0
  {
    echo "This volume's data was moved to the tiedenwerk-* volumes by the compose.yml of the rename."
    echo "What was here before the move is in moved-to-tiedenwerk/ (if it is still there)."
    echo "This file stops an older compose.yml from starting a new, empty database here."
    echo "Going back: UPGRADING.md, \"The one-file install: new names\"."
  } >"$old/$NOTE.tmp" 2>/dev/null && mv -f "$old/$NOTE.tmp" "$old/$NOTE" 2>/dev/null || true
}

# db only: whether a PostgreSQL may be running on OLD, which is the one thing a
# copy must never read. Compose stops the old database before it starts this
# container, so normally there is no postmaster.pid (a clean stop removes it).
# With one, the old PostgreSQL was either killed (Docker's stop timeout: a
# stopped, crash-consistent cluster, which recovers on its next start and is
# safe to copy) or is still running, from another stack on the same volume.
# Another container's processes can't be seen from here, and PostgreSQL's own
# lock check can't tell either (the PID in the file is 1 in every container),
# but a running postmaster reads postmaster.pid at least every two minutes
# (RecheckDataDirLockFile, once a minute when it wakes), and a read updates
# the file's access time: set it to 2000, wait, look. Only on a filesystem
# that updates access times at all, which our own read afterwards tells.
pid_stat() { stat -c '%i:%Y:%s' "$1" 2>/dev/null; }
live_check() {
  pid="$old/postmaster.pid"
  [ -e "$pid" ] || return 0
  if [ "$kind" = db ] && [ -f "$CHECK_RECORD" ]; then
    rec="$(cat "$CHECK_RECORD" 2>/dev/null || true)"
    now="$(date +%s)"
    if [ "${rec% *}" = "$(pid_stat "$pid")" ] && [ $(( now - ${rec##* } )) -lt 900 ]; then
      log "init checked a moment ago that no PostgreSQL runs on the old database"
      return 0
    fi
  fi
  wait_s="${TIEDENWERK_MOVE_PROBE_SECONDS:-130}"
  log "the old database left postmaster.pid behind: checking for $wait_s s that no PostgreSQL still runs on it"
  touch -a -d "$PROBE_STAMP" "$pid" || refuse "cannot check whether a PostgreSQL still runs on $old (touch $pid failed)"
  set_at="$(stat -c '%X' "$pid")"
  sleep "$wait_s"
  now_at="$(stat -c '%X' "$pid")"
  if [ "$now_at" != "$set_at" ]; then
    refuse "a PostgreSQL is still running on the old database ($old): another stack on the same kinboard-db volume or folder? Stop it (docker ps shows every container), then start this one again. Copying or starting a database a running PostgreSQL uses would damage it"
  fi
  cat "$pid" >/dev/null
  if [ "$(stat -c '%X' "$pid")" = "$set_at" ]; then
    refuse "cannot tell whether a PostgreSQL still runs on $old: this filesystem doesn't record reads (noatime). If no other Kinboard or Tiedenwerk runs on this machine (docker ps), delete postmaster.pid in the old database folder and start again"
  fi
  touch -a "$pid" 2>/dev/null || true
  log "no PostgreSQL runs on it: the old database was stopped, not shut down; it recovers on its first start, like after a power cut"
  if [ "$kind" = db-precheck ]; then
    mkdir -p "$(dirname "$CHECK_RECORD")" && printf '%s %s\n' "$(pid_stat "$pid")" "$(date +%s)" >"$CHECK_RECORD" 2>/dev/null || true
  fi
}

# init's check, before anything moves: the running-database check where the
# db step will copy the old database. Not for a folder shared by both names:
# nothing is copied from it, and init runs while this stack's own database
# still runs on it (Compose recreates db after init), so a check here would
# find that one and refuse every update. The db step checks a shared folder
# instead, once Compose has stopped the old database container.
if [ "$kind" = db-precheck ]; then
  if [ -z "$same" ] && [ "$(state)" != moved ] && old_has_data; then
    live_check
  fi
  done_ "$@"
fi

if [ -n "$same" ]; then
  # One folder under both names: nothing to move. For a database, the first
  # start under this file still makes sure no other stack runs on it (two
  # stacks no longer clash on a container name).
  # Not on an empty folder (a new install): PostgreSQL's initdb wants it
  # empty. The next start of db, after Compose stopped this one, records it.
  if [ "$kind" = db ] && [ -f "$old/PG_VERSION" ] && [ "$(state)" != same ]; then
    live_check
    set_state same
  fi
  log "the old and the new location are the same folder: nothing to move"
  done_ "$@"
fi

# clear_new: only ever after `copying` or `copied` (what this script put
# there); an updater's log and init's files in a config stay.
clear_new() {
  entries "$new" | while IFS= read -r e; do
    if [ "$kind" = config ]; then
      case "${e##*/}" in bin | updater) continue ;; esac
    fi
    rm -rf "$e"
  done
}

space_check() {
  need="$(moved_entries | while IFS= read -r e; do du -sk "$e" 2>/dev/null | cut -f1; done | awk '{ s += $1 } END { print s + 0 }')"
  free="${TIEDENWERK_MOVE_TEST_FREE_KB:-$(df -Pk "$new" | awk 'NR == 2 { print $4 }')}"
  want=$(( need + need / 10 + 102400 ))
  if [ "${free:-0}" -lt "$want" ]; then
    refuse "not enough free space for the copy: it needs about $(( want / 1024 )) MB (the old data, $(( need / 1024 )) MB, and some room), $(( ${free:-0} / 1024 )) MB are free where $new is. The old data stays where it is until you remove it, so the move needs room for a second copy"
  fi
}

copy() {
  space_check
  log "copying $old to $new"
  set_state copying
  # The new folder gets the old one's owner and mode (PostgreSQL insists on its own).
  chown "$(stat -c '%u:%g' "$old")" "$new"
  chmod "$(stat -c '%a' "$old")" "$new"
  moved_entries | while IFS= read -r e; do
    # A killed PostgreSQL's lock file; the copy starts without one.
    if [ "$kind" = db ] && [ "${e##*/}" = postmaster.pid ]; then continue; fi
    cp -a "$e" "$new/"
  done
  sync
  set_state copied
  if [ "${TIEDENWERK_MOVE_TEST_STOP:-}" = after-copy ]; then
    log "test stop after the copy"; exit 99
  fi
  log "copied: $(moved_entries | grep -c . || true) entries"
}

# Renames what was moved out of OLD into OLD/moved-to-tiedenwerk/.
aside() {
  mkdir -p "$old/$ASIDE"
  chmod 0700 "$old/$ASIDE"
  sync
  if [ "${TIEDENWERK_MOVE_TEST_STOP:-}" = aside-started ]; then
    log "test stop after the aside folder"; exit 99
  fi
  moved_entries | while IFS= read -r e; do
    mv "$e" "$old/$ASIDE/"
  done
  sync
  write_note
  sync
  set_state moved
  log "done: the old volume's content is now in its folder $ASIDE/ (kept, not deleted; UPGRADING.md says how to go back)"
}

st="$(state)"
if [ "$st" = moved ]; then
  if old_has_data; then
    refuse "both hold data: the data was moved from $old to $new, and $old has data again since (an older compose.yml was started on it?). $(describe "$new"); $(describe "$old"). Which one is meant is yours to decide; removing either deletes it for good, so look at both first (UPGRADING.md, \"Going back\")"
  fi
  write_note
  done_ "$@"
fi

# An empty aside folder (left by someone who moved the old content back, as
# UPGRADING.md's way back does) means nothing.
if [ -d "$old/$ASIDE" ] && [ "$st" != copied ] && [ -z "$(entries "$old/$ASIDE")" ]; then
  rmdir "$old/$ASIDE"
fi

if [ -e "$old/$ASIDE" ]; then
  if [ "$st" = copied ]; then
    log "finishing a move that was cut short after the copy"
    aside
    done_ "$@"
  fi
  if ! old_has_data; then
    # OLD holds nothing but the aside folder: moved before, and NEW is what it is.
    done_ "$@"
  fi
  # Data next to the aside folder, and no record of a finished copy in NEW:
  # the way back was taken (UPGRADING.md: the data copied back, the new
  # volume removed), so OLD is where the data lives again, and the aside
  # folder is the state before the first move. Kept under a dated name, out
  # of the way; then moved like the first time. With anything in NEW,
  # refused below as two installs' data.
  case "$st" in
    copying) ;;
    *) if new_has_data; then
         refuse "both hold data: $new (no record of a move) and $old (next to its $ASIDE/ folder from an earlier move). $(describe "$new"); $(describe "$old"). Which one is meant is yours to decide; removing either deletes it for good"
       fi ;;
  esac
  [ "$kind" = db ] && live_check
  stale="$ASIDE.$(date -u '+%Y%m%dT%H%M%SZ')"
  log "the old volume was used again after an earlier move: keeping that move's leftover as $stale/"
  mv "$old/$ASIDE" "$old/$stale"
  sync
fi

if old_has_data; then
  case "$st" in
    copying | copied)
      log "a copy from an earlier start was not finished (state=$st): starting it again"
      [ "$kind" = db ] && live_check
      clear_new
      ;;
    *)
      if new_has_data; then
        refuse "both hold data: $new (no record of a move) and $old. $(describe "$new"); $(describe "$old"). Which one is meant is yours to decide: to move the old one here, empty or remove the new one and start again; to keep the new one, remove the old one. Removing either deletes it for good"
      fi
      [ "$kind" = db ] && live_check
      ;;
  esac
  copy
  aside
  done_ "$@"
fi

# Nothing to move.
case "$st" in
  copying | copied)
    refuse "$new holds a copy that was cut short, and its source $old is empty now. Was the old volume emptied or replaced? Put it back, or remove $new to start without it"
    ;;
esac
done_ "$@"
