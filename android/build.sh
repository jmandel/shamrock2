#!/usr/bin/env bash
# Build the offline Android app (no Gradle): the game from web/ as assets,
# plus the hub (src/). Output: android/build/shamrock.apk.
#   ANDROID_HOME (default ~/Android/Sdk), KEYSTORE (default ~/.android/debug.keystore)
set -euo pipefail
cd "$(dirname "$0")"
SDK=${ANDROID_HOME:-$HOME/Android/Sdk}
BT=$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)
PLAT=$(ls -d "$SDK"/platforms/android-* | sort -V | tail -1)/android.jar
KS=${KEYSTORE:-$HOME/.android/debug.keystore}
VERSION_CODE=${VERSION_CODE:-$(git log -1 --format=%ct)}
VERSION_NAME=${VERSION_NAME:-$(git rev-parse --short HEAD)}
[ -f "$KS" ] || keytool -genkeypair -keystore "$KS" -storepass android -keypass android -alias androiddebugkey \
  -dname "CN=Android Debug,O=Android,C=US" -keyalg RSA -validity 10000
rm -rf build && mkdir -p build/assets/web build/classes build/dex
cp -r ../web/. build/assets/web/
# Offline hub APK never uses WebRTC or tailcat; keep the APK small.
rm -rf build/assets/web/vendor/tailcat
"$BT/aapt2" compile --dir res -o build/res.zip
"$BT/aapt2" link -o build/unsigned.apk -I "$PLAT" --manifest AndroidManifest.xml build/res.zip -A build/assets \
  --min-sdk-version 26 --target-sdk-version 35 --version-code "$VERSION_CODE" --version-name "$VERSION_NAME" \
  -0 wasm
javac --release 11 -classpath "$PLAT" -d build/classes $(find src -name '*.java')
"$BT/d8" --release --min-api 26 --lib "$PLAT" --output build/dex $(find build/classes -name '*.class')
(cd build/dex && zip -q ../unsigned.apk classes.dex)
"$BT/zipalign" -f 4 build/unsigned.apk build/aligned.apk
"$BT/apksigner" sign --ks "$KS" --ks-pass pass:android --out build/shamrock.apk build/aligned.apk
ls -l build/shamrock.apk
