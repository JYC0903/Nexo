#!/bin/bash
set -euo pipefail
stage="$1"
ic="$stage/Nexo.iconset"
mkdir -p "$ic"
for size in 16 32 128 256 512; do
  for scale in 1 2; do
    suffix=""
    if [ "$scale" = 2 ]; then suffix="@2x"; fi
    pixels=$((size*scale))
    sips -z "$pixels" "$pixels" assets/prod/black-macos-1024.png --out "$ic/icon_${size}x${size}${suffix}.png" >/dev/null
  done
done
iconutil -c icns "$ic" -o "$stage/Nexo.app/Contents/Resources/Nexo.icns"
bg=apps/desktop/resources/dmg/dmg-background-latest.svg
sips -s format png -z 432 640 "$bg" --out "$stage/installer.png" >/dev/null
sips -s format png -z 864 1280 "$bg" --out "$stage/installer@2x.png" >/dev/null
