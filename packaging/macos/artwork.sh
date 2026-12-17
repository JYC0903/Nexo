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
# SVG support in sips varies by macOS version. Use the same pinned renderer as the icon exporter.
node --input-type=module - "$stage" <<'NODE'
import { createRequire } from "node:module";
import path from "node:path";
const sharp = createRequire(path.resolve("scripts/package.json"))("sharp");
const background = "apps/desktop/resources/dmg/dmg-background-latest.svg";
for (const scale of [1, 2]) {
  const name = scale === 1 ? "installer.png" : "installer@2x.png";
  await sharp(background).resize(640 * scale, 432 * scale).png().toFile(path.join(process.argv[2], name));
}
NODE
