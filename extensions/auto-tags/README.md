# Auto-tags extension

Tags sessions from their content: one utility call on a small model per session (`ctx.oneShot`:
Haiku through `claude -p`, or the pi provider's small model), once, after its first turn. Suggestions are merged into the session's
tags, never removing one, so a manual edit always wins.

- **Two switches.** The extension (on by default) brings the feature, including the Suggest button
  of Edit tags (the core's `POST /api/tags { suggest }` asks the lifecycle's `suggestTags`); the
  setting `autoTags` (on by default, in `settings.json`, edited natively by the desktop and Android
  apps) runs the loop on new sessions. Extension off: Suggest answers `extension_off`.
- **The call leaves no trace**: no transcript, no hooks, no tools, a neutral cwd, so it never shows
  up as a session. hooked's own headless runs (the Digest) are skipped.
- **Reserved tags.** Status tags other features own never enter the vocabulary nor a suggestion:
  `incognito` and every extension's `contributes.tags` (GitHub's `pr-approved`,
  `pr-changes-requested`), through `ctx.reservedTags()`.
- **First activation does not tag the backlog**: only sessions active in the last 24 h. A session is
  claimed in `HOOKED_DIR/auto-tagged.json` before the call, so a failure never retries in a loop.
- **When**: the loop starts with the service, and on any settings write that touches `autoTags`.
- **Settings keys** (`autoTags`) are declared in this folder's `settings.json`, with their defaults and
  validation: hooked's settings carry them only while the extension is on. Switched off, they leave
  `GET /api/settings`, a write ignores them, and `settings.json` keeps their values for when it is
  switched on again.
