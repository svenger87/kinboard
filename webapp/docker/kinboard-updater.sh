#!/bin/sh
# kinboard-updater: the old name of tiedenwerk-updater, kept until 2.0. The
# updater image installs it as /usr/local/bin/kinboard-updater, which every
# compose.yml, Unraid template and `docker run` from before the rename names
# as the entrypoint. It hands over to tiedenwerk-updater next to it (the
# image's name for it; tiedenwerk-updater.sh in a checkout), with every
# argument as it came. exec keeps the process: as the container's main
# process it stays PID 1, which is how the updater knows to loop.
d="$(dirname "$0")"
for f in "$d/tiedenwerk-updater" "$d/tiedenwerk-updater.sh"; do
  if [ -f "$f" ]; then exec sh "$f" "$@"; fi
done
echo "kinboard-updater: tiedenwerk-updater is not next to $0" >&2
exit 2
