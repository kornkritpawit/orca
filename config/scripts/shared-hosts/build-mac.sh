#!/usr/bin/env bash
# Builds the unsigned Apple silicon app on this Mac, from a clean checkout of a commit.
# build-mac.sh <commit> <owner/repo> <output dir>
set -euo pipefail
commit=$(git rev-parse --verify "$1^{commit}")
fork=$2
mkdir -p "$3"
out=$(cd "$3" && pwd)
root=$(git rev-parse --show-toplevel)
work="${ORCA_BUILD_ROOT:-$HOME/.cache}/orca-mac-build-${commit:0:10}"
export ORCA_BACKGROUND_LAUNCH=1 CSC_IDENTITY_AUTO_DISCOVERY=false ORCA_BUILD_COMMIT=$commit
export NODE_OPTIONS=--max-old-space-size=4096

if [ -e "$work" ]; then
  echo "$work already exists; another build is running or stopped early" >&2
  exit 1
fi
cleanup() { cd "$root" && git worktree remove --force "$work"; }
trap cleanup EXIT
git worktree add --detach "$work" "$commit"
cd "$work"

bash .github/scripts/install-desktop-dependencies.sh
pnpm --dir mobile install --frozen-lockfile
node config/scripts/shared-hosts/use-fork-updates.mjs "$fork"
pnpm build:release
ORCAD_OMIT_AGENT_BROWSER=1 pnpm run build:orcad
node config/scripts/native-build/node-addons/ensure-native-runtime.mjs --runtime=electron
version=$(node -p "require('./package.json').version")
ORCA_LOCAL_BUILD_VERSION=$version pnpm exec electron-builder \
  --config config/electron-builder.config.cjs --mac dir --arm64 --publish never

official=$work/.official
mkdir -p "$official"
asset=Orca-$version-arm64-mac.zip
gh release download "v$version" --repo stablyai/orca --pattern "$asset" --dir "$official"
expected=$(gh release view "v$version" --repo stablyai/orca --json assets \
  --jq ".assets[] | select(.name == \"$asset\") | .digest")
if [ -z "$expected" ] || [ "$expected" != "sha256:$(shasum -a 256 "$official/$asset" | cut -d' ' -f1)" ]; then
  echo "$asset does not match the checksum GitHub recorded" >&2
  exit 1
fi
ditto -x -k "$official/$asset" "$official"

app=dist/mac-arm64/Orca.app
resources=$app/Contents/Resources
node config/scripts/shared-hosts/add-server-template.mjs "$official/Orca.app/Contents/Resources" "$resources"
node -e "require('./config/scripts/orcad-distribution/template/verify-packaged-orcad-template.cjs').verifyPackagedOrcadTemplate(process.argv[1])" "$resources"
codesign --force --deep --sign - "$app"
codesign --verify --deep "$app"
ditto -c -k --keepParent "$app" "$out/Orca-$version-arm64-mac.zip"
echo "Built $out/Orca-$version-arm64-mac.zip"
