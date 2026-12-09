# Grafana views extension

Prometheus / Mimir (PromQL) and Loki (LogQL) queries drawn live in a floating window of the
apps, refreshed on a timer. Three ways in:

- **`show_query`** (agent tool): the session asks hooked to open a view. The tool posts to
  `/api/grafana/show`, which sends the apps the `showQuery` event (and `extensionWindow`, through
  `ctx.openWindow`). Served at its historical place, after `show_audio` / `get_digest` (`after`), so
  the prompt prefix of sessions does not move.
- **View on a tool chip** (`contributes.toolChip`): a `…__grafana_query_prometheus|loki` call (or a
  `show_query` call) of a session, once it has a result. The window first shows the result the
  session got (read back through its engine's `toolCall`, `/api/grafana/result`), then hooked can re-run it.
- **View on a code block** (`contributes.codeBlock`): ```` ```promql datasource=mimir-prod range=6h ````
  and ```` ```logql ````; disabled without `datasource=` (or `ds=`) on the info-string.

Rules and traps:

- **hooked is its own MCP client of mcp-gateway.** It signs in once through the browser (dynamic
  client registration + PKCE, callback on the dashboard's own origin, `/api/grafana/callback`) and
  keeps its tokens in `HOOKED_DIR/grafana-gateway.json` (mode 0600, where they always lived). The
  CLI's credentials are never read.
- **A refresh re-runs the query with a range of the same length ending now**, so the view slides.
- **A large result lives in `<session>/tool-results/`**, in two formats depending on the CLI version
  (raw text, or the content blocks as JSON).
- **Incognito**: a window opened from the server names its session, so a client in incognito can
  skip it unless that session is on screen.
- The window and its View buttons are native code of the desktop and Android apps
  (`desktop/src/querywin.rs`, hidden when the extension is off); `toolChip` and `codeBlock` only
  declare them. The apps still read `/api/query-result`, a core forward to `/api/grafana/result`.
