# Android app

The Android app is the web build in `dist/` wrapped with Capacitor 9 (project in `android/`).

## Build

Needs Node 24 or newer (the Capacitor 9 command-line tool refuses older versions), Java 21, and
network access to dl.google.com, Maven Central and services.gradle.org. From a clean checkout:

```sh
npm ci && tools/android/setup-sdk.sh
npm run android:build
```

`setup-sdk.sh` installs the Android SDK pieces the build uses into `$HOME/android-sdk` (or
`$ANDROID_HOME`) and writes `android/local.properties`; running it again changes nothing.

The debug APK lands in `android/app/build/outputs/apk/debug/app-debug.apk`.
`tools/android/verify-apk.sh` checks it and prints its size and SHA-256. It is signed with the
Android debug key that Gradle creates in `~/.android/debug.keystore`, outside the repository.

## Install on a phone

- With a USB cable and USB debugging switched on in the phone's developer options:
  `adb install -r android/app/build/outputs/apk/debug/app-debug.apk`
- Without adb: copy the APK to the phone (cable, cloud drive or messenger), open it in the Files
  app and allow installing from that source when Android asks.
