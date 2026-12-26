# Creative GPT Studio — Android APK (WebView wrapper)

Wrapper APK around the live Cloudflare Worker app:
https://creative-gpt-studio.elsayedabosama1.workers.dev/

- package: com.elsayed.creativegptstudio
- versionName 1.0.0 / versionCode 1
- minSdk 24 (Android 7.0), targetSdk 34
- label: استوديو الإبداع, adaptive icon (gradient + white C from the app's own icon)
- Session: WebView cookies + DOM storage are persisted, so the login sticks between launches
- File upload (input type=file) wired to the Android file picker, multi-select supported
- Downloads go through Android's DownloadManager
- Offline/network error shows an Arabic retry screen (assets/offline.html is bundled but the app shows the native error view + retry button)
- Links to other hosts open in the phone browser

## Rebuild

Toolchain used (not installed by default in a fresh sandbox):
- JDK 17 (Temurin) at /tmp/jdk-17.0.21.1+2
- Android SDK at /tmp/android-sdk: build-tools;34.0.0 + platforms;android-34
  (sdkmanager from commandlinetools-linux-11076708_latest.zip)

Run ./build.sh with JAVA_HOME and ANDROID_SDK set. Output: build/CreativeGPTStudio-<version>-vc<code>.apk

## Signing

Release keystore: keystore/creative-gpt-studio-release.jks (alias: creativegptstudio, RSA 2048, validity 10000 days)
Password: keystore/keystore-password.txt (chmod 600). KEEP BOTH — every future update must be signed with this key,
otherwise Android refuses the install as an update and the user has to uninstall first.
Bump versionCode for every new build.

## Signing key rules (important)

- Keystore alias: `creativegptstudio` (file `keystore/creative-gpt-studio-release.jks`, RSA 2048, 10000 days).
- The SAME key must sign every future build. Android refuses to install an update signed with a different key,
  so losing the key means the user must uninstall the app first (losing WebView data: login cookie, theme, last conversation).
- The password is NOT in this repo. It is stored in the user's Instinct Vault and in the agent-side keystore folder.
- Bump `versionCode` (and usually `versionName`) for every build you hand out.

## Updates do not need a new APK

The app is a thin wrapper around https://creative-gpt-studio.elsayedabosama1.workers.dev/ .
Any change deployed to the Cloudflare Worker shows up in the installed app on next open, with no new APK.
A new APK is only needed when the wrapper itself changes (icon, name, permissions, offline screen, SDK bump).
