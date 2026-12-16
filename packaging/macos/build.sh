#!/bin/bash
# Local, ad-hoc signed arm64 build. No signing account or publishing.
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ "$(uname -m)" == arm64 && "$(uname -s)" == Darwin ]]
version=$(node -p "require('./apps/desktop/package.json').version")
name="Nexo-$version-arm64.dmg"
mkdir -p release
if [[ -e "release/$name" ]]; then echo "Already exists: release/$name"; exit 1; fi
tmp=$(mktemp -d "${TMPDIR:-/tmp}/nexo-macos.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
export NEXO_DMG_STAGE="$tmp/build"
app="$NEXO_DMG_STAGE/Nexo.app"
if [[ "${1:-}" != --built ]]; then
  (cd apps/web && T3CODE_WEB_SOURCEMAP=false vp build)
  (cd apps/server && vp pack)
fi
node scripts/export-brand-icons.ts --check
python3 packaging/macos/stage.py "$app"
bash packaging/macos/artwork.sh "$NEXO_DMG_STAGE"
swiftc -swift-version 6 -target arm64-apple-macos14.0 -O packaging/macos/main.swift -o "$app/Contents/MacOS/Nexo"
codesign --force --sign - --timestamp=none "$app"
codesign --verify --deep --strict "$app"
"$app/Contents/MacOS/Nexo" --nexo-smoke | grep -F "isolated WebKit workspace rendered"
dmgbuild -s packaging/macos/layout.py "Nexo $version" "$tmp/$name"
hdiutil verify "$tmp/$name"
mv "$tmp/$name" "release/$name"
echo "Created release/$name"
