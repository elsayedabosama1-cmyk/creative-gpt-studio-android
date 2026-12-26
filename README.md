# Creative GPT Studio — Android APK (WebView wrapper)

Wrapper APK around the live Cloudflare Worker app:
https://creative-gpt-studio.elsayedabosama1.workers.dev/

- package: com.elsayed.creativegptstudio
- versionName 1.0.0 / versionCode 1
- minSdk 24 (Android 7.0), targetSdk 34
- label: استوديو الإبداع, adaptive icon (gradient + white C, taken from the app's own icon)
- Session: WebView cookies + DOM storage are persisted, so the login sticks between launches
- File upload (input type=file) is wired to the Android file picker, multi-select supported
- Downloads go through Android's DownloadManager
- Network errors show an Arabic retry screen instead of a blank page
- Links to other hosts open in the phone browser

## What is in this repo

- `creative-gpt-studio-android-src.tar.gz` — the complete wrapper project: `src/` (MainActivity.java),
  `AndroidManifest.xml`, `res/` (icons in all densities + adaptive icon), `assets/offline.html`,
  `build.sh`, `README.md`. Unpack it and run `build.sh` to rebuild the APK.
- `keystore/creative-gpt-studio-release.jks` — the release signing keystore. PKCS12, alias
  `creativegptstudio`, RSA 2048, validity 10000 days, certificate SHA-256
  `AD:9A:EB:7A:60:40:A9:CC:FF:0C:5A:9B:D8:D9:37:1F:D6:50:B1:2F:20:A1:2E:65:CE:D7:D4:47:9B:AD:64:40`.

The keystore password is NOT in this repo. It lives in the user's Instinct Vault under
"Creative GPT Studio APK signing keystore (creative-gpt-studio-release.jks, alias creativegptstudio)".
To use it on a build machine, an agent runs
`tools vault write-file --key password --name "Creative GPT Studio APK signing keystore (creative-gpt-studio-release.jks, alias creativegptstudio)"`
(the user approves sandbox access once, through the returned link), then
`tools workspace put --path <returned path>` to copy it into the build sandbox.

## Rebuild

Toolchain (not installed by default in a fresh sandbox):
- JDK 17 (Temurin) — javac, keytool, jarsigner
- Android SDK: `build-tools;34.0.0` (aapt2, d8, zipalign, apksigner) and `platforms;android-34`
  (android.jar), installed with `sdkmanager` from commandlinetools-linux.

```bash
export JAVA_HOME=/path/to/jdk-17
export ANDROID_SDK=/path/to/android-sdk
VC=2 VN=1.0.1 ./build.sh
```

`build.sh` compiles the resources with aapt2, links the manifest, compiles the Java with javac,
dexes with d8, zipaligns, signs (v1+v2+v3) and prints the SHA-256 of the result.
The password is read from `keystore/keystore-password.txt`; place it there (mode 600) or edit
`build.sh` to read it from wherever the vault file was copied.

## Signing rules (important)

- The SAME key must sign every future build. Android refuses to install an update signed with a
  different key, so losing the key means the user must uninstall the app first (which wipes the
  WebView data: login cookie, theme, last conversation).
- Bump `versionCode` for every build handed out, and usually `versionName` too.
- Keep the keystore out of public repos and never commit the password next to it.

## Updates do not need a new APK

The app is a thin wrapper around the Worker URL, so any change deployed to the Cloudflare Worker
shows up in the installed app on the next open. A new APK is only needed when the wrapper itself
changes (icon, name, permissions, offline screen, SDK bump).
