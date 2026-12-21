#!/usr/bin/env bash
# Checks the debug APK built by `npm run android:build`: it must exist, be under 300 MB and carry the web app with the
# map data it cannot do without (its credits and a terrain tile of every level among it), and the baked map textures
# (mapTextures.zl) that apply to that data (without them, or with stale ones, the app computes them at start-up: seconds
# on a phone). Prints the APK's size and SHA-256. Exits non-zero on any failure.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
apk="${1:-$root/android/app/build/outputs/apk/debug/app-debug.apk}"
max_bytes=$((300 * 1000 * 1000))
required=(
  assets/public/index.html
  assets/public/data/map.json
  assets/public/data/terrain/index.json
  assets/public/data/terrain/logic.bin
  assets/public/data/features.json
  assets/public/data/attribution.json
  assets/public/data/mapTextures.zl
)

fail() { echo "FAIL: $*" >&2; exit 1; }

[[ -f "$apk" ]] || fail "no APK at $apk (run: npm run android:build)"

size=$(stat -c %s "$apk")
(( size < max_bytes )) || fail "APK is $size bytes, limit is $max_bytes"

listing=$(unzip -l "$apk") || fail "unzip cannot read $apk"
for entry in "${required[@]}"; do
  grep -qE "[[:space:]]${entry//./\\.}\$" <<<"$listing" || fail "$entry is missing from the APK"
done
levels=(0 1 2 3)
for level in "${levels[@]}"; do
  grep -qE "[[:space:]]assets/public/data/terrain/${level}/[0-9]+_[0-9]+\.bin\$" <<<"$listing" || fail "no terrain tile of level $level in the APK"
done

echo "APK:     $apk"
# The baked map textures must apply to the APK's own map, logic grid and land cover (tools/android/checkMapTextures.ts).
data="$(mktemp -d)"
trap 'rm -rf "$data"' EXIT
unzip -q "$apk" 'assets/public/data/map.json' 'assets/public/data/terrain/logic.bin' 'assets/public/data/mapTextures.zl' -d "$data" \
  || fail "cannot extract the map data from $apk"
unzip -q "$apk" 'assets/public/data/landcover.zl' -d "$data" 2>/dev/null || true
(cd "$root" && npx --no-install tsx tools/android/checkMapTextures.ts "$data/assets/public/data") || fail "the APK's mapTextures.zl does not apply to its data"

echo "Size:    $size bytes ($(awk -v b="$size" 'BEGIN { printf "%.1f MB", b / 1048576 }'))"
echo "SHA-256: $(sha256sum "$apk" | cut -d' ' -f1)"
echo "PASS: ${#required[@]} required entries and ${#levels[@]} terrain levels present, mapTextures.zl applies to the APK's data, size under 300 MB"
