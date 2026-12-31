#!/usr/bin/env bash
# Publishes a release of the current commit: Windows and Linux from GitHub, the Mac app from this Mac.
# Needs ORCA_E2E_SSH, because nothing is published before the built apps pass e2e.sh.
# release.sh <owner/repo> [--draft]
set -euo pipefail
main() {
: "${ORCA_E2E_SSH:?set ORCA_E2E_SSH, see follow-upstream.env.example}"
fork=$1
keep_draft=${2:-}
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
mkdir -p "$out/check"
ditto -x -k "$mac" "$out/check"

node "$here/smoke.mjs" "$out/check/Orca.app/Contents/MacOS/Orca"
rm -r "$out/check"
"$here/e2e.sh" "$(ls "$out"/*.rpm)" "$mac"

cd "$out"
shasum -a 256 -- *.zip *.rpm *.exe > SHA256SUMS
notes="Orca ${tag#v} with SSH hosts shared through a hub. Unsigned builds. Built from $commit."
# Uploaded as a draft first, so no app ever finds a release with files missing.
gh release create "$tag" --repo "$fork" --target "$commit" --draft \
  --title "Orca ${tag#v} (shared SSH hosts)" --notes "$notes" -- *
if [ "$keep_draft" = --draft ]; then
  echo "Drafted $tag on $fork; files are in $out"
else
  gh release edit "$tag" --repo "$fork" --draft=false --latest
  cd / && rm -rf "$out"
  echo "Published $tag on $fork"
fi
}
main "$@"
exit
