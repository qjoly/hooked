# Auto-pull extension

Keeps the main checkout of each repository you worked in over the last 30 days up to date: every
10 minutes, a fast-forward from its upstream. Design after T3 Code's "Automatically pull" (MIT,
pingdotgg/t3code).

- **Two switches.** The extension (Settings → Extensions, on by default) brings the feature; the
  setting `autoPullProjects` (off by default, in `settings.json`) runs the loop. The setting stays
  in `settings.json` because the desktop and Android apps toggle it natively. Extension off: no
  loop, no section, `/api/auto-pull` answers `extension_off`.
- **Only a checkout with nothing local is touched**: on the default branch (local name and upstream
  both match `<remote>/HEAD`), no changed or untracked file, no local commit, no running session in
  that checkout (a session in a linked worktree does not count). Anything else is skipped with its
  reason.
- **The loop only runs in the service** (`ctx.service`), first pass one minute after start. "Pull
  now" works everywhere and ignores the setting.
- **A failed fetch sweeps stale `tmp_pack_*` files** (`ctx.sweepStaleTmpPacks`): a fetch killed by
  the timeout leaves them behind.
- Not to be confused with `autoGitSync` (core), which only updates hooked's own checkout.
- API: `GET /api/auto-pull` → `{ last }`, `POST /api/auto-pull` → runs now (`api.js`). The core's
  `POST /api/worktrees { action: 'pull' }` and the `autoPull` field of `GET /api/worktrees` forward
  here, for the Android app.
- **Settings keys** (`autoPullProjects`) are declared in this folder's `settings.json`, with their defaults and
  validation: hooked's settings carry them only while the extension is on. Switched off, they leave
  `GET /api/settings`, a write ignores them, and `settings.json` keeps their values for when it is
  switched on again.
