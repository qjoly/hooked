`mcp/server.cjs`, `mcp/http.cjs` and `mcp/extensionTools.cjs` copied byte for byte from
`feat/extensions` at `6850caa3`: the last core where `get_stats`, `get_digest`, `show_image/video/audio`,
`show_query`, `show_panel`, `request_pr_approval` and the PR gate's instructions were core, and where
`schedule_*` exists. `test/extensionToolsHistory.test.mjs` runs them as the reference. Never recapture
them for a change of this branch. `server.cjs` was taken again once, from `adb4b570` to `6850caa3`, only
for what main itself changed in the core (#248 and #244: `request_pr_approval` and the new gate
instructions); `http.cjs` and `extensionTools.cjs` did not change.
