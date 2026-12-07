# MusicDeck Android

This Tauri v2 shell uses package ID `app.musicdeck.android` and supports Android 7.0 (API 24) and later. Its bundled React launcher tests and selects a server. An Android WebView loads the selected gateway and communicates with native playback through an origin-scoped audio bridge. The gateway's session cookie also authenticates native streaming requests. On launch, the APK checks GitHub for a newer Android release. **Update** downloads, verifies, and submits the APK to Android for an in-place update. Android can ask you to allow MusicDeck to install apps or confirm the update. **Later** dismisses the prompt. **Android APK releases** remains available in the launcher. Update the APK and MusicDeck web gateway together for native playback.

Publish APKs under `android-<version>` or `android-<version>-preview` using the Gradle names `app-<flavor>-<build-type>.apk`. The updater reads the GitHub asset's SHA-256 and selects the installed build type and a supported device ABI. Use a higher Android `versionCode` and retain the installed APK's signing key for future updates.

## Windows setup

Install [Android Studio](https://developer.android.com/studio). In **Tools → SDK Manager**, install Android SDK Platforms 36 and 37.0 and **Android SDK Command-line Tools (latest)**. Substitute your actual installation paths if they differ from the defaults below.

```powershell
$env:JAVA_HOME = 'C:\Program Files\Android\Android Studio\jbr'
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$sdkManager = "$env:ANDROID_HOME\cmdline-tools\latest\bin\sdkmanager.bat"
& $sdkManager --licenses
& $sdkManager 'platforms;android-36' 'platforms;android-37.0' 'platform-tools' 'build-tools;36.0.0' 'ndk;29.0.13846066'
$env:NDK_HOME = "$env:ANDROID_HOME\ndk\29.0.13846066"
foreach ($name in 'JAVA_HOME', 'ANDROID_HOME', 'NDK_HOME') {
    [Environment]::SetEnvironmentVariable($name, (Get-Item "Env:$name").Value, 'User')
}
rustup target add aarch64-linux-android x86_64-linux-android
```

The ARM64 target is for a modern Android phone. The x86-64 target is for a typical Windows Android emulator. Gradle 9.6.1 comes through the checked-in wrapper. Android Gradle Plugin 9.3 requires JDK 17 or newer. The project pins Tauri CLI 2.12.4 through npm, so a global Cargo CLI is optional. See the [Tauri Android prerequisites](https://v2.tauri.app/start/prerequisites/#android) and [Android Gradle Plugin compatibility](https://developer.android.com/build/releases/agp-9-3-0-release-notes).

## Debug APK and development check

From PowerShell, install both npm packages and build an ARM64 debug APK.

```powershell
Set-Location 'D:\spotify_alternative\Android App'
npm ci --prefix ../webapp
npm ci
npm run android:build -- --debug --apk --target aarch64 --split-per-abi
Get-Item .\src-tauri\gen\android\app\build\outputs\apk\arm64\debug\app-arm64-debug.apk
```

Connect an ARM64 phone with USB debugging enabled. Install the debug APK directly from PowerShell.

```powershell
$apk = Get-Item .\src-tauri\gen\android\app\build\outputs\apk\arm64\debug\app-arm64-debug.apk -ErrorAction Stop
& "$env:ANDROID_HOME\build-tools\36.0.0\apksigner.bat" verify $apk.FullName
& "$env:ANDROID_HOME\platform-tools\adb.exe" install -r $apk.FullName
```

If the Tauri command compiles the Rust library and then fails to create a symbolic link, stage that library and the Tauri configuration before running the debug assembly with Gradle.

```powershell
$androidProject = 'src-tauri/gen/android'
$jni = "$androidProject/app/src/main/jniLibs/arm64-v8a"
New-Item -ItemType Directory -Force -Path $jni, "$androidProject/app/src/main/assets" | Out-Null
Copy-Item -LiteralPath 'src-tauri/target/aarch64-linux-android/debug/libmusicdeck_android_lib.so' -Destination $jni
node -e 'const fs = require("node:fs"); const config = require("./src-tauri/tauri.conf.json"); config.plugins ??= {}; fs.writeFileSync("src-tauri/gen/android/app/src/main/assets/tauri.conf.json", JSON.stringify(config));'
& "$androidProject/gradlew.bat" -p $androidProject ':app:assembleArm64Debug' -x ':app:rustBuildArm64Debug' '-PabiList=arm64-v8a' '-ParchList=arm64' '-PtargetList=aarch64'
```

To run the shell directly, start an Android emulator or connect a phone, then run the following from `Android App`. This uses the bundled launcher in development as well.

```powershell
& "$env:ANDROID_HOME\platform-tools\adb.exe" devices
npm run android:dev
```

## GitHub Actions builds and releases

**Build Android App (APK)** builds the web frontend and the Tauri APKs for ARM64 phones and x86-64 emulators. Pull requests that change the Android app, webapp, or Android workflow produce debug APKs. Run the workflow manually to get the same debug artifacts, or enable **Sign the APKs for upgrade testing** to get APKs signed with the original MusicDeck key. Both manual modes leave GitHub Releases alone.

### Configure release signing

In **Settings → Environments**, create `android-release`. Add these environment secrets using the keystore and key alias that signed the APK already distributed to users, and keep a private backup of that keystore. Restrict signing to trusted `android-*` tags and the branch you use for manual signed builds. If you configure required reviewers, signing waits for their approval.

| Secret | Value |
| --- | --- |
| `MUSICDECK_ANDROID_KEYSTORE_BASE64` | Base64 of the original keystore file |
| `MUSICDECK_ANDROID_STORE_PASSWORD` | Keystore password |
| `MUSICDECK_ANDROID_KEY_ALIAS` | Alias of the key that signed the previously distributed APK |
| `MUSICDECK_ANDROID_KEY_PASSWORD` | Password for that key |

With GitHub CLI authenticated, you can pipe the encoded keystore directly into the environment secret from PowerShell.

```powershell
$keystorePath = 'C:\path\to\existing-musicdeck-keystore.jks'
[Convert]::ToBase64String([IO.File]::ReadAllBytes($keystorePath)) |
    gh secret set --env android-release MUSICDECK_ANDROID_KEYSTORE_BASE64
```

Add the environment variable `MUSICDECK_ANDROID_SIGNING_CERT_SHA256` using the `Signer #1 certificate SHA-256 digest` from `apksigner verify --print-certs` on the previously distributed APK. You can also pull the installed APK from your phone using the ADB steps below. This public fingerprint is separate from the APK file checksum. CI rejects signed APKs whose certificate differs from it. The published ARM64 previews used the original debug key. CI signs `app-arm64-debug.apk` with that key so the in-app updater can find and install the new APK over those previews.

### Verify and publish

1. Run a signed manual build from your trusted branch. Download and extract `musicdeck-android-signed` from the workflow run. Use the in-place upgrade steps below with `app-arm64-debug.apk` to test an upgrade from the existing preview on a phone.
2. Push a tag on a commit containing the workflow. Match the version in `src-tauri/tauri.conf.json`, such as `android-4.0.0` for `4.0.0`. A version ending in `-preview` uses the matching `android-<version>-preview` tag and publishes a prerelease.
3. The workflow uploads `app-arm64-release.apk`, `app-x86_64-release.apk`, the ARM64 preview upgrade `app-arm64-debug.apk`, and `SHA256SUMS.txt` to the matching GitHub Release. It verifies the asset digests used by the in-app updater before publishing a new release. A rerun reuses identical assets and fails if an existing asset has a conflicting digest. Publishing uses GitHub Actions' built-in token and preserves the repository's current latest release.

## Signed release APK (local build)

From `Android App`, set the signing variables in the build environment using the release keystore. Keep these values out of the repository. Use the same keystore and alias for all release updates, and advance the app version so the Android `versionCode` increases.

Set the Android version in `src-tauri/tauri.conf.json`. Both Tauri and direct Gradle builds derive the APK version from this file. For example, `0.2.2` builds with `versionName=0.2.2` and `versionCode=2002`. Keep the Android npm and Cargo versions in sync. The updater compares the installed version with GitHub tags such as `android-0.2.2` and `android-0.2.2-preview` and selects a compatible APK for the installed build type and device architecture. Use a higher version code when publishing a stable APK after a preview of the same version.

| Environment variable | Value |
| --- | --- |
| `MUSICDECK_ANDROID_KEYSTORE` | Absolute path to the release keystore |
| `MUSICDECK_ANDROID_STORE_PASSWORD` | Keystore password |
| `MUSICDECK_ANDROID_KEY_ALIAS` | Release key alias |
| `MUSICDECK_ANDROID_KEY_PASSWORD` | Release key password |

```powershell
npm run android:build -- --apk --target aarch64 --split-per-abi
$apk = Get-Item .\src-tauri\gen\android\app\build\outputs\apk\arm64\release\app-arm64-release.apk -ErrorAction Stop
& "$env:ANDROID_HOME\build-tools\36.0.0\apksigner.bat" verify --print-certs $apk.FullName
```

A build with no signing variables produces an unsigned release artifact. Check the signing certificate against the previous public release and install the APK over it on a test device before uploading the new APK to GitHub Releases.

### Windows ADB startup and in-place upgrade

Use the Android SDK's `platform-tools\adb.exe`. Run these commands from a regular Windows PowerShell session under the account that will authorize the phone. If `start-server` exits before listing devices, run `& $adb nodaemon server` to see the first error. A permission error creating `.android` requires write access to the Windows user profile. Port 5037 is ADB's default local listener.

```powershell
$adb = Join-Path $env:ANDROID_HOME 'platform-tools\adb.exe'
New-Item -ItemType Directory -Force -Path (Join-Path $env:USERPROFILE '.android') | Out-Null
& $adb version
& $adb start-server
& $adb server-status
& $adb devices -l
```

Connect the unlocked phone with a USB data cable, enable USB debugging, and accept the authorization prompt. For wireless debugging on Android 11 or newer, pair on the same network with `adb pair PHONE_IP:PAIR_PORT`, then use `adb connect PHONE_IP:CONNECT_PORT` if the phone does not appear automatically. The pairing dialog and the Wireless debugging settings screen show the two ports. Proceed when `devices -l` lists the phone as `device`.

With the previous public APK installed, compare the signing certificate SHA-256 fingerprints before updating. You can use the previous public APK file or pull its installed base APK. Both builds must use `app.musicdeck.android`, and the candidate should have a higher `versionCode`. A debug-signed public preview requires its original signing identity for an in-place update.

```powershell
$serial = 'SERIAL_FROM_ADB_DEVICES'
$package = 'app.musicdeck.android'
$apk = (Get-Item .\src-tauri\gen\android\app\build\outputs\apk\arm64\release\app-arm64-release.apk -ErrorAction Stop).FullName
$signer = Join-Path $env:ANDROID_HOME 'build-tools\36.0.0\apksigner.bat'
$base = & $adb -s $serial shell pm path $package | Where-Object { $_ -match '^package:.+/base\.apk\s*$' } | Select-Object -First 1
if (-not $base) { throw 'Install and configure the previous public APK before testing an upgrade.' }
$previous = Join-Path $env:TEMP 'musicdeck-previous-base.apk'
& $adb -s $serial pull ($base.Trim() -replace '^package:', '') $previous
if ($LASTEXITCODE -ne 0) { throw 'Could not read the installed APK certificate.' }
& $signer verify --print-certs $previous
if ($LASTEXITCODE -ne 0) { throw 'The installed APK signature could not be verified.' }
& $signer verify --print-certs $apk
if ($LASTEXITCODE -ne 0) { throw 'The candidate APK signature could not be verified.' }
& $adb -s $serial shell dumpsys package $package | Select-String 'versionCode=|versionName=|lastUpdateTime='
```

After both signatures verify and the fingerprints match, run the update and confirm ADB prints `Success` and the phone reports the candidate version. Reopen MusicDeck and check the saved gateway and any offline downloads you created for the test. If Android reports a signature mismatch or a downgrade, stop and keep the installed copy so its data is preserved.

```powershell
& $adb -s $serial install -r $apk
if ($LASTEXITCODE -ne 0) { throw 'MusicDeck upgrade failed.' }
& $adb -s $serial shell dumpsys package $package | Select-String 'versionCode=|versionName=|lastUpdateTime='
```

## Connect and verify playback

1. Launch the app and enter your MusicDeck **web gateway URL**, such as `https://music.example.com`. Use the gateway that serves the UI and forwards `/api`, including WebSocket upgrades for `/api/v1/remote`. For an HTTPS reverse proxy, set `MUSICDECK_PUBLIC_URL` to that exact external URL, keep `MUSICDECK_SECURE_COOKIES=true`, and forward WebSocket `Upgrade` and the original `Host`. Use the final HTTPS URL if a proxy redirects HTTP to HTTPS.
2. For plain HTTP on a private LAN, install the debug APK. For the production Compose gateway on a test network, set `MUSICDECK_WEB_BIND` to the server's LAN IP and `MUSICDECK_PUBLIC_URL` to its HTTP gateway URL, for example `http://192.168.1.50:8080`. Set `MUSICDECK_SECURE_COOKIES=false` for that HTTP-only test deployment and recreate the Compose services. Keep the port limited to the test LAN. On a Windows-hosted emulator, `10.0.2.2` can reach the host's web port. Use the host's LAN IP on a physical phone.
3. Tap **Test connection** and allow Local network access if Android asks. On Android 17, MusicDeck detects private addresses and local names even when the checkbox is clear. Use **This server is on my local network** if your gateway needs LAN access and automatic detection misses it. Public gateways that resolve to public addresses normally open without the prompt. After the test succeeds, tap **Connect**. Release APKs require HTTPS and use Android's normal certificate checks.
4. Sign in with **Remember me** enabled, play a track, and open the mini-player. Check the cover, scrubber, transport, Queue, and scroll down to Lyrics. Browse Home, Discover, and Library in portrait mode. Force-close and reopen MusicDeck to check that it opens the saved gateway and restores the session. Use **Log out** or **Change server** from the profile menu to reopen setup with the saved address filled in.
5. Sign into the same gateway and account from a second client. Open **Devices** and enable playback on each device. Confirm both appear, then transfer playback and test pause, next, and seek. The app uses `ws://<gateway>/api/v1/remote` for HTTP and `wss://<gateway>/api/v1/remote` for HTTPS. The same-origin session cookie authenticates the socket. A plain GET to that route returns `426` by design. A failed socket handshake with `401` points to a missing or expired session. For `403`, check the external scheme, host, port, and `MUSICDECK_PUBLIC_URL` on the gateway.
6. With the updated APK and HTTPS web gateway, open the app online once so it can cache the app shell. Download a track, force-close the app, turn on airplane mode, and reopen it. Verify the track plays from **Downloads**, then restore the connection and check that MusicDeck signs back in with the saved session.

## Background playback check

1. Sign in to a gateway running the current web build. Start streaming an album and press Home. Check that audio continues and that the Android media card shows the track title, artist, artwork, and position. Try play, pause, previous, next, and seek in the notification shade and on the lock screen.
2. Lock the phone near the end of a track and confirm the next queued track starts and updates the card. Swipe MusicDeck out of Recents during steady streaming and confirm audio continues across another track boundary. Repeat while the first track is still buffering on a slow connection to exercise removal before Media3 promotes the session to the foreground.
3. Reopen MusicDeck from its media card and from the app icon in separate runs. Check that the active track, position, and queue match Android playback. Tap the icon repeatedly or tap both entry points in quick succession and verify that the gateway opens only once. Log out or use **Change server** to confirm playback stops and the notification clears.
4. On Android 8 or newer, use a debugger or a debug-only test hook to terminate the WebView renderer during native streaming. Verify that the app process and the media card survive, the gateway reconnects, and playback keeps its position. Repeat with the app backgrounded and reopen it afterward.
5. On Android 17, leave the setup flow while a LAN permission request or slow gateway check is pending. Confirm its late result cannot launch the gateway. Reopen setup and check that a fresh connection attempt works.

Android's Media3 service owns the playback queue and media session. It prefers verified downloads even when Android reports connectivity. The WebView keeps the durable download and copies verified audio into Android's private playback cache. Media3 reads those files directly for playback and seeking, and upcoming downloaded queue entries are prepared while the WebView is available.

The playback service can outlive the UI task. It retains an accepted play request during buffering and requests foreground promotion as playback starts. Reopening attaches to a surviving session for the same MusicDeck account and can restore the full saved queue while track preparation catches up. Cold playback resumption through `onPlaybackResumption` after the service or process ends is currently unsupported. Android's system **Force stop** ends the foreground service.

The Android playback bridge requires the APK and hosted web client that support the same command protocol. The shared web player is available when either side is older. The Media3 service handles the transition window and curve, album-aware playback, gain, silence boundaries, and sleep timers. The parametric equalizer uses Web Audio.

### Playback state and audio settings checks

1. Change repeat and reorder Up Next during a slow load. Advance through the Android notification while editing, then reopen MusicDeck and compare the current occurrence, Up Next, playlist context, and shuffle settings.
2. Switch accounts on the same gateway. Verify the second account cannot restore or control the first account's native queue. Exercise Stop during a slow load and after backgrounding the app.
3. Check linear and equal-power crossfade, album-aware transitions, gain above and below unity, leading/trailing trim, and both timed and album-boundary sleep with the screen locked. Compare the seek controls for a seekable download and an unseekable live transcode.

### Offline playback and reconnect checks

1. Deploy the matching web build and install the APK. Download two tracks and play them from **Downloads** with airplane mode on. Seek from the Android media card, lock the phone, and confirm the second track starts after its local copy is prepared.
2. Leave Wi-Fi connected and disconnect Tailscale so the gateway is unreachable. Start the same downloaded track from its regular library page and verify that it starts and seeks locally.
3. Stream a track that is absent from Downloads. Seek forward, disconnect Tailscale, and wait for playback to stall. Reconnect Tailscale with Wi-Fi still active and verify playback resumes at the saved position without tapping Play. Repeat after manually pausing during the outage and verify that playback stays paused.

### Startup and gateway checks

1. Load the updated HTTPS gateway once to install its offline shell, and save a track. Close and reopen MusicDeck while the proxy returns HTTP 401 or 403. The app should offer Downloads with the existing local account. Restore gateway access and verify that it reconnects. Separately expire the MusicDeck session and verify that its sign-in screen offers **Open downloads**. Explicit logout should still clear the local selection.
2. On Android 17, test private IPv4, private IPv6, a split-DNS HTTPS name, and a public HTTPS gateway with the local-network checkbox clear. Verify the LAN prompt where applicable, the public connection, and cached startup after denying the LAN permission on a saved gateway.
3. Recreate the Activity on a library or Downloads route. Verify that it loads that route immediately. Block a bundled script or stylesheet and confirm that the startup overlay stays visible until MusicDeck can render a fresh or cached shell.
4. Leave the app paused and confirm in WebView tracing that position updates stop. Resume from the Android media card and verify the app receives updates again. Repeat with a large queue and verify that edits and Stop stay responsive.

## Native project

`src-tauri/gen/android` was initialized using Tauri CLI 2.12.4 with `android init --ci --skip-targets-install`. Build the included Android project directly. To generate a fresh Android target from the Tauri configuration, use `npm run android:init -- --ci --skip-targets-install` from this directory. The supplied Gradle Rust task resolves the project-local CLI from `node_modules` and passes paths as separate arguments so the directory name can contain a space.
