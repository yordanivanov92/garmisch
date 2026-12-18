#!/usr/bin/env bash
# Checks the debug APK built by `npm run android:build`: it must exist, be under 200 MB and carry
# the web app with the map data it cannot start without. Prints the APK's size and SHA-256. Exits non-zero on any failure.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
apk="${1:-$root/android/app/build/outputs/apk/debug/app-debug.apk}"
max_bytes=$((200 * 1024 * 1024))
required=(
  assets/public/index.html
  assets/public/data/map.json
  assets/public/data/terrain/index.json
  assets/public/data/terrain/logic.bin
  assets/public/data/features.json
)

fail() { echo "FAIL: $*" >&2; exit 1; }

[[ -f "$apk" ]] || fail "no APK at $apk (run: npm run android:build)"

size=$(stat -c %s "$apk")
(( size < max_bytes )) || fail "APK is $size bytes, limit is $max_bytes"

listing=$(unzip -l "$apk") || fail "unzip cannot read $apk"
for entry in "${required[@]}"; do
  grep -qE "[[:space:]]${entry//./\\.}\$" <<<"$listing" || fail "$entry is missing from the APK"
done

echo "APK:     $apk"
echo "Size:    $size bytes ($(awk -v b="$size" 'BEGIN { printf "%.1f MB", b / 1048576 }'))"
echo "SHA-256: $(sha256sum "$apk" | cut -d' ' -f1)"
echo "PASS: ${#required[@]} required entries present, size under 200 MB"
