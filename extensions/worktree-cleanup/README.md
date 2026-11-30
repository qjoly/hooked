# Worktree cleanup extension

Removes the worktrees hooked created (`worktrees.json`) by two rules: every session that used the
worktree is archived, or nothing happened in it for N days.

- **Two switches.** The extension (Settings → Extensions, on by default) brings the feature; the
  rules `worktrees.cleanup` (`onArchive`, `inactiveDays`, both off by default) live in
  `settings.json`, where the desktop and Android apps edit them natively. Extension off: no pass,
  no section, `/api/worktree-cleanup` answers `extension_off`.
- **When.** Hourly, the first pass 5 minutes after start (resumed sessions must count as live);
  20 s after any archive (the `session:archived` event covers every archive path, and archiving
  also kills the session, whose process must be gone first); on demand ("Clean up now").
- **The loop only runs in the service** (`ctx.service`): a bare `npm run live` never removes
  anything on its own. "Clean up now" works everywhere.
- **Kept**: a worktree with uncommitted or untracked files, or a running session. Ignored files
  (`.env`, build output) are not protected. Removal goes through the core's `removeWorktree`
  (`ctx.removeWorktree`), which deletes the branch only when merged and records the removal, so
  resuming a session checks its worktree out again (`restoreWorktree`, core).
- Creating, listing and removing worktrees by hand stay in the core (Settings → Worktrees).
- API: `GET /api/worktree-cleanup` → `{ last }`, `POST /api/worktree-cleanup` → runs now
  (`api.js`). The core's `POST /api/worktrees { action: 'cleanup' }` and the `cleanup` field of
  `GET /api/worktrees` forward here, for the Android app.
- **Settings keys** (`worktrees.cleanup`, inside the core's `worktrees`) are declared in this folder's `settings.json`, with their defaults and
  validation: hooked's settings carry them only while the extension is on. Switched off, they leave
  `GET /api/settings`, a write ignores them, and `settings.json` keeps their values for when it is
  switched on again.
