#!/usr/bin/env bash
# Installs the Android SDK pieces Capacitor 9 builds against into $HOME/android-sdk and points the
# Android project at it. Safe to run again: whatever is already installed is left alone.
#
# Build the debug APK from a clean checkout (needs Node 24+, Java 21, and access to dl.google.com,
# Maven Central and services.gradle.org):
#
#   npm ci && tools/android/setup-sdk.sh
#   npm run android:build
#
# The APK lands in android/app/build/outputs/apk/debug/app-debug.apk; tools/android/verify-apk.sh checks it.
set -euo pipefail

sdk="${ANDROID_HOME:-$HOME/android-sdk}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# Command-line tools 24.0 (Linux). The SHA-1 is the one Google publishes in repository2-3.xml.
tools_zip="commandlinetools-linux-17093898_latest.zip"
tools_sha1="004febf4fc1c08a429c3a8bb9811ce5b48c69652"
# What Capacitor 9 asks for: compileSdk/targetSdk 37 (see android/variables.gradle).
packages=("platform-tools" "platforms;android-37.0" "build-tools;37.0.0")

sdkmanager="$sdk/cmdline-tools/latest/bin/sdkmanager"

if [[ ! -x "$sdkmanager" ]]; then
  echo "Installing the Android command-line tools into $sdk"
  mkdir -p "$sdk"
  work="$(mktemp -d "$sdk/.download.XXXXXX")"
  trap 'rm -rf "$work"' EXIT
  curl -fsSL --retry 3 -o "$work/$tools_zip" "https://dl.google.com/android/repository/$tools_zip"
  echo "$tools_sha1  $work/$tools_zip" | sha1sum -c -
  unzip -q "$work/$tools_zip" -d "$work"
  mkdir -p "$sdk/cmdline-tools"
  rm -rf "$sdk/cmdline-tools/latest"
  mv "$work/cmdline-tools" "$sdk/cmdline-tools/latest"
fi

# Accept the SDK licences without asking (writes $sdk/licenses; a no-op once accepted).
"$sdkmanager" --sdk_root="$sdk" --licenses >/dev/null < <(yes)

missing=()
for p in "${packages[@]}"; do
  [[ -f "$sdk/${p//;//}/source.properties" || -f "$sdk/${p//;//}/package.xml" ]] || missing+=("$p")
done
if (( ${#missing[@]} > 0 )); then
  echo "Installing: ${missing[*]}"
  "$sdkmanager" --sdk_root="$sdk" --install "${missing[@]}"
else
  echo "Android SDK packages already installed: ${packages[*]}"
fi

# Gradle finds the SDK through android/local.properties (git-ignored: it holds a machine path).
if [[ -d "$root/android" ]]; then
  echo "sdk.dir=$sdk" > "$root/android/local.properties"
fi

echo "Android SDK ready in $sdk"
