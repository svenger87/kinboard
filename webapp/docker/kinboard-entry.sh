#!/bin/sh
# kinboard-entry.sh: the old name of tiedenwerk-entry.sh, kept until 2.0. A
# self-update from before 1.15 runs `git pull` and then carries on as the
# copy it started with, which calls this file by name (see
# tiedenwerk-entry.sh); so does a start.sh from before the rename. It only
# hands over, with every argument as it came.
exec sh "$(dirname "$0")/tiedenwerk-entry.sh" "$@"
