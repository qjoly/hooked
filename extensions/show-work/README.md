# Show your work extension

Gives sessions `show_image`, `show_video` and `show_audio`: after visual or audio work, the agent
screenshots, records or plays it back, and the result shows up in the conversation as a media card,
with what changed and a before/after when relevant.

- **Two switches.** The extension (on by default) brings the tools; the setting `showWork` (on by
  default, in `settings.json`, edited natively by the desktop and Android apps) offers them to new
  sessions (`"toolsWhen": "showWork"`). Both apply from the next launch or resume.
- **Tool place.** The three tools are served at their historical place, right after `get_digest`
  (`after`, falling back to `get_stats`, then `search_sessions`): a session launched with the
  setting on keeps the prompt prefix it had when the tools were in the core.
- **The tools only check the file** (absolute path, supported extension, 50 MB at most). The card
  is drawn by the core from the transcript (`server/util.js` `toolShowWork`, `ShowWork.svelte`),
  and its files are served by `/api/user-file`'s allowlist: a conversation keeps its cards whether
  the extension is on or not.
- `tools.cjs` requires only `node:fs` and `node:path`.
- **Settings keys** (`showWork`) are declared in this folder's `settings.json`, with their defaults and
  validation: hooked's settings carry them only while the extension is on. Switched off, they leave
  `GET /api/settings`, a write ignores them, and `settings.json` keeps their values for when it is
  switched on again.
