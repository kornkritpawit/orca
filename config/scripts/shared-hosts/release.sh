#!/usr/bin/env bash
# Drafts a release of the current commit: Windows and Linux from GitHub, the Mac app from this Mac.
# Nobody can see a draft until it is published by hand.
# release.sh <owner/repo>
set -euo pipefail
fork=$1
here=$(cd "$(dirname "$0")" && pwd)
cd "$(git rev-parse --show-toplevel)"
commit=$(git rev-parse HEAD)
branch=$(git branch --show-current)
tag=v$(node -p "require('./package.json').version")
out="${ORCA_BUILD_ROOT:-$HOME/.cache}/orca-release-${commit:0:10}"

[ -z "$(git status --porcelain)" ] || { echo "Commit your changes first" >&2; exit 1; }
if [ "$(gh api "repos/$fork/commits/$branch" --jq .sha)" != "$commit" ]; then
  echo "Push $branch to $fork first" >&2
  exit 1
fi
if gh release view "$tag" --repo "$fork" >/dev/null 2>&1; then
  echo "$fork already has a release named $tag" >&2
  exit 1
fi
mkdir -p "$out"

mac=$out/Orca-${tag#v}-arm64-mac.zip
if [ ! -f "$mac" ]; then
  "$here/build-mac.sh" "$commit" "$fork" "$out"
fi

run=$(gh run list --repo "$fork" --workflow shared-hosts-build.yml --commit "$commit" --limit 1 \
  --json databaseId --jq '.[0].databaseId')
[ -n "$run" ] || { echo "GitHub has no build of $commit" >&2; exit 1; }
gh run watch "$run" --repo "$fork" --interval 30 --exit-status >/dev/null
for system in linux windows; do
  rm -rf "${out:?}/$system"
  gh run download "$run" --repo "$fork" --name "orca-shared-$system" --dir "$out/$system"
done
find "$out/linux" "$out/windows" -type f -exec mv {} "$out/" \;
rm -r "$out/linux" "$out/windows"

cd "$out"
shasum -a 256 -- *.zip *.rpm *.exe > SHA256SUMS
notes="Orca ${tag#v} with SSH hosts shared through a hub. Unsigned builds. Built from $commit."
gh release create "$tag" --repo "$fork" --target "$commit" --draft --prerelease \
  --title "Orca ${tag#v} (shared SSH hosts)" --notes "$notes" -- *
echo "Drafted $tag on $fork; files are in $out"
