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

Every build is also kept as its own release, `build-<N>` (`N` is the build number below), with the
same assets and `SHA256SUMS`, and is never modified: that is what lets an app go back to a given
build. The last 20 are kept, older ones are deleted with their tag. `edge` also holds `index.json`,
the list of those builds (see below).

Next to the assets, `edge` holds `SHA256SUMS`, `manifest.json` (the latest build) and `index.json`:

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
- `tag` is the release that keeps this build for good (`build-1234`).

`index.json` lists the kept builds, newest first, each entry shaped like the manifest with its own
`tag` and download URLs under `releases/download/<tag>/`:

```json
{ "releases": [ { "tag": "build-1234", "build": 1234, "commit": "76aa759", "builtAt": 1764530000, "date": "2026-11-30", "assets": { "android": { "name": "…", "url": ".../releases/download/build-1234/hooked-android.apk", "sha256": "…", "size": 1 } } } ] }
```

The build release is created and filled before `index.json` names it, so the index never points at
a download that is not there yet.

The macOS builds can run on a maintainer's Mac, in a throwaway VM, instead of GitHub's runner: see
[self-hosted-runner.md](self-hosted-runner.md). Only this workflow does it, never a pull request.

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
  "releases": [
    { "tag": "build-1234", "build": 1234, "commit": "76aa759", "builtAt": 1764530000, "date": "2026-11-30",
      "releaseUrl": "https://github.com/qjoly/hooked/releases/tag/build-1234",
      "assets": { "android": { "name": "…", "url": "https://github.com/…/releases/download/build-1234/…", "sha256": "…", "size": 1 } } }
  ],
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
- `releases` is the kept builds, newest first (`[]` when the index is missing, unreadable or the check
  is off). It comes from `index.json`, whose failure never costs `latest`. An entry's assets are kept
  only when they are downloads of that entry's own release in this repository.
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

## Installing from the app (Windows)

Settings → Clients → Install. The app tells what is already installed, so the button is an install
(`Install on this PC`), an update of the installed copy (`Update the installed app`) or, when the
installed copy is newer than the running one, `Replace the installed app with this older one`. What the
installed copy is cannot be read from its exe: the app writes `build.json` (`{ commit, builtAt }`) next
to it on install and after each update, and an install from before it is reported as of an unknown build.

The Windows release is a bare exe. Settings → Clients → Install ("Install on this PC", shown while the app
does not run from its install folder) copies it to `%LOCALAPPDATA%\Programs\hooked\hooked.exe`, adds a
Start menu shortcut and an entry in Windows' installed apps (`hooked.exe --uninstall` removes both
and the folder), then starts the installed copy. Per user, no administrator rights. Updates then
replace that exe as usual.

## Builds made by the service (the Client builds extension)

The Client builds extension (`extensions/client-builds`, off by default: switch it on in Settings → Extensions) lets the service build the desktop app from the checkout it runs, on demand, and serve the result to
the apps. This is how a development build (HEAD of the service's folder, uncommitted edits included)
reaches a client without a merge to `main`.

- **What it builds:** `windows-x64` (cross-compiled with `mise run desktop-windows`) and `linux-x64`
  (`cargo build -p hooked-rune --release`, packed as a `.tar.gz`). macOS and iOS cannot be built on the
  machines the service runs on, and Android is not wired yet: they stay on the GitHub channel.
- **Only HEAD of the checkout.** The build runs in the checkout itself, through the login shell (the
  service's own PATH is minimal), one at a time per platform, with its output in
  `<extension data>/<platform>/build.log`. A build made from a tree with uncommitted changes is
  called `<commit>-dirty` and is replaced by the next one. The first build of a checkout compiles every
  dependency (about 15 minutes); the next ones about 7. A build running when the service restarts is
  lost: start it again.
- **Where it lives:** `~/.claude/hooked/extension-data/client-builds/<platform>/<id>/`,
  the asset (named like the pre-release's) and a `manifest.json` with its SHA-256. The asset and the
  manifest appear together or not at all.
- **`GET /api/client-builds`** answers `{ targets, jobs, builds }`: what can be built, the state and the
  end of the log of each build, and the builds held, newest first, each with its `url`
  (`/api/client-builds/file?platform=…&id=…`) and `sha256`. **`POST /api/client-builds/start`** with
  `{ platform }` starts a build (the running one is returned as it is). The file is found from the
  platform and the id of a manifest, never from a path in the request. The hub cannot start a build on a
  node.

An app takes such a download only from its own service (a path of `/api/client-builds/file`), with the
same SHA-256 check as a GitHub one, and sends its token along. The update warning ("the service is
behind") does not apply: the build comes from the service itself.

## Downloads (any platform, web app included)

Settings → Clients → Downloads lists the builds of every platform (Windows, macOS, Linux, Android, iOS) for a
machine the app cannot update itself on, which is what the web app is, or to fetch another platform's
file: pick a platform, a source (**GitHub**: the latest build and the kept ones, or **This service**, with
the Client builds extension on), a build, then **Download**, which opens the file in the browser. The
SHA-256 is shown to check it against. Only GitHub release downloads and the service's own build files are
listed, like for an update.

## Choosing a build

An app can also put a given build from `releases` in place of the one it runs, which the automatic
offer never does (it only moves forward):

- **Desktop:** Settings → Clients → Builds has two sources: **GitHub** (the list below) and **This
  service** (shown only with the extension on; the builds the service made from its checkout, with a button that starts one and shows its
  log). Settings → Clients → Updates lists the builds; "Install this build" downloads that
  build's asset for the platform (same checks as an update: GitHub only, SHA-256 required) and
  restarts on it. Going back to an older build asks for confirmation. A build newer than the service
  gets the same warning as an update.
- **Android:** the list opens the chosen APK's link. Android installs an update only when its
  `versionCode` is higher than the installed one, so going back means uninstalling the app first
  (its data goes with it), and the list says so for an older build.
- **iOS:** the list opens the chosen build's release page; the IPA is signed again as usual.
- **The service** is not switched from an app: that restarts it and cuts every driven session. Run a
  build of the service with `mise run deploy` on the checkout, `hooked-launcher` or the image tag
  `ghcr.io/…:sha-<commit>`, and let the app say which commit a build was made from.

## The Android key

An Android update only installs when it is signed with the key of the installed app. The workflow
signs with a keystore it reads from two secrets of the repository, `ANDROID_KEYSTORE_BASE64` (the
PKCS12 keystore, base64) and `ANDROID_KEYSTORE_PASSWORD` (key alias `hooked`, same password for the
key). Without them the build still works but is signed with a throwaway key, and says so in a
warning. The keystore is never committed: put it in the secrets, keep a copy elsewhere, since
losing it costs an uninstall on every device.
