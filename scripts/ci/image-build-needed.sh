#!/usr/bin/env bash
# image-build-needed.sh — does this push to main need new images? For
# docker.yml's `changes` job.
#
#   scripts/ci/image-build-needed.sh <commit>
#
# Prints `build=true` or `build=false` on stdout (for $GITHUB_OUTPUT) and the
# reason on stderr.
#
# A push that changes only docs (docs/, *.md, LICENSE) needs no image: what
# it would build is the image of the last commit that has one. The question is
# which commit that is. It used to be the previous push (github.event.before),
# which is wrong whenever that push's own build never finished: a code commit
# whose run was cancelled by a docs push right behind it got no sha- image,
# the docs push compared against the code commit and built nothing, and
# :main stayed on the commit before. So the base is read from the registry:
# the newest commit on main's first-parent line, before this one, whose
# images all exist (the webapp's and the all-in-one's sha-<short>, and the
# database image's 17-sha-<short>). If none of the last LOOKBACK commits has
# them (the first run, a history rewrite, the registry unreachable), build.
# Every way this can go wrong ends in a build, never in a skipped one.
#
# Env: REGISTRY, IMAGE_NAME, AIO_IMAGE_NAME, POSTGRES_IMAGE_NAME (docker.yml's
# env block); IMAGE_BUILD_LOOKBACK (default 50); IMAGES_BUILT_CMD, a command
# that is given a full commit sha and exits 0 when that commit's images exist
# (the tests set it; by default the registry is asked).
set -euo pipefail

sha="${1:?usage: image-build-needed.sh <commit>}"
lookback="${IMAGE_BUILD_LOOKBACK:-50}"

images_built() {
  local short="${1:0:7}" ref
  for ref in "$REGISTRY/$IMAGE_NAME:sha-$short" \
             "$REGISTRY/$AIO_IMAGE_NAME:sha-$short" \
             "$REGISTRY/$POSTGRES_IMAGE_NAME:17-sha-$short"; do
    docker buildx imagetools inspect "$ref" >/dev/null 2>&1 || return 1
  done
}

built() {
  if [ -n "${IMAGES_BUILT_CMD:-}" ]; then "$IMAGES_BUILT_CMD" "$1"; else images_built "$1"; fi
}

decide() { echo "build=$1"; echo "$2" >&2; exit 0; }

# The parent may not exist (the first commit); then there is nothing to compare with.
candidates="$(git rev-list --first-parent --max-count="$lookback" "$sha^" 2>/dev/null || true)"
base=""
for c in $candidates; do
  if built "$c"; then base="$c"; break; fi
done
[ -n "$base" ] || decide true "no commit among the last $lookback before ${sha:0:7} has its images → build"

changed="$(git diff --name-only "$base" "$sha")"
echo "Changed since ${base:0:7}, the last commit with images:" >&2
printf '%s\n' "$changed" >&2
# Build unless EVERY changed file is docs/markdown. (No `grep -qv`: its exit
# status differs between grep implementations.)
code="$(printf '%s\n' "$changed" | grep -vE '^(docs/|.*\.md$|LICENSE$)' | sed '/^$/d' || true)"
if [ -n "$code" ]; then
  decide true "code changed since ${base:0:7} → build"
fi
decide false "docs-only since ${base:0:7}, which has its images → skip image build"
