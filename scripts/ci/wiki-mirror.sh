#!/usr/bin/env bash
# wiki-mirror.sh — make a clone of the GitHub wiki match docs/wiki/, for
# .github/workflows/wiki-sync.yml.
#
#   scripts/ci/wiki-mirror.sh <docs/wiki> <wiki clone>
#
# Pages (top-level *.md) are mirrored: each page of the source is copied, and
# a page the wiki has that the source no longer has (deleted or renamed) is
# removed. README.md is the source folder's own readme, not a page: it is
# never published, and removed from the wiki if it got there. images/ is
# copied over and never pruned: a picture a page still links to may exist
# only in the wiki, and a stale picture is harmless.
#
# It refuses, and changes nothing, when the source looks wrong rather than
# edited: no Home.md, or a sync that would remove more than half of the
# wiki's pages (WIKI_ALLOW_MASS_REMOVAL=1 lets a deliberate one through). An
# empty or half-done checkout therefore cannot wipe the wiki.
set -euo pipefail

src="${1:?usage: wiki-mirror.sh <docs/wiki> <wiki clone>}"
dst="${2:?usage: wiki-mirror.sh <docs/wiki> <wiki clone>}"

die() { echo "wiki-mirror: $*" >&2; exit 1; }

[ -d "$dst/.git" ] || die "$dst is not a git clone of the wiki"
[ -f "$src/Home.md" ] || die "$src has no Home.md; refusing to mirror an empty or broken source"

is_page() { case "$1" in README.md) return 1 ;; *.md) return 0 ;; *) return 1 ;; esac; }

pages=()
for f in "$src"/*.md; do
  [ -f "$f" ] || continue
  n="${f##*/}"
  is_page "$n" && pages+=("$n")
done

have=0
remove=()
for f in "$dst"/*.md; do
  [ -f "$f" ] || continue
  n="${f##*/}"
  have=$((have + 1))
  if [ "$n" = README.md ] || [ ! -f "$src/$n" ]; then remove+=("$n"); fi
done

if [ "${#remove[@]}" -gt 0 ] && [ $((${#remove[@]} * 2)) -gt "$have" ] && [ "${WIKI_ALLOW_MASS_REMOVAL:-}" != 1 ]; then
  die "this would remove ${#remove[@]} of the wiki's $have pages; refusing (WIKI_ALLOW_MASS_REMOVAL=1 if that is meant)"
fi

for n in "${pages[@]}"; do cp "$src/$n" "$dst/$n"; done
for n in ${remove[@]+"${remove[@]}"}; do
  rm -f "$dst/$n"
  echo "removed page: $n"
done
if [ -d "$src/images" ]; then
  mkdir -p "$dst/images"
  cp -r "$src/images/." "$dst/images/"
fi
echo "wiki-mirror: ${#pages[@]} page(s) published, ${#remove[@]} removed"
