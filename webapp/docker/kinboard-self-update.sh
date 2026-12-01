#!/bin/sh
# kinboard-self-update.sh: the old name of tiedenwerk-self-update.sh, kept
# until 2.0 for whatever still calls it by that name:
#   - a self-update that is already running when `git pull` brings this
#     release finishes as the copy it started with, and that copy's tick
#     loop and its hooks call this path;
#   - a webhook container created before the rename starts its tick loop
#     from this path (its entrypoint is fixed when it is created);
#   - the updater image's /usr/local/bin/kinboard-self-update.sh, which
#     `docker exec <updater> kinboard-self-update.sh` and older compose.yml
#     files name;
#   - people's own notes, cron lines and Unraid User Scripts.
# It only hands over, with every argument as it came. `sh this-file`, a path
# relative to the current folder and an absolute one all find the new script
# next to this one.
exec sh "$(dirname "$0")/tiedenwerk-self-update.sh" "$@"
