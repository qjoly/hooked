`mcp/server.cjs`, `mcp/http.cjs` and `mcp/extensionTools.cjs` copied byte for byte from
`feat/extensions` at `adb4b570`: the last core where `get_stats`, `get_digest`, `show_image/video/audio`,
`show_query`, `show_panel` and the PR gate's instructions were core, and where `schedule_*` exists.
`test/extensionToolsHistory.test.mjs` runs them as the reference. Never recapture them.
