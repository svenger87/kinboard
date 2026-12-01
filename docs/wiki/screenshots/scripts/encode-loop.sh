#!/usr/bin/env bash
# encode-loop.sh — turn the creature loop's frames into the landing page's
# muted WebM (VP9) and MP4 (H.264, +faststart).
#
#   LOOP_FRAMES_DIR=/tmp/creature-loop npm run capture -- --project=moments  (MOMENTS=loop)
#   scripts/encode-loop.sh /tmp/creature-loop
#
# Uses ffmpeg from the PATH, or the linuxserver/ffmpeg image when there is
# none. Each file is meant to stay under ~1.5 MB; the sizes are printed.

set -euo pipefail
FRAMES="$(cd "${1:?usage: encode-loop.sh <frames dir>}" && pwd)"
# Next to the capture's landing set (LANDING_DIR, default out/landing); copy
# both to the landing repo.
OUT="${LANDING_DIR:-$(dirname "${BASH_SOURCE[0]}")/../out/landing}"
mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"
FPS="$(cat "$FRAMES/fps" 2>/dev/null || echo 25)"

if command -v ffmpeg >/dev/null; then
  ff() { ffmpeg -hide_banner -loglevel error -y "$@"; }
  IN="$FRAMES"; DST="$OUT"
else
  ff() { docker run --rm --user "$(id -u):$(id -g)" -v "$FRAMES:/in:ro" -v "$OUT:/out" linuxserver/ffmpeg:latest -hide_banner -loglevel error -y "$@"; }
  IN=/in; DST=/out
fi

ff -framerate "$FPS" -i "$IN/f%04d.png" -an -c:v libvpx-vp9 -b:v 0 -crf 40 -row-mt 1 -pix_fmt yuv420p \
  "$DST/moments-creatures-loop.webm"
ff -framerate "$FPS" -i "$IN/f%04d.png" -an -c:v libx264 -preset slow -crf 28 -pix_fmt yuv420p -movflags +faststart \
  "$DST/moments-creatures-loop.mp4"
ls -l "$OUT"/moments-creatures-loop.{webm,mp4} | awk '{printf "  %s  %.2f MB\n", $NF, $5/1048576}'
