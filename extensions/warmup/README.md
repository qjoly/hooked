# 5-hour window extension (warmup)

Claude's usage window is anchored to your first message and lasts 5 hours, so the day's first
prompt decides where every later boundary, and every fresh budget, falls. This extension opens one
with a throwaway `claude -p` ping before you start, then reopens one whenever a boundary passes
while you are away.

- **Picking the anchor.** The middle window holds the same work whatever the anchor; the only choice
  is how the rest splits between the first and the last window. The anchor maximises the smallest
  share (maximin), optimal for every burn rate at once. 09:00-12:00 + 14:00-18:00 → 06:00.
- **One invariant** between the anchor and the end of the working day: never leave the 5 h window
  closed. Guards: 15 minutes between pings, a window already open, the weekly budget above
  `skipIfWeeklyOver`, and without usage data one ping a day at most. `warmupDecision` is pure and
  always says why it does (not) ping; the settings section shows it.
- **Two switches.** The extension (on by default) brings the feature; `warmup.enabled` (off by
  default, in `settings.json`, where the desktop and Android apps edit it natively) arms the
  pings. Extension off: no tick, no section, `/api/warmup` answers `extension_off`.
- **The tick runs in every deployment**, an ad hoc `npm run live` included, as before the
  extension: it does nothing until `warmup.enabled`, and reads the settings each minute. It ticks on
  wall-clock time (Node timers do not advance while a laptop sleeps).
- **The ping is archived on sight** (`ctx.setSessionMeta`): it unlocks budget, it is not a
  conversation. Its state stays in `HOOKED_DIR/warmup.json`, as before.
- **Claude account only** (`"requiresCapability": "account"`).
- API: `GET /api/warmup` → the day's plan and the scheduler's current decision; `POST /api/warmup`
  → pings now, bypassing the "window already open" guard (`api.js`).
- **Settings keys** (`warmup`) are declared in this folder's `settings.json`, with their defaults and
  validation: hooked's settings carry them only while the extension is on. Switched off, they leave
  `GET /api/settings`, a write ignores them, and `settings.json` keeps their values for when it is
  switched on again.
