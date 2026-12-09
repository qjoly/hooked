# Remote control extension

Keeps a `claude remote-control` server (the subcommand, not the `--remote-control` flag) running
for each project of `remoteControlProjects`, so each shows up as a launchable environment in the
Claude app (claude.ai/code, mobile).

- **Detached daemons.** Each runs in a login shell (`-l -i -c`, for the user's PATH) inside a
  `while true` loop that relaunches `claude` when it exits, in its own process group, and outlives
  hooked. `rc-daemons.json` (in `HOOKED_DIR`, as before) records their PIDs, so the next start
  recognizes them instead of doubling them.
- **Reconcile, no poll.** On start (service only) and on every settings write that touches
  `remoteControlProjects` (`settings:changed`, every deployment): start what is missing, kill what
  is no longer wanted. A path that is no longer a directory is skipped.
- **Switching the extension off kills the daemons** (`stop()` reads the switch). A reload of the
  extension does not: its new instance finds them in the PID file.
- **Their sessions stay hidden** from the session list whether the extension is on or not: the daemons
  run with `HOOKED_RC=1`, `hook.cjs` copies it into an `rc` flag on every event, and the core's
  session list drops those sessions.
- **Claude account only** (`"requiresCapability": "account"`): the settings section is hidden when no
  provider uses the Claude account.
- **Settings stay in `settings.json`** (`remoteControlProjects`), where the desktop and Android
  apps edit them natively.
- API: `GET /api/remote-control` → `{ projects: [{ project, name, exists, running, pid }] }`
  (`api.js`).
- **Settings keys** (`remoteControlProjects`) are declared in this folder's `settings.json`, with their defaults and
  validation: hooked's settings carry them only while the extension is on. Switched off, they leave
  `GET /api/settings`, a write ignores them, and `settings.json` keeps their values for when it is
  switched on again.
