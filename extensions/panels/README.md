# Panels extension

`show_panel`: a session opens a small interactive panel in a floating window of the desktop app
(Rune), built by a sandboxed JavaScript (PsychoScript) script it writes (progress board, checklist, a few buttons).

- **Two switches.** The extension (on by default) brings the feature; the feature flag
  `featureFlags.showPanels` (off by default, Settings → Feature flags) offers the tool to new
  sessions (`"toolsWhen": "featureFlags.showPanels"`) and lets `/api/panels` show a panel.
- **Tool place.** `show_panel` is served at its historical place, last of the former core list
  (`after: show_query, show_audio, get_digest…`): sessions launched with the flag on keep the same
  prompt prefix.
- **Only a real click answers the session**: the desktop app posts `{ op: 'send' }`, at most one
  every 2 s, delivered as a reply (`ctx.deliverReply`) to a session hooked drives.
- **Events.** `showPanel` / `closePanel` on the live stream (`ctx.broadcast`): the desktop app
  renders them (`desktop/src/panel.rs`, native and web, hidden when the extension is off).
- Panels live in memory (`globalThis`, so a reload of the extension keeps them); a restart of
  hooked forgets them.
- API: `GET /api/panels`, `POST /api/panels { op: show | close | send | error }` (`api.js`); `/api/panel` is a core forward for the desktop app.
- **Settings keys** (`featureFlags.showPanels`, inside the core's `featureFlags`) are declared in this folder's `settings.json`, with their defaults and
  validation: hooked's settings carry them only while the extension is on. Switched off, they leave
  `GET /api/settings`, a write ignores them, and `settings.json` keeps their values for when it is
  switched on again.
