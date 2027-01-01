#!/usr/bin/env bash
# Build + sign the Creative GPT Studio APK. Requires JAVA_HOME (JDK 17) and ANDROID_SDK.
set -euo pipefail
P="$(cd "$(dirname "$0")" && pwd)"
: "${ANDROID_SDK:=/tmp/android-sdk}"
: "${JAVA_HOME:=/tmp/jdk-17.0.21.1+2}"
export JAVA_HOME PATH="$JAVA_HOME/bin:$PATH" LANG=C.UTF-8 LC_ALL=C.UTF-8
BT="$ANDROID_SDK/build-tools/34.0.0"
AJ="$ANDROID_SDK/platforms/android-34/android.jar"
VC="${VC:-2}"; VN="${VN:-1.0.1}"
B="$P/build"; rm -rf "$B"; mkdir -p "$B/compiled" "$B/gen" "$B/classes" "$B/dex"
"$BT/aapt2" compile --dir "$P/res" -o "$B/compiled/res.zip"
"$BT/aapt2" link -o "$B/base.apk" -I "$AJ" --manifest "$P/AndroidManifest.xml" \
  -R "$B/compiled/res.zip" -A "$P/assets" --java "$B/gen" \
  --min-sdk-version 24 --target-sdk-version 34 --version-code "$VC" --version-name "$VN" --auto-add-overlay
: "${CGS_APP_KEY:?CGS_APP_KEY is required (app key baked into the APK)}"
rm -rf "$B/src"; cp -r "$P/src" "$B/src"
grep -rl '__CGS_APP_KEY__' "$B/src" | xargs -r sed -i "s|__CGS_APP_KEY__|$CGS_APP_KEY|g"
if grep -rq '__CGS_APP_KEY__' "$B/src"; then echo "ERROR: app key placeholder survived" >&2; exit 1; fi
find "$B/src" "$B/gen" -name '*.java' > "$B/sources.txt"
javac -encoding UTF-8 --release 8 -nowarn -classpath "$AJ" -d "$B/classes" @"$B/sources.txt"
"$BT/d8" --lib "$AJ" --min-api 24 --output "$B/dex" $(find "$B/classes" -name '*.class')
(cd "$B/dex" && zip -q -X "$B/base.apk" classes.dex)
"$BT/zipalign" -f -p 4 "$B/base.apk" "$B/aligned.apk"
KP="$(cat "$P/keystore/keystore-password.txt")"
OUT="$B/CreativeGPTStudio-$VN-vc$VC.apk"
"$BT/apksigner" sign --ks "$P/keystore/creative-gpt-studio-release.jks" --ks-key-alias creativegptstudio \
  --ks-pass pass:"$KP" --key-pass pass:"$KP" --v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true \
  --out "$OUT" "$B/aligned.apk"
"$BT/apksigner" verify --print-certs "$OUT" | head -5
sha256sum "$OUT"
