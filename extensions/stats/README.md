# Stats extension

The Stats page: cost, sessions, prompts and tokens over a range (today, 7 days, 30 days, all), by
day, model and project, plus the Usage block (the 5 h / 7 d limits of each Claude account, read from the
core's `GET /api/usage?profile=`).

- **The aggregation stays in the core.** `buildStats` lives in `server/stats.js`, next to
  `buildSessions`, and walks the same scans; the extension reaches it through `ctx.buildStats`.
- **The agent tool `get_stats` stays in the core** list of MCP and pi tools: it sits in the middle
  of that list, and moving it after the extension tools would change the prompt prefix of every
  session. With the extension off, the tool is still offered and answers `extension_off`.
- **Styles.** The page's classes (`kpis`, `charts`, `range`, `usage-card`…) are in the dashboard's
  global stylesheet (`src/app.css`), with the colour schemes' overrides; an extension page inherits
  that stylesheet.
- API: `GET /api/stats?range=` (`api.js`). The desktop and Android apps call it from their native
  Stats pages, which disappear when the extension is off.
- **Default tab.** `page.defaultNav` puts the page in the navigation of a fresh install (`navTabs`
  unset).
