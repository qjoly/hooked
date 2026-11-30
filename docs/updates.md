# Pre-releases and updates

Every merge to `main` is built for every platform and published to a rolling GitHub pre-release,
`edge` (`.github/workflows/prerelease.yml`). The hooked service reads what that release says is the
latest build and relays it to the apps, which offer an update when they are behind.

## The pre-release

The release `edge` always holds the build of the last merge to `main`. Its assets keep their names,
so a download link never changes:

| Platform key | Asset | Notes |
|---|---|---|
| `macos-arm64` | `hooked-desktop-macos-arm64.zip` | `hooked.app`, signed ad hoc. No Intel build. |
| `windows-x64` | `hooked-desktop-windows-x64.exe` | The bare exe. |
| `linux-x64` | `hooked-desktop-linux-x64.tar.gz` | The `hooked-rune` binary. |
| `android` | `hooked-android.apk` | Signed with the pre-release key (a secret of the repository), so it installs over the previous one. |
| `ios` | `hooked-ios-unsigned.ipa` | Unsigned: it has to be signed on install (AltStore, SideStore, Sideloadly, ios-keepalive). The app cannot install it itself. |

Next to them, `SHA256SUMS` and `manifest.json`:

```json
{
  "commit": "76aa759",
  "build": 1234,
  "builtAt": 1764530000,
  "date": "2026-11-30",
  "assets": {
    "android": { "name": "hooked-android.apk", "url": "https://github.com/qjoly/hooked/releases/download/edge/hooked-android.apk", "sha256": "…", "size": 12345678 }
  }
}
```

- `build` is the commit count (`git rev-list --count HEAD`). It is the Android `versionCode` and the
  iOS `CFBundleVersion` of a pre-release build, so it only ever grows along `main`.
- `builtAt` is the commit time in Unix seconds, what the desktop app compares
  (`HOOKED_BUILD_TIME`). `commit` is the short hash (7 characters).
- `assets` only holds the platforms that were built.

## `GET /api/updates`

The service fetches `manifest.json` (once an hour; `?refresh=1` forces a fetch, at most every 30
seconds) and answers, for any client:

```json
{
  "latest": {
    "commit": "76aa759", "build": 1234, "builtAt": 1764530000, "date": "2026-11-30",
    "releaseUrl": "https://github.com/qjoly/hooked/releases/tag/edge",
    "assets": { "android": { "name": "…", "url": "https://github.com/…/releases/download/edge/…", "sha256": "…", "size": 1 } }
  },
  "server": { "commit": "70aa759", "builtAt": 1764500000, "build": 1200 },
  "serverBehind": true,
  "checkedAt": 1764530100,
  "error": null
}
```

- `latest` is `null` when the service has never reached GitHub (`error` says why). After a failed
  refresh it keeps the last good answer and sets `error`.
- `server` is the build the service itself runs: `null` when it cannot tell. From source it is HEAD
  of the checkout (Vite) or the commit `node build` was built from (`build/.hooked-src-commit`, which
  can lag behind HEAD); a container image has no `.git`, so image.yml passes `HOOKED_BUILD_COMMIT`,
  `HOOKED_BUILD_TIME` and `HOOKED_BUILD_NUMBER` as build arguments. `builtAt` and `build` are `null`
  when unknown (a checkout with a shallow history has no build number).
- `serverBehind` is `true` when `latest.builtAt` is later than `server.builtAt` and the commits
  differ, `false` when it is not, and `null` when either side is unknown.
- `HOOKED_UPDATES_REPO` (default `qjoly/hooked`) names the repository; `HOOKED_NO_UPDATE_CHECK=1`
  stops the service from calling GitHub (`latest` stays `null`).

## What an app does

An app asks its own service, never GitHub's API: `GET /api/updates` a few seconds after it starts,
every 6 hours, and on a "Check now". It fetches a download from GitHub only (`https://github.com/`
followed by `/releases/download/`), and refuses any other URL the answer may contain.

- **Is there an update?** When `latest.assets[<platform>]` exists and the app is behind:
  - desktop: `latest.builtAt` is later than the app's own `HOOKED_BUILD_TIME` **and** `latest.commit`
    differs from the app's commit (a build never offers a downgrade);
  - Android: `latest.build` is greater than the app's `versionCode`;
  - iOS: `latest.build` is greater than the app's `CFBundleVersion`.
  A development build (Android `versionCode` below 100, iOS build `1`) never offers anything: its
  number says nothing about its age.
- **The warning.** When there is an update and `serverBehind` is `true`, the update is offered all
  the same, with this message next to it: *"Your hooked service is behind this build (it runs
  {server.commit}, this build is {latest.commit}). The app may rely on features the service does not
  have yet: update the service first."*
- **Applying it.** Desktop: download, check the SHA-256 (a build with none is refused), put the new
  app in place of the running one and restart it (Windows: the exe; macOS: the `.app`; Linux: the
  binary). Android: open the APK link, the system downloads it and asks to install it. iOS: show the
  release page; the IPA has to be signed again by the tool that installed the app.

## The Android key

An Android update only installs when it is signed with the key of the installed app. The workflow
signs with a keystore it reads from two secrets of the repository, `ANDROID_KEYSTORE_BASE64` (the
PKCS12 keystore, base64) and `ANDROID_KEYSTORE_PASSWORD` (key alias `hooked`, same password for the
key). Without them the build still works but is signed with a throwaway key, and says so in a
warning. The keystore is never committed: put it in the secrets, keep a copy elsewhere, since
losing it costs an uninstall on every device.
