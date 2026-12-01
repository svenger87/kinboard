#!/usr/bin/env bash
# test-backup-restore.sh — take a database backup, lose everything, put it back.
#
# Phase 0 asks for an automated backup/restore test against the *current*
# schema, and the "current schema" half is the point. Tiedenwerk already has an
# application-level export/import round trip (e2e/restore.spec.ts), which
# checks that a family's data survives a trip through /api/export and
# /api/import. That is a different promise from the one a self-hoster actually
# relies on at 23:00 when a disk has died: a `pg_dump` taken by yesterday's
# version, restored into today's image.
#
# The failure this guards against is not "the dump is corrupt". It is that a
# dump restores fine and then the *current* migrations will not apply on top of
# it — an ordering assumption, an object created outside a migration, a
# constraint that only holds for data created after it existed. Nobody
# discovers that until they need the backup, which is the worst possible moment
# to discover it.
#
# What one run does:
#   1. build the image under test and bring up a clean stack
#   2. seed the demo family, and record what is in it
#   3. pg_dump the whole cluster, the way a self-hoster's backup would
#   4. destroy everything — containers, volumes, the data directory
#   5. bring up a bare database and restore the dump into it
#   6. start the current webapp against the restored database, so its
#      migrations run over restored data rather than an empty schema
#   7. assert the family, its rows, and the schema all came back, that an
#      uploaded photo is still served, and that the app answers
#
# Uploaded files are checked because they are the half a dump does not hold.
# Family photos live on disk under ${DATA_DIR}/storage/, their records live in
# storage.objects, and until this rig seeded one it compared row counts in
# public.* only — so it would have passed, green, on a build that lost every
# photograph a household had uploaded. A guard that cannot fail is not a guard.
#
# Usage:
#   KINBOARD_RIG=1 scripts/rigs/test-backup-restore.sh          # one full cycle
#   KINBOARD_RIG=1 scripts/rigs/test-backup-restore.sh 3        # repeat, for a flapping failure
set -uo pipefail

RIG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# A developer test, not an updater: nothing below runs unless asked for.
# shellcheck source=rig-intent.sh
. "$RIG_DIR/rig-intent.sh"
rig_require_intent "$@"; set -- "${RIG_ARGS[@]}"
REPO_ROOT="$(cd "$RIG_DIR/../.." && pwd)"
DOCKER_DIR="$REPO_ROOT/webapp/docker"
cd "$DOCKER_DIR" || exit 1

ITERATIONS="${1:-1}"

RIG_PROJECT="kbbak"
# Overridable so the same rig runs on a CI runner, which has no
# /mnt/user. The default stays the Unraid path this is developed on.
RIG_DATA="${RIG_DATA:-/mnt/user/appdata/kinboard-backup-data}"
RIG_WEBAPP_PORT=3041
RIG_POSTGRES_PORT=5472
RIG_GO2RTC_HTTP_PORT=1996
RIG_GO2RTC_WEBRTC_PORT=8586
RIG_NETWORK_SUBNET="10.222.0.0/24"
RIG_DEMO_CODE="BKUP01"

# shellcheck source=test-rig-common.sh
. "$RIG_DIR/test-rig-common.sh"

RIG_COMPOSE=(-f docker-compose.yml -f docker-compose.build.yml)
DUMP_DIR="$(mktemp -d)"
DUMP="$DUMP_DIR/kinboard.sql"
STORAGE_TAR="$DUMP_DIR/storage.tar.gz"

# A real 2x2 JPEG. Small enough to inline, real enough that storage stores it
# the way it stores a household's photographs — which is the point, since what
# is being tested is whether it comes back.
RIG_JPEG_B64='/9j/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABAb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCIAOr3/9k='
RIG_PHOTO_OBJECT=""
RIG_FAMILY=""

# The storage directory belongs to the container that writes it, so on a CI
# runner — where this does not run as root — reading it is fine and writing
# into it after a teardown is not. `rig_destroy_data` has the same problem and
# solves it with a container; this uses sudo. (Until 1.15 it also needed GNU
# tar for --xattrs; uploaded files are plain files now and need nothing.)
#
# On the Unraid host this is already root and the prefix stays empty, which
# matters because sudo is not installed there.
rig_tar() {
  if [ "$(id -u)" -eq 0 ]; then tar "$@"; else sudo tar "$@"; fi
}

# Put one photo in the library the way a family does: joined as a device,
# uploaded through the app's own route.
seed_photo() {
  printf '%s' "$RIG_JPEG_B64" | base64 -d > "$DUMP_DIR/rig-photo.jpg" || return 1
  curl -s -c "$DUMP_DIR/jar" -X POST "$BASE_URL/api/session/join" -H 'content-type: application/json' \
    -d '{"joinCode":"DEMO01","hardwareId":"claude-backup-rig","deviceName":"claude-backup-rig"}' > "$DUMP_DIR/join.json"
  RIG_FAMILY=$(sed -n 's/.*"family":{"id":"\([^"]*\)".*/\1/p' "$DUMP_DIR/join.json")
  [ -n "$RIG_FAMILY" ] || return 1
  curl -s -b "$DUMP_DIR/jar" -F "photo=@$DUMP_DIR/rig-photo.jpg;type=image/jpeg" -F "family_id=$RIG_FAMILY" \
    "$BASE_URL/api/photos/upload" > "$DUMP_DIR/photo.json"
  RIG_PHOTO_OBJECT=$(sed -n 's/.*"storage_path":"\([^"]*\)".*/\1/p' "$DUMP_DIR/photo.json")
  [ -n "$RIG_PHOTO_OBJECT" ]
}

# Can the photo actually be fetched? The assertion that matters: a file-count
# check passes on files that are present and unreadable. Through the app, as
# the photo page does it: the library hands out a signed URL, which must load.
# The device row came back with the restore, so the cookie still works.
photo_is_served() {
  local url code
  url=$(curl -s -b "$DUMP_DIR/jar" "$BASE_URL/api/photos?family_id=$RIG_FAMILY" \
        | sed -n 's/.*"url":"\([^"]*\)".*/\1/p' | head -1)
  [ -n "$url" ] || return 1
  code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE_URL$url")
  [ "$code" = "200" ]
}

# The uploaded files on disk, as the backup sees them.
count_files() {
  docker run --rm -v "$RIG_DATA":/data:ro alpine:3 sh -c 'find /data/storage/files -type f ! -name ".*" 2>/dev/null | wc -l'
}

cleanup() { rm -rf "$DUMP_DIR"; }
trap cleanup EXIT
rig_at_exit cleanup   # once the stack exists, the teardown trap takes over

# A count per table, as one string. Comparing this before and after is a
# stronger check than picking a few tables by hand, because it also catches a
# table that came back *empty* — which a spot check of the tables somebody
# thought to name would miss entirely.
snapshot_rows() {
  # Exact counts, not n_live_tup: that is an estimate maintained by autovacuum
  # and reads 0 for a table it has not visited yet, which would make this
  # comparison pass for entirely the wrong reason.
  psql_rig -c "
    SELECT string_agg(t || '=' || n, ',' ORDER BY t) FROM (
      SELECT relname AS t,
             (xpath('/row/cnt/text()',
                    query_to_xml('SELECT count(*) AS cnt FROM public.' || quote_ident(relname),
                                 false, true, '')))[1]::text::bigint AS n
      FROM pg_stat_user_tables
      WHERE schemaname = 'public'
        -- Instance state, not family data. The rebuilt stack's scheduler
        -- checks in before the restore happens, so this legitimately holds a
        -- row on the new side and none on the old. Comparing it would report a
        -- healthy restore as a failure.
        AND relname <> 'system_heartbeats'
    ) s;"
}

snapshot_schema() {
  psql_rig -c "
    SELECT (SELECT count(*) FROM information_schema.tables WHERE table_schema='public')
        || '/' || (SELECT count(*) FROM pg_policies WHERE schemaname='public')
        || '/' || (SELECT count(*) FROM information_schema.triggers WHERE trigger_schema='public');"
}

run_cycle() {
  local n="$1"
  printf '\n\033[1m-- backup/restore cycle %s/%s --\033[0m\n' "$n" "$ITERATIONS"

  rig_teardown
  rig_destroy_data

  # -- 1. a stack to back up ------------------------------------------------
  if ! compose RIG_COMPOSE up -d >/dev/null 2>&1; then
    fail "cycle $n: stack would not start"
    return 1
  fi
  rig_wait_healthy "cycle $n before backup" 60 || return 1

  step "seeding the demo family"
  ( cd "$DOCKER_DIR" && COMPOSE_FILES="-f docker-compose.yml" \
      ./start.sh seed-demo >/dev/null 2>&1 ) || step "seed-demo reported a problem (continuing)"

  if seed_photo; then
    step "seeded one uploaded photo"
  else
    fail "cycle $n: could not seed a photo — nothing would test the storage half"
    return 1
  fi

  local objects_before
  objects_before="$(count_files)"
  if ! photo_is_served; then
    fail "cycle $n: the seeded photo is not served before the backup even starts"
    return 1
  fi

  local rows_before schema_before families_before
  rows_before="$(snapshot_rows)"
  schema_before="$(snapshot_schema)"
  families_before="$(psql_rig -c 'SELECT count(*) FROM families;')"

  if [ "${families_before:-0}" -lt 1 ]; then
    fail "cycle $n: nothing to back up — no families were seeded"
    return 1
  fi
  step "before: ${families_before} families, schema ${schema_before}"

  # -- 2. the backup the documentation tells people to take -----------------
  # Exactly the command in docs/wiki/Self-hosting.md, because the point is to
  # test what a self-hoster actually has, not a better backup invented here.
  # -U supabase_admin, and no -t: both are load-bearing and both are explained
  # there.
  if ! docker exec "${RIG_PROJECT}-db" pg_dump -U supabase_admin -F c postgres > "$DUMP" 2>/dev/null; then
    fail "cycle $n: pg_dump failed"
    return 1
  fi
  # The docs' own verification step. A dump broken by the permission or TTY
  # traps still produces a plausible file, so size proves nothing.
  # Captured, not piped into grep. `grep -q` exits as soon as it matches,
  # pg_restore then dies of SIGPIPE, and under `set -o pipefail` that reads as
  # the check having failed — on a dump that is perfectly good.
  local toc
  toc=$(docker exec -i "${RIG_PROJECT}-db" pg_restore -l < "$DUMP" 2>/dev/null)
  case "$toc" in
    *"Archive created at"*) : ;;
    *) fail "cycle $n: the dump is not a valid archive"; return 1 ;;
  esac
  step "dump: $(du -h "$DUMP" | cut -f1), valid archive"

  # The other half of the backup, and the half the documentation used to omit.
  # No uploaded byte is in the dump above; the files live under the storage
  # bind mount.
  #
  # A plain tar, as the wiki documents since 1.15. Before, storage-api kept
  # each object's content type in an extended attribute, a plain tar dropped
  # it, and every restored image answered 500 ENODATA; the files are plain
  # files now, typed by their names. `photo_is_served` below still checks the
  # result through the app rather than trusting the archive.
  if ! rig_tar -czf "$STORAGE_TAR" \
       -C "$RIG_DATA" storage 2>/dev/null; then
    fail "cycle $n: could not archive the storage directory"
    return 1
  fi
  step "storage: $(du -h "$STORAGE_TAR" | cut -f1), $(tar -tzf "$STORAGE_TAR" | grep -vc '/$') file(s)"

  # -- 3. lose everything ---------------------------------------------------
  rig_teardown
  rig_destroy_data
  step "destroyed the stack and its data directory"

  # -- 4. rebuild, then put the data back -----------------------------------
  # Order matters, and this is the part no documentation stated.
  #
  # Tiedenwerk's schema arrives in two halves: the baseline is mounted into the
  # database image as zz-init.sql and runs at initdb, and the migrations on top
  # of it are applied by the webapp container as it starts. So the full stack
  # has to come up FIRST, or the restore targets a schema that predates soft
  # delete and device sessions.
  #
  # And the restore is --data-only. A plain schema+data pg_restore collides
  # with the schema initdb already created, and the COPY steps fail alongside
  # the CREATEs — leaving a database that looks restored and holds no rows.
  if ! compose RIG_COMPOSE up -d >/dev/null 2>&1; then
    fail "cycle $n: stack would not come up for the restore"
    return 1
  fi
  rig_wait_healthy "cycle $n rebuilt, before restore" 70 || return 1

  # The rebuilt stack's entrypoint has already recorded the server's time zone
  # in instance_settings (#341), and a data-only restore of the backup's row
  # then dies on the primary key. The documented restore empties it first;
  # so does this.
  docker exec -i "${RIG_PROJECT}-db" psql -U supabase_admin -d postgres -qc "TRUNCATE public.instance_settings" >/dev/null

  # --disable-triggers, so the data does not have to arrive in foreign-key
  # order. It needs superuser, which is the other reason for supabase_admin.
  docker exec -i "${RIG_PROJECT}-db" pg_restore -U supabase_admin -d postgres \
    --data-only --disable-triggers -n public \
    > "$DUMP_DIR/restore.out" 2> "$DUMP_DIR/restore.err" < "$DUMP"
  local restore_rc=$?

  # Errors are kept rather than discarded: the first version of this sent them
  # to /dev/null and the failure read as "could not restore the storage
  # directory" with nothing saying why — which was a permission error the
  # whole time.
  if ! rig_tar -xzf "$STORAGE_TAR" -C "$RIG_DATA" \
       2> "$DUMP_DIR/untar.err"; then
    fail "cycle $n: could not restore the storage directory"
    head -3 "$DUMP_DIR/untar.err" | sed 's/^/     /'
  fi

  # `grep -c` prints 0 and exits non-zero when nothing matches, so the usual
  # `|| echo 0` appends a second 0 and the comparison below dies on "0\n0".
  local errs
  errs=$(grep -c 'error:' "$DUMP_DIR/restore.err" 2>/dev/null)
  errs=${errs:-0}
  if [ "$restore_rc" -ne 0 ] || [ "$errs" -gt 0 ]; then
    fail "cycle $n: pg_restore exit ${restore_rc}, ${errs} errors"
    grep 'error:' "$DUMP_DIR/restore.err" | head -8 | sed 's/^/     /'
  else
    pass "restored with no errors"
  fi

  # -- 6. did it all come back? ---------------------------------------------
  local rows_after schema_after families_after
  rows_after="$(snapshot_rows)"
  schema_after="$(snapshot_schema)"
  families_after="$(psql_rig -c 'SELECT count(*) FROM families;')"

  if [ "$families_after" != "$families_before" ]; then
    fail "cycle $n: families ${families_before} -> ${families_after}"
  else
    pass "families survived (${families_after})"
  fi

  if [ "$schema_after" != "$schema_before" ]; then
    fail "cycle $n: schema tables/policies/triggers ${schema_before} -> ${schema_after}"
  else
    pass "schema intact (${schema_after})"
  fi

  if [ "$rows_after" != "$rows_before" ]; then
    fail "cycle $n: row counts differ after restore"
    step "  before: ${rows_before}"
    step "  after:  ${rows_after}"
  else
    pass "every table has the rows it had"
  fi

  local objects_after
  objects_after="$(count_files)"
  if [ "${objects_after:-0}" != "${objects_before:-0}" ]; then
    fail "cycle $n: uploaded files ${objects_before} -> ${objects_after}"
  else
    pass "the uploaded files came back (${objects_after})"
  fi

  if photo_is_served; then
    pass "the uploaded photo is still served after the restore"
  else
    fail "cycle $n: the uploaded photo is gone or unreadable after the restore"
  fi

  # The migration runner refuses to start against a half-applied schema, so a
  # healthy webapp proves the current migrations applied cleanly on the rebuilt
  # stack. Checked rather than inferred.
  if compose RIG_COMPOSE logs webapp 2>&1 | grep -qiE 'migration attempt [0-9]+ failed|giving up'; then
    fail "cycle $n: migrations retried or gave up against the restored database"
  else
    pass "current migrations applied over the restored data"
  fi

  # And that the app can actually read what came back, not merely boot.
  local status
  status=$(curl -sf --max-time 10 "$BASE_URL/api/health" | tr -d ' \n')
  case "$status" in
    *'"db":true'*) pass "the restored instance answers and reaches its database" ;;
    *) fail "cycle $n: /api/health did not report a working database: ${status:-<no answer>}" ;;
  esac
}

say "Tiedenwerk backup/restore loop"
step "cycles: $ITERATIONS"

rig_require_free_ports || exit 1
rig_prepare_env

say "Building the image under test"
if ! compose RIG_COMPOSE build webapp >/dev/null 2>&1; then
  red "the image did not build"
  exit 1
fi
step "built from $(git -C "$REPO_ROOT" rev-parse --short HEAD) + working tree"

started=$SECONDS
failed_cycles=()
for i in $(seq 1 "$ITERATIONS"); do
  run_cycle "$i" || failed_cycles+=("$i")
done
rig_teardown
rig_destroy_data

say "Result"
step "elapsed: $(( (SECONDS-started)/60 ))m$(( (SECONDS-started)%60 ))s"
if [ ${#FAILURES[@]} -eq 0 ]; then
  grn "${ITERATIONS}/${ITERATIONS} clean backup/restore cycles"
  exit 0
fi
red "failed cycles: ${failed_cycles[*]:-none} (${#FAILURES[@]} assertions)"
for f in "${FAILURES[@]}"; do red "  - $f"; done
exit 1
