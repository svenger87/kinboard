#!/bin/sh
# Sourced by the official docker-entrypoint.sh once, right after initdb has
# created a new data directory: it is the proof, read by
# tiedenwerk-postgres-guard.sh on every later start, that this directory was
# written by tiedenwerk-postgres (this major, musl) and not by another image.
#
# Under both names until 2.0: TIEDENWERK_POSTGRES, and KINBOARD_POSTGRES, the
# one a database image from before the rename looks for. A household that
# goes back to that image (an older release, or a pinned kinboard-postgres
# tag) finds a folder created by this one accepted, as before.
for m in TIEDENWERK_POSTGRES KINBOARD_POSTGRES; do
  {
    echo "tiedenwerk-postgres"
    echo "major=${PG_MAJOR}"
    echo "libc=musl"
    echo "created=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } > "$PGDATA/$m"
  chmod 0600 "$PGDATA/$m"
done
