# Client builds

Off by default. The service builds the desktop app from the checkout it runs, on demand, and serves
the result to the apps, so a development build (HEAD of the service's folder, uncommitted edits
included) reaches a client without a merge to `main`. The desktop app's Settings → Clients → Builds
has a **This service** source for it (hidden while the extension is off).

- **What it builds:** `windows-x64` (`mise run desktop-windows`, a cross-compile) and `linux-x64`
  (`cargo build -p hooked-rune --release`, packed as `.tar.gz`). macOS and iOS cannot be built on the
  machines the service runs on, and Android is not wired: they stay on the GitHub pre-release.
- **Only HEAD of the checkout** (`ctx.gitRoot()`). The build runs in the checkout itself, through the
  login shell (the service's own PATH is minimal), one at a time per platform, with its output in
  `<data>/<platform>/build.log`. A tree with uncommitted changes builds as `<commit>-dirty`, replaced
  by the next one. The first build of a checkout compiles every dependency (about 15 min), the next
  ones about 7. A build running when the service restarts is lost.
- **Data** (`ctx.dataDir`): `<platform>/<id>/<asset>` and its `manifest.json` (SHA-256, size,
  commit). Both appear together or not at all (a rename from a temporary folder).
- **Routes** (`/api/client-builds`): `GET` → `{ targets, jobs, builds }`; `POST start { platform }`;
  `GET file?platform=&id=` streams an asset. The file is found from the platform and the id of a
  manifest, never from a path of the request. The Node extension's filter refuses `start` from a
  hub (it is not an action on a session).
- **Trust:** the app takes such a download only from its own service (a path of
  `/api/client-builds/file`), with the same SHA-256 check as a GitHub one, and sends its token.
  Anyone who can reach the API can make the service run its build task: keep it off on a service
  open to people you do not trust.
- The Rust side lives in the desktop app (`desktop/src/update.rs`, `view/settings.rs`); the contract
  with it is the answer of `GET`.
